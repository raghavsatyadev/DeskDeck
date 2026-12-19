import os from 'node:os';

const WIFI_NAME_RE = /wi-?fi|wlan|wireless/i;
const VIRTUAL_NAME_RE = /vethernet|wsl|hyper-v|loopback|virtual|vmware|vbox|tailscale|zerotier|docker|bluetooth/i;

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function normalizeIp(rawAddress) {
  if (!rawAddress) return '';
  if (rawAddress.startsWith('::ffff:')) {
    return rawAddress.slice(7);
  }
  return rawAddress;
}

export function isLoopback(ip) {
  return ip === '127.0.0.1' || ip === '::1';
}

export function resolveWifiInterface(serverConfig = {}) {
  const envHost = process.env.DESKDECK_HOST?.trim();
  const explicitHost = envHost || serverConfig.host?.trim();
  const requestedIface = (process.env.DESKDECK_INTERFACE || serverConfig.interface || 'auto').trim();
  const interfaces = os.networkInterfaces();

  const ipv4Entries = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      ipv4Entries.push({
        name,
        address: addr.address,
        netmask: addr.netmask || '255.255.255.0',
        cidr: addr.cidr || `${addr.address}/24`,
      });
    }
  }

  if (explicitHost) {
    const match = ipv4Entries.find((e) => e.address === explicitHost);
    return (
      match || {
        name: 'manual',
        address: explicitHost,
        netmask: '255.255.255.0',
        cidr: `${explicitHost}/24`,
      }
    );
  }

  if (requestedIface && requestedIface.toLowerCase() !== 'auto') {
    const exact = ipv4Entries.find(
      (e) => e.name.toLowerCase() === requestedIface.toLowerCase()
    );
    if (exact) return exact;
    throw new Error(
      `Configured interface "${requestedIface}" has no active IPv4 address. Available: ${
        ipv4Entries.map((e) => `${e.name} (${e.address})`).join(', ') || 'none'
      }`
    );
  }

  const wifiMatch = ipv4Entries.find(
    (e) => WIFI_NAME_RE.test(e.name) && !VIRTUAL_NAME_RE.test(e.name)
  );
  if (wifiMatch) return wifiMatch;

  const physicalMatch = ipv4Entries.find((e) => !VIRTUAL_NAME_RE.test(e.name));
  if (physicalMatch) return physicalMatch;

  throw new Error(
    `No active Wi-Fi or Ethernet IPv4 interface detected. Connect to a LAN or set server.interface / server.host in config.json. Found: ${
      ipv4Entries.map((e) => `${e.name} (${e.address})`).join(', ') || 'none'
    }`
  );
}

export function isClientAllowed(rawAddress, wifiInfo, allowLocalhost = true) {
  const ip = normalizeIp(rawAddress);
  if (!ip) return false;
  if (allowLocalhost && isLoopback(ip)) return true;

  const clientInt = ipv4ToInt(ip);
  const hostInt = ipv4ToInt(wifiInfo.address);
  const maskInt = ipv4ToInt(wifiInfo.netmask);
  if (clientInt === null || hostInt === null || maskInt === null) {
    return false;
  }
  return ((clientInt & maskInt) >>> 0) === ((hostInt & maskInt) >>> 0);
}
