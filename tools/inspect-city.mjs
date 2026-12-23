// GENERIC reviewer — inspect the TRANSFORMED output before promoting.
//   node tools/inspect-city.mjs pune            summary + duplicate check
//   node tools/inspect-city.mjs pune --list     also print every place name
//   node tools/inspect-city.mjs pune --grep hnj  filter names by regex
import { readFileSync } from 'node:fs';
import { cityPaths, resolveCity } from './lib/city.mjs';

const city = resolveCity();
const P = cityPaths(city);
const t = JSON.parse(readFileSync(P.transformed, 'utf8'));
const places = t.places ?? [];
const names = places.map((p) => p.name);
const ids = places.map((p) => p.id);

const dups = names.filter((n, i) => names.indexOf(n) !== i);
const lower = names.map((n) => n.toLowerCase());
const caseDups = names.filter((n, i) => lower.indexOf(n.toLowerCase()) !== i);
const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
const missingPoints = places
  .filter((p) => !Number.isFinite(p.lat) || !Number.isFinite(p.lon))
  .map((p) => p.name);
const badIds = places.filter((p) => typeof p.id !== 'string' || !p.id).map((p) => p.name);
const badSources = places
  .filter((p) => p.source !== 'osm' && p.source !== 'user')
  .map((p) => p.name);

console.log(`city      ${t.city}, ${t.state} (${t.country?.code})`);
console.log(`places    ${places.length}  (file placeCount ${t.placeCount})`);
console.log(`place ids ${dupIds.length ? JSON.stringify(dupIds) : 'unique'}`);
console.log(`missing id ${badIds.length ? JSON.stringify(badIds) : 'none'}`);
console.log(
  `missing point ${missingPoints.length ? `${missingPoints.length} (${missingPoints.join(' | ')})` : 'none'}`,
);
console.log(`sources   ${badSources.length ? `unexpected on ${JSON.stringify(badSources)}` : 'osm | user only'}`);
console.log(`duplicates ${dups.length ? JSON.stringify(dups) : 'none'}`);
console.log(`case-dups  ${caseDups.length ? JSON.stringify(caseDups) : 'none'}`);
console.log(`updated   ${t.updatedAt}`);
console.log(`source    ${t.source}`);

const grepIdx = process.argv.indexOf('--grep');
if (grepIdx > -1) {
  const re = new RegExp(process.argv[grepIdx + 1], 'i');
  console.log(`\nmatching /${process.argv[grepIdx + 1]}/i:\n  ${names.filter((n) => re.test(n)).join(' | ')}`);
}
if (process.argv.includes('--list')) {
  console.log('\n' + names.join(' | '));
}
const strictFailure =
  process.argv.includes('--strict') && (missingPoints.length || badIds.length || badSources.length);
if (dups.length || caseDups.length || dupIds.length || strictFailure) {
  process.exitCode = 1;
}
