import { openFromConfig } from './src/db/index.ts';
import { loadConfig } from './src/core/config.ts';
const config = loadConfig();
const db = openFromConfig(config);
const row = db.prepare('SELECT * FROM users').all();
console.log('Users:', JSON.stringify(row, null, 2));
db.close().finally(() => process.exit(0));