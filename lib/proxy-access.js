import fs from 'node:fs';

const COOKIE_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;
const DESKDECK_COOKIES = ['deskdeck_proxy_sid', 'deskdeck_sid'];
const warned = new Set();

// null = every signed-in user; a present but invalid list allows nobody.
export function parseProxyUsers(entry) {
  if (entry.users === undefined) return null;
  if (!Array.isArray(entry.users)) return [];
  return entry.users.filter((u) => typeof u === 'string' && u.trim()).map((u) => u.trim());
}

export function parseUpstreamCookie(entry, label, users) {
  const raw = entry.upstreamCookie;
  if (raw === undefined) return null;
  const valid = raw && typeof raw === 'object'
    && COOKIE_NAME.test(String(raw.name || ''))
    && !DESKDECK_COOKIES.includes(raw.name)
    && typeof raw.file === 'string' && raw.file
    && typeof raw.key === 'string' && raw.key;
  if (!valid || entry.public || !users?.length) {
    warnOnce(label, 'upstreamCookie ignored: it needs name, file, key and a "users" list, and cannot be public.');
    return null;
  }
  return { name: raw.name, file: raw.file, key: raw.key };
}

export function isProxyUserAllowed(entry, username) {
  return !entry.users || entry.users.includes(username);
}

// Read on every use so a changed token works at once. Never log the value.
export function readUpstreamCookie(entry) {
  const source = entry.upstreamCookie;
  if (!source) return null;
  try {
    let value = JSON.parse(fs.readFileSync(source.file, 'utf8').replace(/^\uFEFF/, ''));
    for (const part of source.key.split('.')) {
      value = value && typeof value === 'object' && Object.hasOwn(value, part) ? value[part] : undefined;
    }
    if (typeof value === 'string' && COOKIE_VALUE.test(value)) {
      warned.delete(entry.key);
      return { name: source.name, value };
    }
  } catch {}
  warnOnce(entry.key, 'could not read the upstream sign-in value; the app will ask for it itself.');
  return null;
}

export function buildUpstreamCookie(cookieHeader, injected) {
  const drop = injected ? [...DESKDECK_COOKIES, injected.name] : DESKDECK_COOKIES;
  const kept = String(cookieHeader || '')
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !drop.includes(p.split('=')[0].trim()));
  if (injected) kept.push(`${injected.name}=${injected.value}`);
  return kept.length ? kept.join('; ') : undefined;
}

export function filterSetCookie(setCookies, injected) {
  if (!injected) return setCookies;
  return setCookies.filter((c) => String(c).split('=')[0].trim() !== injected.name);
}

export function sendProxyForbidden(res, homeUrl) {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>No access</title></head><body style="font:18px/1.5 system-ui,sans-serif;max-width:28rem;margin:20vh auto;padding:0 24px"><h1 style="font-size:1.5rem">No access to this app</h1><p>Your DeskDeck account cannot open this app. Sign in with another account to use it.</p><p><a href="${homeUrl}" style="display:inline-block;padding:12px 0">Open DeskDeck</a></p></body></html>`;
  res.writeHead(403, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

function warnOnce(label, message) {
  if (warned.has(label)) return;
  warned.add(label);
  console.warn(`[proxy] ${label}: ${message}`);
}
