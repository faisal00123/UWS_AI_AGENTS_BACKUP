import { readFileSync } from 'node:fs';
const env = readFileSync('.env', 'utf8');
const key = env.match(/^GEOAPIFY_API_KEY=(.+)$/m)[1].trim();
const url = 'https://api.geoapify.com/v2/places?categories=catering.restaurant'
  + '&filter=circle:67.0011,24.8608,25000&bias=proximity:67.0011,24.8608'
  + '&limit=20&apiKey=' + encodeURIComponent(key);
const res = await fetch(url);
const json = await res.json();
const feats = json.features ?? [];
console.log('status', res.status, 'features', feats.length);
for (const f of feats.slice(0, 5)) {
  const p = f.properties ?? {};
  console.log(p.name, '| keys:', Object.keys(p).join(','));
  console.log('  website:', p.website ?? p.contact?.website ?? null,
    '| phone:', p.phone ?? p.contact?.phone ?? null);
}
console.log('with website:', feats.filter(f => f.properties?.website || f.properties?.contact?.website).length);
console.log('with phone:', feats.filter(f => f.properties?.phone || f.properties?.contact?.phone).length);
