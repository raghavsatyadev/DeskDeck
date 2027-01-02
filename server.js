import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeApp, getAppStatus, getRunningProcessMap, openApp } from './lib/apps.js';
import { createAuthManager } from './lib/auth.js';
import { createDiagnosticsManager } from './lib/diagnostics.js';
import { getUserAccess, isDiagnosticsAdmin, loadConfig, reorderApps } from './lib/config.js';
import { readJsonBody, rejectIfCrossOriginPost, sendJson, serveStatic, streamFile } from './lib/http-utils.js';
import { getAppIconPath } from './lib/icons.js';
import { isClientAllowed, isHostAllowed, isLoopback, readCertExpiryInfo } from './lib/network.js';
import { handleHttpsProxy, matchHttpsProxy } from './lib/proxy.js';
import { createEndpoints, DEFAULT_PROXY_PORT, isPublicHostAllowed, resolveClientIp } from './lib/public-domain.js';
import { attachProxyUpgrade, handleHttpToHttpsRedirect, handleLoginPost, handleProxyAuthHandover, waitForWifi, watchInterfaceIpChange } from './lib/server-helpers.js';
import { getSystemStatus, runPowerAction, unlockWindowsWithPin } from './lib/system.js';
import { createWebAuthnManager, isValidRpId } from './lib/webauthn.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DESKDECK_DATA_DIR ? path.resolve(process.env.DESKDECK_DATA_DIR) : __dirname;
const CONFIG_PATH = process.env.DESKDECK_CONFIG_PATH || path.join(DATA_DIR, 'config.json');
const AUTH_PATH = process.env.DESKDECK_AUTH_PATH || path.join(DATA_DIR, 'auth.json');
const PASSKEYS_PATH = process.env.DESKDECK_PASSKEYS_PATH || path.join(DATA_DIR, 'passkeys.json');
const CERTS_DIR = process.env.DESKDECK_CERTS_DIR ? path.resolve(process.env.DESKDECK_CERTS_DIR) : path.join(DATA_DIR, 'certs');
const PUBLIC_DIR = path.join(__dirname, 'public');

