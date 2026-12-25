const { randomBytes } = require('node:crypto');

const password = 'lumenedge001@';
const N = 16384;
const R = 8;
const P = 1;
const salt = randomBytes(16);
const key = require('node:crypto').scryptSync(password, salt, 64, { N, r: R, p: P, maxmem: Math.max(32 * 1024 * 1024, 256 * N * R * 2) });
const hash = `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
console.log('Hash:', hash);

// Also show the SQL insert
console.log('\nSQL:');
console.log(`INSERT INTO users (id, email, display_name, role, password_hash, password_algo, must_change_password, is_active, failed_login_count, locked_until, last_login_at, password_changed_at, created_at, updated_at) VALUES ('usr_1', 'lumenedge@gmail.com', 'Owner', 'owner', '${hash}', 'scrypt', 0, 1, 0, null, null, '${new Date().toISOString()}', '${new Date().toISOString()}', '${new Date().toISOString()}');`);