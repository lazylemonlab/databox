import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { classify, compileRules, alternateNames, addressText } from '../lib/extract.js';
import { assemble } from '../lib/assemble.js';

const config = loadConfig();
const compiled = compileRules(config.extract.rules, config.extract.exclude);

test('extract rules keep the widened categories and drop the excluded ones', () => {
  assert.deepEqual(classify({ name: 'Punawale', place: 'village' }, compiled), {
    k: 'a',
    name: 'Punawale',
    type: 'place=village',
  });
  assert.equal(classify({ name: 'Shivaji Chowk', junction: 'yes', highway: 'traffic_signals' }, compiled).k, 'a');
  assert.equal(classify({ name: 'Bhumkar Chowk', junction: 'yes' }, compiled).type, 'junction=yes');
  assert.deepEqual(classify({ name: 'K.K. Wagh College', amenity: 'college' }, compiled), {
    k: 'p',
    name: 'K.K. Wagh College',
    type: 'amenity=college',
  });
  // Wider extract: shops, leisure, tourism, historic, office, landuse, railway, buildings.
  assert.equal(classify({ name: 'Some Shop', shop: 'clothes' }, compiled).type, 'shop=clothes');
  assert.equal(classify({ name: 'Pune Station', railway: 'station' }, compiled).k, 'p');
  assert.equal(classify({ name: 'Shri Residency', building: 'yes' }, compiled).type, 'building=yes');
  assert.equal(classify({ name: 'Blue Sky', building: 'apartments' }, compiled).k, 'p');
  assert.equal(classify({ name: 'Kalyani Park', leisure: 'park' }, compiled).k, 'p');
  assert.equal(classify({ name: 'Wakad', place: 'suburb' }, compiled).k, 'a');
  // Excluded classes never become records, whatever other tags they carry.
  assert.equal(classify({ name: 'SBI ATM', amenity: 'atm' }, compiled), null);
  assert.equal(classify({ name: 'Public Toilet', amenity: 'toilets' }, compiled), null);
  assert.equal(classify({ name: 'Wakad Parking', amenity: 'parking', building: 'yes' }, compiled), null);
  assert.equal(classify({ name: 'Bus Shelter', highway: 'bus_stop' }, compiled), null);
  assert.equal(classify({ name: 'Some Farm', landuse: 'farmland' }, compiled), null);
  // Unrelated tags are still ignored.
  assert.equal(classify({ name: 'No Category', highway: 'residential' }, compiled), null);
});

test('classify keeps English names only and cleans junk names', () => {
  assert.equal(
    classify({ name: 'हिंजवडी', 'name:en': 'Hinjewadi', place: 'suburb' }, compiled).name,
    'Hinjewadi',
  );
  assert.equal(classify({ name: 'ओगणज', place: 'village' }, compiled), null);
  assert.equal(classify({ name: 'Punawale', place: 'village' }, compiled).name, 'Punawale');
  // URL, phone and over-long names are dropped.
  assert.equal(classify({ name: 'Shop www.example.com', shop: 'clothes' }, compiled), null);
  assert.equal(classify({ name: 'Ramesh 9876543210', shop: 'clothes' }, compiled), null);
  assert.equal(classify({ name: 'A'.repeat(61), place: 'village' }, compiled), null);
  // Emoji stripped, ALL CAPS fixed.
  assert.equal(classify({ name: 'SHREE RAM RESIDENCY 🏠', building: 'yes' }, compiled).name, 'Shree Ram Residency');
});

test('alternates and address text are kept for search and mining', () => {
  const tags = {
    name: 'Hinjewadi',
    'name:en': 'Hinjewadi',
    alt_name: 'Hinjawadi;Hinjewadi Phase 1',
    old_name: 'Hinjewadi Village',
    'addr:full': 'Flat 5, Blue Sky, Hinjewadi',
    'addr:street': 'Wakad Road',
  };
  const alts = alternateNames(tags, 'Hinjewadi');
  assert.deepEqual(alts, ['Hinjawadi', 'Hinjewadi Phase 1', 'Hinjewadi Village']);
  assert.equal(addressText(tags), 'Flat 5, Blue Sky, Hinjewadi, Wakad Road');
  assert.equal(addressText({}), null);
});

test('a rule can be switched off from config', () => {
  const off = compileRules([
    { id: 'place', k: 'a', when: { place: ['village'] }, enabled: false },
  ]);
  assert.equal(classify({ name: 'Punawale', place: 'village' }, off), null);
});

function fakeConfig() {
  const bucket = {
    id: 'pune',
    n: 'Pune & Pimpri-Chinchwad',
    displayName: 'Pune',
    kind: 'metro',
    bbox: [18.35, 73.62, 18.72, 74.05],
  };
  return {
    buckets: [bucket],
    byId: new Map([['pune', bucket]]),
    aliases: { global: {}, cities: {} },
    pipeline: config.pipeline,
    places: config.places,
    brands: config.brands,
    cityOverrides: new Map([
      [
        'pune',
        {
          displayName: 'Pune',
          names: {},
          displayTokens: {},
          tokenAliases: {},
          dropTokens: [],
          addAreas: [{ n: 'Tarwala Nagar', lat: 18.5, lon: 73.7 }],
          addPlaces: [{ n: 'Bhujbal Knowledge City', lat: 18.51, lon: 73.71, a: 'Pune' }],
        },
      ],
    ]),
    findBucket: (lat, lon) => (lat >= 18.35 && lat <= 18.72 && lon >= 73.62 && lon <= 74.05 ? bucket : null),
    findBuckets: (lat, lon) => (lat >= 18.35 && lat <= 18.72 && lon >= 73.62 && lon <= 74.05 ? [bucket] : []),
  };
}

