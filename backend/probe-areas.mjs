import { readFileSync } from 'node:fs';
const env = readFileSync('.env', 'utf8');
const key = env.match(/^GEOAPIFY_API_KEY=(.+)$/m)[1].trim();
const areas = [
  ['DHA/Clifton', 67.05, 24.80],
  ['Gulshan/Johar', 67.10, 24.92],
  ['Shahrah-e-Faisal', 67.06, 24.86],
];
const cats = ['healthcare', 'education.school', 'office', 'commercial', 'catering.restaurant'];
for (const [area, lon, lat] of areas) {
  for (const cat of cats) {
    const url = 'https://api.geoapify.com/v2/places?categories=' + cat
      + '&filter=circle:' + lon + ',' + lat + ',6000'
      + '&bias=proximity:' + lon + ',' + lat
      + '&limit=50&apiKey=' + encodeURIComponent(key);
    const res = await fetch(url);
    const json = await res.json();
    const f = json.features ?? [];
    const web = f.filter(x => x.properties?.website || x.properties?.contact?.website).length;
    const ph = f.filter(x => x.properties?.phone || x.properties?.contact?.phone).length;
    console.log(area, cat, '| total', f.length, '| website', web, '| phone', ph);
  }
}
