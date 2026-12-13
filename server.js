import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeApp, getAppStatus, getRunningProcessMap, openApp } from './lib/apps.js';
import { createAuthManager } from './lib/auth.js';
import { loadConfig, reorderApps } from './lib/config.js';
import { getAppIconPath } from './lib/icons.js';
import { isClientAllowed, normalizeIp, resolveWifiInterface } from './lib/network.js';
import { getSystemStatus, runPowerAction, unlockWindowsWithPin } from './lib/system.js';
import { createWebAuthnManager, isValidRpId } from './lib/webauthn.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'config.json');
const AUTH_PATH = path.join(__dirname, 'auth.json');
const PASSKEYS_PATH = path.join(__dirname, 'passkeys.json');
const CERTS_DIR = path.join(__dirname, 'certs');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 16 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    ...extraHeaders,
  });
  res.end(body);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function serveStatic(req, res, pathname) {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, relPath);
  if (!fullPath.startsWith(PUBLIC_DIR + path.sep) && fullPath !== PUBLIC_DIR) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(fullPath).pipe(res);
  });
}

async function waitForWifi(serverConfig) {
  const retryDelayMs = 3000;
  let announced = false;
  while (true) {
    try {
      return resolveWifiInterface(serverConfig);
    } catch (err) {
      if (!announced) {
        console.log(`[wifi] Waiting for Wi-Fi interface... (${err.message})`);
        announced = true;
      }
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
}

async function main() {
  const initialConfig = loadConfig(CONFIG_PATH);
  const wifi = await waitForWifi(initialConfig.server);
  const port = Number(process.env.DESKDECK_PORT || initialConfig.server.port || 8420);
  const allowLocalhost = initialConfig.server.allowLocalhost !== false;
  const auth = createAuthManager(AUTH_PATH);
  const webauthn = createWebAuthnManager(PASSKEYS_PATH);
  const httpsPort = Number(process.env.DESKDECK_HTTPS_PORT || initialConfig.server.httpsPort || 8443);
  const dashedIp = wifi.address.replaceAll('.', '-');
  const httpsDomain = 'deskdeck.' + dashedIp + '.nip.io';

  let httpsActive = false;

  const handler = async (req, res) => {
    try {
    const clientIp = normalizeIp(req.socket.remoteAddress);
    if (!isClientAllowed(clientIp, wifi, allowLocalhost)) {
      return sendJson(res, 403, { error: 'Access restricted to local Wi-Fi network.' });
    }

    const isHttps = Boolean(req.socket.encrypted);
    const proto = isHttps ? 'https' : 'http';
    const hostHeader = req.headers.host || 'localhost';
    let url;
    try {
      url = new URL(req.url || '/', `${proto}://${hostHeader}`);
    } catch {
      return sendJson(res, 400, { error: 'Malformed request URL or Host header.' });
    }
    const rpId = url.hostname;
    const pathname = url.pathname;
    const expectedOrigin = url.origin;

    const rejectPost = (code, message) => {
      if (pathname === '/login') {
        res.writeHead(303, { Location: `/?error=${encodeURIComponent(message)}`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      return sendJson(res, code, { error: message });
    };

    const normOrigin = (val) => {
      if (!val || val === 'null') return null;
      try { return new URL(val).origin; } catch { return '__invalid__'; }
    };

    // CSRF protection: enforce same-origin (blocks cross-site AND other *.nip.io hosts)
    if (req.method === 'POST') {
      const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (secFetchSite && secFetchSite !== 'same-origin') {
        return rejectPost(403, 'Cross-origin POST rejected.');
      }
      const rawOrigin = req.headers.origin;
      const parsedOrigin = normOrigin(rawOrigin);
      const parsedReferer = normOrigin(req.headers.referer);
      const isApi = pathname.startsWith('/api/');

      if (parsedOrigin && parsedOrigin !== expectedOrigin) {
        return rejectPost(403, 'Cross-origin POST rejected.');
      }
      if (!parsedOrigin) {
        const trustedSameOrigin =
          secFetchSite === 'same-origin' ||
          parsedReferer === expectedOrigin ||
          (isApi && rawOrigin === undefined && !secFetchSite);
        if (!trustedSameOrigin) {
          return rejectPost(403, 'Cross-origin POST rejected.');
        }
      }
      if (isApi) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          return sendJson(res, 415, { error: 'Content-Type must be application/json.' });
        }
      }
    }

    if (pathname === '/deskdeck-ca.crt' && req.method === 'GET') {
      const caPath = path.join(CERTS_DIR, 'deskdeck-ca.crt');
      if (!fs.existsSync(caPath)) {
        return sendJson(res, 404, { error: 'CA certificate not generated yet.' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="deskdeck-ca.crt"',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(caPath).pipe(res);
      return;
    }

    if (pathname === '/login' && req.method === 'POST') {
      try {
        const raw = await readRawBody(req);
        const params = new URLSearchParams(raw);
        const result = auth.login(clientIp, params.get('username'), params.get('password'), isHttps);
        if (!result.ok) {
          const msg = encodeURIComponent(result.error || 'Invalid ID or password.');
          res.writeHead(303, { Location: `/?error=${msg}`, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(303, {
          Location: '/',
          'Set-Cookie': result.cookie,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      } catch (err) {
        const msg = encodeURIComponent(err.message || 'Login failed');
        res.writeHead(303, { Location: `/?error=${msg}`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
    }

    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      return serveStatic(req, res, pathname);
    }

    try {
      const config = loadConfig(CONFIG_PATH);

      if (pathname === '/api/auth/status' && req.method === 'GET') {
        const session = auth.getSession(req);
        const canUseWebAuthn = isHttps && isValidRpId(rpId);
        return sendJson(res, 200, {
          authenticated: Boolean(session),
          username: session?.username || null,
          wifi: {
            interface: wifi.name,
            address: wifi.address,
            port: isHttps ? httpsPort : port,
            httpsUrl: httpsActive ? `https://${httpsDomain}:${httpsPort}` : null,
            isHttps,
          },
          webauthn: {
            available: canUseWebAuthn,
            hasPasskeys: canUseWebAuthn && webauthn.hasPasskeys(rpId),
            rpId: canUseWebAuthn ? rpId : null,
            credentialIds: session && canUseWebAuthn ? webauthn.getCredentialIds(rpId) : [],
          },
        });
      }

      if (pathname === '/api/webauthn/login/options' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: 'Biometric login requires HTTPS with a domain name.' });
        }
        return sendJson(res, 200, webauthn.createLoginOptions(rpId));
      }

      if (pathname === '/api/webauthn/login/verify' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: 'Biometric login requires HTTPS with a domain name.' });
        }
        const body = await readJsonBody(req);
        webauthn.verifyLogin({ rpId, origin: expectedOrigin, body });
        const cookie = auth.issueSessionCookie(isHttps);
        return sendJson(res, 200, { ok: true, username: auth.username }, { 'Set-Cookie': cookie });
      }

      if (pathname === '/api/login' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = auth.login(clientIp, body.username, body.password, isHttps);
        if (!result.ok) {
          return sendJson(res, result.status, { error: result.error });
        }
        return sendJson(
          res,
          200,
          { ok: true, username: result.username },
          { 'Set-Cookie': result.cookie }
        );
      }

      if (pathname === '/api/logout' && req.method === 'POST') {
        const clearCookie = auth.logout(req, isHttps);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
      }

      const session = auth.getSession(req);
      if (!session) {
        return sendJson(res, 401, { error: 'Authentication required' });
      }

      if (pathname === '/api/apps' && req.method === 'GET') {
        const [processMap, system] = await Promise.all([
          getRunningProcessMap(),
          getSystemStatus(),
        ]);
        const apps = config.apps.map((app) => getAppStatus(app, processMap));
        return sendJson(res, 200, {
          apps,
          system,
          pollIntervalMs: config.server.pollIntervalMs || 4000,
          updatedAt: config.updatedAt,
        });
      }

      if (pathname === '/api/apps/reorder' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const updated = reorderApps(CONFIG_PATH, body.ids);
        const processMap = await getRunningProcessMap();
        return sendJson(res, 200, {
          ok: true,
          apps: updated.apps.map((app) => getAppStatus(app, processMap)),
        });
      }

      const iconMatch = pathname.match(/^\/api\/apps\/([a-z0-9][a-z0-9-_]{0,47})\/icon$/);
      if (iconMatch && req.method === 'GET') {
        const app = config.apps.find((a) => a.id === iconMatch[1]);
        if (!app) return sendJson(res, 404, { error: 'Unknown app' });
        const iconPath = await getAppIconPath(app);
        if (!iconPath) {
          res.writeHead(404, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(iconPath).pipe(res);
        return;
      }

      if (pathname === '/api/system/status' && req.method === 'GET') {
        const system = await getSystemStatus();
        return sendJson(res, 200, system);
      }

      if (pathname === '/api/system/power' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await runPowerAction(String(body.action || ''));
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/system/unlock' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const system = await unlockWindowsWithPin(body.pin);
        return sendJson(res, 200, { ok: true, system });
      }

      if (pathname === '/api/webauthn/register/options' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: `Open DeskDeck via https://${httpsDomain}:${httpsPort} to enroll Face/Fingerprint.` });
        }
        return sendJson(res, 200, webauthn.createRegisterOptions(rpId, session.username));
      }

      if (pathname === '/api/webauthn/clear' && req.method === 'POST') {
        return sendJson(res, 200, webauthn.clearPasskeys(rpId));
      }

      if (pathname === '/api/webauthn/register/verify' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: 'Biometric enrollment requires HTTPS.' });
        }
        const body = await readJsonBody(req);
        const result = webauthn.verifyRegister({ rpId, origin: expectedOrigin, body });
        return sendJson(res, 200, result);
      }

      const actionMatch = pathname.match(/^\/api\/apps\/([a-z0-9][a-z0-9-_]{0,47})\/(open|close)$/);
      if (actionMatch && req.method === 'POST') {
        const [, appId, action] = actionMatch;
        const app = config.apps.find((a) => a.id === appId);
        if (!app) {
          return sendJson(res, 404, { error: `Unknown app "${appId}"` });
        }

        if (action === 'open') {
          const status = await openApp(app);
          return sendJson(res, 200, { ok: true, action: 'open', app: status });
        }

        const body = await readJsonBody(req);
        const status = await closeApp(app, { force: Boolean(body.force) });
        return sendJson(res, 200, { ok: true, action: 'close', app: status });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error(`[error] ${req.method} ${pathname}:`, err.message);
      return sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
    } catch (outerErr) {
      console.error('[fatal-req]', outerErr.message);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    }
  };

  const wifiServer = http.createServer(handler);
  wifiServer.on('error', (err) => console.error('[http]', err.message));
  wifiServer.listen(port, wifi.address, () => {
    console.log('');
    console.log('  DeskDeck is running (Wi-Fi only)');
    console.log(`  Interface : ${wifi.name} (${wifi.cidr})`);
    console.log(`  Phone URL : http://${wifi.address}:${port}`);
    if (allowLocalhost && wifi.address !== '127.0.0.1') {
      console.log(`  Local URL : http://127.0.0.1:${port}`);
    }
    console.log(`  Apps      : ${initialConfig.apps.length} configured (hot-reloads config.json)`);
    console.log(`  Auth user : ${auth.username}`);
    if (auth.generatedCredentials) {
      console.log('');
      console.log('  [First run] Generated credentials saved to auth.json:');
      console.log(`    ID       : ${auth.generatedCredentials.username}`);
      console.log(`    Password : ${auth.generatedCredentials.password}`);
      console.log('    Change anytime: npm run set-auth -- <id> <password>');
    }
    console.log('');
  });

  if (allowLocalhost && wifi.address !== '127.0.0.1') {
    const localServer = http.createServer(handler);
    localServer.listen(port, '127.0.0.1');
    localServer.on('error', (err) => {
      console.warn(`[local] Could not bind 127.0.0.1:${port}: ${err.message}`);
    });
  }

  const certPath = path.join(CERTS_DIR, 'server.crt');
  const keyPath = path.join(CERTS_DIR, 'server.key');
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    const tlsOptions = {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
    };
    const httpsWifiServer = https.createServer(tlsOptions, handler);
    httpsWifiServer.on('error', (err) => console.warn('[https]', err.message));
    httpsWifiServer.listen(httpsPort, wifi.address, () => {
      httpsActive = true;
      console.log(`  HTTPS URL : https://${httpsDomain}:${httpsPort}`);
    });
    if (allowLocalhost && wifi.address !== '127.0.0.1') {
      const httpsLocal = https.createServer(tlsOptions, handler);
      httpsLocal.listen(httpsPort, '127.0.0.1');
      httpsLocal.on('error', () => {});
    }
  }
}

main().catch((err) => {
  console.error('[fatal]', err.message || err);
  process.exit(1);
});
