import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { writePbf } from './pbf-writer.js';
import { runBuild } from '../commands/build.js';
import { runValidate } from '../commands/validate.js';
import { runUpload } from '../commands/upload.js';

/** Pune fixture: twin-city areas, alias merge, dedupe, parent rules. */
function puneFixture(file) {
  const nodes = [
    { id: 101, lat: 18.59831, lon: 73.76231, tags: { place: 'suburb', name: 'Wakad' } },
    { id: 102, lat: 18.5912, lon: 73.738, tags: { place: 'suburb', name: 'Hinjewadi' } },
    { id: 103, lat: 18.5642, lon: 73.7776, tags: { place: 'suburb', name: 'Baner' } },
    { id: 104, lat: 18.575, lon: 73.769, tags: { place: 'suburb', name: 'Balewadi' } },
    {
      id: 105,
      lat: 18.5913,
      lon: 73.7382,
      tags: { building: 'yes', name: 'Blue Sky Apartments', 'addr:suburb': 'Hinjewadi' },
    },
    { id: 106, lat: 18.5985, lon: 73.7625, tags: { building: 'yes', name: 'Wakad Towers' } },
    { id: 107, lat: 18.4, lon: 73.65, tags: { landuse: 'residential', name: 'Far Flung Enclave' } },
    { id: 108, lat: 20.0, lon: 78.0, tags: { place: 'suburb', name: 'Outsider' } },
    { id: 109, lat: 43.73, lon: 7.42, tags: { place: 'suburb', name: 'Foreign Place' } },
    // way 201 polygon (Shree Residency)
    { id: 301, lat: 18.5984, lon: 73.7624, tags: {} },
    { id: 302, lat: 18.5984, lon: 73.7626, tags: {} },
    { id: 303, lat: 18.5986, lon: 73.7626, tags: {} },
    { id: 304, lat: 18.5986, lon: 73.7624, tags: {} },
    { id: 305, lat: 18.5984, lon: 73.7624, tags: {} },
    // way 202 polygon (Shri Residency CHS) ~15 m away from way 201
    { id: 311, lat: 18.5985, lon: 73.7625, tags: {} },
    { id: 312, lat: 18.5985, lon: 73.7627, tags: {} },
    { id: 313, lat: 18.5987, lon: 73.7627, tags: {} },
    { id: 314, lat: 18.5987, lon: 73.7625, tags: {} },
    { id: 315, lat: 18.5985, lon: 73.7625, tags: {} },
    // relation 401 ring around Magarpatta City
    { id: 321, lat: 18.509, lon: 73.927, tags: {} },
    { id: 322, lat: 18.509, lon: 73.929, tags: {} },
    { id: 323, lat: 18.511, lon: 73.929, tags: {} },
    { id: 324, lat: 18.511, lon: 73.927, tags: {} },
  ];

  const ways = [
    { id: 201, refs: [301, 302, 303, 304, 305], tags: { building: 'apartments', name: 'Shree Residency' } },
    { id: 202, refs: [311, 312, 313, 314, 315], tags: { building: 'apartments', name: 'Shri Residency CHS' } },
    { id: 203, refs: [321, 322, 323], tags: {} },
    { id: 204, refs: [323, 324, 321], tags: {} },
  ];

  const relations = [
    {
      id: 401,
      members: [
        { type: 'way', ref: 203, role: 'outer' },
        { type: 'way', ref: 204, role: 'outer' },
      ],
      tags: { type: 'multipolygon', place: 'neighbourhood', name: 'Magarpatta City' },
    },
  ];

  return writePbf(file, { nodes, ways, relations });
}

function readLatest(out) {
  return JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8'));
}

function readIndex(out) {
  const latest = readLatest(out);
  return JSON.parse(fs.readFileSync(path.join(out, ...latest.index.split('/')), 'utf8'));
}

function readCity(out, cityId) {
  const entry = readIndex(out).cities.find((c) => c.id === cityId);
  if (!entry) return [];
  const buf = fs.readFileSync(path.join(out, ...entry.file.split('/')));
  return JSON.parse(zlib.gunzipSync(buf).toString('utf8')).records;
}

