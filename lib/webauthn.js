import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { httpError } from './http-utils.js';

const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MAX_CHALLENGES = 128;
const LOGIN_OPT_WINDOW_MS = 60 * 1000;
const LOGIN_OPT_MAX_PER_IP = 20;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function fromB64Url(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

export function isValidRpId(host) {
  if (!host) return false;
  // WebAuthn forbids raw IPv4/IPv6 literals as RP IDs
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
  return true;
}

function readPasskeysStrict(resolvedPath) {
  if (!fs.existsSync(resolvedPath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw httpError(500, `passkeys.json is corrupt (${err.message}); refusing to overwrite.`);
  }
  if (!Array.isArray(parsed)) {
    throw httpError(500, 'passkeys.json must be a JSON array; refusing to overwrite.');
  }
  return parsed;
}

function writePasskeysAtomic(resolvedPath, items) {
  const tmpPath = `${resolvedPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(items, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, resolvedPath);
}

export function removeUserPasskeys(storePath, username) {
  const resolvedPath = path.resolve(storePath);
  if (!fs.existsSync(resolvedPath)) return 0;
  const cleanUser = String(username || '').trim();
  if (!cleanUser) return 0;
  const items = readPasskeysStrict(resolvedPath);
  const next = items.filter((c) => c.username !== cleanUser);
  const removed = items.length - next.length;
  if (removed > 0) writePasskeysAtomic(resolvedPath, next);
  return removed;
}

export function createWebAuthnManager(storePath) {
  const resolvedPath = path.resolve(storePath);
  const challenges = new Map();
  const loginOptionHits = new Map();

  function loadStoreReadOnly() {
    try {
      return readPasskeysStrict(resolvedPath);
    } catch (err) {
      console.warn(`[webauthn] ${err.message}`);
      return [];
    }
  }

  function loadStoreStrict() {
    return readPasskeysStrict(resolvedPath);
  }

  function saveStore(items) {
    writePasskeysAtomic(resolvedPath, items);
  }

  function migrateLegacyPasskeys(defaultUsername) {
    if (!defaultUsername || !fs.existsSync(resolvedPath)) return;
    try {
      const items = loadStoreStrict();
      let changed = false;
      for (const item of items) {
        if (!item.username) {
          item.username = defaultUsername;
          changed = true;
        }
      }
      if (changed) saveStore(items);
    } catch (err) {
      console.warn(`[webauthn] Skipping legacy passkey migration: ${err.message}`);
    }
  }

  function checkLoginOptionsRateLimit(clientIp) {
    if (!clientIp) return;
    const now = Date.now();
    if (loginOptionHits.size > 256) {
      for (const [ip, rec] of loginOptionHits) {
        if (now - rec.windowStart > LOGIN_OPT_WINDOW_MS) loginOptionHits.delete(ip);
      }
    }
    const rec = loginOptionHits.get(clientIp);
    if (!rec || now - rec.windowStart > LOGIN_OPT_WINDOW_MS) {
      loginOptionHits.set(clientIp, { count: 1, windowStart: now });
      return;
    }
    rec.count += 1;
    if (rec.count > LOGIN_OPT_MAX_PER_IP) {
      throw httpError(429, 'Too many passkey login requests. Try again in a minute.');
    }
  }

  function issueChallenge(kind, rpId) {
    const now = Date.now();
    for (const [k, v] of challenges) {
      if (now > v.expiresAt) challenges.delete(k);
    }
    while (challenges.size >= MAX_CHALLENGES) {
      const oldestKey = challenges.keys().next().value;
      if (!oldestKey) break;
      challenges.delete(oldestKey);
    }
    const challenge = crypto.randomBytes(32).toString('base64url');
    challenges.set(challenge, { kind, rpId, expiresAt: now + CHALLENGE_TTL_MS });
    return challenge;
  }

  function consumeChallenge(challenge, expectedKind, expectedRpId) {
    const entry = challenges.get(challenge);
    challenges.delete(challenge);
    if (!entry) throw httpError(400, 'Passkey challenge expired. Try again.');
    if (Date.now() > entry.expiresAt) throw httpError(400, 'Passkey challenge expired. Try again.');
    if (entry.kind !== expectedKind || entry.rpId !== expectedRpId) {
      throw httpError(400, 'Passkey challenge mismatch.');
    }
  }

  function verifyClientData(clientDataB64, expectedType, expectedOrigin, expectedKind, expectedRpId) {
    const clientDataBuf = fromB64Url(clientDataB64);
    let clientData;
    try {
      clientData = JSON.parse(clientDataBuf.toString('utf8'));
    } catch {
      throw httpError(400, 'Invalid clientDataJSON');
    }
    if (clientData.type !== expectedType) throw httpError(400, 'Unexpected WebAuthn ceremony type');
    if (clientData.crossOrigin === true) throw httpError(403, 'Cross-origin passkey ceremony rejected');
    if (clientData.origin !== expectedOrigin) {
      throw httpError(403, `Origin mismatch (${clientData.origin})`);
    }
    consumeChallenge(clientData.challenge, expectedKind, expectedRpId);
    return clientDataBuf;
  }

  function verifyAuthDataFlags(authDataBuf, expectedRpId) {
    if (authDataBuf.length < 37) throw httpError(400, 'Invalid authenticatorData');
    const rpIdHash = authDataBuf.subarray(0, 32);
    const expectedHash = sha256(Buffer.from(expectedRpId, 'utf8'));
    if (!crypto.timingSafeEqual(rpIdHash, expectedHash)) {
      throw httpError(400, 'RP ID hash mismatch');
    }
    const flags = authDataBuf[32];
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    if (!userPresent || !userVerified) {
      throw httpError(401, 'Biometric verification required');
    }
    const signCount = authDataBuf.readUInt32BE(33);
    return { signCount };
  }

  function getCredentialIds(rpId, username = null) {
    if (!isValidRpId(rpId)) return [];
    return loadStoreReadOnly()
      .filter((c) => {
        if (c.rpId !== rpId) return false;
        if (!username) return true;
        return c.username === username;
      })
      .map((c) => c.id);
  }

  function hasPasskeys(rpId, username = null) {
    return getCredentialIds(rpId, username).length > 0;
  }

  function createRegisterOptions(rpId, username) {
    if (!isValidRpId(rpId)) {
      throw httpError(400, 'Passkeys require a domain name over HTTPS (not a raw IP).');
    }
    const existing = loadStoreStrict().filter(
      (c) => c.rpId === rpId && c.username === username
    );
    const challenge = issueChallenge('register', rpId);
    return {
      challenge,
      rp: { name: 'DeskDeck', id: rpId },
      user: {
        id: Buffer.from(username, 'utf8').toString('base64url'),
        name: username,
        displayName: username,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
      excludeCredentials: existing.map((c) => ({ type: 'public-key', id: c.id, ...(c.transports ? { transports: c.transports } : {}) })),
      timeout: 60000,
      attestation: 'none',
    };
  }

  function verifyRegister({ rpId, origin, body, username }) {
    const id = String(body.id || '');
    const spkiB64 = String(body.publicKeySpki || '');
    const authDataB64 = String(body.authenticatorData || '');
    const clientDataB64 = String(body.clientDataJSON || '');
    const alg = Number(body.alg || -7);
    const allowedTransports = new Set(['internal', 'hybrid', 'usb', 'nfc', 'ble']);
    const transports = Array.isArray(body.transports) ? body.transports.filter((t) => allowedTransports.has(t)) : [];
    const cleanUser = String(username || '').trim();

    if (alg !== -7 && alg !== -257) throw httpError(400, 'Unsupported passkey algorithm');
    if (!id || !spkiB64 || !authDataB64 || !clientDataB64 || !cleanUser) {
      throw httpError(400, 'Incomplete passkey registration payload');
    }

    verifyClientData(clientDataB64, 'webauthn.create', origin, 'register', rpId);
    const { signCount } = verifyAuthDataFlags(fromB64Url(authDataB64), rpId);

    // Validate SPKI public key is parseable by Node crypto
    try {
      crypto.createPublicKey({ key: fromB64Url(spkiB64), format: 'der', type: 'spki' });
    } catch {
      throw httpError(400, 'Invalid passkey public key');
    }

    const items = loadStoreStrict();
    const existing = items.find((c) => c.id === id);
    if (existing && (existing.username !== cleanUser || existing.rpId !== rpId)) {
      throw httpError(409, 'This passkey is already registered to another account.');
    }

    const next = items.filter((c) => c.id !== id);
    next.push({
      id,
      rpId,
      username: cleanUser,
      alg,
      publicKeySpki: spkiB64,
      signCount,
      ...(transports.length ? { transports } : {}),
      createdAt: new Date().toISOString(),
    });
    saveStore(next);
    return { ok: true, count: next.filter((c) => c.rpId === rpId && c.username === cleanUser).length };
  }

  function createLoginOptions(rpId, clientIp = null) {
    checkLoginOptionsRateLimit(clientIp);
    const creds = loadStoreReadOnly().filter((c) => c.rpId === rpId);
    if (creds.length === 0) {
      throw httpError(404, 'No biometric passkey enrolled yet.');
    }
    const challenge = issueChallenge('login', rpId);
    return {
      challenge,
      rpId,
      allowCredentials: creds.map((c) => ({ type: 'public-key', id: c.id, ...(c.transports ? { transports: c.transports } : {}) })),
      userVerification: 'required',
      timeout: 60000,
    };
  }

  function verifyLogin({ rpId, origin, body }) {
    const id = String(body.id || '');
    const authDataB64 = String(body.authenticatorData || '');
    const clientDataB64 = String(body.clientDataJSON || '');
    const sigB64 = String(body.signature || '');

    if (!id || !authDataB64 || !clientDataB64 || !sigB64) {
      throw httpError(400, 'Incomplete biometric assertion');
    }

    const items = loadStoreStrict();
    const cred = items.find((c) => c.id === id && c.rpId === rpId);
    if (!cred || !cred.username) throw httpError(401, 'Unknown passkey for this host');

    const clientDataBuf = verifyClientData(clientDataB64, 'webauthn.get', origin, 'login', rpId);
    const authDataBuf = fromB64Url(authDataB64);
    const { signCount } = verifyAuthDataFlags(authDataBuf, rpId);

    const signedData = Buffer.concat([authDataBuf, sha256(clientDataBuf)]);
    const publicKey = crypto.createPublicKey({
      key: fromB64Url(cred.publicKeySpki),
      format: 'der',
      type: 'spki',
    });

    const valid = crypto.verify('sha256', signedData, publicKey, fromB64Url(sigB64));
    if (!valid) throw httpError(401, 'Biometric signature verification failed');

    if (signCount > 0 && cred.signCount > 0 && signCount <= cred.signCount) {
      throw httpError(401, 'Passkey sign count replay detected');
    }
    cred.signCount = signCount;
    saveStore(items);
    return { ok: true, username: cred.username };
  }

  function clearPasskeys(rpId, username = null) {
    const next = loadStoreStrict().filter((c) => {
      if (c.rpId !== rpId) return true;
      if (!username) return false;
      return c.username !== username;
    });
    saveStore(next);
    return { ok: true };
  }

  return {
    migrateLegacyPasskeys,
    hasPasskeys,
    getCredentialIds,
    clearPasskeys,
    createRegisterOptions,
    verifyRegister,
    createLoginOptions,
    verifyLogin,
  };
}