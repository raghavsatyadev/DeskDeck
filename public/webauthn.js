function b64urlToBuf(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replaceAll('-', '+').replaceAll('_', '/');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function bufToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function normalizeWebAuthnError(err, mode) {
  if (!err) return new Error('Biometric check failed.');
  if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
    const out = new Error(
      mode === 'login'
        ? 'Face / Fingerprint cancelled. Use your ID & password or try again.'
        : 'Face / Fingerprint setup cancelled.'
    );
    out.cancelled = true;
    return out;
  }
  if (err.name === 'InvalidStateError') {
    const out = new Error('Face / Fingerprint is already enabled on this device.');
    out.name = 'InvalidStateError';
    return out;
  }
  if (err.name === 'SecurityError') {
    return new Error('Untrusted HTTPS certificate or domain mismatch for passkeys.');
  }
  if (err.name === 'NotSupportedError') {
    return new Error('This device or browser does not support Face / Fingerprint passkeys.');
  }
  const cleanMsg = String(err.message || 'Biometric check failed.').replace(/\s*See:\s*https?:\/\/\S+/gi, '').trim();
  return new Error(cleanMsg || 'Biometric check failed.');
}

export function isWebAuthnSupported() {
  return Boolean(window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
}

export async function registerPasskey(apiFn) {
  if (!isWebAuthnSupported()) {
    throw new Error('Open DeskDeck over HTTPS to enable Face / Fingerprint.');
  }
  const opts = await apiFn('/api/webauthn/register/options', { method: 'POST', body: '{}' });
  const publicKey = {
    ...opts,
    challenge: b64urlToBuf(opts.challenge),
    user: { ...opts.user, id: b64urlToBuf(opts.user.id) },
    excludeCredentials: (opts.excludeCredentials || []).map((c) => ({
      ...c,
      id: b64urlToBuf(c.id),
    })),
  };

  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey });
  } catch (err) {
    throw normalizeWebAuthnError(err, 'register');
  }
  if (!cred) throw normalizeWebAuthnError({ name: 'AbortError' }, 'register');

  const resp = cred.response;
  if (typeof resp.getPublicKey !== 'function' || typeof resp.getAuthenticatorData !== 'function') {
    throw new Error('This browser does not support WebAuthn Level 2 public key export.');
  }

  const spki = resp.getPublicKey();
  const authData = resp.getAuthenticatorData();
  const alg = typeof resp.getPublicKeyAlgorithm === 'function' ? resp.getPublicKeyAlgorithm() : -7;
  const transports = typeof resp.getTransports === 'function' ? resp.getTransports() : undefined;

  const result = await apiFn('/api/webauthn/register/verify', {
    method: 'POST',
    body: JSON.stringify({
      id: cred.id,
      alg,
      transports,
      publicKeySpki: bufToB64url(spki),
      authenticatorData: bufToB64url(authData),
      clientDataJSON: bufToB64url(resp.clientDataJSON),
    }),
  });
  return { ...result, credentialId: cred.id };
}

export async function loginWithPasskey(apiFn) {
  if (!isWebAuthnSupported()) {
    throw new Error('Biometric login requires HTTPS.');
  }
  const opts = await apiFn('/api/webauthn/login/options', { method: 'POST', body: '{}' });
  const publicKey = {
    ...opts,
    challenge: b64urlToBuf(opts.challenge),
    allowCredentials: (opts.allowCredentials || []).map((c) => ({
      ...c,
      id: b64urlToBuf(c.id),
    })),
  };

  let assertion;
  try {
    assertion = await navigator.credentials.get({ publicKey });
  } catch (err) {
    throw normalizeWebAuthnError(err, 'login');
  }
  if (!assertion) throw normalizeWebAuthnError({ name: 'AbortError' }, 'login');

  const resp = assertion.response;
  return apiFn('/api/webauthn/login/verify', {
    method: 'POST',
    body: JSON.stringify({
      id: assertion.id,
      authenticatorData: bufToB64url(resp.authenticatorData),
      clientDataJSON: bufToB64url(resp.clientDataJSON),
      signature: bufToB64url(resp.signature),
    }),
  });
}