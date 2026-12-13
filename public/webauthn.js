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

  const cred = await navigator.credentials.create({ publicKey });
  if (!cred) throw new Error('Passkey setup cancelled.');

  const resp = cred.response;
  if (typeof resp.getPublicKey !== 'function' || typeof resp.getAuthenticatorData !== 'function') {
    throw new Error('This browser does not support WebAuthn Level 2 public key export.');
  }

  const spki = resp.getPublicKey();
  const authData = resp.getAuthenticatorData();
  const alg = typeof resp.getPublicKeyAlgorithm === 'function' ? resp.getPublicKeyAlgorithm() : -7;

  return apiFn('/api/webauthn/register/verify', {
    method: 'POST',
    body: JSON.stringify({
      id: cred.id,
      alg,
      publicKeySpki: bufToB64url(spki),
      authenticatorData: bufToB64url(authData),
      clientDataJSON: bufToB64url(resp.clientDataJSON),
    }),
  });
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

  const assertion = await navigator.credentials.get({ publicKey });
  if (!assertion) throw new Error('Biometric sign-in cancelled.');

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