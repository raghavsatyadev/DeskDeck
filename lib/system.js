import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { httpError } from './http-utils.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HELPER_EXE = process.env.DESKDECK_HELPER_EXE
  ? path.resolve(process.env.DESKDECK_HELPER_EXE)
  : path.resolve(__dirname, '..', 'win', 'DeskHelper.exe');
const UNLOCK_TIMEOUT_MS = 25 * 1000;
let unlockInFlight = false;
let inFlightSystemStatus = null;
const unlockAttempts = [];

// True when DeskHelper can act with SYSTEM rights: through the broker task (DESKDECK_BROKER, set by
// run-service.cmd), or directly on older installs whose server task still runs as SYSTEM.
export function isServiceMode() {
  if (process.env.DESKDECK_BROKER === '1') return true;
  try {
    return os.userInfo().username.toUpperCase() === 'SYSTEM' || process.env.DESKDECK_SYSTEM === '1';
  } catch {
    return process.env.DESKDECK_SYSTEM === '1';
  }
}

export async function getSystemStatus() {
  if (inFlightSystemStatus) return inFlightSystemStatus;
  inFlightSystemStatus = (async () => {
    const isSystemService = isServiceMode();
    if (!fs.existsSync(HELPER_EXE)) {
      return { locked: null, hasUserSession: null, isSystemService, sessionId: null };
    }
    try {
      const { stdout } = await execFileAsync(HELPER_EXE, ['status'], { windowsHide: true, timeout: 5000 });
      const parsed = JSON.parse(stdout.trim());
      return { ...parsed, isSystemService };
    } catch {
      return { locked: null, hasUserSession: null, isSystemService, sessionId: null };
    }
  })().finally(() => {
    inFlightSystemStatus = null;
  });
  return inFlightSystemStatus;
}

export async function launchViaHelper(rawTarget, rawArgs = [], rawCwd) {
  if (!fs.existsSync(HELPER_EXE)) {
    throw httpError(500, 'DeskHelper.exe is missing. Run: npm run build:helper');
  }
  const helperArgs = ['launch'];
  if (rawCwd) helperArgs.push('--cwd', rawCwd);
  helperArgs.push('--', rawTarget, ...rawArgs);
  await execFileAsync(HELPER_EXE, helperArgs, { windowsHide: true, timeout: 15000 });
}

export async function closeViaHelper(processNames = []) {
  if (!fs.existsSync(HELPER_EXE)) {
    throw httpError(500, 'DeskHelper.exe is missing. Run: npm run build:helper');
  }
  if (!processNames.length) return;
  await execFileAsync(HELPER_EXE, ['close', ...processNames], { windowsHide: true, timeout: 10000 });
}

export async function runPowerAction(action) {
  const allowed = new Set(['lock', 'sleep', 'restart', 'shutdown']);
  if (!allowed.has(action)) throw httpError(400, `Unsupported power action "${action}"`);
  if (!fs.existsSync(HELPER_EXE)) throw httpError(500, 'DeskHelper.exe is missing.');

  if (action === 'lock' && !isServiceMode()) {
    await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true });
    return { ok: true, action };
  }

  // DeskHelper sleeps 300 ms before SetSuspendState so HTTP 200 reaches the phone,
  // while awaiting 'spawn'/'error' here ensures spawn failures return an error.
  if (action === 'sleep') {
    const child = spawn(HELPER_EXE, ['power', 'sleep'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
    return { ok: true, action };
  }

  await execFileAsync(HELPER_EXE, ['power', action], { windowsHide: true });
  return { ok: true, action };
}

export async function unlockWindowsWithPin(pin) {
  const trimmed = String(pin || '');
  if (!trimmed || trimmed.length > 64) {
    throw httpError(400, 'Enter a valid Windows PIN or password.');
  }
  if (!isServiceMode()) {
    throw httpError(400, 'Lock-screen unlock requires the DeskDeck startup tasks. Run scripts/install-startup.ps1 as Administrator.');
  }
  if (!fs.existsSync(HELPER_EXE)) {
    throw httpError(500, 'DeskHelper.exe is missing.');
  }

  const now = Date.now();
  while (unlockAttempts.length && now - unlockAttempts[0] > 5 * 60 * 1000) unlockAttempts.shift();
  if (unlockAttempts.length >= 3) {
    throw httpError(429, 'Too many unlock attempts. Wait a few minutes before retrying.');
  }
  if (unlockInFlight) {
    throw httpError(409, 'An unlock attempt is already in progress.');
  }

  unlockAttempts.push(now);
  unlockInFlight = true;
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const child = spawn(HELPER_EXE, ['unlock'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        done(httpError(504, 'Unlock helper timed out.'));
      }, UNLOCK_TIMEOUT_MS);

      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.stdin.on('error', () => {});
      child.on('error', (err) => done(err));
      child.on('close', (code) => {
        if (code === 0) done();
        else done(httpError(500, stderr.trim() || `Unlock failed (exit ${code})`));
      });
      try {
        child.stdin.write(trimmed + '\n');
        child.stdin.end();
      } catch (err) {
        done(err);
      }
    });

    await new Promise((r) => setTimeout(r, 900));
    const status = await getSystemStatus();
    if (status.locked === false) unlockAttempts.length = 0;
    return status;
  } finally {
    unlockInFlight = false;
  }
}