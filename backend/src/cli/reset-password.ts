import { loadConfig } from '../core/config.ts';
import { openFromConfig } from '../db/index.ts';
import { hashPassword } from '../core/password.ts';
import { nowIso } from '../core/time.ts';

const email = process.argv[2];
const password = process.env.NEW_PASSWORD;
if (!email || !password || password.length < 10) {
  console.error('Usage: NEW_PASSWORD="your-new-password" node --env-file=.env src/cli/reset-password.ts user@email.com');
  process.exit(1);
}
const config = loadConfig();
const db = openFromConfig(config);
const hash = await hashPassword(password, config.scryptN);
const result: any = await db.prepare(
  `UPDATE users SET password_hash = ?, password_changed_at = ?, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE lower(email) = lower(?)`,
).run(hash, nowIso(), nowIso(), email);
console.log(result?.changes ?? result?.rowCount ?? 'done', 'user updated:', email);
process.exit(0);
