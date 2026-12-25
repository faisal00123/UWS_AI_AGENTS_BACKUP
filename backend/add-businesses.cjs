const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('./data/uws.sqlite', { enableForeignKeyConstraints: true });
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA foreign_keys = ON;');

// Test businesses (leads) data - using minimal required fields
const businesses = [
  { display_name: 'TechCorp', normalized_name: 'techcorp', category: 'Technology', city: 'Karachi', country: 'PK', website_url: 'https://techcorp.com', discovered_at: new Date().toISOString(), source_type: 'api', stage: 'new_lead', score: 85, eligibility_state: 'eligible', qualification_status: 'unqualified', preferred_language: 'en', email_outreach_status: 'not_sent' },
  { display_name: 'Banking Solutions', normalized_name: 'bankingsolutions', category: 'Finance', city: 'Lahore', country: 'PK', website_url: 'https://bankingsolutions.com', discovered_at: new Date().toISOString(), source_type: 'csv_import', stage: 'contacted', score: 78, eligibility_state: 'eligible', qualification_status: 'unqualified', preferred_language: 'en', email_outreach_status: 'not_sent' },
  { display_name: 'Fortune Fabrics', normalized_name: 'fortunefabrics', category: 'Textiles', city: 'Karachi', country: 'PK', website_url: 'https://fabrics.com', discovered_at: new Date().toISOString(), source_type: 'excel_import', stage: 'proposal_sent', score: 65, eligibility_state: 'eligible', qualification_status: 'unqualified', preferred_language: 'en', email_outreach_status: 'not_sent' },
  { display_name: 'MediTech', normalized_name: 'meditech', category: 'Healthcare', city: 'Islamabad', country: 'PK', website_url: 'https://meditech.com', discovered_at: new Date().toISOString(), source_type: 'api', stage: 'negotiation', score: 90, eligibility_state: 'eligible', qualification_status: 'unqualified', preferred_language: 'en', email_outreach_status: 'not_sent' },
  { display_name: 'Auto Parts', normalized_name: 'autoparts', category: 'Automotive', city: 'Karachi', country: 'PK', website_url: 'https://autoparts.com', discovered_at: new Date().toISOString(), source_type: 'manual', stage: 'lost', score: 40, eligibility_state: 'eligible', qualification_status: 'unqualified', preferred_language: 'en', email_outreach_status: 'not_sent' },
  { display_name: 'Global Shipping', normalized_name: 'globalshipping', category: 'Logistics', city: 'Karachi', country: 'PK', website_url: 'https://shipping.com', discovered_at: new Date().toISOString(), source_type: 'web_search', stage: 'won', score: 100, eligibility_state: 'eligible', qualification_status: 'unqualified', preferred_language: 'en', email_outreach_status: 'not_sent' },
  { display_name: 'Pakistan Real Estate', normalized_name: 'pakistanrealestate', category: 'Real Estate', city: 'Lahore', country: 'PK', website_url: 'https://realestate.com', discovered_at: new Date().toISOString(), source_type: 'directory', stage: 'eligible_to_contact', score: 70, eligibility_state: 'eligible', qualification_status: 'unqualified', preferred_language: 'en', email_outreach_status: 'not_sent' },
];

const now = new Date();

for (const biz of businesses) {
  db.exec(`INSERT INTO businesses (display_name, normalized_name, category, city, country, website_url, discovered_at, source_type, stage, score, eligibility_state, qualification_status, preferred_language, email_outreach_status, created_at, updated_at) VALUES ('${biz.display_name}', '${biz.normalized_name}', '${biz.category}', '${biz.city}', '${biz.country}', '${biz.website_url}', '${biz.discovered_at}', '${biz.source_type}', '${biz.stage}', ${biz.score}, '${biz.eligibility_state}', '${biz.qualification_status}', '${biz.preferred_language}', '${biz.email_outreach_status}', '${now.toISOString()}', '${now.toISOString()}')`);
  WriteConsole(`Added business: ${biz.display_name} (stage: ${biz.stage}, score: ${biz.score})`);
}

WriteConsole(`\nAdded ${businesses.length} test businesses to the database.`);

// Show a sample
WriteConsole('\nSample businesses in database:');
const rows = db.prepare("SELECT id, display_name, category, city, stage, score FROM businesses LIMIT 10").all();
for (const row of rows) {
  WriteConsole(`  ID: ${row.id} | ${row.display_name} | Category: ${row.category} | City: ${row.city} | Stage: ${row.stage} | Score: ${row.score}`);
}

db.close();
WriteConsole('\nDone.');

function WriteConsole(msg) {
  process.stdout.write(msg + '\n');
}