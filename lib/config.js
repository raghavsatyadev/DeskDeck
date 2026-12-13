import fs from 'node:fs';
import path from 'node:path';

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

    cachedConfig = {
      server,
      apps,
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

export function reorderApps(configPath, orderedIds) {
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    throw new Error('orderedIds must be a non-empty array');
  }
  const resolvedPath = path.resolve(configPath);
  const rawText = fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(rawText);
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
  const tmpPath = `${resolvedPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, resolvedPath);
  cachedMtimeMs = -1;
  return loadConfig(resolvedPath);
}