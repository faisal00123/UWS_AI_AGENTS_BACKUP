import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('./data/uws.sqlite');
console.log(db.prepare("SELECT email, display_name, role, is_active, failed_login_count, locked_until FROM users").all());
