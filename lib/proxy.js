import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const SW_SOURCE = "self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));\n";
const SW_SCRIPT = "<script>if('serviceWorker'in navigator){navigator.serviceWorker.register('/sw.js').catch(()=>{});}</script>";

export function normalizeHttpsProxies(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(raw)) {
    const cleanKey = String(key || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(cleanKey)) continue;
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
    out[cleanKey] = { key: cleanKey, target: parsedTarget, pwa };
  }
  return out;
}

export function matchHttpsProxy(hostname, httpsProxies) {
  if (!httpsProxies || !hostname) return null;
  const host = String(hostname).toLowerCase();
  const dot = host.indexOf('.');
  if (dot <= 0) return null;
  const label = host.slice(0, dot);
  return httpsProxies[label] || null;
}

function resolveFile(filePath, baseDir) {
  if (!filePath) return null;
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(baseDir, filePath);
  return fs.existsSync(abs) ? abs : null;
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
  icons.push({ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' });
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

export function handleHttpsProxy(req, res, entry, baseDir) {
  const pathname = new URL(req.url || '/', 'https://proxy.local').pathname;
  const pwa = entry.pwa;

  if (pwa && req.method === 'GET') {
    const icon192 = resolveFile(pwa.icon192, baseDir);
    const icon512 = resolveFile(pwa.icon512, baseDir);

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

  const target = entry.target;
  const client = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers };
  headers.host = target.host;
  if (headers.origin) headers.origin = target.origin;
  if (headers.referer) {
    try {
      const ref = new URL(headers.referer);
      headers.referer = `${target.origin}${ref.pathname}${ref.search}`;
    } catch {
      delete headers.referer;
    }
  }
  // Request uncompressed HTML when injecting SW registration so we don't need gzip decode.
  if (pwa && req.method === 'GET' && String(headers.accept || '').includes('text/html')) {
    delete headers['accept-encoding'];
  }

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
        outHeaders['set-cookie'] = outHeaders['set-cookie'].map((c) =>
          /;\s*secure\b/i.test(c) ? c : `${c}; Secure`
        );
      }
      const ct = String(outHeaders['content-type'] || '');
      const shouldInjectSw = pwa && req.method === 'GET' && ct.includes('text/html') && !outHeaders['content-encoding'];
      if (shouldInjectSw) {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8');
          if (!html.includes("serviceWorker.register('/sw.js')")) {
            html = html.includes('</head>') ? html.replace('</head>', `${SW_SCRIPT}</head>`) : html + SW_SCRIPT;
          }
          const buf = Buffer.from(html, 'utf8');
          delete outHeaders['transfer-encoding'];
          outHeaders['content-length'] = String(buf.length);
          res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          res.end(buf);
        });
        return;
      }
      res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end(`Upstream proxy unavailable (${entry.key}): ${err.message}`);
  });

  req.pipe(upstreamReq);
}
