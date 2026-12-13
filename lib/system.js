import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HELPER_EXE = path.resolve(__dirname, '..', 'win', 'DeskHelper.exe');
let unlockInFlight = false;
const unlockAttempts = [];

export function isRunningAsSystem() {
  try {
    return os.userInfo().username.toUpperCase() === 'SYSTEM' || process.env.DESKDECK_SYSTEM === '1';
  } catch {
    return process.env.DESKDECK_SYSTEM === '1';
  }
}

export async function getSystemStatus() {
  const isSystemService = isRunningAsSystem();
  if (!fs.existsSync(HELPER_EXE)) {
    return { locked: false, hasUserSession: true, isSystemService, sessionId: 1 };
  }
  try {
    const { stdout } = await execFileAsync(HELPER_EXE, ['status'], { windowsHide: true });
    const parsed = JSON.parse(stdout.trim());
    return { ...parsed, isSystemService };
  } catch {
    return { locked: false, hasUserSession: true, isSystemService, sessionId: 1 };
  }
}

export async function launchViaHelper(rawTarget, rawArgs = [], rawCwd) {
  if (!fs.existsSync(HELPER_EXE)) {
    throw new Error('DeskHelper.exe is missing. Run: npm run build:helper');
  }
  const helperArgs = ['launch'];
  if (rawCwd) helperArgs.push('--cwd', rawCwd);
  helperArgs.push('--', rawTarget, ...rawArgs);
  await execFileAsync(HELPER_EXE, helperArgs, { windowsHide: true });
}

export async function runPowerAction(action) {
  const allowed = new Set(['lock', 'sleep', 'restart', 'shutdown']);
  if (!allowed.has(action)) throw new Error(`Unsupported power action "${action}"`);
  if (!fs.existsSync(HELPER_EXE)) throw new Error('DeskHelper.exe is missing.');

  if (action === 'lock' && !isRunningAsSystem()) {
    await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true });
    return { ok: true, action };
  }

  // Delay sleep slightly so HTTP 200 OK reaches the phone before Wi-Fi suspends
  if (action === 'sleep') {
    setTimeout(() => {
      try {
        const child = spawn(HELPER_EXE, ['power', 'sleep'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      } catch {}
    }, 250);
    return { ok: true, action };
  }

  await execFileAsync(HELPER_EXE, ['power', action], { windowsHide: true });
  return { ok: true, action };
}

export async function unlockWindowsWithPin(pin) {
  const trimmed = String(pin || '');
  if (!trimmed || trimmed.length > 64) {
    throw new Error('Enter a valid Windows PIN or password.');
  }
  if (!isRunningAsSystem()) {
    throw new Error('Lock-screen unlock requires the SYSTEM boot task. Run scripts/install-startup.ps1 as Administrator.');
  }
  if (!fs.existsSync(HELPER_EXE)) {
    throw new Error('DeskHelper.exe is missing.');
  }

  const now = Date.now();
  while (unlockAttempts.length && now - unlockAttempts[0] > 5 * 60 * 1000) unlockAttempts.shift();
  if (unlockAttempts.length >= 3) {
    throw new Error('Too many unlock attempts. Wait a few minutes before retrying.');
  }
  if (unlockInFlight) {
    throw new Error('An unlock attempt is already in progress.');
  }

  unlockAttempts.push(now);
  unlockInFlight = true;
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(HELPER_EXE, ['unlock'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `Unlock failed (exit ${code})`));
      });
      child.stdin.write(trimmed + '\n');
      child.stdin.end();
    });

    await new Promise((r) => setTimeout(r, 900));
    const status = await getSystemStatus();
    if (!status.locked) unlockAttempts.length = 0;
    return status;
  } finally {
    unlockInFlight = false;
  }
}