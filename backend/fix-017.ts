import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('./data/uws.sqlite');
console.log(db.prepare("UPDATE schema_migrations SET checksum = ? WHERE name = ?").run('88eb78bf452795c25815706342f9e9dd', '017_notification_user.sql'));