async function main() {
  const initialConfig = loadConfig(CONFIG_PATH);
  const wifi = await waitForWifi(initialConfig.server);
  const port = Number(process.env.DESKDECK_PORT || initialConfig.server.port || 8420);
  const allowLocalhost = initialConfig.server.allowLocalhost !== false;
  const auth = createAuthManager(AUTH_PATH);
  const diagnostics = createDiagnosticsManager(DATA_DIR);
  const webauthn = createWebAuthnManager(PASSKEYS_PATH);
  webauthn.migrateLegacyPasskeys(auth.getDefaultUsername());
  const httpsPort = Number(process.env.DESKDECK_HTTPS_PORT || initialConfig.server.httpsPort || 8443);
  const dashedIp = wifi.address.replaceAll('.', '-');
  const { publicDomain } = initialConfig.server;
  const { httpsDomain, httpsHost, mainHttpsOrigin, originFor } = createEndpoints({ publicDomain, dashedIp, httpsPort });

  let httpsActive = Boolean(publicDomain);
  let httpsRedirectReady = false;
  let certExpiry = null;

  const handler = async (req, res, viaCaddy = false) => {
    try {
    const clientIp = resolveClientIp(req, viaCaddy);
    if (!isClientAllowed(clientIp, wifi, allowLocalhost)) {
      return sendJson(res, 403, { error: 'Access restricted to local Wi-Fi network.' });
    }

    const isHttps = viaCaddy || Boolean(req.socket.encrypted);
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
    const configNow = loadConfig(CONFIG_PATH);

    const hostAllowed = viaCaddy
      ? isPublicHostAllowed(url.hostname, publicDomain, configNow.httpsProxies)
      : isHostAllowed(url.hostname, {
          wifiAddress: wifi.address, httpsDomain, dashedIp, allowLocalhost, isHttps, httpsProxies: configNow.httpsProxies,
        });
    if (!hostAllowed) {
      return sendJson(res, 421, { error: 'Host header is not allowed.' });
    }

    if (isHttps) {
      const proxyEntry = matchHttpsProxy(url.hostname, configNow.httpsProxies);
      if (proxyEntry) {
        return handleHttpsProxy(req, res, proxyEntry, DATA_DIR, { auth, mainHttpsOrigin, fallbackDir: __dirname });
      }
    }

    if (!publicDomain && pathname === '/deskdeck-ca.crt' && req.method === 'GET') {
      const caPath = path.join(CERTS_DIR, 'deskdeck-ca.crt');
      if (!fs.existsSync(caPath)) {
        return sendJson(res, 404, { error: 'CA certificate not generated yet.' });
      }
      const ua = String(req.headers['user-agent'] || '');
      const disposition = /iPhone|iPad|iPod/i.test(ua)
        ? 'inline; filename="deskdeck-ca.crt"'
        : 'attachment; filename="deskdeck-ca.crt"';
      return streamFile(res, caPath, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': disposition,
        'Cache-Control': 'no-store',
      });
    }

    if (!isHttps && httpsActive && httpsRedirectReady) {
      if (handleHttpToHttpsRedirect(req, res, {
        url,
        pathname,
        clientIp,
        httpsPort,
        mainHttpsOrigin,
        certsDir: CERTS_DIR,
      })) {
        return;
      }
    }

    if (rejectIfCrossOriginPost(req, res, pathname, expectedOrigin)) {
      return;
    }

    if (isHttps && pathname === '/__deskdeck_proxy_auth' && req.method === 'GET') {
      return handleProxyAuthHandover(req, res, { url, config: configNow, auth, originFor });
    }

    if (pathname === '/login' && req.method === 'POST') {
      return handleLoginPost(req, res, { auth, clientIp, isHttps });
    }

    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      return serveStatic(PUBLIC_DIR, req, res, pathname, { extraFormActions: Object.keys(configNow.httpsProxies || {}).map(originFor) });
    }

    try {
      const config = loadConfig(CONFIG_PATH);

      if (pathname === '/api/auth/status' && req.method === 'GET') {
        const session = auth.getSession(req);
        const canUseWebAuthn = isHttps && isValidRpId(rpId);
        const access = session ? getUserAccess(config, session.username) : null;
        return sendJson(res, 200, {
          authenticated: Boolean(session),
          username: session?.username || null,
          permissions: access ? access.permissions : null,
          diagnosticsAdmin: session ? isDiagnosticsAdmin(config, session.username, access) : false,
          wifi: {
            interface: wifi.name,
            address: wifi.address,
            port: isHttps ? (publicDomain ? 443 : httpsPort) : port,
            httpPort: port,
            httpsUrl: httpsActive ? mainHttpsOrigin : null,
            httpsDomain: httpsActive ? httpsHost : null,
            publicHttps: Boolean(publicDomain),
            caCertUrl: !publicDomain && fs.existsSync(path.join(CERTS_DIR, 'deskdeck-ca.crt')) ? '/deskdeck-ca.crt' : null,
            isHttps,
            ...(session && certExpiry ? {
              certExpiresAt: certExpiry.expiresAt,
              certDaysRemaining: certExpiry.daysRemaining,
              certExpiringSoon: certExpiry.expiringSoon,
            } : {}),
          },
          webauthn: {
            available: canUseWebAuthn,
            hasPasskeys: canUseWebAuthn && (
              session
                ? webauthn.hasPasskeys(rpId, session.username)
                : webauthn.hasPasskeys(rpId)
            ),
            rpId: canUseWebAuthn ? rpId : null,
            credentialIds: session && canUseWebAuthn
              ? webauthn.getCredentialIds(rpId, session.username)
              : [],
          },
        });
      }

      if (pathname === '/api/webauthn/login/options' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: 'Biometric login requires HTTPS with a domain name.' });
        }
        return sendJson(res, 200, webauthn.createLoginOptions(rpId, clientIp));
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
          diagnosticsAdmin: isDiagnosticsAdmin(config, session.username, access),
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
        return streamFile(res, iconPath, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
      }

      if (pathname === '/api/system/status' && req.method === 'GET') {
        const system = await getSystemStatus();
        return sendJson(res, 200, system);
      }

      if (pathname.startsWith('/api/diagnostics/') && !isDiagnosticsAdmin(config, session.username, access)) {
        return sendJson(res, 403, { error: 'Diagnostics access is restricted to admin users.' });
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
              ? `Windows unlock requires HTTPS. Open ${mainHttpsOrigin} first.`
              : 'Windows unlock requires HTTPS over the LAN. Run certificate setup first.',
          });
        }
        const body = await readJsonBody(req);
        const system = await unlockWindowsWithPin(body.pin);
        return sendJson(res, 200, { ok: true, system });
      }

      if (pathname === '/api/webauthn/register/options' && req.method === 'POST') {
        if (!isHttps || !isValidRpId(rpId)) {
          return sendJson(res, 400, { error: `Open DeskDeck via ${mainHttpsOrigin} to enroll Face/Fingerprint.` });
        }
        return sendJson(res, 200, webauthn.createRegisterOptions(rpId, session.username));
      }

      if (pathname === '/api/webauthn/clear' && req.method === 'POST') {
        return sendJson(res, 200, webauthn.clearPasskeys(rpId, session.username));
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
        if (status.closeErrors?.length) {
          diagnostics.log('W', 'apps', `close ${app.id}: ${status.closeErrors.join(' | ')}`);
        }
        return sendJson(res, 200, { ok: true, action: 'close', app: status });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = Number.isInteger(err.status) ? err.status : 500;
      if (status >= 500) {
        diagnostics.log('E', 'http', `${req.method} ${pathname}: ${err.message}`);
        console.error(`[error] ${req.method} ${pathname}:`, err.message);
      }
      return sendJson(res, status, { error: err.message || 'Internal server error' });
    }
    } catch (outerErr) {
      console.error('[fatal-req]', outerErr.message);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    }
  };

  const upgradeOpts = {
    wifi,
    allowLocalhost,
    httpsDomain,
    dashedIp,
    loadConfig,
    configPath: CONFIG_PATH,
    auth,
  };

  // With a public domain only Caddy faces the LAN, so DeskDeck itself stays on this PC.
  const bindAddress = publicDomain ? '127.0.0.1' : wifi.address;
  const wifiServer = http.createServer(handler);
  wifiServer.on('error', (err) => {
    console.error('[http]', err.message);
    if (err.code === 'EADDRINUSE' || err.code === 'EACCES' || err.code === 'EADDRNOTAVAIL') {
      process.exit(1);
    }
  });
  wifiServer.listen(port, bindAddress, () => {
    console.log('');
    console.log('  DeskDeck is running (LAN only)');
    console.log(`  Interface : ${wifi.name} (${wifi.cidr})`);
    console.log(`  Phone URL : ${publicDomain ? mainHttpsOrigin : `http://${wifi.address}:${port}`}`);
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

  if (publicDomain) {
    const caddyPort = Number(process.env.DESKDECK_PROXY_PORT || initialConfig.server.proxyPort || DEFAULT_PROXY_PORT);
    const caddyServer = http.createServer((req, res) => handler(req, res, true));
    attachProxyUpgrade(caddyServer, { ...upgradeOpts, publicDomain });
    caddyServer.on('error', (err) => {
      console.error(`[caddy] Could not listen on 127.0.0.1:${caddyPort}: ${err.message}`);
      process.exit(1);
    });
    caddyServer.listen(caddyPort, '127.0.0.1');
  } else if (allowLocalhost && wifi.address !== '127.0.0.1') {
    const localServer = http.createServer(handler);
    localServer.listen(port, '127.0.0.1');
    localServer.on('error', (err) => {
      console.warn(`[local] Could not bind 127.0.0.1:${port}: ${err.message}`);
    });
  }

  const certPath = path.join(CERTS_DIR, 'server.crt');
  const keyPath = path.join(CERTS_DIR, 'server.key');
  if (!publicDomain && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    try {
      certExpiry = readCertExpiryInfo(certPath, { httpsDomain, wifiAddress: wifi.address });
      if (!certExpiry) {
        console.warn('[https] Could not inspect server certificate metadata; keeping HTTP active without redirecting to HTTPS.');
      } else if (!certExpiry.validForRedirect) {
        const reason = certExpiry.expired
          ? `certificate expired (${certExpiry.expiresAt})`
          : `certificate does not cover ${httpsDomain} or ${wifi.address}`;
        console.warn(`[https] ${reason}. Keeping HTTP active without redirecting to HTTPS until you run "npm run setup:certs".`);
      } else if (certExpiry.expiringSoon) {
        console.warn(`[https] Server certificate expires in ${certExpiry.daysRemaining} day(s) (${certExpiry.expiresAt}). Run "npm run setup:certs" to renew.`);
      }
      const tlsOptions = {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
      };
      const httpsWifiServer = https.createServer(tlsOptions, handler);
      attachProxyUpgrade(httpsWifiServer, upgradeOpts);
      httpsWifiServer.on('error', (err) => console.warn('[https]', err.message));
      httpsWifiServer.listen(httpsPort, wifi.address, () => {
        httpsActive = true;
        httpsRedirectReady = Boolean(certExpiry?.validForRedirect);
        console.log(`  HTTPS URL : https://${httpsDomain}:${httpsPort}`);
        for (const key of Object.keys(initialConfig.httpsProxies || {})) {
          console.log(`  Proxy URL : https://${key}.${dashedIp}.nip.io:${httpsPort}`);
        }
      });
      if (allowLocalhost && wifi.address !== '127.0.0.1') {
        const httpsLocal = https.createServer(tlsOptions, handler);
        attachProxyUpgrade(httpsLocal, upgradeOpts);
        httpsLocal.listen(httpsPort, '127.0.0.1');
        httpsLocal.on('error', () => {});
      }
    } catch (err) {
      console.warn(`[https] Disabled — could not load TLS certificate/key: ${err.message}`);
    }
  }

  watchInterfaceIpChange({ wifi, initialServerConfig: initialConfig.server, loadConfig, configPath: CONFIG_PATH });
}

main().catch((err) => {
  console.error('[fatal]', err.message || err);
  process.exit(1);
});
