import test from 'node:test';
import assert from 'node:assert/strict';
import { applyNameRule, mineLocalities, selectMajorLocalities } from '../lib/localities.js';
import { loadConfig } from '../lib/config.js';
import { makeAliasContext, dedupeKey } from '../lib/normalize.js';

const config = loadConfig();
const fullPipeline = config.pipeline;
const ctx = makeAliasContext({}, 'pune');
const bucket = {
  id: 'pune',
  n: 'Pune & Pimpri-Chinchwad',
  displayName: 'Pune',
  kind: 'metro',
  bbox: [18.35, 73.62, 18.72, 74.05],
};

const pipeline = {
  nameRule: {
    placeSuffixes: [
      'chowk', 'phata', 'naka', 'circle', 'junction', 'signal',
      'corner', 'bus stop', 'flyover', 'bridge', 'gate',
    ],
    localitySuffixes: ['phase', 'stage', 'extension'],
    baseRadiusM: 3000,
  },
};

function makeCity(areas, places) {
  return {
    areas: areas.map((a) => ({ k: 'a', ...a })),
    places: places.map((p) => ({ k: 'p', ...p })),
  };
}

test('name rule: "X Chowk" tagged as an area becomes a place under X', () => {
  const city = makeCity(
    [
      { n: 'Wakad', lat: 18.59831, lon: 73.76231 },
      { n: 'Wakad Chowk', lat: 18.5989, lon: 73.7629 },
    ],
    [],
  );
  const stats = { nameRulePlaces: 0 };
  applyNameRule({ city, pipeline, stats });

  assert.deepEqual(city.areas.map((a) => a.n), ['Wakad']);
  const chowk = city.places.find((p) => p.n === 'Wakad Chowk');
  assert.ok(chowk, 'chowk should move to places');
  assert.equal(chowk.k, 'p');
  assert.equal(chowk.manualParent, 'Wakad');
  assert.equal(stats.nameRulePlaces, 1);
});

test('name rule: "X Phata" as a place gets X as its parent', () => {
  const city = makeCity(
    [{ n: 'Dhayari', lat: 18.45, lon: 73.8 }],
    [{ n: 'Dhayari Phata', lat: 18.452, lon: 73.802, manualParent: null }],
  );
  const stats = { nameRulePlaces: 0 };
  applyNameRule({ city, pipeline, stats });

  assert.equal(city.places.length, 1);
  assert.equal(city.places[0].manualParent, 'Dhayari');
  assert.equal(stats.nameRulePlaces, 1);
});

test('name rule: a multi-word base ("Pimple Saudagar Chowk") is handled', () => {
  const city = makeCity(
    [
      { n: 'Pimple Saudagar', lat: 18.6, lon: 73.8 },
      { n: 'Pimple Saudagar Chowk', lat: 18.601, lon: 73.801 },
    ],
    [],
  );
  const stats = { nameRulePlaces: 0 };
  applyNameRule({ city, pipeline, stats });
  assert.deepEqual(city.areas.map((a) => a.n), ['Pimple Saudagar']);
  assert.equal(city.places[0].manualParent, 'Pimple Saudagar');
});

test('name rule: no base within the radius leaves the record untouched', () => {
  const city = makeCity(
    [
      { n: 'Wakad', lat: 18.59831, lon: 73.76231 },
      { n: 'Far Chowk', lat: 18.9, lon: 73.95 },
    ],
    [],
  );
  const stats = { nameRulePlaces: 0 };
  applyNameRule({ city, pipeline, stats });
  assert.ok(city.areas.some((a) => a.n === 'Far Chowk'), 'Far Chowk stays an area');
  assert.equal(city.places.length, 0);
  assert.equal(stats.nameRulePlaces, 0);
});

test('name rule: base must be an area (a place is never a parent)', () => {
  const city = makeCity(
    [],
    [
      { n: 'Big Mall', lat: 18.6, lon: 73.8 },
      { n: 'Big Mall Chowk', lat: 18.6005, lon: 73.8005 },
    ],
  );
  const stats = { nameRulePlaces: 0 };
  applyNameRule({ city, pipeline, stats });
  assert.equal(city.places.find((p) => p.n === 'Big Mall Chowk').manualParent, undefined);
  assert.equal(stats.nameRulePlaces, 0);
});

test('name rule: "X Phase 2" / "X Extension" stay areas under X', () => {
  const city = makeCity(
    [
      { n: 'Hinjewadi', lat: 18.5912, lon: 73.738 },
      { n: 'Hinjewadi Phase 2', lat: 18.592, lon: 73.739 },
      { n: 'Wakad', lat: 18.59831, lon: 73.76231 },
      { n: 'Wakad Extension', lat: 18.599, lon: 73.763 },
    ],
    [],
  );
  const stats = { nameRulePlaces: 0, nameRuleLocalities: 0 };
  applyNameRule({ city, pipeline, stats });
  assert.deepEqual(city.areas.map((a) => a.n).sort(), [
    'Hinjewadi',
    'Hinjewadi Phase 2',
    'Wakad',
    'Wakad Extension',
  ]);
  assert.equal(city.areas.find((a) => a.n === 'Hinjewadi Phase 2').manualParent, 'Hinjewadi');
  assert.equal(city.areas.find((a) => a.n === 'Wakad Extension').manualParent, 'Wakad');
  assert.equal(stats.nameRuleLocalities, 2);
  assert.equal(city.places.length, 0);
});

