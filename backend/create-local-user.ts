import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { hashPassword } from './src/core/password.ts';
const password = process.env.NEW_PASSWORD;
if (!password) { console.error('Set NEW_PASSWORD first'); process.exit(1); }
const db = new DatabaseSync('./data/uws.sqlite');
const now = new Date().toISOString();
const id = 'usr_' + randomBytes(12).toString('hex');
db.prepare(`INSERT INTO users (id,email,display_name,role,password_hash,password_algo,must_change_password,mfa_enabled,is_active,failed_login_count,locked_until,last_login_at,password_changed_at,created_at,updated_at)
VALUES (?,?,?,?,?,'scrypt',0,0,1,0,NULL,NULL,?,?,?)`)
.run(id,'lumenedge@gmail.com','Lumen Edge','owner',await hashPassword(password),now,now,now);
console.log('created lumenedge@gmail.com');
