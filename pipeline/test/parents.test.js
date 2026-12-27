import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { makeAliasContext, dedupeKey } from '../lib/normalize.js';
import { assignParents, parseParent } from '../lib/parents.js';

const config = loadConfig();
const pipeline = config.pipeline;
const ctx = makeAliasContext({}, 'pune');
const bucket = {
  id: 'pune',
  n: 'Pune & Pimpri-Chinchwad',
  displayName: 'Pune',
  kind: 'metro',
  bbox: [18.35, 73.62, 18.72, 74.05],
};

function area(n, lat, lon, extra = {}) {
  return {
    k: 'a',
    n,
    key: dedupeKey(n, ctx),
    type: 'place=suburb',
    rich: 4,
    polygon: 1,
    lat,
    lon,
    x: [],
    addr: null,
    ...extra,
  };
}

function place(n, lat, lon, extra = {}) {
  return {
    k: 'p',
    n,
    key: dedupeKey(n, ctx),
    type: 'building=yes',
    rich: 1,
    polygon: 0,
    lat,
    lon,
    x: [],
    addr: null,
    ...extra,
  };
}

function makeCity(areas, places) {
  return { bucket, ctx, areas, places, postOffices: [] };
}

test('address vote beats the nearest major when the neighbours name it', () => {
  const pashan = area('Pashan', 18.545, 73.79, { major: true });
  const baner = area('Baner', 18.556, 73.79, { major: true });
  const sutarwadi = area('Sutarwadi', 18.542, 73.79);
  const places = [];
  for (let i = 0; i < 10; i += 1) {
    places.push(place(`Sutarwadi Tower ${i}`, 18.5422 + i * 0.0001, 73.79, { addr: 'Baner' }));
  }
  // a place with no address: rule 3 picks the nearest locality (Sutarwadi)
  const home = place('Sutarwadi Home', 18.5421, 73.7901);
  const city = makeCity([pashan, baner, sutarwadi], [...places, home]);
  assignParents({ city, pipeline, majors: [pashan, baner] });

  // Pashan is ~330 m away, Baner ~1.5 km, but the addresses say Baner.
  assert.equal(sutarwadi.a, 'Baner');
  assert.equal(pashan.a, undefined);
  assert.equal(baner.a, undefined);
  // Rule 2: the place's own address names Baner (a locality within 2 km).
  assert.equal(places[0].a, 'Baner');
  // Rule 3: under a non-major locality -> "locality, major".
  assert.equal(home.a, 'Sutarwadi, Baner');
});

test('address vote needs 5 mentions and a 30% share', () => {
  const pashan = area('Pashan', 18.545, 73.79, { major: true });
  const baner = area('Baner', 18.556, 73.79, { major: true });
  const sutarwadi = area('Sutarwadi', 18.542, 73.79);
  const places = [];
  // 4 mentions of Baner among 20 places: below the 5-mention floor
  for (let i = 0; i < 4; i += 1) {
    places.push(place(`Sutarwadi Tower ${i}`, 18.5422 + i * 0.0001, 73.79, { addr: 'Baner' }));
  }
  for (let i = 4; i < 20; i += 1) {
    places.push(place(`Sutarwadi Home ${i}`, 18.5422 + i * 0.0001, 73.79, { addr: 'Pashan' }));
  }
  const city = makeCity([pashan, baner, sutarwadi], places);
  assignParents({ city, pipeline, majors: [pashan, baner] });
  assert.equal(sutarwadi.a, 'Pashan');
});

test('nearest locality within 1 km, then nearest major within 5 km', () => {
  const wakad = area('Wakad', 18.59831, 73.76231, { major: true });
  const hinjewadi = area('Hinjewadi', 18.5912, 73.738, { major: true });
  const near = place('Wakad Towers', 18.5985, 73.7625);
  // ~6.7 km from Wakad, ~8 km from Hinjewadi: beyond the 5 km radius -> rule 6
  const far = place('Far Tower', 18.55, 73.8);
  const city = makeCity([wakad, hinjewadi], [near, far]);
  assignParents({ city, pipeline, majors: [wakad, hinjewadi] });
  assert.equal(near.a, 'Wakad');
  assert.equal(far.a, 'Wakad');
});

test('rule 6 writes the plain nearest major name (no "Near" prefix)', () => {
  const wakad = area('Wakad', 18.59831, 73.76231, { major: true });
  const remote = place('Remote Tower', 18.68, 73.9);
  const city = makeCity([wakad], [remote]);
  assignParents({ city, pipeline, majors: [wakad] });
  assert.equal(remote.a, 'Wakad');
});

test('a place is never a parent and the city name is only a last resort', () => {
  const mall = place('Big Mall', 18.6, 73.76);
  const shop = place('Small Shop', 18.6005, 73.7605);
  const city = makeCity([], [mall, shop]);
  assignParents({ city, pipeline, majors: [] });
  assert.equal(shop.a, 'Pune');
  assert.ok(![mall.n, shop.n].includes(shop.a));
});

test('parseParent handles area names that contain commas', () => {
  const areaNames = new Set(['Gorakhpur, Jabalpur', 'Foo, Bar', 'X']);
  const majorNames = new Set(['Gorakhpur, Jabalpur', 'X']);
  assert.deepEqual(parseParent('Gorakhpur, Jabalpur', areaNames, majorNames), ['Gorakhpur, Jabalpur']);
  assert.deepEqual(parseParent('Foo, Bar, X', areaNames, majorNames), ['Foo, Bar', 'X']);
  assert.deepEqual(parseParent('X', areaNames, majorNames), ['X']);
  assert.equal(parseParent('Nowhere', areaNames, majorNames), null);
  assert.equal(parseParent('Foo, X', areaNames, majorNames), null, '"Foo" is not an area');
});

test('the name rule parent wins over the address vote for places', () => {
  const wakad = area('Wakad', 18.59831, 73.76231, { major: true });
  const baner = area('Baner', 18.556, 73.79, { major: true });
  const chowk = place('Wakad Chowk', 18.5989, 73.7629, { manualParent: 'Wakad', addr: 'Baner' });
  const city = makeCity([wakad, baner], [chowk]);
  assignParents({ city, pipeline, majors: [wakad, baner] });
  assert.equal(chowk.a, 'Wakad');
});
