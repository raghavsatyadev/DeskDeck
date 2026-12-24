import fs from 'node:fs';
import path from 'node:path';
import { readRawBody, sendJson, serveHttpSetupPage } from './http-utils.js';
import { isClientAllowed, isHostAllowed, isLoopback, resolveWifiInterface } from './network.js';
import { handleHttpsProxyUpgrade, matchHttpsProxy } from './proxy.js';
import { isProxyUserAllowed, sendProxyForbidden } from './proxy-access.js';
import { isPublicHostAllowed, resolveClientIp } from './public-domain.js';

export async function waitForWifi(serverConfig) {
  const retryDelayMs = 3000;
  let attempts = 0;
  while (true) {
    try {
      return resolveWifiInterface(serverConfig);
    } catch (err) {
      if (attempts === 0 || attempts % 10 === 0) {
        console.log(`[lan] Waiting for Wi-Fi or Ethernet interface... (${err.message})`);
      }
      attempts += 1;
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
}

export function sanitizeLoginNext(raw) {
  const val = String(raw || '');
  if (!val.startsWith('/__deskdeck_proxy_auth?') || val.startsWith('//') || /[\\\r\n\0]/.test(val)) {
    return null;
  }
  return val;
}

export async function handleLoginPost(req, res, { auth, clientIp, isHttps }) {
  try {
    const raw = await readRawBody(req);
    const params = new URLSearchParams(raw);
    const safeNext = sanitizeLoginNext(params.get('next'));
    const nextQuery = safeNext ? `&next=${encodeURIComponent(safeNext)}` : '';
    const result = auth.login(clientIp, params.get('username'), params.get('password'), isHttps);
    if (!result.ok) {
      const msg = encodeURIComponent(result.error || 'Invalid ID or password.');
      res.writeHead(303, { Location: `/?error=${msg}${nextQuery}`, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    res.writeHead(303, {
      Location: safeNext || '/',
      'Set-Cookie': result.cookie,
      'Cache-Control': 'no-store',
    });
    res.end();
  } catch (err) {
    const msg = encodeURIComponent(err.message || 'Login failed');
    res.writeHead(303, { Location: `/?error=${msg}`, 'Cache-Control': 'no-store' });
    res.end();
  }
}

export function handleHttpToHttpsRedirect(req, res, {
  url,
  pathname,
  clientIp,
  httpsPort,
  mainHttpsOrigin,
  certsDir,
}) {
  const redirectOrigin = (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
    ? `https://${url.hostname}:${httpsPort}`
    : mainHttpsOrigin;

  if (pathname === '/setup' && (req.method === 'GET' || req.method === 'HEAD')) {
    serveHttpSetupPage(res, {
      httpsUrl: `${redirectOrigin}/`,
      hasCaCert: fs.existsSync(path.join(certsDir, 'deskdeck-ca.crt')),
      autoRedirect: false,
      headOnly: req.method === 'HEAD',
    });
    return true;
  }

  const allowLoopbackStatus = isLoopback(clientIp) && pathname === '/api/auth/status' && req.method === 'GET';
  if (allowLoopbackStatus) return false;

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/') {
      serveHttpSetupPage(res, {
        httpsUrl: `${redirectOrigin}/${url.search}`,
        hasCaCert: fs.existsSync(path.join(certsDir, 'deskdeck-ca.crt')),
        autoRedirect: true,
        headOnly: req.method === 'HEAD',
      });
      return true;
    }
    res.writeHead(302, { Location: `${redirectOrigin}${url.pathname}${url.search}`, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  sendJson(res, 403, { error: 'HTTPS is required. Open the secure DeskDeck URL.', httpsUrl: `${redirectOrigin}/`, setupUrl: '/setup' });
  return true;
}

export function handleProxyAuthHandover(req, res, { url, config, auth, originFor }) {
  const label = String(url.searchParams.get('label') || '').trim().toLowerCase();
  const nextPath = url.searchParams.get('next') || '/';
  const safeNext = nextPath.startsWith('/') && !nextPath.startsWith('//') && !/[\\\r\n\0]/.test(nextPath)
    ? nextPath
    : '/';
  if (!label || !Object.hasOwn(config.httpsProxies || {}, label)) {
    return sendJson(res, 404, { error: 'Unknown proxy target.' });
  }
  const session = auth.getSession(req);
  if (!session) {
    const returnTo = `/__deskdeck_proxy_auth?label=${encodeURIComponent(label)}&next=${encodeURIComponent(safeNext)}`;
    res.writeHead(302, { Location: `/?next=${encodeURIComponent(returnTo)}`, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (!isProxyUserAllowed(config.httpsProxies[label], session.username)) {
    return sendProxyForbidden(res, '/');
  }
  const token = auth.createProxyHandoverToken(session.username, label, session.tokenId);
  const targetUrl = `${originFor(label)}/__deskdeck_auth?token=${encodeURIComponent(token)}&next=${encodeURIComponent(safeNext)}`;
  res.writeHead(302, { Location: targetUrl, 'Cache-Control': 'no-store' });
  res.end();
}

export function attachProxyUpgrade(srv, {
  wifi,
  allowLocalhost,
  httpsDomain,
  dashedIp,
  loadConfig,
  configPath,
  auth,
  publicDomain = null,
}) {
  srv.on('upgrade', (req, socket, head) => {
    const clientIp = resolveClientIp(req, Boolean(publicDomain), socket.remoteAddress);
    if (!isClientAllowed(clientIp, wifi, allowLocalhost)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let url;
    try {
      url = new URL(req.url || '/', `https://${req.headers.host || ''}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const cfg = loadConfig(configPath);
    const hostAllowed = publicDomain
      ? isPublicHostAllowed(url.hostname, publicDomain, cfg.httpsProxies)
      : isHostAllowed(url.hostname, {
          wifiAddress: wifi.address, httpsDomain, dashedIp, allowLocalhost, isHttps: true, httpsProxies: cfg.httpsProxies,
        });
    if (!hostAllowed) {
      socket.write('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const proxyEntry = matchHttpsProxy(url.hostname, cfg.httpsProxies);
    if (!proxyEntry) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    handleHttpsProxyUpgrade(req, socket, head, proxyEntry, { auth });
  });
}

export function watchInterfaceIpChange({ wifi, initialServerConfig, loadConfig, configPath }) {
  if (process.env.DESKDECK_HOST || initialServerConfig.host || wifi.address === '127.0.0.1') {
    return;
  }
  let pendingAddress = null;
  let consecutiveMatches = 0;
  const ipTimer = setInterval(() => {
    try {
      const next = resolveWifiInterface(loadConfig(configPath).server);
      if (next.address === wifi.address) {
        pendingAddress = null;
        consecutiveMatches = 0;
        return;
      }
      if (next.address === pendingAddress) {
        consecutiveMatches += 1;
      } else {
        pendingAddress = next.address;
        consecutiveMatches = 1;
      }
      if (consecutiveMatches >= 3) {
        console.warn(`[lan] Network IP changed (${wifi.address} -> ${next.address}) for 3 consecutive polls. Exiting so DeskDeck restarts on the new IP. Re-run "npm run setup:certs" if your HTTPS certificate does not match.`);
        process.exit(1);
      }
    } catch {
      pendingAddress = null;
      consecutiveMatches = 0;
    }
  }, 15000);
  ipTimer.unref();
}
