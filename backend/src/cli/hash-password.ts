import { hashPassword } from '../core/password.ts';
const password = process.env.NEW_PASSWORD;
if (!password || password.length < 10) { console.error('Set NEW_PASSWORD first, minimum 10 characters'); process.exit(1); }
console.log(await hashPassword(password));
