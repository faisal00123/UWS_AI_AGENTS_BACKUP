import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('./data/uws.sqlite');
const result = db.prepare("UPDATE schema_migrations SET checksum = ? WHERE name = ?")
  .run('66438e3bfa7f4be1162cb5f1dd59afbd', '016_sales_remarks.sql');
console.log(result);
