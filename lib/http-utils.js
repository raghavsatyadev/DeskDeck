import fs from 'node:fs';
import path from 'node:path';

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

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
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

export function readRawBody(req) {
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

export async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

export function serveStatic(publicDir, req, res, pathname) {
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
