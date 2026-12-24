import net from 'node:net';
import { normalizeIp } from './network.js';

// Public-domain mode: a local Caddy terminates HTTPS with a publicly trusted certificate for
// *.<publicDomain> and forwards to DeskDeck on a loopback-only port. Forwarded headers are read on
// that port only, so a phone cannot fake its address on any other listener.

export const DEFAULT_PROXY_PORT = 8421;
const DOMAIN_RE = /^(?=.{4,200}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export function normalizePublicDomain(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const domain = String(raw).trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) {
    throw new Error(`server.publicDomain "${raw}" must be a plain domain name such as "my-pc.duckdns.org"`);
  }
  return domain;
}

/** The phone's address. Behind Caddy it is the single address Caddy wrote; anything else is refused. */
export function resolveClientIp(req, viaCaddy, peerAddress = req.socket.remoteAddress) {
  if (!viaCaddy) return normalizeIp(peerAddress);
  const forwarded = normalizeIp(String(req.headers['x-forwarded-for'] || '').trim());
  return net.isIP(forwarded) ? forwarded : '';
}

export function isPublicHostAllowed(hostname, publicDomain, httpsProxies) {
  const suffix = `.${publicDomain}`;
  const host = String(hostname || '').toLowerCase();
  if (!host.endsWith(suffix)) return false;
  const label = host.slice(0, -suffix.length);
  return label === 'deskdeck' || Object.hasOwn(httpsProxies || {}, label);
}

/** Where DeskDeck and its proxied apps live: the public domain, or nip.io with the local CA. */
export function createEndpoints({ publicDomain, dashedIp, httpsPort }) {
  const base = publicDomain || `${dashedIp}.nip.io`;
  const portSuffix = publicDomain ? '' : `:${httpsPort}`;
  const originFor = (label) => `https://${label}.${base}${portSuffix}`;
  return {
    httpsDomain: `deskdeck.${base}`,
    httpsHost: `deskdeck.${base}${portSuffix}`,
    mainHttpsOrigin: originFor('deskdeck'),
    originFor,
  };
}
