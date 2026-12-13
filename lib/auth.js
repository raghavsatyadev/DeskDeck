import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const COOKIE_NAME = 'deskdeck_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (survives PC restarts)
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 60 * 1000;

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

export function saveAuthFile(authPath, username, password) {
  const { salt, passwordHash } = hashPassword(password);
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const data = { username, salt, passwordHash, sessionSecret };
  fs.writeFileSync(authPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  return data;
}

export function createAuthManager(authPath) {
  const resolvedPath = path.resolve(authPath);
  const sessions = new Map();
  const loginAttempts = new Map();
  let authData = null;
  let generatedCredentials = null;

  function loadOrBootstrap() {
    if (process.env.DESKDECK_USER && process.env.DESKDECK_PASS) {
      const { salt, passwordHash } = hashPassword(process.env.DESKDECK_PASS);
      authData = {
        username: process.env.DESKDECK_USER.trim(),
        salt,
        passwordHash,
        sessionSecret: crypto.randomBytes(32).toString('hex'),
      };
      return;
    }

    if (fs.existsSync(resolvedPath)) {
      const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed.username || !parsed.salt || !parsed.passwordHash) {
        throw new Error(`Invalid auth.json at ${resolvedPath}. Run: npm run set-auth -- <user> <pass>`);
      }
      authData = {
        ...parsed,
        sessionSecret: parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
      };
      return;
    }

    const defaultUser = 'admin';
    const generatedPass = crypto.randomBytes(6).toString('base64url');
    authData = saveAuthFile(resolvedPath, defaultUser, generatedPass);
    generatedCredentials = { username: defaultUser, password: generatedPass };
  }

  loadOrBootstrap();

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
      if (parsed.u !== authData.username) return null;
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

  function login(clientIp, username, password, isSecure = false) {
    const rate = checkRateLimit(clientIp);
    if (rate.blocked) {
      return { ok: false, status: 429, error: `Too many attempts. Try again in ${rate.retryAfterSec}s.` };
    }

    const userInput = String(username || '').trim();
    const passInput = String(password || '');
    const userBuf = Buffer.from(userInput);
    const expectedUserBuf = Buffer.from(authData.username);
    const userMatches =
      userBuf.length === expectedUserBuf.length &&
      crypto.timingSafeEqual(userBuf, expectedUserBuf);
    const passMatches = verifyPassword(passInput, authData.salt, authData.passwordHash);

    if (!userMatches || !passMatches) {
      recordFailure(clientIp);
      return { ok: false, status: 401, error: 'Invalid ID or password.' };
    }

    loginAttempts.delete(clientIp);
    const tokenId = crypto.randomBytes(16).toString('base64url');
    const signed = signPayload({
      id: tokenId,
      u: authData.username,
      exp: Date.now() + SESSION_TTL_MS,
    });
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const secureFlag = isSecure ? '; Secure' : '';
    const cookie = `${COOKIE_NAME}=${encodeURIComponent(signed)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureFlag}`;
    return { ok: true, username: authData.username, cookie };
  }

  function logout(req, isSecure = false) {
    const session = getSession(req);
    if (session) sessions.set(session.tokenId, true);
    const secureFlag = isSecure ? '; Secure' : '';
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`;
  }

  function issueSessionCookie(isSecure = false) {
    const tokenId = crypto.randomBytes(16).toString('base64url');
    const signed = signPayload({
      id: tokenId,
      u: authData.username,
      exp: Date.now() + SESSION_TTL_MS,
    });
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const secureFlag = isSecure ? '; Secure' : '';
    return `${COOKIE_NAME}=${encodeURIComponent(signed)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureFlag}`;
  }

  return {
    getSession,
    login,
    logout,
    issueSessionCookie,
    generatedCredentials,
    username: authData.username,
  };
}
