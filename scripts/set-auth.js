import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listAuthUsers, removeAuthUser, saveAuthFile } from '../lib/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_PATH = path.resolve(__dirname, '..', 'auth.json');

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

if (first === '--list' || first === 'list') {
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
    removeAuthUser(AUTH_PATH, second);
    console.log(`Removed user "${second.trim()}" from auth.json.`);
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
console.log(`${saved.action === 'updated' ? 'Updated' : 'Added'} credentials for ID "${username}" in auth.json.`);
console.log('Changes take effect automatically (no restart required).');
