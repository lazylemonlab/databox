import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { classify, compileRules } from '../lib/extract.js';
import { assemble } from '../lib/assemble.js';

const config = loadConfig();
const { rules } = compileRules(config.extract.rules);

test('extract rules cover the categories that were missing from OSM', () => {
  assert.deepEqual(classify({ name: 'Punawale', place: 'village' }, rules), {
    k: 'a',
    name: 'Punawale',
    type: 'place=village',
  });
  assert.equal(classify({ name: 'Shivaji Chowk', junction: 'yes', highway: 'traffic_signals' }, rules).k, 'a');
  assert.equal(classify({ name: 'Bhumkar Chowk', junction: 'yes' }, rules).type, 'junction=yes');
  assert.deepEqual(classify({ name: 'K.K. Wagh College', amenity: 'college' }, rules), {
    k: 'p',
    name: 'K.K. Wagh College',
    type: 'amenity=college',
  });
  // Existing residential behaviour is unchanged.
  assert.equal(classify({ name: 'Shri Residency', building: 'yes' }, rules).type, 'building=yes');
  assert.equal(classify({ name: 'Blue Sky', building: 'apartments' }, rules).k, 'p');
  // Unrelated tags are still ignored.
  assert.equal(classify({ name: 'Some Shop', shop: 'clothes' }, rules), null);
  assert.equal(classify({ name: 'Random Building', building: 'yes' }, rules), null);
  assert.equal(classify({ name: 'Wakad', place: 'suburb' }, rules).k, 'a');
});

test('a rule can be switched off from config', () => {
  const off = compileRules([
    { id: 'place', k: 'a', when: { place: ['village'] }, enabled: false },
  ]);
  assert.equal(classify({ name: 'Punawale', place: 'village' }, off.rules), null);
});

test('assemble applies manual overrides and merges cross-type duplicates', () => {
  const bucket = {
    id: 'pune',
    n: 'Pune & Pimpri-Chinchwad',
    displayName: 'Pune',
    kind: 'metro',
    bbox: [18.35, 73.62, 18.72, 74.05],
  };
  const fakeConfig = {
    buckets: [bucket],
    byId: new Map([['pune', bucket]]),
    aliases: { global: {}, cities: {} },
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
  };

  const features = [
    { k: 'a', name: 'Wakad', type: 'place=suburb', rich: 4, polygon: true, lat: 18.6, lon: 73.76 },
    // same society mapped twice: landuse polygon + apartment building, ~500 m apart
    { k: 'p', name: 'Atlanta', type: 'landuse=residential', rich: 4, polygon: true, lat: 18.6, lon: 73.76 },
    { k: 'p', name: 'Atlanta', type: 'building=apartments', rich: 4, polygon: true, lat: 18.6045, lon: 73.76 },
    // same type, 200 m apart -> collapsed by the 300 m radius
    { k: 'p', name: 'Rohan Abhilasha', type: 'building=yes', rich: 1, polygon: false, lat: 18.61, lon: 73.76 },
    { k: 'p', name: 'Rohan Abhilasha', type: 'building=yes', rich: 1, polygon: false, lat: 18.6118, lon: 73.76 },
    // same type, 400 m apart -> stays separate
    { k: 'p', name: 'Far Towers', type: 'building=apartments', rich: 1, polygon: false, lat: 18.62, lon: 73.76 },
    { k: 'p', name: 'Far Towers', type: 'building=apartments', rich: 1, polygon: false, lat: 18.6236, lon: 73.76 },
  ];

  const { records, stats } = assemble({ features, config: fakeConfig });
  const areas = records.filter((r) => r.k === 'a').map((r) => r.n);
  const places = records.filter((r) => r.k === 'p');

  assert.ok(areas.includes('Wakad'));
  assert.ok(areas.includes('Tarwala Nagar'), `manual area missing: ${areas.join(', ')}`);
  assert.equal(stats.manualAreas, 1);
  assert.equal(stats.manualPlaces, 1);

  assert.equal(places.filter((p) => p.n === 'Atlanta').length, 1, 'cross-type duplicate survived');
  assert.equal(places.filter((p) => p.n === 'Rohan Abhilasha').length, 1, '300 m same-type duplicate survived');
  assert.equal(places.filter((p) => p.n === 'Far Towers').length, 2, '400 m same-type pair should stay apart');

  const college = places.find((p) => p.n === 'Bhujbal Knowledge City');
  assert.ok(college, 'manual place missing');
  assert.equal(college.a, 'Pune');
  assert.equal(college.t, 'manual');
});
