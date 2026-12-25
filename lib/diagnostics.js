import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_LOG_LINES = 200;
const MAX_LOG_BYTES = 512 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function redactText(input) {
  if (!input) return '';
  let text = String(input);
  try {
    const home = os.homedir();
    if (home && home.length > 3) text = text.split(home).join('~');
  } catch {}
  return text
    .replace(/[A-Za-z]:\\Users\\[^\\"'<>|\r\n]+(?=\\)/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'<>|]+/g, '~')
    .replace(/\/(?:Users|home)\/[^/"'<>|\r\n]+(?=\/)/g, '~')
    .replace(/\/(?:Users|home)\/[^/\s"'<>|]+/g, '~')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1 <REDACTED>')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g, '<REDACTED_TOKEN>')
    .replace(/\b(token|api[_-]?key|secret|password|passwd|auth|cookie|session[_-]?id)\s*[:=]\s*[^\s&;,"']+/gi, '$1=<REDACTED>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<REDACTED_EMAIL>')
    .replace(/\b(?:(?:10|127)\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, '<REDACTED_IP>')
    .replace(/\b(?:(?:10|127)-\d{1,3}|192-168|172-(?:1[6-9]|2\d|3[01]))-\d{1,3}-\d{1,3}\b/g, '<REDACTED_IP>');
}

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (pkg?.version) return String(pkg.version);
  } catch {}
  return 'unknown';
}

export function createDiagnosticsManager(baseDir, appVersion = readAppVersion()) {
  const dir = path.join(baseDir, '.diagnostics');
  const consentFile = path.join(dir, 'consent.json');
  const logFile = path.join(dir, 'server.log');
  const crashFile = path.join(dir, 'pending-crash.json');

  let state = { hasAskedConsent: false, isEnabled: false };
  const ring = [];

  function loadConsent() {
    try {
      if (fs.existsSync(consentFile)) {
        const parsed = JSON.parse(fs.readFileSync(consentFile, 'utf8'));
        state = {
          hasAskedConsent: Boolean(parsed.hasAskedConsent),
          isEnabled: Boolean(parsed.hasAskedConsent && parsed.isEnabled),
        };
      }
    } catch {
      state = { hasAskedConsent: false, isEnabled: false };
    }
  }

  function saveConsent() {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(consentFile, JSON.stringify(state, null, 2), 'utf8');
  }

  function pruneOld() {
    try {
      if (!fs.existsSync(dir)) return;
      const cutoff = Date.now() - RETENTION_MS;
      for (const name of fs.readdirSync(dir)) {
        if (name === 'consent.json') continue;
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff) fs.unlinkSync(full);
      }
    } catch {}
  }

  function clearAll() {
    ring.length = 0;
    try {
      if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
      if (fs.existsSync(crashFile)) fs.unlinkSync(crashFile);
    } catch {}
  }

  function setOptIn(enabled) {
    state = { hasAskedConsent: true, isEnabled: Boolean(enabled) };
    saveConsent();
    if (!state.isEnabled) clearAll();
    else pruneOld();
    return getState();
  }

  function log(level, tag, message) {
    if (!state.isEnabled) return;
    const line = `[${new Date().toISOString()}] ${level}/${tag}: ${redactText(message)}`;
    ring.push(line);
    if (ring.length > MAX_LOG_LINES) ring.shift();
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
        const tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-120).join('\n');
        fs.writeFileSync(logFile, tail + '\n', 'utf8');
      }
      fs.appendFileSync(logFile, line + '\n', 'utf8');
    } catch {}
  }

  function recordCrash(err, source = 'uncaughtException') {
    if (!state.isEnabled) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const payload = {
        timestamp: new Date().toISOString(),
        source,
        summary: redactText(err?.message || String(err)),
        stackTrace: redactText(err?.stack || String(err)),
      };
      fs.writeFileSync(crashFile, JSON.stringify(payload, null, 2), 'utf8');
    } catch {}
  }

  function readPendingCrash() {
    if (!state.isEnabled || !fs.existsSync(crashFile)) return null;
    try {
      return JSON.parse(fs.readFileSync(crashFile, 'utf8'));
    } catch {
      return null;
    }
  }

  function dismissPendingCrash() {
    try {
      if (fs.existsSync(crashFile)) fs.unlinkSync(crashFile);
    } catch {}
  }

  function localLogBytes() {
    let total = 0;
    try {
      if (fs.existsSync(logFile)) total += fs.statSync(logFile).size;
      if (fs.existsSync(crashFile)) total += fs.statSync(crashFile).size;
    } catch {}
    return total;
  }

  function getState() {
    return {
      hasAskedConsent: state.hasAskedConsent,
      isEnabled: state.isEnabled,
      localLogBytes: state.isEnabled ? localLogBytes() : 0,
      pendingCrash: readPendingCrash(),
      platform: `${os.platform()} ${os.release()} (Node ${process.version})`,
      appVersion,
      githubRepo: 'raghavsatyadev/DeskDeck',
    };
  }

  function getRedactedLogs() {
    if (!state.isEnabled) return [];
    try {
      if (fs.existsSync(logFile)) {
        return fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-100).map(redactText);
      }
    } catch {}
    return [...ring];
  }

  loadConsent();
  if (state.isEnabled) pruneOld();

  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err?.stack || err);
    recordCrash(err, 'uncaughtException');
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error('[unhandledRejection]', err.stack || err);
    recordCrash(err, 'unhandledRejection');
  });

  return {
    getState,
    setOptIn,
    log,
    recordCrash,
    getRedactedLogs,
    clearAll,
    dismissPendingCrash,
  };
}
