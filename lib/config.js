import fs from 'node:fs';
import path from 'node:path';
import { normalizeHttpsProxies } from './proxy.js';
import { normalizePublicDomain } from './public-domain.js';

export const POWER_ACTIONS = ['lock', 'sleep', 'restart', 'shutdown'];
const POWER_ACTION_SET = new Set(POWER_ACTIONS);

const DEFAULT_SERVER = {
  port: 8420,
  interface: 'auto',
  allowLocalhost: true,
  pollIntervalMs: 4000,
};

let cachedConfig = null;
let cachedMtimeMs = -1;

export function expandEnvVars(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/%([^%]+)%/g, (match, name) => {
    const resolved = process.env[name];
    return resolved !== undefined ? resolved : match;
  });
}

function normalizeApp(raw, index) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`apps[${index}] must be an object`);
  }
  const id = String(raw.id || '').trim();
  const name = String(raw.name || '').trim();
  const launch = String(raw.launch || '').trim();
  const processNames = Array.isArray(raw.processNames)
    ? raw.processNames.map((p) => String(p).trim()).filter(Boolean)
    : [];

  if (!id || !/^[a-z0-9][a-z0-9-_]{0,47}$/.test(id)) {
    throw new Error(`apps[${index}].id "${id}" must match ^[a-z0-9][a-z0-9-_]{0,47}$`);
  }
  if (!name) {
    throw new Error(`apps[${index}].name is required`);
  }
  if (!launch) {
    throw new Error(`apps[${index}].launch is required`);
  }
  if (processNames.length === 0) {
    throw new Error(`apps[${index}].processNames must contain at least one process image name`);
  }

  return {
    id,
    name,
    category: /^[a-z0-9-]{1,24}$/.test(String(raw.category || '')) ? String(raw.category) : 'utility',
    icon: raw.icon || 'app',
    launch,
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    cwd: raw.cwd ? String(raw.cwd) : undefined,
    processNames,
    forceClose: Boolean(raw.forceClose),
    closeCommand: raw.closeCommand ? String(raw.closeCommand) : undefined,
  };
}

function dedupeStrings(arr) {
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const val = String(item || '').trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function normalizeUserProfile(username, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`users["${username}"] must be an object`);
  }

  const apps = raw.apps === '*'
    ? '*'
    : Array.isArray(raw.apps)
      ? dedupeStrings(raw.apps)
      : [];

  const appOrder = Array.isArray(raw.appOrder) ? dedupeStrings(raw.appOrder) : [];

  const rawPerms = raw.permissions && typeof raw.permissions === 'object' ? raw.permissions : {};
  let powerActions = [];
  if (rawPerms.power === true) {
    powerActions = [...POWER_ACTIONS];
  } else if (Array.isArray(rawPerms.power)) {
    powerActions = dedupeStrings(rawPerms.power).filter((a) => POWER_ACTION_SET.has(a));
  }

  const permissions = {
    unlock: Boolean(rawPerms.unlock),
    powerActions,
  };

  return { apps, appOrder, permissions };
}

function normalizeUsers(rawUsers) {
  if (rawUsers === undefined || rawUsers === null) return null;
  if (typeof rawUsers !== 'object' || Array.isArray(rawUsers)) {
    throw new Error('users in config.json must be an object keyed by username');
  }
  const users = {};
  for (const [username, profile] of Object.entries(rawUsers)) {
    const cleanName = String(username || '').trim();
    if (!cleanName) throw new Error('users keys in config.json must be non-empty strings');
    users[cleanName] = normalizeUserProfile(cleanName, profile);
  }
  return users;
}

