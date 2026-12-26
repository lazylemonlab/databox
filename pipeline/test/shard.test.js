import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { buildCityFiles, compareRecords, gzipJson } from '../lib/shard.js';
import { shardKey } from '../lib/normalize.js';

function rec(k, n, lat, lon, t = 'place=suburb') {
  return { k, n, c: 'pune', g: [lat, lon], t };
}

test('shards group records by the first two characters of the name', () => {
  const records = [
    rec('a', 'Wakad', 18.59831, 73.76231),
    rec('p', 'Wakad Towers', 18.599, 73.763),
    rec('a', 'Baner', 18.5642, 73.7776),
  ];
  const { files, split } = buildCityFiles({ cityId: 'pune', records });
  const paths = files.map((f) => f.relPath).sort();
  assert.deepEqual(paths, ['pune/ba.json', 'pune/wa.json']);
  assert.deepEqual(split, []);

  const wa = files.find((f) => f.relPath === 'pune/wa.json');
  const decoded = JSON.parse(zlib.gunzipSync(wa.gz).toString('utf8'));
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0].n, 'Wakad');
  assert.equal(decoded[1].n, 'Wakad Towers');
  assert.equal(wa.sha256.length, 64);
});

test('a 2-char shard over the threshold splits into 3-char children', () => {
  const records = [];
  for (let i = 0; i < 400; i += 1) {
    records.push(
      rec('p', `Shri Residency ${i}`, 18.5 + i * 1e-4, 73.7 + i * 1e-4, 'building=apartments'),
    );
  }
  records.push(rec('p', 'Shanti Apartments', 18.55, 73.75, 'building=apartments'));

  const { files, split } = buildCityFiles({ cityId: 'pune', records, threshold: 512 });
  assert.deepEqual(split, ['sh']);
  assert.ok(files.every((f) => f.relPath.startsWith('pune/sh/')));
  assert.ok(files.some((f) => f.relPath === 'pune/sh/shr.json'));
  assert.ok(files.some((f) => f.relPath === 'pune/sh/sha.json'));
  for (const f of files) {
    const records3 = JSON.parse(zlib.gunzipSync(f.gz).toString('utf8'));
    assert.ok(records3.length > 0);
    const k3 = f.relPath.split('/')[2].replace('.json', '');
    for (const r of records3) assert.equal(shardKey(r.n, 3), k3);
  }
});

test('output is byte-for-byte deterministic', () => {
  const records = [
    rec('a', 'Wakad', 18.59831, 73.76231),
    rec('a', 'Baner', 18.5642, 73.7776),
    rec('p', 'Blue Sky Apartments', 18.5642, 73.7776, 'building=apartments'),
  ];
  const a = buildCityFiles({ cityId: 'pune', records });
  const b = buildCityFiles({ cityId: 'pune', records: [...records].reverse() });
  assert.deepEqual(
    a.files.map((f) => [f.relPath, f.sha256]),
    b.files.map((f) => [f.relPath, f.sha256]),
  );
});

test('records are ordered by normalised name inside a shard', () => {
  const records = [
    rec('p', 'Wakad Towers', 18.599, 73.763),
    rec('a', 'Wakad', 18.59831, 73.76231),
    rec('p', 'Wakad Residency', 18.6, 73.764),
  ];
  records.sort(compareRecords);
  assert.deepEqual(
    records.map((r) => `${r.n}:${r.k}`),
    ['Wakad:a', 'Wakad Residency:p', 'Wakad Towers:p'],
  );
});

test('gzipJson emits a gzip header with a zero mtime (reproducible builds)', () => {
  const { gz } = gzipJson([{ k: 'a', n: 'Wakad' }]);
  assert.equal(gz[0], 0x1f);
  assert.equal(gz[1], 0x8b);
  assert.equal(gz[4], 0, 'MTIME byte 0');
  assert.equal(gz[5], 0, 'MTIME byte 1');
  assert.equal(gz[6], 0, 'MTIME byte 2');
  assert.equal(gz[7], 0, 'MTIME byte 3');
});
