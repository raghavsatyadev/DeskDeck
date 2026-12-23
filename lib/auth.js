import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const COOKIE_NAME = 'deskdeck_sid';
const PROXY_COOKIE_NAME = 'deskdeck_proxy_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (survives PC restarts)
const PROXY_HANDOVER_TTL_MS = 60 * 1000; // 1 minute one-use handover token
const MAX_FAILED_ATTEMPTS = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 60 * 1000;
const DUMMY_SALT = '00000000000000000000000000000000';
const DUMMY_HASH = '0'.repeat(128);

function userAuthTag(user) {
  return crypto
    .createHash('sha256')
    .update(`${user.salt}:${user.passwordHash}`)
    .digest('base64url')
    .slice(0, 16);
}

export function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, passwordHash: derived };
}

export function verifyPassword(password, salt, expectedHashHex) {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeAuthData(parsed, resolvedPath) {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid auth.json at ${resolvedPath}. Run: npm run set-auth -- <user> <pass>`);
  }

  let users = [];
  if (Array.isArray(parsed.users)) {
    const seen = new Set();
    for (const entry of parsed.users) {
      const username = String(entry?.username || '').trim();
      if (!username || !entry?.salt || !entry?.passwordHash) {
        throw new Error(`Invalid user entry in auth.json at ${resolvedPath}.`);
      }
      if (seen.has(username)) continue;
      seen.add(username);
      users.push({
        username,
        salt: String(entry.salt),
        passwordHash: String(entry.passwordHash),
      });
    }
  } else if (parsed.username && parsed.salt && parsed.passwordHash) {
    // Legacy single-user auth.json format
    users = [{
      username: String(parsed.username).trim(),
      salt: String(parsed.salt),
      passwordHash: String(parsed.passwordHash),
    }];
  }

  if (users.length === 0) {
    throw new Error(`Invalid auth.json at ${resolvedPath}. Run: npm run set-auth -- <user> <pass>`);
  }

  return {
    sessionSecret: parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
    users,
  };
}

function readAuthFileRaw(authPath) {
  const resolvedPath = path.resolve(authPath);
  if (!fs.existsSync(resolvedPath)) return null;
  const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
  return normalizeAuthData(parsed, resolvedPath);
}

function writeAuthFileAtomic(authPath, data) {
  const resolvedPath = path.resolve(authPath);
  const tmpPath = `${resolvedPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, resolvedPath);
}

export function saveAuthFile(authPath, username, password) {
  const cleanUser = String(username || '').trim();
  if (!cleanUser) throw new Error('Username is required.');
  const { salt, passwordHash } = hashPassword(password);

  const resolvedPath = path.resolve(authPath);
  let existing = null;
  if (fs.existsSync(resolvedPath)) {
    try {
      existing = readAuthFileRaw(resolvedPath);
    } catch (err) {
      throw new Error(`Refusing to overwrite corrupt auth.json at ${resolvedPath}: ${err.message}`);
    }
  }

  const sessionSecret = existing?.sessionSecret || crypto.randomBytes(32).toString('hex');
  const users = existing ? existing.users.map((u) => ({ ...u })) : [];
  const idx = users.findIndex((u) => u.username === cleanUser);
  let action = 'added';
  if (idx >= 0) {
    users[idx] = { username: cleanUser, salt, passwordHash };
    action = 'updated';
  } else {
    users.push({ username: cleanUser, salt, passwordHash });
  }

  const data = { sessionSecret, users };
  writeAuthFileAtomic(authPath, data);
  return { ...data, action };
}

export function removeAuthUser(authPath, username) {
  const cleanUser = String(username || '').trim();
  const existing = readAuthFileRaw(authPath);
  if (!existing) throw new Error('auth.json does not exist.');
  const nextUsers = existing.users.filter((u) => u.username !== cleanUser);
  if (nextUsers.length === existing.users.length) {
    throw new Error(`User "${cleanUser}" not found in auth.json.`);
  }
  if (nextUsers.length === 0) {
    throw new Error('Cannot remove the last remaining user.');
  }
  const data = { sessionSecret: existing.sessionSecret, users: nextUsers };
  writeAuthFileAtomic(authPath, data);
  return data;
}

export function listAuthUsers(authPath) {
  const existing = readAuthFileRaw(authPath);
  return existing ? existing.users.map((u) => u.username) : [];
}

export function createAuthManager(authPath) {
  const resolvedPath = path.resolve(authPath);
  const revokedPath = path.join(path.dirname(resolvedPath), 'revoked-sessions.json');
  const revokedSessions = new Map(); // tokenId -> expMs
  const proxyHandovers = new Map(); // nonce -> { username, label, exp }
  const loginAttempts = new Map();
  const useEnvAuth = Boolean(process.env.DESKDECK_USER && process.env.DESKDECK_PASS);
  let authData = null;
  let cachedMtimeMs = -1;
  let generatedCredentials = null;

  function loadRevokedSessions() {
    if (useEnvAuth || !fs.existsSync(revokedPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(revokedPath, 'utf8').replace(/^\uFEFF/, ''));
      const now = Date.now();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [id, exp] of Object.entries(parsed)) {
          if (typeof exp === 'number' && exp > now) revokedSessions.set(id, exp);
        }
      }
    } catch (err) {
      console.warn(`[auth] Ignoring unreadable revoked-sessions.json: ${err.message}`);
    }
  }

  function pruneAndPersistRevoked() {
    const now = Date.now();
    for (const [id, exp] of revokedSessions) {
      if (exp <= now) revokedSessions.delete(id);
    }
    if (useEnvAuth) return;
    try {
      const obj = Object.fromEntries(revokedSessions);
      const tmpPath = `${revokedPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(obj) + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, revokedPath);
    } catch (err) {
      console.warn(`[auth] Could not persist revoked sessions: ${err.message}`);
    }
  }

  loadRevokedSessions();

  function loadOrBootstrap() {
    if (useEnvAuth) {
      const { salt, passwordHash } = hashPassword(process.env.DESKDECK_PASS);
      authData = {
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        users: [{
          username: process.env.DESKDECK_USER.trim(),
          salt,
          passwordHash,
        }],
      };
      return;
    }

    if (fs.existsSync(resolvedPath)) {
      const stat = fs.statSync(resolvedPath);
      const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
      authData = normalizeAuthData(parsed, resolvedPath);
      cachedMtimeMs = stat.mtimeMs;
      return;
    }

    const defaultUser = 'admin';
    const generatedPass = crypto.randomBytes(6).toString('base64url');
    const saved = saveAuthFile(resolvedPath, defaultUser, generatedPass);
    authData = { sessionSecret: saved.sessionSecret, users: saved.users };
    cachedMtimeMs = fs.statSync(resolvedPath).mtimeMs;
    generatedCredentials = { username: defaultUser, password: generatedPass };
  }

  function reloadIfChanged() {
    if (useEnvAuth) return;
    try {
      const stat = fs.statSync(resolvedPath);
      if (stat.mtimeMs === cachedMtimeMs) return;
      const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
      authData = normalizeAuthData(parsed, resolvedPath);
      cachedMtimeMs = stat.mtimeMs;
    } catch (err) {
      if (authData) {
        console.warn(`[auth] Ignoring invalid auth.json edit (keeping previous): ${err.message}`);
      }
    }
  }

  loadOrBootstrap();

  function findUser(username) {
    reloadIfChanged();
    let matched = null;
    for (const user of authData.users) {
      if (timingSafeStringEqual(username, user.username)) {
        matched = user;
      }
    }
    return matched;
  }

  function hasUser(username) {
    return Boolean(findUser(String(username || '').trim()));
  }

  function getUsernames() {
    reloadIfChanged();
    return authData.users.map((u) => u.username);
  }

  function getDefaultUsername() {
    reloadIfChanged();
    return authData.users[0]?.username || null;
  }

  function parseCookieByName(req, targetName) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      if (key !== targetName) continue;
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return null;
      }
    }
    return null;
  }

  function signPayload(payloadObj) {
    const encoded = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto
      .createHmac('sha256', authData.sessionSecret)
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifySignedPayload(cookieValue, expectedScope = 'main') {
    reloadIfChanged();
    if (!cookieValue || !cookieValue.includes('.')) return null;
    const [encoded, sig] = cookieValue.split('.');
    if (!encoded || !sig) return null;
    const expected = crypto
      .createHmac('sha256', authData.sessionSecret)
      .update(encoded)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!parsed.u || !parsed.exp || Date.now() > parsed.exp) return null;
      const scope = parsed.sc || 'main';
      if (scope !== expectedScope) return null;
      const user = findUser(parsed.u);
      if (!user) return null;
      if (!parsed.pv || !timingSafeStringEqual(parsed.pv, userAuthTag(user))) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function isTokenRevoked(tokenId) {
    if (!tokenId) return false;
    const revokedExp = revokedSessions.get(tokenId);
    return Boolean(revokedExp && revokedExp > Date.now());
  }

  function getSession(req) {
    const raw = parseCookieByName(req, COOKIE_NAME);
    const payload = verifySignedPayload(raw, 'main');
    if (!payload) return null;
    if (isTokenRevoked(payload.id)) return null;
    return { tokenId: payload.id, username: payload.u, expiresAt: payload.exp };
  }

  function getProxySession(req, label) {
    const raw = parseCookieByName(req, PROXY_COOKIE_NAME);
    const payload = verifySignedPayload(raw, `proxy:${label}`);
    if (!payload) return null;
    if (isTokenRevoked(payload.id) || isTokenRevoked(payload.pid)) return null;
    return { tokenId: payload.id, username: payload.u, expiresAt: payload.exp };
  }

  function createProxyHandoverToken(username, label, parentTokenId = null) {
    const now = Date.now();
    for (const [k, v] of proxyHandovers) {
      if (now > v.exp) proxyHandovers.delete(k);
    }
    if (proxyHandovers.size >= 128) {
      const oldest = proxyHandovers.keys().next().value;
      if (oldest) proxyHandovers.delete(oldest);
    }
    const nonce = crypto.randomBytes(24).toString('base64url');
    proxyHandovers.set(nonce, { username, label, parentTokenId, exp: now + PROXY_HANDOVER_TTL_MS });
    return nonce;
  }

  function consumeProxyHandoverToken(token, label) {
    const entry = proxyHandovers.get(token);
    proxyHandovers.delete(token);
    if (!entry || Date.now() > entry.exp || entry.label !== label) return null;
    if (isTokenRevoked(entry.parentTokenId)) return null;
    const user = findUser(entry.username);
    if (!user) return null;
    const tokenId = crypto.randomBytes(16).toString('base64url');
    const signed = signPayload({
      id: tokenId,
      pid: entry.parentTokenId || null,
      u: user.username,
      pv: userAuthTag(user),
      sc: `proxy:${label}`,
      exp: Date.now() + SESSION_TTL_MS,
    });
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    return `${PROXY_COOKIE_NAME}=${encodeURIComponent(signed)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}; Secure`;
  }

  function pruneLoginAttempts(now) {
    if (loginAttempts.size <= 256) return;
    for (const [ip, rec] of loginAttempts) {
      const expiredLock = rec.lockedUntil && now >= rec.lockedUntil;
      const expiredWindow = !rec.lockedUntil && now - rec.firstFailureAt > FAILURE_WINDOW_MS;
      if (expiredLock || expiredWindow) loginAttempts.delete(ip);
    }
  }

  function checkRateLimit(clientIp) {
    const now = Date.now();
    const rec = loginAttempts.get(clientIp);
    if (!rec) return { blocked: false };
    if (rec.lockedUntil && now < rec.lockedUntil) {
      const retryAfterSec = Math.ceil((rec.lockedUntil - now) / 1000);
      return { blocked: true, retryAfterSec };
    }
    if (rec.lockedUntil && now >= rec.lockedUntil) {
      loginAttempts.delete(clientIp);
    } else if (now - rec.firstFailureAt > FAILURE_WINDOW_MS) {
      loginAttempts.delete(clientIp);
    }
    return { blocked: false };
  }

  function recordFailure(clientIp) {
    const now = Date.now();
    pruneLoginAttempts(now);
    const existing = loginAttempts.get(clientIp);
    const rec = existing && now - existing.firstFailureAt <= FAILURE_WINDOW_MS
      ? existing
      : { count: 0, firstFailureAt: now, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= MAX_FAILED_ATTEMPTS) {
      rec.lockedUntil = now + LOCKOUT_MS;
    }
    loginAttempts.set(clientIp, rec);
  }

  function buildSessionCookie(user, isSecure = false) {
    const tokenId = crypto.randomBytes(16).toString('base64url');
    const signed = signPayload({
      id: tokenId,
      u: user.username,
      pv: userAuthTag(user),
      sc: 'main',
      exp: Date.now() + SESSION_TTL_MS,
    });
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const secureFlag = isSecure ? '; Secure' : '';
    return `${COOKIE_NAME}=${encodeURIComponent(signed)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureFlag}`;
  }

  function login(clientIp, username, password, isSecure = false) {
    const rate = checkRateLimit(clientIp);
    if (rate.blocked) {
      return { ok: false, status: 429, error: `Too many attempts. Try again in ${rate.retryAfterSec}s.` };
    }

    const userInput = String(username || '').trim();
    const passInput = String(password || '');
    const matchedUser = findUser(userInput);
    const passMatches = matchedUser
      ? verifyPassword(passInput, matchedUser.salt, matchedUser.passwordHash)
      : verifyPassword(passInput, DUMMY_SALT, DUMMY_HASH) && false;

    if (!matchedUser || !passMatches) {
      recordFailure(clientIp);
      return { ok: false, status: 401, error: 'Invalid ID or password.' };
    }

    loginAttempts.delete(clientIp);
    const cookie = buildSessionCookie(matchedUser, isSecure);
    return { ok: true, username: matchedUser.username, cookie };
  }

  function logout(req, isSecure = false) {
    const session = getSession(req);
    if (session) {
      revokedSessions.set(session.tokenId, session.expiresAt);
      pruneAndPersistRevoked();
    }
    const secureFlag = isSecure ? '; Secure' : '';
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`;
  }

  function issueSessionCookie(username, isSecure = false) {
    const matchedUser = findUser(String(username || '').trim());
    if (!matchedUser) {
      throw new Error(`Unknown user "${username}".`);
    }
    return buildSessionCookie(matchedUser, isSecure);
  }

  return {
    getSession,
    getProxySession,
    createProxyHandoverToken,
    consumeProxyHandoverToken,
    login,
    logout,
    issueSessionCookie,
    hasUser,
    getUsernames,
    getDefaultUsername,
    generatedCredentials,
  };
}
