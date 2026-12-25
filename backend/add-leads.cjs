const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync('./data/uws.sqlite', { enableForeignKeyConstraints: true });
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA foreign_keys = ON;');

// Test leads data
const leads = [
  { display_name: 'TechCorp Inc', category: 'Technology', city: 'Karachi', email: 'contact@techcorp.com', phone_e164: '+923001111111', website_url: 'https://techcorp.com', address: 'Block 16, Gulshan-e-Iqbal, Karachi', stage: 'new', source_type: 'import', discovered_at: new Date().toISOString(), score: 85 },
  { display_name: 'Banking Solutions PK', category: 'Finance', city: 'Lahore', email: 'info@bankingsolutions.com.pk', phone_e164: '+923002222222', website_url: 'https://bankingsolutions.com.pk', address: 'Mall Road, Lahore', stage: 'contacted', source_type: 'import', discovered_at: new Date(Date.now() - 86400000).toISOString(), score: 78 },
  { display_name: 'Fortune Fabrics', category: 'Textiles', city: 'Karachi', email: 'sales@fortunefabrics.com', phone_e164: '+923003333333', website_url: 'https://fortunefabrics.com', address: 'Suit 5, Karimabad, Karachi', stage: 'proposal', source_type: 'import', discovered_at: new Date(Date.now() - 172800000).toISOString(), score: 65 },
  { display_name: 'MediTech Health', category: 'Healthcare', city: 'Islamabad', email: 'contact@meditech.com.pk', phone_e164: '+923004444444', website_url: 'https://meditech.com.pk', address: 'F-8 Markaz, Islamabad', stage: 'negotiation', source_type: 'import', discovered_at: new Date(Date.now() - 259200000).toISOString(), score: 90 },
  { display_name: 'Auto Parts Ltd', category: 'Automotive', city: 'Karachi', email: 'sales@autoparts.com.pk', phone_e164: '+923005555555', website_url: 'https://autoparts.com.pk', address: 'Johar Town, Lahore', stage: 'closed_lost', source_type: 'import', discovered_at: new Date(Date.now() - 345600000).toISOString(), score: 40 },
];

const now = new Date();
const baseScore = 50;

for (const lead of leads) {
  const score = baseScore + Math.floor(Math.random() * 40);
  const discovered = new Date(Date.now() - Math.floor(Math.random() * 90000000000));
  
  db.exec(`
    INSERT INTO leads (display_name, category, city, email, phone_e164, website_url, address, stage, source_type, score, discovered_at, created_at, updated_at)
    VALUES ('${lead.display_name}', '${lead.category}', '${lead.city}', '${lead.email}', '${lead.phone_e164}', '${lead.website_url}', '${lead.address}', '${lead.stage}', '${lead.source_type}', ${lead.score}, '${discovered.toISOString()}', '${now.toISOString()}', '${now.toISOString()}')
  `);
  WriteConsole(`Added lead: ${lead.display_name} (score: ${lead.score})`);
}

WriteConsole(`\nAdded ${leads.length} test leads to the database.`);

// Also add some leads with different stages
WriteConsole('\nSample leads now in database:');
const rows = db.prepare('SELECT id, display_name, stage, score, city FROM leads LIMIT 10').all();
for (const row of rows) {
  WriteConsole(`  ID: ${row.id} | ${row.display_name} | Stage: ${row.stage} | Score: ${row.score} | City: ${row.city}`);
}

db.close();
WriteConsole('Done.');

function WriteConsole(msg) {
  process.stdout.write(msg + '\n');
}