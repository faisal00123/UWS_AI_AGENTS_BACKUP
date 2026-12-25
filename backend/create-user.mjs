import { openFromConfig } from './src/db/index.ts';
import { loadConfig } from './src/core/config.ts';
import { randomBytes } from 'node:crypto';

const config = loadConfig();

// Generate scrypt hash for the password
const password = 'lumenedge001@';
const N = config.scryptN;
const salt = randomBytes(16);
const KEY_LEN = 64;
const R = 8;
const P = 1;

// Use the same scrypt function as the password module
const { scrypt } = await import('node:crypto');
const key = await scrypt(password, salt.toString('hex'), KEY_LEN, { N, r: R, p: P, maxmem: Math.max(32 * 1024 * 1024, 256 * N * R * 2) });
const hash = `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
console.log('Generated hash:', hash);

// Insert user
const db = openFromConfig(config);
const id = 'usr_1';
await db.prepare(
  `INSERT INTO users (id, email, display_name, role, password_hash, password_algo, must_change_password, is_active, failed_login_count, locked_until, last_login_at, password_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [id, 'lumenedge@gmail.com', 'Owner', 'owner', hash, 'scrypt', 0, 1, 0, null, null, new Date().toISOString(), new Date().toISOString()]
).run();
console.log('User created successfully');

const row = db.prepare('SELECT * FROM users WHERE email = ?').get('lumenedge@gmail.com');
console.log('User:', JSON.stringify(row, null, 2));

db.close().finally(() => process.exit(0));