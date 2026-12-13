import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CHALLENGE_TTL_MS = 2 * 60 * 1000;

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

export function createWebAuthnManager(storePath) {
  const resolvedPath = path.resolve(storePath);
  const challenges = new Map();

  function loadStore() {
    if (!fs.existsSync(resolvedPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveStore(items) {
    fs.writeFileSync(resolvedPath, JSON.stringify(items, null, 2) + '\n', { mode: 0o600 });
  }

  function issueChallenge(kind, rpId) {
    const now = Date.now();
    for (const [k, v] of challenges) { if (now > v.expiresAt) challenges.delete(k); }
    if (challenges.size >= 128) challenges.clear();
    const challenge = crypto.randomBytes(32).toString('base64url');
    challenges.set(challenge, { kind, rpId, expiresAt: Date.now() + CHALLENGE_TTL_MS });
    return challenge;
  }

  function consumeChallenge(challenge, expectedKind, expectedRpId) {
    const entry = challenges.get(challenge);
    challenges.delete(challenge);
    if (!entry) throw new Error('Passkey challenge expired. Try again.');
    if (Date.now() > entry.expiresAt) throw new Error('Passkey challenge expired. Try again.');
    if (entry.kind !== expectedKind || entry.rpId !== expectedRpId) {
      throw new Error('Passkey challenge mismatch.');
    }
  }

  function verifyClientData(clientDataB64, expectedType, expectedOrigin, expectedKind, expectedRpId) {
    const clientDataBuf = fromB64Url(clientDataB64);
    let clientData;
    try {
      clientData = JSON.parse(clientDataBuf.toString('utf8'));
    } catch {
      throw new Error('Invalid clientDataJSON');
    }
    if (clientData.type !== expectedType) throw new Error('Unexpected WebAuthn ceremony type');
    if (clientData.crossOrigin === true) throw new Error('Cross-origin passkey ceremony rejected');
    if (clientData.origin !== expectedOrigin) {
      throw new Error(`Origin mismatch (${clientData.origin})`);
    }
    consumeChallenge(clientData.challenge, expectedKind, expectedRpId);
    return clientDataBuf;
  }

  function verifyAuthDataFlags(authDataBuf, expectedRpId) {
    if (authDataBuf.length < 37) throw new Error('Invalid authenticatorData');
    const rpIdHash = authDataBuf.subarray(0, 32);
    const expectedHash = sha256(Buffer.from(expectedRpId, 'utf8'));
    if (!crypto.timingSafeEqual(rpIdHash, expectedHash)) {
      throw new Error('RP ID hash mismatch');
    }
    const flags = authDataBuf[32];
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    if (!userPresent || !userVerified) {
      throw new Error('Biometric verification required');
    }
    const signCount = authDataBuf.readUInt32BE(33);
    return { signCount };
  }

  function getCredentialIds(rpId, username = null, defaultUsername = null) {
    if (!isValidRpId(rpId)) return [];
    return loadStore()
      .filter((c) => {
        if (c.rpId !== rpId) return false;
        if (!username) return true;
        return (c.username || defaultUsername) === username;
      })
      .map((c) => c.id);
  }

  function hasPasskeys(rpId, username = null, defaultUsername = null) {
    return getCredentialIds(rpId, username, defaultUsername).length > 0;
  }

  function createRegisterOptions(rpId, username, defaultUsername = null) {
    if (!isValidRpId(rpId)) {
      throw new Error('Passkeys require a domain name over HTTPS (not a raw IP).');
    }
    const existing = loadStore().filter(
      (c) => c.rpId === rpId && (c.username || defaultUsername) === username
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

    if (alg !== -7 && alg !== -257) throw new Error('Unsupported passkey algorithm');
    if (!id || !spkiB64 || !authDataB64 || !clientDataB64) {
      throw new Error('Incomplete passkey registration payload');
    }

    verifyClientData(clientDataB64, 'webauthn.create', origin, 'register', rpId);
    const { signCount } = verifyAuthDataFlags(fromB64Url(authDataB64), rpId);

    // Validate SPKI public key is parseable by Node crypto
    crypto.createPublicKey({ key: fromB64Url(spkiB64), format: 'der', type: 'spki' });

    const items = loadStore().filter((c) => c.id !== id);
    items.push({
      id,
      rpId,
      username: String(username || '').trim() || undefined,
      alg,
      publicKeySpki: spkiB64,
      signCount,
      ...(transports.length ? { transports } : {}),
      createdAt: new Date().toISOString(),
    });
    saveStore(items);
    return { ok: true, count: items.filter((c) => c.rpId === rpId && c.username === username).length };
  }

  function createLoginOptions(rpId) {
    const creds = loadStore().filter((c) => c.rpId === rpId);
    if (creds.length === 0) {
      throw new Error('No biometric passkey enrolled yet.');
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

  function verifyLogin({ rpId, origin, body, defaultUsername = null }) {
    const id = String(body.id || '');
    const authDataB64 = String(body.authenticatorData || '');
    const clientDataB64 = String(body.clientDataJSON || '');
    const sigB64 = String(body.signature || '');

    if (!id || !authDataB64 || !clientDataB64 || !sigB64) {
      throw new Error('Incomplete biometric assertion');
    }

    const items = loadStore();
    const cred = items.find((c) => c.id === id && c.rpId === rpId);
    if (!cred) throw new Error('Unknown passkey for this host');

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
    if (!valid) throw new Error('Biometric signature verification failed');

    if (signCount > 0 && cred.signCount > 0 && signCount <= cred.signCount) {
      throw new Error('Passkey sign count replay detected');
    }
    cred.signCount = signCount;
    saveStore(items);
    return { ok: true, username: cred.username || defaultUsername };
  }

  function clearPasskeys(rpId, username = null, defaultUsername = null) {
    const next = loadStore().filter((c) => {
      if (c.rpId !== rpId) return true;
      if (!username) return false;
      return (c.username || defaultUsername) !== username;
    });
    saveStore(next);
    return { ok: true };
  }

  return {
    hasPasskeys,
    getCredentialIds,
    clearPasskeys,
    createRegisterOptions,
    verifyRegister,
    createLoginOptions,
    verifyLogin,
  };
}