test('build + validate for the pune bucket only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');

  const { release, result } = await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });
  assert.equal(release, 'v-test');
  assert.equal(result.counts.buckets, 1);

  const index = readIndex(out);
  assert.equal(index.release, 'v-test');
  assert.equal(index.partial, true);
  assert.equal(index.city_filter, 'pune');
  assert.deepEqual(index.cities.map((c) => c.id), ['pune']);
  assert.equal(index.cities[0].name, 'Pune');
  assert.equal(index.cities[0].count, 9);

  const records = readCity(out, 'pune');
  const areas = records.filter((r) => r.k === 'a');
  const places = records.filter((r) => r.k === 'p');

  assert.deepEqual(areas.map((r) => r.n).sort(), ['Balewadi', 'Baner', 'Hinjewadi', 'Magarpatta City', 'Wakad']);
  assert.equal(places.length, 4, `places: ${places.map((p) => p.n).join(', ')}`);

  // v2 record shape: no `t`, integer `s`
  for (const r of records) {
    assert.equal(r.t, undefined, 't should be dropped');
    assert.ok(Number.isInteger(r.s) && r.s >= 0 && r.s <= 100, `bad s on ${r.n}: ${r.s}`);
  }

  // alias merge + dedupe: exactly one of the two residency records survives
  const residency = places.filter((p) => /residency/i.test(p.n));
  assert.equal(residency.length, 1);
  assert.equal(residency[0].n, 'Shree Residency');
  assert.equal(residency[0].a, 'Wakad');

  // parent area from addr:suburb, through the alias table
  const blueSky = places.find((p) => p.n === 'Blue Sky Apartments');
  assert.equal(blueSky.a, 'Hinjewadi');
  assert.equal(blueSky.c, 'pune');

  const towers = places.find((p) => p.n === 'Wakad Towers');
  assert.equal(towers.a, 'Wakad');

  const far = places.find((p) => p.n === 'Far Flung Enclave');
  assert.ok(areas.some((a) => a.n === far.a), `unexpected parent ${far.a}`);

  assert.ok(!records.some((r) => r.n === 'Outsider'));
  assert.ok(!records.some((r) => r.n === 'Foreign Place'));

  const magarpatta = areas.find((a) => a.n === 'Magarpatta City');
  assert.ok(Math.abs(magarpatta.g[0] - 18.51) < 1e-4, `lat ${magarpatta.g[0]}`);
  assert.ok(Math.abs(magarpatta.g[1] - 73.928) < 1e-4, `lon ${magarpatta.g[1]}`);

  for (const p of places) assert.ok(typeof p.a === 'string' && p.a.length > 0);
  // §2 hierarchy: major localities have no `a`; every other area has one.
  const majors = areas.filter((a) => a.a === undefined).map((a) => a.n);
  assert.deepEqual(majors.sort(), ['Balewadi', 'Baner', 'Hinjewadi', 'Wakad']);
  assert.equal(areas.find((a) => a.n === 'Magarpatta City').a, 'Baner');

  const res = await runValidate({ dist: out });
  assert.equal(res.ok, true, res.failures.join('\n'));
});

test('all-India build routes non-metro points into the state fallback bucket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'india.osm.pbf'));
  const out = path.join(dir, 'dist');

  const { result } = await runBuild({ pbf, out, release: 'v-test', quiet: true });
  assert.equal(result.counts.buckets, 2);

  const index = readIndex(out);
  assert.deepEqual(index.cities.map((c) => c.id), ['pune', 'mh-rest']);

  const rest = readCity(out, 'mh-rest');
  assert.deepEqual(rest.map((r) => `${r.k}:${r.n}`), ['a:Outsider']);

  const res = await runValidate({ dist: out });
  assert.equal(res.ok, true, res.failures.join('\n'));
});

test('validate fails when a city file is tampered with', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });

  const cityFile = path.join(out, ...readIndex(out).cities[0].file.split('/'));
  fs.writeFileSync(cityFile, Buffer.concat([fs.readFileSync(cityFile), Buffer.from([0])]));

  const res = await runValidate({ dist: out });
  assert.equal(res.ok, false);
  assert.ok(
    res.failures.some((f) => /sha256|byte size/.test(f)),
    res.failures.join('\n'),
  );
});

test('validate fails when there is no latest.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const res = await runValidate({ dist: dir });
  assert.equal(res.ok, false);
});

