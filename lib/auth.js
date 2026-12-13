import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const COOKIE_NAME = 'deskdeck_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (survives PC restarts)
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 60 * 1000;
const DUMMY_SALT = '00000000000000000000000000000000';
const DUMMY_HASH = '0'.repeat(128);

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

  let existing = null;
  try {
    existing = readAuthFileRaw(authPath);
  } catch {
    existing = null;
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
  const sessions = new Map();
  const loginAttempts = new Map();
  const useEnvAuth = Boolean(process.env.DESKDECK_USER && process.env.DESKDECK_PASS);
  let authData = null;
  let cachedMtimeMs = -1;
  let generatedCredentials = null;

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

  function parseCookies(req) {
    const header = req.headers.cookie || '';
    const out = {};
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key) out[key] = decodeURIComponent(val);
    }
    return out;
  }

  function signPayload(payloadObj) {
    const encoded = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto
      .createHmac('sha256', authData.sessionSecret)
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifySignedPayload(cookieValue) {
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
      if (!findUser(parsed.u)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function getSession(req) {
    const cookies = parseCookies(req);
    const payload = verifySignedPayload(cookies[COOKIE_NAME]);
    if (!payload) return null;
    if (sessions.has(payload.id)) return null; // revoked on logout
    return { tokenId: payload.id, username: payload.u, expiresAt: payload.exp };
  }

  function checkRateLimit(clientIp) {
    const rec = loginAttempts.get(clientIp);
    if (!rec) return { blocked: false };
    if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
      const retryAfterSec = Math.ceil((rec.lockedUntil - Date.now()) / 1000);
      return { blocked: true, retryAfterSec };
    }
    if (rec.lockedUntil && Date.now() >= rec.lockedUntil) {
      loginAttempts.delete(clientIp);
    }
    return { blocked: false };
  }

  function recordFailure(clientIp) {
    const rec = loginAttempts.get(clientIp) || { count: 0, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= MAX_FAILED_ATTEMPTS) {
      rec.lockedUntil = Date.now() + LOCKOUT_MS;
    }
    loginAttempts.set(clientIp, rec);
  }

  function buildSessionCookie(username, isSecure = false) {
    const tokenId = crypto.randomBytes(16).toString('base64url');
    const signed = signPayload({
      id: tokenId,
      u: username,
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
    const cookie = buildSessionCookie(matchedUser.username, isSecure);
    return { ok: true, username: matchedUser.username, cookie };
  }

  function logout(req, isSecure = false) {
    const session = getSession(req);
    if (session) sessions.set(session.tokenId, true);
    const secureFlag = isSecure ? '; Secure' : '';
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`;
  }

  function issueSessionCookie(username, isSecure = false) {
    const matchedUser = findUser(String(username || '').trim());
    if (!matchedUser) {
      throw new Error(`Unknown user "${username}".`);
    }
    return buildSessionCookie(matchedUser.username, isSecure);
  }

  return {
    getSession,
    login,
    logout,
    issueSessionCookie,
    hasUser,
    getUsernames,
    getDefaultUsername,
    generatedCredentials,
  };
}
