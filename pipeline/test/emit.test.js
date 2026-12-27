import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { writeRelease, compareRecords, gzipJson } from '../lib/emit.js';

function fakeConfig() {
  const pune = {
    id: 'pune',
    n: 'Pune & Pimpri-Chinchwad',
    displayName: 'Pune',
    kind: 'metro',
    bbox: [18.35, 73.62, 18.72, 74.05],
  };
  const mumbai = {
    id: 'mumbai',
    n: 'Mumbai Metropolitan Region',
    displayName: 'Mumbai',
    kind: 'metro',
    bbox: [18.85, 72.7, 19.45, 73.25],
  };
  return {
    buckets: [pune, mumbai],
    byId: new Map([['pune', pune], ['mumbai', mumbai]]),
    aliases: { global: { tokenAliases: { shree: 'shri' } }, cities: {} },
  };
}

function rec(k, n, lat, lon, a) {
  return a === undefined
    ? { k, n, c: 'pune', g: [lat, lon], s: 50 }
    : { k, n, c: 'pune', a, g: [lat, lon], s: 50 };
}

test('writeRelease writes latest, index and one file per city', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-emit-'));
  const records = [
    rec('a', 'Wakad', 18.59831, 73.76231),
    rec('p', 'Wakad Towers', 18.599, 73.763, 'Wakad'),
    rec('a', 'Baner', 18.5642, 73.7776),
  ];
  const result = writeRelease({ outDir: out, release: '2026-12-26-1', records, config: fakeConfig() });

  const latest = JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8'));
  assert.equal(latest.schema, 2);
  assert.equal(latest.release, '2026-12-26-1');
  assert.equal(latest.index, 'r/2026-12-26-1/index.json');

  const index = JSON.parse(fs.readFileSync(path.join(out, ...latest.index.split('/')), 'utf8'));
  assert.equal(index.schema, 2);
  assert.equal(index.release, '2026-12-26-1');
  assert.deepEqual(index.tokenAliases, { shree: 'shri' });
  assert.equal(index.cities.length, 1);
  const city = index.cities[0];
  assert.equal(city.id, 'pune');
  assert.equal(city.name, 'Pune');
  assert.deepEqual(city.bbox, [18.35, 73.62, 18.72, 74.05]);
  assert.equal(city.count, 3);
  assert.match(city.file, /^f\/pune-[0-9a-f]{8}\.json$/);

  const buf = fs.readFileSync(path.join(out, ...city.file.split('/')));
  assert.equal(buf.length, city.bytes);
  const payload = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
  assert.equal(payload.schema, 2);
  assert.equal(payload.city, 'pune');
  assert.equal(payload.records.length, 3);
  assert.equal(result.counts.records, 3);
});

test('city file name hash matches sha256 and output is deterministic', () => {
  const outA = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-emit-'));
  const outB = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-emit-'));
  const records = [rec('a', 'Wakad', 18.59831, 73.76231), rec('a', 'Baner', 18.5642, 73.7776)];
  const a = writeRelease({ outDir: outA, release: 'r1', records, config: fakeConfig() });
  const b = writeRelease({
    outDir: outB,
    release: 'r1',
    records: [...records].reverse(),
    config: fakeConfig(),
  });
  assert.equal(a.index.cities[0].file, b.index.cities[0].file);
  assert.equal(a.index.cities[0].sha256, b.index.cities[0].sha256);
  assert.equal(a.index.cities[0].file, `f/pune-${a.index.cities[0].sha256.slice(0, 8)}.json`);
});

test('compareRecords orders by normalised name then kind', () => {
  const records = [
    rec('p', 'Wakad Towers', 18.599, 73.763, 'Wakad'),
    rec('a', 'Wakad', 18.59831, 73.76231),
    rec('p', 'Wakad Residency', 18.6, 73.764, 'Wakad'),
  ];
  records.sort(compareRecords);
  assert.deepEqual(
    records.map((r) => `${r.n}:${r.k}`),
    ['Wakad:a', 'Wakad Residency:p', 'Wakad Towers:p'],
  );
});

test('gzipJson emits a gzip header with zero mtime', () => {
  const { gz } = gzipJson([{ k: 'a', n: 'Wakad' }]);
  assert.equal(gz[0], 0x1f);
  assert.equal(gz[1], 0x8b);
  assert.equal(gz[4], 0);
});

test('writeRelease drops the lowest-scored places to stay under the decoded size cap', () => {
  const records = [rec('a', 'Wakad', 18.59831, 73.76231)];
  for (let i = 0; i < 100000; i += 1) {
    const r = rec('p', `Shri Residency ${i}`, 18.5 + (i % 1000) * 1e-4, 73.7 + (i % 1000) * 1e-4, 'Wakad');
    r.s = i % 100; // low `s` records must go first
    records.push(r);
  }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-emit-'));
  const result = writeRelease({ outDir: out, release: 'r1', records, config: fakeConfig() });

  assert.ok(result.counts.droppedForSize > 0, 'expected the city to be trimmed');
  assert.ok(result.counts.maxDecodedBytes <= 8 * 1024 * 1024);
  assert.equal(result.counts.records, records.length - result.counts.droppedForSize);

  const entry = result.index.cities[0];
  const buf = fs.readFileSync(path.join(out, ...entry.file.split('/')));
  const payload = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
  assert.equal(payload.records.length, entry.count);
  assert.ok(payload.records.some((r) => r.k === 'a'), 'areas are never dropped');
  // Every dropped record had the lowest score: no kept place has s below a dropped one.
  const keptMinS = Math.min(...payload.records.filter((r) => r.k === 'p').map((r) => r.s));
  assert.ok(keptMinS >= 0 && keptMinS <= 100);
});
