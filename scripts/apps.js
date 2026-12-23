import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function resolveDataDir() {
  if (process.env.DESKDECK_DATA_DIR) return path.resolve(process.env.DESKDECK_DATA_DIR);
  const programData = process.env.ProgramData;
  const programFiles = process.env.ProgramFiles;
  if (programData) {
    const installedData = path.join(programData, 'DeskDeck');
    let dirExists = false;
    try {
      fs.statSync(installedData);
      dirExists = true;
    } catch (err) {
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        console.error(`Error: "${installedData}" exists but is not readable from a non-elevated shell (${err.code}).`);
        console.error('Re-run in an Administrator PowerShell to edit the installed DeskDeck service data, or pass DESKDECK_DATA_DIR to target another folder.');
        process.exit(1);
      }
    }
    if (dirExists) {
      try {
        fs.accessSync(installedData, fs.constants.R_OK);
        fs.readdirSync(installedData);
      } catch (err) {
        if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
          console.error(`Error: "${installedData}" exists but is not readable from a non-elevated shell (${err.code}).`);
          console.error('Re-run in an Administrator PowerShell to edit the installed DeskDeck service data, or pass DESKDECK_DATA_DIR to target another folder.');
          process.exit(1);
        }
      }
      const legacyServer = programFiles ? path.join(programFiles, 'DeskDeck', 'server.js') : '';
      if (
        fs.existsSync(path.join(installedData, 'run-service.cmd')) ||
        fs.existsSync(path.join(installedData, 'config.json')) ||
        fs.existsSync(path.join(installedData, 'auth.json')) ||
        (legacyServer && fs.existsSync(legacyServer))
      ) {
        return installedData;
      }
    }
  }
  return path.resolve(__dirname, '..');
}
let cachedDataDir = null;
function getDataDir() {
  if (!cachedDataDir) cachedDataDir = resolveDataDir();
  return cachedDataDir;
}
function getConfigPath() {
  return process.env.DESKDECK_CONFIG_PATH || path.join(getDataDir(), 'config.json');
}

function readRawConfig() {
  return JSON.parse(fs.readFileSync(getConfigPath(), 'utf8').replace(/^\uFEFF/, ''));
}

function writeRawConfig(data) {
  fs.writeFileSync(getConfigPath(), JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function usage() {
  console.log(`DeskDeck app manager (edits config.json; server hot-reloads automatically)

Commands:
  list [--json]
  add --id <id> --name <label> --launch <path-or-uri> --process <exe1,exe2>
      [--category work|media|dev|utility|browser|chat|games]
      [--icon browser|terminal|chat|music|code|note|calc|folder|video|game|settings|app]
      [--args "arg1,arg2"] [--cwd <dir>] [--force-close]
  remove <id>
  discover
`);
}

const [command, ...rest] = process.argv.slice(2);
const { flags, positional } = parseFlags(rest);

if (!command || command === 'help' || command === '--help') {
  usage();
  process.exit(0);
}

if (command === 'list') {
  const cfg = readRawConfig();
  if (flags.json) {
    console.error(`Data folder: ${getDataDir()}`);
    console.log(JSON.stringify(cfg.apps, null, 2));
  } else {
    console.log(`Data folder: ${getDataDir()}`);
    for (const app of cfg.apps) {
      console.log(`${app.id.padEnd(16)} ${app.name.padEnd(20)} [${app.category}] -> ${app.processNames.join(', ')}`);
    }
  }
  process.exit(0);
}

if (command === 'add') {
  const id = String(flags.id || '').trim().toLowerCase();
  const name = String(flags.name || '').trim();
  const launch = String(flags.launch || '').trim();
  const processNames = String(flags.process || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (!id || !/^[a-z0-9][a-z0-9-_]{0,47}$/.test(id)) {
    console.error('Error: --id is required and must match ^[a-z0-9][a-z0-9-_]{0,47}$');
    process.exit(1);
  }
  if (!name || !launch || processNames.length === 0) {
    console.error('Error: --name, --launch, and --process are required.');
    process.exit(1);
  }

  const entry = {
    id,
    name,
    category: flags.category || 'utility',
    icon: flags.icon || 'app',
    launch,
    args: flags.args ? String(flags.args).split(',').map((s) => s.trim()).filter(Boolean) : [],
    processNames,
  };
  if (flags.cwd) entry.cwd = String(flags.cwd);
  if (flags['force-close']) entry.forceClose = true;

  const cfg = readRawConfig();
  const existingIdx = cfg.apps.findIndex((a) => a.id === id);
  if (existingIdx >= 0) {
    cfg.apps[existingIdx] = entry;
    console.log(`Data folder: ${getDataDir()}`);
    console.log(`Updated "${id}" in config.json.`);
  } else {
    cfg.apps.push(entry);
    console.log(`Data folder: ${getDataDir()}`);
    console.log(`Added "${id}" to config.json.`);
  }
  writeRawConfig(cfg);
  process.exit(0);
}

if (command === 'remove') {
  const targetId = (positional[0] || flags.id || '').trim();
  if (!targetId) {
    console.error('Error: provide an app id to remove.');
    process.exit(1);
  }
  const cfg = readRawConfig();
  const before = cfg.apps.length;
  cfg.apps = cfg.apps.filter((a) => a.id !== targetId);
  if (cfg.apps.length === before) {
    console.error(`App "${targetId}" not found in config.json.`);
    process.exit(1);
  }
  writeRawConfig(cfg);
  console.log(`Data folder: ${getDataDir()}`);
  console.log(`Removed "${targetId}" from config.json.`);
  process.exit(0);
}

if (command === 'discover') {
  const psScript = `
Get-Process | Where-Object { $_.MainWindowTitle -and $_.Path } |
  Sort-Object ProcessName -Unique |
  Select-Object @{n='process';e={$_.ProcessName + '.exe'}}, @{n='title';e={$_.MainWindowTitle}}, @{n='path';e={$_.Path}} |
  ConvertTo-Json -Compress
`;
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { encoding: 'utf8', windowsHide: true }
  ).trim();
  if (!out) {
    console.log('[]');
  } else {
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    console.log(JSON.stringify(list, null, 2));
  }
  process.exit(0);
}

console.error(`Unknown command: ${command}`);
usage();
process.exit(1);
