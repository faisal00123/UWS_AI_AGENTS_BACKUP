import sqlite from 'sqlite';

const hash = 'scrypt$16384$8$1$CYI0NRwSMKmFydoezuj82w==$/Oodw41bwygjPapKJvNAwuNancYvzQIs1ogLb4dE5/vS4/BNF/9vQITgWWhJHSYH/Zux0fDi94eIfSS6LxhnWQ==';

async function main() {
  const database = await sqlite.open({
    filename: './data/uws.sqlite',
    driver: sqlite.Database
  });
  
  await database.run(`
    INSERT INTO users (id, email, display_name, role, password_hash, password_algo, must_change_password, is_active, failed_login_count, locked_until, last_login_at, password_changed_at, created_at, updated_at) 
    VALUES ('usr_1', 'lumenedge@gmail.com', 'Owner', 'owner', ?, 'scrypt', 0, 1, 0, null, null, datetime('now'), datetime('now'), datetime('now'))
  `, [hash]);
  
  const row = await database.get("SELECT * FROM users WHERE email = 'lumenedge@gmail.com'");
  console.log('User created:', JSON.stringify(row, null, 2));
  
  await database.close();
  console.log('Done');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});