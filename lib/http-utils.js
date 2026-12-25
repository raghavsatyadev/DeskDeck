import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";

function isSafeOrigin(val) {
  return typeof val === 'string' && /^https?:\/\/[a-z0-9.\-:[\]]+$/i.test(val);
}

export function buildAppCsp(extraFormActions = []) {
  const safeExtras = extraFormActions.filter(isSafeOrigin);
  const formAction = ["'self'", ...safeExtras].join(' ');
  return [
    "default-src 'self'",
    "script-src 'self'",
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
  ].join('; ');
}

const MAX_BODY_BYTES = 16 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': JSON_CSP,
    ...extraHeaders,
  });
  res.end(body);
}

export function streamFile(res, filePath, headers, { headOnly = false } = {}) {
  if (headOnly) {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  const rs = fs.createReadStream(filePath);
  let headersWritten = false;
  rs.once('open', () => {
    headersWritten = true;
    res.writeHead(200, headers);
    rs.pipe(res);
  });
  rs.on('error', (err) => {
    console.error(`[stream] ${filePath}:`, err.message);
    if (!headersWritten && !res.headersSent) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.code === 'ENOENT' ? 'Not Found' : 'File read error');
    } else if (!res.writableEnded) {
      res.destroy(err);
    }
  });
  res.on('close', () => {
    if (!res.writableEnded) rs.destroy();
  });
}

export function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        req.resume();
        reject(httpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!tooLarge) reject(err);
    });
  });
}

export async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw httpError(400, 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'JSON body must be an object');
  }
  return parsed;
}

export function serveStatic(publicDir, req, res, pathname, { extraFormActions = [] } = {}) {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fullPath = path.resolve(publicDir, relPath);
  if (!fullPath.startsWith(publicDir + path.sep) && fullPath !== publicDir) {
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
    const isFont = ext === '.woff2' || ext === '.woff';
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': isFont ? 'public, max-age=31536000, immutable' : 'no-store, no-cache, must-revalidate, max-age=0',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': buildAppCsp(extraFormActions),
    };
    if (!isFont) {
      headers.Pragma = 'no-cache';
      headers.Expires = '0';
    }
    streamFile(res, fullPath, headers, { headOnly: req.method === 'HEAD' });
  });
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function serveHttpSetupPage(res, { httpsUrl, hasCaCert, autoRedirect = false, headOnly = false }) {
  const safeHttps = escapeHtml(httpsUrl);
  const caBlock = hasCaCert
    ? `<a class="btn primary" href="/deskdeck-ca.crt">1. Download deskdeck-ca.crt</a>
       <ol class="steps">
         <li>Tap <strong>Download deskdeck-ca.crt</strong> above (tap <strong>Keep</strong> if Chrome warns).</li>
         <li>Open <strong>Settings &rarr; Security &amp; privacy &rarr; More security &amp; privacy &rarr; Encryption &amp; credentials &rarr; Install a certificate &rarr; CA certificate</strong> and pick <code>deskdeck-ca.crt</code>.</li>
         <li>Return here and tap <strong>Open secure DeskDeck</strong> below.</li>
       </ol>`
    : `<p class="note">CA certificate has not been generated yet. Run <code>npm run setup:certs</code> on your PC.</p>`;
  const autoRedirectCode = autoRedirect
    ? `\n(function(){\n  var target = ${JSON.stringify(httpsUrl).replace(/</g, '\\u003c')};\n  try {\n    var probeUrl = new URL('/icon-192.png', target);\n    probeUrl.searchParams.set('probe', String(Date.now()));\n    var img = new Image();\n    img.onload = function(){ window.location.replace(target); };\n    img.src = probeUrl.href;\n  } catch (e) {}\n})();\n`
    : '';
  const autoRedirectScript = autoRedirect ? `<script>${autoRedirectCode}</script>` : '';
  let probeOrigin = '';
  try { probeOrigin = new URL(httpsUrl).origin; } catch {}
  const scriptSrc = autoRedirect
    ? `'sha256-${crypto.createHash('sha256').update(autoRedirectCode, 'utf8').digest('base64')}'`
    : "'none'";
  const imgSrc = isSafeOrigin(probeOrigin) ? `'self' ${probeOrigin}` : "'self'";
  const setupCsp = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'unsafe-inline'",
    `img-src ${imgSrc}`,
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>DeskDeck HTTPS Setup</title>
<style>
  :root{-webkit-tap-highlight-color:transparent;color-scheme:dark light;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  body{margin:0;padding:24px 16px;background:#101414;color:#eef3f2;display:grid;place-items:center;min-height:100dvh;box-sizing:border-box}
  main{max-width:440px;width:100%;background:#182020;border:1px solid #2b3838;border-radius:20px;padding:24px;box-sizing:border-box}
  h1{margin:0 0 8px;font-size:1.35rem}
  p,li{color:#b7c6c4;line-height:1.5;font-size:.95rem}
  .btn{display:block;text-align:center;text-decoration:none;font-weight:600;padding:14px 18px;border-radius:999px;margin:14px 0;min-height:48px;box-sizing:border-box}
  .btn.primary{background:#52d1b2;color:#08211b}
  .btn.secondary{background:#263333;color:#eef3f2;border:1px solid #394b4b}
  .steps{padding-left:20px;margin:12px 0 18px}
  code{background:#101717;padding:2px 6px;border-radius:6px;font-size:.88em}
  .addr{word-break:break-all;background:#101717;padding:10px 12px;border-radius:10px;font-family:monospace;font-size:.88rem;user-select:all}
</style>
</head>
<body>
<main>
  <h1>Set up DeskDeck HTTPS</h1>
  <p>DeskDeck redirects plain HTTP to HTTPS on your Wi-Fi so logins, passkeys, and PC unlock stay encrypted.</p>
  ${caBlock}
  <a class="btn secondary" href="${safeHttps}">2. Open secure DeskDeck</a>
  <p class="addr">${safeHttps}</p>
</main>
${autoRedirectScript}
</body>
</html>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': setupCsp,
  });
  res.end(headOnly ? undefined : html);
}

function normOrigin(val) {
  if (!val || val === 'null') return null;
  try { return new URL(val).origin; } catch { return '__invalid__'; }
}

/**
 * Returns true if the request was rejected (response already sent), false if allowed.
 */
export function rejectIfCrossOriginPost(req, res, pathname, expectedOrigin) {
  if (req.method !== 'POST') return false;

  const rejectPost = (code, message) => {
    if (pathname === '/login') {
      res.writeHead(303, { Location: `/?error=${encodeURIComponent(message)}`, 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    sendJson(res, code, { error: message });
    return true;
  };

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
      sendJson(res, 415, { error: 'Content-Type must be application/json.' });
      return true;
    }
  }
  return false;
}
