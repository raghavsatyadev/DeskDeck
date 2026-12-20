import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeApp, getAppStatus, getRunningProcessMap, openApp } from './lib/apps.js';
import { createAuthManager } from './lib/auth.js';
import { createDiagnosticsManager } from './lib/diagnostics.js';
import { getUserAccess, loadConfig, reorderApps } from './lib/config.js';
import { readJsonBody, readRawBody, rejectIfCrossOriginPost, sendJson, serveStatic } from './lib/http-utils.js';
import { getAppIconPath } from './lib/icons.js';
import { isClientAllowed, isLoopback, normalizeIp, resolveWifiInterface } from './lib/network.js';
import { handleHttpsProxy, matchHttpsProxy } from './lib/proxy.js';
import { getSystemStatus, runPowerAction, unlockWindowsWithPin } from './lib/system.js';
import { createWebAuthnManager, isValidRpId } from './lib/webauthn.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.DESKDECK_CONFIG_PATH || path.join(__dirname, 'config.json');
const AUTH_PATH = process.env.DESKDECK_AUTH_PATH || path.join(__dirname, 'auth.json');
const PASSKEYS_PATH = process.env.DESKDECK_PASSKEYS_PATH || path.join(__dirname, 'passkeys.json');
const CERTS_DIR = path.join(__dirname, 'certs');
const PUBLIC_DIR = path.join(__dirname, 'public');

