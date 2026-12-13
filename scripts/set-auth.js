import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveAuthFile } from '../lib/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_PATH = path.resolve(__dirname, '..', 'auth.json');

const [username, password] = process.argv.slice(2);

if (!username || !password) {
  console.error('Usage: npm run set-auth -- <id> <password>');
  process.exit(1);
}

if (password.length < 4) {
  console.error('Password should be at least 4 characters.');
  process.exit(1);
}

saveAuthFile(AUTH_PATH, username.trim(), password);
console.log(`Saved credentials for ID "${username.trim()}" in auth.json.`);
console.log('Restart DeskDeck if it is currently running so the new credentials take effect.');
