import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import {
  buildUpstreamCookie,
  filterSetCookie,
  isProxyUserAllowed,
  parseProxyUsers,
  parseUpstreamCookie,
  readUpstreamCookie,
} from './proxy-access.js';

const SW_SOURCE = "self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));\n";
const SW_SCRIPT = "<script>if('serviceWorker'in navigator){navigator.serviceWorker.register('/sw.js').catch(()=>{});}</script>";
// Chrome on Android flashes a blue box over anything tapped; no app here should show it.
const TAP_STYLE = '<style>*{-webkit-tap-highlight-color:transparent!important}</style>';
const RESERVED_LABELS = new Set([
  'deskdeck',
  'www',
  'localhost',
  'constructor',
  'prototype',
  '__proto__',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// Added by Caddy for DeskDeck only; the proxied app never saw them before.
const FORWARDED_HEADERS = new Set(['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'forwarded', 'via']);
// Tells the app the request came through a proxy, so it must not treat it as coming from this PC.
const VIA_VALUE = '1.1 deskdeck';

export function normalizeHttpsProxies(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(raw)) {
    const cleanKey = String(key || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(cleanKey)) continue;
    if (RESERVED_LABELS.has(cleanKey)) {
      console.warn(`[proxy] Ignoring reserved httpsProxies label "${cleanKey}".`);
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    let parsedTarget;
    try {
      parsedTarget = new URL(String(entry.target || '').trim());
    } catch {
      continue;
    }
    if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') continue;
    const pwa = entry.pwa && typeof entry.pwa === 'object'
      ? {
          name: String(entry.pwa.name || cleanKey),
          shortName: String(entry.pwa.short_name || entry.pwa.shortName || entry.pwa.name || cleanKey),
          startUrl: String(entry.pwa.start_url || entry.pwa.startUrl || '/'),
          themeColor: String(entry.pwa.theme_color || entry.pwa.themeColor || '#09090b'),
          backgroundColor: String(entry.pwa.background_color || entry.pwa.backgroundColor || '#09090b'),
          manifestPath: String(entry.pwa.manifestPath || '/manifest.json'),
          icon192: entry.pwa.icon192 ? String(entry.pwa.icon192) : null,
          icon512: entry.pwa.icon512 ? String(entry.pwa.icon512) : null,
        }
      : null;
    const users = parseProxyUsers(entry);
    out[cleanKey] = {
      key: cleanKey,
      target: parsedTarget,
      public: Boolean(entry.public),
      pwa,
      users,
      upstreamCookie: parseUpstreamCookie(entry, cleanKey, users),
    };
  }
  return out;
}

export function matchHttpsProxy(hostname, httpsProxies) {
  if (!httpsProxies || !hostname) return null;
  const host = String(hostname).toLowerCase();
  const dot = host.indexOf('.');
  if (dot <= 0) return null;
  const label = host.slice(0, dot);
  if (!Object.hasOwn(httpsProxies, label)) return null;
  return httpsProxies[label] || null;
}

function resolveFile(filePath, baseDir, fallbackDir = null) {
  if (!filePath) return null;
  if (path.isAbsolute(filePath)) return fs.existsSync(filePath) ? filePath : null;
  const primary = path.resolve(baseDir, filePath);
  if (fs.existsSync(primary)) return primary;
  if (fallbackDir) {
    const secondary = path.resolve(fallbackDir, filePath);
    if (fs.existsSync(secondary)) return secondary;
  }
  return null;
}

function sendPng(res, filePath) {
  const data = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': data.length,
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(data);
}

function buildManifest(pwa, has192, has512) {
  const icons = [];
  if (has192) icons.push({ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' });
  if (has512) {
    icons.push({ src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' });
    icons.push({ src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' });
  }
  // Not every app has an /icon.svg, and a broken icon can block installing.
  if (!has192 || !has512) icons.push({ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' });
  return JSON.stringify({
    id: '/',
    name: pwa.name,
    short_name: pwa.shortName,
    start_url: pwa.startUrl,
    scope: '/',
    display: 'standalone',
    launch_handler: { client_mode: 'focus-existing' },
    background_color: pwa.backgroundColor,
    theme_color: pwa.themeColor,
    icons,
  });
}

// Makes an app page installable (manifest link unless the app has its own, service worker) and turns off the tap flash.
function injectPwaTags(html, pwa) {
  let tags = TAP_STYLE;
  if (!/<link\b[^>]*\brel=["']?manifest\b/i.test(html)) {
    tags += '<link rel="manifest" href="/manifest.json">';
    if (pwa.icon192 && !/<link\b[^>]*\brel=["']?(?:shortcut )?icon\b/i.test(html)) {
      tags += '<link rel="icon" type="image/png" href="/icon-192.png">';
    }
  }
  if (!html.includes("serviceWorker.register('/sw.js')")) tags += SW_SCRIPT;
  const headEnd = html.indexOf('</head>');
  return headEnd < 0 ? html + tags : html.slice(0, headEnd) + tags + html.slice(headEnd);
}

function safeNextPath(raw) {
  const val = String(raw || '/');
  if (!val.startsWith('/') || val.startsWith('//') || /[\\\r\n\0]/.test(val)) return '/';
  return val;
}

function isOriginAllowedForProxy(req, expectedOrigin) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const rawOrigin = req.headers.origin;
  if (!rawOrigin) return true;
  if (rawOrigin === 'null') return false;
  try {
    return new URL(rawOrigin).origin === expectedOrigin;
  } catch {
    return false;
  }
}

export function handleHttpsProxy(req, res, entry, baseDir, { auth, mainHttpsOrigin, fallbackDir } = {}) {
  const reqUrl = new URL(req.url || '/', `https://${req.headers.host || 'proxy.local'}`);
  const pathname = reqUrl.pathname;
  const expectedOrigin = reqUrl.origin;

  const pwa = entry.pwa;
  if (pwa && req.method === 'GET') {
    const icon192 = resolveFile(pwa.icon192, baseDir, fallbackDir);
    const icon512 = resolveFile(pwa.icon512, baseDir, fallbackDir);

    if (pathname === '/icon-192.png' && icon192) return sendPng(res, icon192);
    if (pathname === '/icon-512.png' && icon512) return sendPng(res, icon512);
    if (pathname === '/sw.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Service-Worker-Allowed': '/',
        'Cache-Control': 'no-cache',
      });
      res.end(SW_SOURCE);
      return;
    }
    if (pathname === pwa.manifestPath || pathname === '/manifest.json') {
      const body = buildManifest(pwa, Boolean(icon192), Boolean(icon512));
      res.writeHead(200, {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(body);
      return;
    }
  }

  let injected = null;
  if (!entry.public && auth) {
    if (pathname === '/__deskdeck_auth' && req.method === 'GET') {
      const token = reqUrl.searchParams.get('token') || '';
      const nextPath = safeNextPath(reqUrl.searchParams.get('next'));
      const cookie = auth.consumeProxyHandoverToken(token, entry.key);
      if (!cookie) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Invalid or expired proxy handover token.' }));
        return;
      }
      res.writeHead(303, { Location: nextPath, 'Set-Cookie': cookie, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const proxySession = auth.getProxySession(req, entry.key);
    const allowed = Boolean(proxySession) && isProxyUserAllowed(entry, proxySession.username);
    if (!allowed) {
      // The handover checks the current DeskDeck account, so switching accounts recovers here.
      const acceptsHtml = req.method === 'GET' && String(req.headers.accept || '').includes('text/html');
      if (acceptsHtml && mainHttpsOrigin) {
        const dest = `${mainHttpsOrigin}/__deskdeck_proxy_auth?label=${encodeURIComponent(entry.key)}&next=${encodeURIComponent(safeNextPath(req.url || '/'))}`;
        res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      res.writeHead(proxySession ? 403 : 401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: proxySession ? 'This account cannot open this app.' : 'Authentication required' }));
      return;
    }
    injected = readUpstreamCookie(entry);
  }

  if (MUTATING_METHODS.has(req.method) && !isOriginAllowedForProxy(req, expectedOrigin)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Cross-origin request rejected by DeskDeck proxy.' }));
    return;
  }

  const target = entry.target;
  const client = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers };
  for (const name of FORWARDED_HEADERS) delete headers[name];
  headers.via = VIA_VALUE;
  headers.host = target.host;
  const cleanedCookie = buildUpstreamCookie(headers.cookie, injected);
  if (cleanedCookie) headers.cookie = cleanedCookie;
  else delete headers.cookie;
  if (headers.origin) headers.origin = target.origin;
  if (headers.referer) {
    try {
      const ref = new URL(headers.referer);
      headers.referer = `${target.origin}${ref.pathname}${ref.search}`;
    } catch {
      delete headers.referer;
    }
  }
  if (pwa && req.method === 'GET' && String(headers.accept || '').includes('text/html')) {
    delete headers['accept-encoding'];
    // The page is changed below, so a "not modified" answer could keep an old copy without the tags.
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  }

  const failClient = (msg) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(msg);
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };

  const upstreamReq = client.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url || '/',
      headers,
    },
    (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers };
      if (Array.isArray(outHeaders['set-cookie'])) {
        outHeaders['set-cookie'] = filterSetCookie(outHeaders['set-cookie'], injected).map((c) =>
          /;\s*secure\b/i.test(c) ? c : `${c}; Secure`
        );
      }
      const ct = String(outHeaders['content-type'] || '');
      const shouldInjectSw = pwa && req.method === 'GET' && ct.includes('text/html') && !outHeaders['content-encoding'];
      if (shouldInjectSw) {
        const chunks = [];
        let ended = false;
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          ended = true;
          const buf = Buffer.from(injectPwaTags(Buffer.concat(chunks).toString('utf8'), pwa), 'utf8');
          if (!outHeaders['cache-control']) outHeaders['cache-control'] = 'no-cache';
          delete outHeaders['transfer-encoding'];
          outHeaders['content-length'] = String(buf.length);
          if (!res.headersSent) res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(buf);
        });
        upstreamRes.on('aborted', () => failClient(`Upstream aborted (${entry.key})`));
        upstreamRes.on('error', (err) => failClient(`Upstream error (${entry.key}): ${err.message}`));
        upstreamRes.on('close', () => {
          if (!ended) failClient(`Upstream closed early (${entry.key})`);
        });
        return;
      }
      res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      upstreamRes.on('error', () => { if (!res.writableEnded) res.destroy(); });
      upstreamRes.on('aborted', () => { if (!res.writableEnded) res.destroy(); });
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', (err) => failClient(`Upstream proxy unavailable (${entry.key}): ${err.message}`));
  req.on('aborted', () => upstreamReq.destroy());
  res.on('close', () => { if (!res.writableEnded) upstreamReq.destroy(); });
  req.pipe(upstreamReq);
}

export function handleHttpsProxyUpgrade(req, socket, head, entry, { auth } = {}) {
  const rejectSocket = (statusLine) => {
    try {
      socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    } catch {}
    socket.destroy();
  };

  let injected = null;
  if (!entry.public && auth) {
    const session = auth.getProxySession(req, entry.key);
    if (!session) return rejectSocket('401 Unauthorized');
    if (!isProxyUserAllowed(entry, session.username)) return rejectSocket('403 Forbidden');
    injected = readUpstreamCookie(entry);
  }

  let expectedOrigin;
  try {
    expectedOrigin = new URL(req.url || '/', `https://${req.headers.host || ''}`).origin;
  } catch {
    return rejectSocket('400 Bad Request');
  }
  if (!isOriginAllowedForProxy(req, expectedOrigin)) {
    return rejectSocket('403 Forbidden');
  }

  const target = entry.target;
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const upstream = target.protocol === 'https:'
    ? tls.connect({ host: target.hostname, port, servername: target.hostname })
    : net.connect({ host: target.hostname, port });

  upstream.on('connect', () => {
    const lines = [`${req.method} ${req.url || '/'} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const lower = name.toLowerCase();
      if (FORWARDED_HEADERS.has(lower) || lower === 'cookie') continue;
      let val = req.rawHeaders[i + 1];
      if (lower === 'host') val = target.host;
      else if (lower === 'origin') val = target.origin;
      lines.push(`${name}: ${val}`);
    }
    const cookie = buildUpstreamCookie(req.headers.cookie, injected);
    if (cookie) lines.push(`Cookie: ${cookie}`);
    lines.push(`Via: ${VIA_VALUE}`);
    lines.push('', '');
    upstream.write(lines.join('\r\n'));
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on('error', () => rejectSocket('502 Bad Gateway'));
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());
}
