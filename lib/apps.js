import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandEnvVars } from './config.js';
import { closeViaHelper, isServiceMode, launchViaHelper } from './system.js';

const execFileAsync = promisify(execFile);
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const PROCESS_CACHE_TTL_MS = 1200;

let processCache = { timestamp: 0, map: new Map() };
let inFlightProcessMap = null;

export function invalidateProcessCache() {
  processCache.timestamp = 0;
}

export async function getRunningProcessMap(bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && now - processCache.timestamp < PROCESS_CACHE_TTL_MS) {
    return processCache.map;
  }
  if (!bypassCache && inFlightProcessMap) {
    return inFlightProcessMap;
  }

  const queryPromise = (async () => {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });

    const map = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('"')) continue;
      const endQuote = trimmed.indexOf('"', 1);
      if (endQuote === -1) continue;
      const imageName = trimmed.slice(1, endQuote).toLowerCase();
      map.set(imageName, (map.get(imageName) || 0) + 1);
    }

    processCache = { timestamp: Date.now(), map };
    return map;
  })();

  inFlightProcessMap = queryPromise;
  queryPromise
    .finally(() => {
      if (inFlightProcessMap === queryPromise) {
        inFlightProcessMap = null;
      }
    })
    .catch(() => {});

  return queryPromise;
}

export function getAppStatus(app, processMap) {
  let instanceCount = 0;
  for (const name of app.processNames) {
    instanceCount += processMap.get(name.toLowerCase()) || 0;
  }
  return {
    id: app.id,
    name: app.name,
    category: app.category,
    icon: app.icon,
    running: instanceCount > 0,
    instanceCount,
  };
}

function escapePsSingleQuotes(str) {
  return str.replace(/'/g, "''");
}

function shouldUseShellStart(target) {
  if (URI_SCHEME_RE.test(target) && !/^[a-zA-Z]:[\\/]/.test(target)) {
    return true;
  }
  const ext = path.extname(target).toLowerCase();
  return ext === '.lnk' || ext === '.url' || ext === '.appref-ms';
}

export async function openApp(app) {
  if (isServiceMode()) {
    await launchViaHelper(app.launch, app.args || [], app.cwd);
    invalidateProcessCache();
    await new Promise((r) => setTimeout(r, 500));
    const processMap = await getRunningProcessMap(true);
    return getAppStatus(app, processMap);
  }
  const launchTarget = expandEnvVars(app.launch);
  const args = (app.args || []).map(expandEnvVars);
  const cwd = app.cwd ? expandEnvVars(app.cwd) : undefined;

  if (shouldUseShellStart(launchTarget)) {
    const psParts = [`Start-Process -FilePath '${escapePsSingleQuotes(launchTarget)}'`];
    if (args.length > 0) {
      const escapedArgs = args.map((a) => `'${escapePsSingleQuotes(a)}'`).join(', ');
      psParts.push(`-ArgumentList @(${escapedArgs})`);
    }
    if (cwd) {
      psParts.push(`-WorkingDirectory '${escapePsSingleQuotes(cwd)}'`);
    }
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psParts.join(' ')],
      { windowsHide: true }
    );
  } else {
    const child = spawn(launchTarget, args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  }

  invalidateProcessCache();
  await new Promise((r) => setTimeout(r, 450));
  const processMap = await getRunningProcessMap(true);
  return getAppStatus(app, processMap);
}

async function runTaskkill(procNames, processMap, force) {
  const errors = [];
  for (const procName of procNames) {
    if (!processMap.get(procName.toLowerCase())) continue;
    const killArgs = ['/IM', procName];
    if (force) killArgs.push('/T', '/F');
    try {
      await execFileAsync('taskkill', killArgs, { windowsHide: true });
    } catch (err) {
      const stderr = String(err.stderr || err.message || '');
      if (!/not found/i.test(stderr)) {
        errors.push(stderr.trim());
      }
    }
  }
  return errors;
}

export async function closeApp(app, { force = false } = {}) {
  const useForce = force || Boolean(app.forceClose);
  let closeErrors = [];

  if (app.closeCommand && !force) {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', app.closeCommand],
      { windowsHide: true }
    );
  } else if (!useForce && isServiceMode()) {
    await closeViaHelper(app.processNames);
    await new Promise((r) => setTimeout(r, 700));
  } else {
    const processMap = await getRunningProcessMap(true);
    closeErrors = await runTaskkill(app.processNames, processMap, useForce);
    if (!useForce) {
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  invalidateProcessCache();
  await new Promise((r) => setTimeout(r, 350));
  const updatedMap = await getRunningProcessMap(true);
  const status = getAppStatus(app, updatedMap);
  return {
    ...status,
    stillRunning: !useForce && status.running,
    ...(closeErrors.length > 0 ? { closeErrors } : {}),
  };
}