test('name rule: "Wakad Chowk" is emitted as a place under Wakad', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = writePbf(path.join(dir, 'pune.osm.pbf'), {
    nodes: [
      { id: 1, lat: 18.59831, lon: 73.76231, tags: { place: 'suburb', name: 'Wakad' } },
      { id: 2, lat: 18.5989, lon: 73.7629, tags: { place: 'suburb', name: 'Wakad Chowk' } },
    ],
  });
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });

  const records = readCity(out, 'pune');
  const wakad = records.find((r) => r.n === 'Wakad');
  const chowk = records.find((r) => r.n === 'Wakad Chowk');
  assert.equal(wakad.k, 'a');
  assert.equal(wakad.a, undefined);
  assert.equal(chowk.k, 'p');
  assert.equal(chowk.a, 'Wakad');

  const res = await runValidate({ dist: out });
  assert.equal(res.ok, true, res.failures.join('\n'));
});

test('a comma-named area and an area+place duplicate both pass validate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = writePbf(path.join(dir, 'pune.osm.pbf'), {
    nodes: [
      { id: 1, lat: 18.5, lon: 73.9, tags: { place: 'town', name: 'Gorakhpur, Jabalpur' } },
      { id: 2, lat: 18.501, lon: 73.901, tags: { building: 'apartments', name: 'Tower One' } },
      // major "Udvada" 3 km away, a second (non-major) Udvada, and a station of the same name
      { id: 3, lat: 18.53, lon: 73.93, tags: { place: 'town', name: 'Udvada' } },
      { id: 4, lat: 18.56, lon: 73.96, tags: { place: 'neighbourhood', name: 'Udvada' } },
      { id: 5, lat: 18.5605, lon: 73.9605, tags: { railway: 'station', name: 'Udvada' } },
    ],
  });
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });
  const records = readCity(out, 'pune');

  const town = records.find((r) => r.n === 'Gorakhpur, Jabalpur');
  assert.ok(town, 'comma-named area missing');
  assert.equal(records.find((r) => r.n === 'Tower One').a, 'Gorakhpur, Jabalpur');

  // the non-major Udvada and the station share name + `a`, so they merge (area wins)
  const udvadas = records.filter((r) => r.n === 'Udvada');
  assert.equal(udvadas.filter((r) => r.k === 'a').length, 2, 'major + non-major area');
  assert.equal(udvadas.filter((r) => r.k === 'p').length, 0, 'station merged into the area');

  const res = await runValidate({ dist: out });
  assert.equal(res.ok, true, res.failures.join('\n'));
});

test('area renames rewrite parents; place renames never touch a parent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = writePbf(path.join(dir, 'pune.osm.pbf'), {
    nodes: [
      { id: 1, lat: 18.6, lon: 73.76, tags: { place: 'town', name: 'Wakad' } },
      // two areas, same folded name + parent, 60 m apart: one survives
      { id: 2, lat: 18.604, lon: 73.761, tags: { place: 'neighbourhood', name: 'Colony' } },
      { id: 3, lat: 18.6045, lon: 73.7615, tags: { place: 'neighbourhood', name: 'colony' } },
      { id: 4, lat: 18.6042, lon: 73.7612, tags: { building: 'apartments', name: 'Tower One' } },
      // two places, same folded name, 70 m apart, far from the areas
      { id: 5, lat: 18.62, lon: 73.78, tags: { landuse: 'residential', name: 'Colony' } },
      { id: 6, lat: 18.6206, lon: 73.7806, tags: { landuse: 'residential', name: 'colony' } },
    ],
  });
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });
  const records = readCity(out, 'pune');

  const colonyAreas = records.filter((r) => r.k === 'a' && /^colony$/i.test(r.n));
  assert.equal(colonyAreas.length, 1, 'one Colony area survives');
  const colonyPlaces = records.filter((r) => r.k === 'p' && /^colony$/i.test(r.n));
  assert.equal(colonyPlaces.length, 1, 'the two Colony places merge');

  // the place under the area must use the surviving area's exact name
  const tower = records.find((r) => r.n === 'Tower One');
  assert.equal(tower.a, `${colonyAreas[0].n}, Wakad`);

  const res = await runValidate({ dist: out });
  assert.equal(res.ok, true, res.failures.join('\n'));
});

test('upload refuses to publish a partial (--city) build', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });

  const index = readIndex(out);
  assert.equal(index.partial, true);
  assert.equal(index.city_filter, 'pune');

  await assert.rejects(() => runUpload({ dist: out }), /partial build/);

  const plan = await runUpload({ dist: out, 'dry-run': true });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.toUpload, index.cities.length);

  const forced = await runUpload({ dist: out, 'dry-run': true, 'allow-partial': true });
  assert.equal(forced.toUpload, index.cities.length);
});
