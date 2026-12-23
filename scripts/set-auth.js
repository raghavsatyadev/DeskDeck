import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listAuthUsers, removeAuthUser, saveAuthFile } from '../lib/auth.js';
import { removeUserPasskeys } from '../lib/webauthn.js';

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

const args = process.argv.slice(2);
const [first, second] = args;

function usage() {
  console.error(`Usage:
  npm run set-auth -- <id> <password>     Add or update a user
  npm run set-auth -- <id> --stdin        Read password from stdin (avoids shell history)
  npm run set-auth -- --list              List configured users
  npm run set-auth -- --remove <id>       Remove a user`);
}

if (!first || first === '--help' || first === '-h') {
  usage();
  process.exit(first ? 0 : 1);
}

const DATA_DIR = resolveDataDir();
const AUTH_PATH = process.env.DESKDECK_AUTH_PATH || path.join(DATA_DIR, 'auth.json');
const PASSKEYS_PATH = process.env.DESKDECK_PASSKEYS_PATH || path.join(DATA_DIR, 'passkeys.json');

if (first === '--list' || first === 'list') {
  console.log(`Data folder: ${DATA_DIR}`);
  const users = listAuthUsers(AUTH_PATH);
  if (users.length === 0) {
    console.log('No users configured in auth.json yet.');
  } else {
    console.log(`Configured users (${users.length}):`);
    for (const u of users) console.log(`  - ${u}`);
  }
  process.exit(0);
}

if (first === '--remove' || first === 'remove') {
  if (!second) {
    console.error('Error: provide a user ID to remove.');
    usage();
    process.exit(1);
  }
  try {
    console.log(`Data folder: ${DATA_DIR}`);
    removeAuthUser(AUTH_PATH, second);
    const removedPasskeys = removeUserPasskeys(PASSKEYS_PATH, second);
    console.log(`Removed user "${second.trim()}" from auth.json.`);
    if (removedPasskeys > 0) {
      console.log(`Removed ${removedPasskeys} passkey(s) for "${second.trim()}".`);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  process.exit(0);
}

const username = first.trim();
const password = second === '--stdin'
  ? fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '')
  : second;

if (!username || !password) {
  usage();
  process.exit(1);
}

if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(username)) {
  console.error('User ID must be 1-32 characters (letters, digits, dot, underscore, or hyphen).');
  process.exit(1);
}

if (password.length < 8) {
  console.error('Password must be at least 8 characters.');
  process.exit(1);
}

const saved = saveAuthFile(AUTH_PATH, username, password);
console.log(`Data folder: ${DATA_DIR}`);
console.log(`${saved.action === 'updated' ? 'Updated' : 'Added'} credentials for ID "${username}" in auth.json.`);
console.log('Changes take effect automatically (no restart required).');