async function waitForWifi(serverConfig) {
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

async function main() {
  const initialConfig = loadConfig(CONFIG_PATH);
  const wifi = await waitForWifi(initialConfig.server);
  const port = Number(process.env.DESKDECK_PORT || initialConfig.server.port || 8420);
  const allowLocalhost = initialConfig.server.allowLocalhost !== false;
  const auth = createAuthManager(AUTH_PATH);
  const diagnostics = createDiagnosticsManager(__dirname);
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

    if (isHttps) {
      const proxyEntry = matchHttpsProxy(url.hostname, loadConfig(CONFIG_PATH).httpsProxies);
      if (proxyEntry) {
        return handleHttpsProxy(req, res, proxyEntry, __dirname);
      }
    }

    if (rejectIfCrossOriginPost(req, res, pathname, expectedOrigin)) {
      return;
    }

    if (pathname === '/deskdeck-ca.crt' && req.method === 'GET') {
      const caPath = path.join(CERTS_DIR, 'deskdeck-ca.crt');
      if (!fs.existsSync(caPath)) {
        return sendJson(res, 404, { error: 'CA certificate not generated yet.' });
      }
      const ua = String(req.headers['user-agent'] || '');
      const disposition = /iPhone|iPad|iPod/i.test(ua)
        ? 'inline; filename="deskdeck-ca.crt"'
        : 'attachment; filename="deskdeck-ca.crt"';
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': disposition,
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
      return serveStatic(PUBLIC_DIR, req, res, pathname);
    }

    try {
      const config = loadConfig(CONFIG_PATH);

      if (pathname === '/api/auth/status' && req.method === 'GET') {
        const session = auth.getSession(req);
        const canUseWebAuthn = isHttps && isValidRpId(rpId);
        const defaultUser = auth.getDefaultUsername();
        const access = session ? getUserAccess(config, session.username) : null;
        return sendJson(res, 200, {
          authenticated: Boolean(session),
          username: session?.username || null,
          permissions: access ? access.permissions : null,
          wifi: {
            interface: wifi.name,
            address: wifi.address,
            port: isHttps ? httpsPort : port,
            httpsUrl: httpsActive ? `https://${httpsDomain}:${httpsPort}` : null,
            httpsDomain: httpsActive ? `${httpsDomain}:${httpsPort}` : null,
            caCertUrl: fs.existsSync(path.join(CERTS_DIR, 'deskdeck-ca.crt')) ? '/deskdeck-ca.crt' : null,
            isHttps,
          },
          webauthn: {
            available: canUseWebAuthn,
            hasPasskeys: canUseWebAuthn && (
              session
                ? webauthn.hasPasskeys(rpId, session.username, defaultUser)
                : webauthn.hasPasskeys(rpId)
            ),
            rpId: canUseWebAuthn ? rpId : null,
            credentialIds: session && canUseWebAuthn
              ? webauthn.getCredentialIds(rpId, session.username, defaultUser)
              : [],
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
        const result = webauthn.verifyLogin({
          rpId,
          origin: expectedOrigin,
          body,
          defaultUsername: auth.getDefaultUsername(),
        });
        if (!result.username || !auth.hasUser(result.username)) {
          return sendJson(res, 401, { error: 'Passkey account no longer exists.' });
        }
        const cookie = auth.issueSessionCookie(result.username, isHttps);
        return sendJson(res, 200, { ok: true, username: result.username }, { 'Set-Cookie': cookie });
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
      const access = getUserAccess(config, session.username);

      if (pathname === '/api/apps' && req.method === 'GET') {
        const [processMap, system] = await Promise.all([
          getRunningProcessMap(),
          getSystemStatus(),
        ]);
        const apps = access.apps.map((app) => getAppStatus(app, processMap));
        return sendJson(res, 200, {
          apps,
          system,
          permissions: access.permissions,
          pollIntervalMs: config.server.pollIntervalMs || 4000,
          updatedAt: config.updatedAt,
        });
      }

      if (pathname === '/api/apps/reorder' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const updated = reorderApps(CONFIG_PATH, body.ids, session.username);
        const updatedAccess = getUserAccess(updated, session.username);
        const processMap = await getRunningProcessMap();
        return sendJson(res, 200, {
          ok: true,
          apps: updatedAccess.apps.map((app) => getAppStatus(app, processMap)),
        });
      }

      const iconMatch = pathname.match(/^\/api\/apps\/([a-z0-9][a-z0-9-_]{0,47})\/icon$/);
      if (iconMatch && req.method === 'GET') {
        const app = access.apps.find((a) => a.id === iconMatch[1]);
        if (!app) return sendJson(res, 404, { error: 'Unknown app' });
        const iconPath = await getAppIconPath(app);
        if (!iconPath) {
          res.writeHead(404, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(iconPath).pipe(res);
        return;
      }

      if (pathname === '/api/system/status' && req.method === 'GET') {
        const system = await getSystemStatus();
        return sendJson(res, 200, system);
      }

      const isDiagnosticsAdmin =
        !config.users ||
        (access.hasUserProfile &&
          (config.users[session.username]?.apps === '*' ||
            (access.permissions.unlock && access.permissions.powerActions.length > 0)));

      if (pathname.startsWith('/api/diagnostics/')) {
        if (!isDiagnosticsAdmin) {
          return sendJson(res, 403, { error: 'Diagnostics access is restricted to admin users.' });
        }
      }

      if (pathname === '/api/diagnostics/state' && req.method === 'GET') {
        return sendJson(res, 200, diagnostics.getState());
      }

      if (pathname === '/api/diagnostics/logs' && req.method === 'GET') {
        return sendJson(res, 200, { logs: diagnostics.getRedactedLogs() });
      }

      if (pathname === '/api/diagnostics/consent' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, diagnostics.setOptIn(Boolean(body.enabled)));
      }

      if (pathname === '/api/diagnostics/clear' && req.method === 'POST') {
        diagnostics.clearAll();
        return sendJson(res, 200, diagnostics.getState());
      }

      if (pathname === '/api/diagnostics/crash/dismiss' && req.method === 'POST') {
        diagnostics.dismissPendingCrash();
        return sendJson(res, 200, diagnostics.getState());
      }

      if (pathname === '/api/system/power' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        if (!access.permissions.powerActions.includes(action)) {
          return sendJson(res, 403, { error: 'You do not have permission for this PC control action.' });
        }
        const result = await runPowerAction(action);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/system/unlock' && req.method === 'POST') {
        if (!access.permissions.unlock) {
          return sendJson(res, 403, { error: 'You do not have permission to unlock Windows.' });
        }
        if (!isHttps && !isLoopback(clientIp)) {
          return sendJson(res, 403, {
            error: httpsActive
              ? `Windows unlock requires HTTPS. Open https://${httpsDomain}:${httpsPort} first.`
              : 'Windows unlock requires HTTPS over the LAN. Run certificate setup first.',
          });
        }
        const body = await readJsonBody(req);
        const system = await unlockWindowsWithPin(body.pin);
        return sendJson(res, 200, { ok: true, system });
      }

      if (pathname === '/api/webauthn/register/options' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: `Open DeskDeck via https://${httpsDomain}:${httpsPort} to enroll Face/Fingerprint.` });
        }
        return sendJson(res, 200, webauthn.createRegisterOptions(rpId, session.username, auth.getDefaultUsername()));
      }

      if (pathname === '/api/webauthn/clear' && req.method === 'POST') {
        return sendJson(res, 200, webauthn.clearPasskeys(rpId, session.username, auth.getDefaultUsername()));
      }

      if (pathname === '/api/webauthn/register/verify' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: 'Biometric enrollment requires HTTPS.' });
        }
        const body = await readJsonBody(req);
        const result = webauthn.verifyRegister({
          rpId,
          origin: expectedOrigin,
          body,
          username: session.username,
        });
        return sendJson(res, 200, result);
      }

      const actionMatch = pathname.match(/^\/api\/apps\/([a-z0-9][a-z0-9-_]{0,47})\/(open|close)$/);
      if (actionMatch && req.method === 'POST') {
        const [, appId, action] = actionMatch;
        const app = access.apps.find((a) => a.id === appId);
        if (!app) {
          const existsInCatalog = config.apps.some((a) => a.id === appId);
          if (existsInCatalog) {
            return sendJson(res, 403, { error: `You do not have permission to control "${appId}".` });
          }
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
      diagnostics.log('E', 'http', `${req.method} ${pathname}: ${err.message}`);
      console.error(`[error] ${req.method} ${pathname}:`, err.message);
      return sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
    } catch (outerErr) {
      console.error('[fatal-req]', outerErr.message);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    }
  };

  const wifiServer = http.createServer(handler);
  wifiServer.on('error', (err) => {
    console.error('[http]', err.message);
    if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
      process.exit(1);
    }
  });
  wifiServer.listen(port, wifi.address, () => {
    console.log('');
    console.log('  DeskDeck is running (LAN only)');
    console.log(`  Interface : ${wifi.name} (${wifi.cidr})`);
    console.log(`  Phone URL : http://${wifi.address}:${port}`);
    if (allowLocalhost && wifi.address !== '127.0.0.1') {
      console.log(`  Local URL : http://127.0.0.1:${port}`);
    }
    console.log(`  Apps      : ${initialConfig.apps.length} configured (hot-reloads config.json)`);
    console.log(`  Auth users: ${auth.getUsernames().join(', ')}`);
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
    try {
      const tlsOptions = {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
      };
      const httpsWifiServer = https.createServer(tlsOptions, handler);
      httpsWifiServer.on('error', (err) => console.warn('[https]', err.message));
      httpsWifiServer.listen(httpsPort, wifi.address, () => {
        httpsActive = true;
        console.log(`  HTTPS URL : https://${httpsDomain}:${httpsPort}`);
        for (const key of Object.keys(initialConfig.httpsProxies || {})) {
          console.log(`  Proxy URL : https://${key}.${dashedIp}.nip.io:${httpsPort}`);
        }
      });
      if (allowLocalhost && wifi.address !== '127.0.0.1') {
        const httpsLocal = https.createServer(tlsOptions, handler);
        httpsLocal.listen(httpsPort, '127.0.0.1');
        httpsLocal.on('error', () => {});
      }
    } catch (err) {
      console.warn(`[https] Disabled — could not load TLS certificate/key: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error('[fatal]', err.message || err);
  process.exit(1);
});
