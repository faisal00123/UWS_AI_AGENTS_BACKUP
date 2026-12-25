# Create the user lumenedge@gmail.com with password lumenedge001@
$hash = 'scrypt$16384$8$1$CYI0NRwSMKmFydoezuj82w==$/Oodw41bwygjPapKJvNAwuNancYvzQIs1ogLb4dE5/vS4/BNF/9vQITgWWhJHSYH/Zux0fDi94eIfSS6LxhnWQ=='

# Use ts-node or tsx to run TypeScript
# Actually, let's just use the Node.js ESM approach with the backend's password module
$command = '
import { openFromConfig } from "./src/db/index.ts";
import { loadConfig } from "./src/core/config.ts";

const config = loadConfig();
const db = openFromConfig(config);

const hash = "scrypt$16384$8$1$CYI0NRwSMKmFydoezuj82w==$/Oodw41bwygjPapKJvNAwuNancYvzQIs1ogLb4dE5/vS4/BNF/9vQITgWWhJHSYH/Zux0fDi94eIfSS6LxhnWQ==";

await db.prepare(
  `INSERT INTO users (id, email, display_name, role, password_hash, password_algo, must_change_password, is_active, failed_login_count, locked_until, last_login_at, password_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
).run(
  "usr_1",
  "lumenedge@gmail.com",
  "Owner",
  "owner",
  hash,
  "scrypt",
  0,
  1,
  0,
  null,
  null,
  new Date().toISOString(),
  new Date().toISOString()
);

const row = db.prepare("SELECT * FROM users WHERE email = ?").get("lumenedge@gmail.com");
console.log("User created:");
console.log(JSON.stringify(row, null, 2));

db.close().finally(() => process.exit(0));
'

# Try running with node and --input-type
node --input-type=module -e "$command" 2>&1