import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('./data/uws.sqlite', { readOnly: true });
console.log('analyses by status:');
console.log(db.prepare('SELECT status, COUNT(*) n FROM website_analyses GROUP BY status').all());
console.log('distinct businesses analyzed:');
console.log(db.prepare('SELECT COUNT(DISTINCT business_id) n FROM website_analyses').get());
console.log('sample website leads, no email:');
console.log(db.prepare(`
  SELECT b.display_name, b.website_url, b.email,
         a.status, a.mailto_links, a.has_contact_page, a.error_message
  FROM businesses b
  LEFT JOIN website_analyses a ON a.business_id = b.id
  WHERE b.website_url IS NOT NULL AND b.website_url <> ''
  LIMIT 15
`).all());
console.log('duplicate names:');
console.log(db.prepare(`
  SELECT normalized_name, COUNT(*) n FROM businesses
  GROUP BY normalized_name HAVING n > 1 ORDER BY n DESC LIMIT 10
`).all());