export function loadConfig(configPath) {
  const resolvedPath = path.resolve(configPath);
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    if (cachedConfig) return cachedConfig;
    throw new Error(`Cannot read config at ${resolvedPath}: ${err.message}`);
  }

  if (cachedConfig && stat.mtimeMs === cachedMtimeMs) {
    return cachedConfig;
  }

  try {
    const rawText = fs.readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    const server = {
      ...DEFAULT_SERVER,
      ...(parsed.server && typeof parsed.server === 'object' ? parsed.server : {}),
    };
    server.publicDomain = normalizePublicDomain(server.publicDomain);
    const appsInput = Array.isArray(parsed.apps) ? parsed.apps : [];
    const seenIds = new Set();
    const apps = appsInput.map((item, idx) => {
      const normalized = normalizeApp(item, idx);
      if (seenIds.has(normalized.id)) {
        throw new Error(`Duplicate app id "${normalized.id}" in config.json`);
      }
      seenIds.add(normalized.id);
      return normalized;
    });
    const users = normalizeUsers(parsed.users);
    const httpsProxies = normalizeHttpsProxies(parsed.httpsProxies);

    cachedConfig = {
      server,
      apps,
      users,
      httpsProxies,
      updatedAt: new Date(stat.mtimeMs).toISOString(),
    };
    cachedMtimeMs = stat.mtimeMs;
    return cachedConfig;
  } catch (err) {
    if (cachedConfig) {
      console.warn(`[config] Ignoring invalid config.json edit (keeping previous): ${err.message}`);
      return cachedConfig;
    }
    throw err;
  }
}

export function getUserAccess(config, username) {
  if (!config.users) {
    return {
      apps: config.apps,
      appIds: new Set(config.apps.map((a) => a.id)),
      permissions: { unlock: true, powerActions: [...POWER_ACTIONS] },
      hasUserProfile: false,
    };
  }

  const profile = config.users[username];
  if (!profile) {
    return {
      apps: [],
      appIds: new Set(),
      permissions: { unlock: false, powerActions: [] },
      hasUserProfile: false,
    };
  }

  const byId = new Map(config.apps.map((a) => [a.id, a]));
  const allowed = profile.apps === '*'
    ? [...config.apps]
    : profile.apps.map((id) => byId.get(id)).filter(Boolean);

  const allowedById = new Map(allowed.map((a) => [a.id, a]));
  const ordered = [];
  const seen = new Set();

  for (const id of profile.appOrder) {
    const app = allowedById.get(id);
    if (app && !seen.has(app.id)) {
      ordered.push(app);
      seen.add(app.id);
    }
  }
  for (const app of allowed) {
    if (!seen.has(app.id)) {
      ordered.push(app);
      seen.add(app.id);
    }
  }

  return {
    apps: ordered,
    appIds: new Set(ordered.map((a) => a.id)),
    permissions: profile.permissions,
    hasUserProfile: true,
  };
}

export function reorderApps(configPath, orderedIds, username) {
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    throw new Error('orderedIds must be a non-empty array');
  }
  const resolvedPath = path.resolve(configPath);
  const currentConfig = loadConfig(resolvedPath);
  const rawText = fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(rawText);

  if (parsed.users && typeof parsed.users === 'object' && !Array.isArray(parsed.users)) {
    const access = getUserAccess(currentConfig, username);
    if (!access.hasUserProfile) {
      throw new Error(`User "${username}" is not configured in config.json.`);
    }
    const nextOrder = [];
    const seen = new Set();
    for (const id of orderedIds) {
      const cleanId = String(id);
      if (access.appIds.has(cleanId) && !seen.has(cleanId)) {
        nextOrder.push(cleanId);
        seen.add(cleanId);
      }
    }
    for (const app of access.apps) {
      if (!seen.has(app.id)) {
        nextOrder.push(app.id);
        seen.add(app.id);
      }
    }
    parsed.users[username].appOrder = nextOrder;
  } else {
    const currentApps = Array.isArray(parsed.apps) ? parsed.apps : [];
    const byId = new Map(currentApps.map((a) => [a.id, a]));

    const nextApps = [];
    const seen = new Set();
    for (const id of orderedIds) {
      const app = byId.get(String(id));
      if (app && !seen.has(app.id)) {
        nextApps.push(app);
        seen.add(app.id);
      }
    }
    // Keep any newly added apps not in the submitted list at the end
    for (const app of currentApps) {
      if (!seen.has(app.id)) nextApps.push(app);
    }
    parsed.apps = nextApps;
  }

  const tmpPath = `${resolvedPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, resolvedPath);
  cachedMtimeMs = -1;
  return loadConfig(resolvedPath);
}

export function isDiagnosticsAdmin(config, username, access) {
  return (
    !config.users ||
    Boolean(
      access?.hasUserProfile &&
        (config.users[username]?.apps === '*' ||
          (access.permissions.unlock && access.permissions.powerActions.length > 0))
    )
  );
}