test('assemble merges similar duplicates within the v2 radii and never merges numbers', () => {
  const features = [
    { k: 'a', name: 'Wakad', type: 'place=suburb', rich: 4, polygon: true, lat: 18.6, lon: 73.76 },
    // ~100 m apart, 85%+ similar -> merged
    { k: 'p', name: 'Rohan Abhilasha', type: 'building=apartments', rich: 1, polygon: false, lat: 18.61, lon: 73.76 },
    { k: 'p', name: 'Rohan Abhilash', type: 'building=apartments', rich: 1, polygon: false, lat: 18.6108, lon: 73.76 },
    // same name, 500 m apart: outside the 200 m place radius -> stays apart
    { k: 'p', name: 'Far Towers', type: 'building=apartments', rich: 1, polygon: false, lat: 18.62, lon: 73.76 },
    { k: 'p', name: 'Far Towers', type: 'building=apartments', rich: 1, polygon: false, lat: 18.6245, lon: 73.76 },
    // same place, 95% similar, but the numbers differ -> never merged
    { k: 'p', name: 'Hinjewadi Phase 1', type: 'landuse=residential', rich: 1, polygon: true, lat: 18.59, lon: 73.73 },
    { k: 'p', name: 'Hinjewadi Phase 2', type: 'landuse=residential', rich: 1, polygon: true, lat: 18.5905, lon: 73.73 },
    // not in any keep class and no near mentions -> dropped by the section 7 filter
    { k: 'p', name: 'Random Building', type: 'building=yes', rich: 1, polygon: false, lat: 18.6, lon: 73.761 },
  ];

  const { records, stats } = assemble({ features, config: fakeConfig() });
  const areas = records.filter((r) => r.k === 'a').map((r) => r.n);
  const places = records.filter((r) => r.k === 'p');

  assert.ok(areas.includes('Wakad'));
  assert.ok(areas.includes('Tarwala Nagar'), `manual area missing: ${areas.join(', ')}`);
  assert.equal(stats.manualAreas, 1);
  assert.equal(stats.manualPlaces, 1);

  assert.equal(places.filter((p) => p.n.startsWith('Rohan Abhilash')).length, 1, 'similar pair survived');
  assert.equal(places.filter((p) => p.n === 'Far Towers').length, 2, 'pair 500 m apart should stay apart');
  assert.equal(places.filter((p) => p.n.startsWith('Hinjewadi Phase')).length, 2, 'differing numbers merged');
  // §7 filter: a plain building=yes outside every keep class is dropped
  assert.ok(!places.some((p) => p.n === 'Random Building'), 'building=yes noise survived');
  assert.equal(stats.droppedPlaces, 1);
  // §7 score: residential class weight 1.0 -> 30 (no near mentions, polygon or wikidata)
  assert.equal(places.find((p) => p.n === 'Far Towers').s, 30);

  const college = places.find((p) => p.n === 'Bhujbal Knowledge City');
  assert.ok(college, 'manual place missing');
  // §2: the city is never a record; a place gets the nearest major locality.
  assert.ok(['Wakad', 'Hinjewadi'].includes(college.a), `unexpected parent ${college.a}`);
  // v2 record shape: no `t`; a manual place keeps its manual class weight (30)
  assert.equal(college.t, undefined);
  assert.equal(college.s, 30);
});

test('assemble copies a point into every metro bucket that claims it', () => {
  const pune = { id: 'pune', n: 'Pune & Pimpri-Chinchwad', displayName: 'Pune', kind: 'metro', bbox: [18.35, 73.62, 18.72, 74.05] };
  const mumbai = { id: 'mumbai', n: 'Mumbai Metropolitan Region', displayName: 'Mumbai', kind: 'metro', bbox: [18.85, 72.7, 19.45, 73.25] };
  const mhRest = { id: 'mh-rest', n: 'Maharashtra (other)', displayName: 'Maharashtra (other)', kind: 'state', bbox: [15.6, 72.6, 22.1, 80.9] };
  const cfg = {
    buckets: [pune, mumbai, mhRest],
    byId: new Map([['pune', pune], ['mumbai', mumbai], ['mh-rest', mhRest]]),
    aliases: { global: {}, cities: {} },
    pipeline: config.pipeline,
    cityOverrides: new Map(),
    findBucket: () => null,
    // one point inside both metro boxes (as bhiwandi sits inside mumbai)
    findBuckets: () => [pune, mumbai],
  };
  const features = [
    { k: 'a', name: 'Wakad', type: 'place=suburb', rich: 4, polygon: true, lat: 18.6, lon: 73.76 },
  ];
  const { records, stats } = assemble({ features, config: cfg });
  assert.deepEqual(records.map((r) => r.c).sort(), ['mumbai', 'pune']);
  assert.equal(stats.metroCopies, 1);
});
