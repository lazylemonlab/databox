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
    {
      id: 201,
      refs: [301, 302, 303, 304, 305],
      tags: { building: 'apartments', name: 'Shree Residency' },
    },
    {
      id: 202,
      refs: [311, 312, 313, 314, 315],
      tags: { building: 'apartments', name: 'Shri Residency CHS' },
    },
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

function readCity(distDir, version, cityId) {
  const dir = path.join(distDir, version, cityId);
  const records = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const f of fs.readdirSync(p)) {
        records.push(...JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(p, f))).toString('utf8')));
      }
    } else {
      records.push(...JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8')));
    }
  }
  return records;
}

function readCities(distDir, version) {
  const file = path.join(distDir, version, 'cities.json');
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
}

test('build + validate for the pune bucket only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');

  const { manifest } = await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });

  assert.equal(manifest.version, 'v-test');
  assert.equal(manifest.counts.buckets, 1);

  const cities = readCities(out, 'v-test');
  assert.deepEqual(
    cities.map((c) => c.id),
    ['pune'],
  );
  assert.equal(cities[0].n, 'Pune & Pimpri-Chinchwad');
  assert.deepEqual(cities[0].split, []);

  const records = readCity(out, 'v-test', 'pune');
  const areas = records.filter((r) => r.k === 'a');
  const places = records.filter((r) => r.k === 'p');

  assert.deepEqual(
    areas.map((r) => r.n).sort(),
    ['Balewadi', 'Baner', 'Hinjawadi', 'Magarpatta City', 'Wakad'],
  );
  assert.equal(places.length, 4, `places: ${places.map((p) => p.n).join(', ')}`);

  // alias merge + dedupe: exactly one of the two residency records survives
  const residency = places.filter((p) => /residency/i.test(p.n));
  assert.equal(residency.length, 1);
  assert.equal(residency[0].n, 'Shree Residency');
  assert.equal(residency[0].a, 'Wakad');

  // parent area from addr:suburb, through the alias table
  const blueSky = places.find((p) => p.n === 'Blue Sky Apartments');
  assert.equal(blueSky.a, 'Hinjawadi');
  assert.equal(blueSky.c, 'pune');
  assert.equal(blueSky.t, 'building=yes');

  // parent area from the nearest area point within 5 km
  const towers = places.find((p) => p.n === 'Wakad Towers');
  assert.equal(towers.a, 'Wakad');

  // far away but still inside the bucket -> nearest area inside the bucket
  const far = places.find((p) => p.n === 'Far Flung Enclave');
  assert.ok(areas.some((a) => a.n === far.a), `unexpected parent ${far.a}`);

  // out-of-bucket and out-of-India features are dropped
  assert.ok(!records.some((r) => r.n === 'Outsider'));
  assert.ok(!records.some((r) => r.n === 'Foreign Place'));

  // relation centroid lands in the middle of the ring
  const magarpatta = areas.find((a) => a.n === 'Magarpatta City');
  assert.ok(Math.abs(magarpatta.g[0] - 18.51) < 1e-4, `lat ${magarpatta.g[0]}`);
  assert.ok(Math.abs(magarpatta.g[1] - 73.928) < 1e-4, `lon ${magarpatta.g[1]}`);

  // every place carries its parent area, every area has no parent field
  for (const p of places) {
    assert.equal(typeof p.a, 'string');
    assert.ok(p.a.length > 0);
  }
  for (const a of areas) assert.equal(a.a, undefined);

  const result = await runValidate({ dist: out });
  assert.equal(result.ok, true, result.failures.join('\n'));
});

test('all-India build routes non-metro points into the state fallback bucket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'india.osm.pbf'));
  const out = path.join(dir, 'dist');

  const { manifest } = await runBuild({ pbf, out, version: 'v-test', quiet: true });
  assert.equal(manifest.counts.buckets, 2);

  const cities = readCities(out, 'v-test');
  assert.deepEqual(
    cities.map((c) => c.id),
    ['pune', 'mh-rest'],
  );

  const rest = readCity(out, 'v-test', 'mh-rest');
  assert.deepEqual(
    rest.map((r) => `${r.k}:${r.n}`),
    ['a:Outsider'],
  );

  const result = await runValidate({ dist: out });
  assert.equal(result.ok, true, result.failures.join('\n'));
});

test('validate fails when a shard is tampered with', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });

  const shard = path.join(out, 'v-test', 'pune', 'wa.json');
  fs.writeFileSync(shard, Buffer.concat([fs.readFileSync(shard), Buffer.from([0])]));

  const result = await runValidate({ dist: out });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => /sha256/.test(f)),
    result.failures.join('\n'),
  );
});

test('validate fails when there is no manifest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const result = await runValidate({ dist: dir });
  assert.equal(result.ok, false);
});

test('upload refuses to publish a partial (--city) build', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-build-'));
  const pbf = puneFixture(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  const { manifest } = await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });
  assert.equal(manifest.partial, true);
  assert.equal(manifest.city_filter, 'pune');

  // a real upload is refused before any network call is attempted
  await assert.rejects(() => runUpload({ dist: out }), /partial build/);

  // a dry run still works (it warns instead of failing) and shows the plan
  const plan = await runUpload({ dist: out, 'dry-run': true });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.toUpload, manifest.objects.length);

  // and an explicit opt-in allows the real path too
  const forced = await runUpload({ dist: out, 'dry-run': true, 'allow-partial': true });
  assert.equal(forced.toUpload, manifest.objects.length);
});