function makePlace(n, lat, lon, addr) {
  return { k: 'p', n, key: dedupeKey(n, ctx), type: 'building=yes', rich: 1, polygon: 0, lat, lon, x: [], addr: addr ?? null };
}

function makeArea(n, lat, lon, type) {
  return { k: 'a', n, key: dedupeKey(n, ctx), type: type ?? 'place=suburb', rich: 4, polygon: 1, lat, lon, x: [], addr: null };
}

test('mining: address segments with 15+ places become locality candidates', () => {
  const places = [];
  for (let i = 0; i < 20; i += 1) {
    places.push(
      makePlace(`Tower ${i}`, 18.56 + i * 0.0002, 73.78 + i * 0.0002, `Flat ${i + 1}, Near Sutarwadi, Pune, Maharashtra`),
    );
  }
  const city = { bucket, ctx, areas: [], places, postOffices: [] };
  const mined = mineLocalities({ city, pipeline: fullPipeline, existingKeys: new Set() });
  assert.deepEqual(mined.map((m) => m.name), ['Sutarwadi']);
  assert.ok(Math.abs(mined[0].lat - 18.5619) < 0.002, `lat ${mined[0].lat}`);
});

test('mining: too few mentions, a non-residential name and an existing area are skipped', () => {
  const places = [];
  for (let i = 0; i < 10; i += 1) places.push(makePlace(`A ${i}`, 18.56, 73.78, 'Tiny Lane'));
  for (let i = 0; i < 20; i += 1) places.push(makePlace(`B ${i}`, 18.57, 73.79, 'Grand Mall'));
  for (let i = 0; i < 20; i += 1) places.push(makePlace(`C ${i}`, 18.58, 73.8, 'Baner'));
  const mall = makePlace('Grand Mall', 18.57, 73.79, null);
  mall.type = 'shop=mall';
  const city = { bucket, ctx, areas: [], places: [...places, mall], postOffices: [] };
  const mined = mineLocalities({ city, pipeline: fullPipeline, existingKeys: new Set(['baner']) });
  assert.deepEqual(mined, []);
});

test('mining: a road with 50 mentions qualifies even when spread out', () => {
  const places = [];
  for (let i = 0; i < 55; i += 1) {
    places.push(makePlace(`Shop ${i}`, 18.5 + i * 0.002, 73.8, 'Baner Road'));
  }
  const city = { bucket, ctx, areas: [], places, postOffices: [] };
  const mined = mineLocalities({ city, pipeline: fullPipeline, existingKeys: new Set() });
  assert.deepEqual(mined.map((m) => m.name), ['Baner Road']);
  // placed at its densest 1 km cell, not the median of a 12 km spread
  assert.ok(mined[0].lat > 18.5 && mined[0].lat < 18.62, `lat ${mined[0].lat}`);
});

test('selection: "X Phase 2" stays a locality under X, never a major', () => {
  const hinjewadi = makeArea('Hinjewadi', 18.59275, 73.73822);
  const phase2 = makeArea('Hinjewadi Phase 2', 18.59383, 73.70791); // ~3.2 km from Hinjewadi
  const places = [];
  for (let i = 0; i < 40; i += 1) {
    places.push(makePlace(`Phase 2 Tower ${i}`, 18.5938 + (i % 10) * 0.0001, 73.7079, 'Hinjewadi Phase 2'));
  }
  const city = { bucket, ctx, areas: [hinjewadi, phase2], places, postOffices: [] };
  const stats = { nameRulePlaces: 0, nameRuleLocalities: 0 };
  applyNameRule({ city, pipeline: fullPipeline, stats });
  assert.equal(phase2.manualParent, 'Hinjewadi');
  assert.equal(stats.nameRuleLocalities, 1);

  const { majors } = selectMajorLocalities({ city, pipeline: fullPipeline, stats });
  assert.ok(!majors.includes(phase2), 'Phase 2 must not be a major');
  assert.equal(phase2.major, undefined);
});

test('selection: a heavily mentioned suburb is major; a losing chowk becomes a place', () => {
  const wakad = makeArea('Wakad', 18.59831, 73.76231);
  const farChowk = makeArea('Far Chowk', 18.9, 73.95, 'junction=yes');
  const places = [];
  for (let i = 0; i < 40; i += 1) {
    places.push(makePlace(`Wakad Tower ${i}`, 18.5983 + (i % 10) * 0.0001, 73.7623, 'Wakad'));
  }
  const city = { bucket, ctx, areas: [wakad, farChowk], places, postOffices: [] };
  const stats = {};
  const { majors } = selectMajorLocalities({ city, pipeline: fullPipeline, stats });

  assert.ok(majors.includes(wakad), 'Wakad should be a major locality');
  assert.equal(wakad.major, true);
  assert.ok(wakad.score >= 0.45, `Wakad score ${wakad.score}`);
  // the base-less chowk lost, so it is demoted to a place
  assert.ok(!city.areas.includes(farChowk));
  const demoted = city.places.find((p) => p.n === 'Far Chowk');
  assert.ok(demoted, 'Far Chowk should be a place');
  assert.equal(demoted.demoted, true);
  assert.equal(stats.demotedJunctions, 1);
});
