import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { writePbf } from './pbf-writer.js';
import { runBuild } from '../commands/build.js';
import { runDoctor } from '../commands/doctor.js';
import { runInspect } from '../commands/inspect.js';
import { runDecode } from '../commands/decode.js';
import { loadDotEnv } from '../lib/env.js';

function fixturePbf(file) {
  return writePbf(file, {
    nodes: [
      { id: 1, lat: 18.59831, lon: 73.76231, tags: { place: 'suburb', name: 'Wakad' } },
      { id: 2, lat: 18.5985, lon: 73.7625, tags: { building: 'yes', name: 'Wakad Towers' } },
      { id: 3, lat: 18.5999, lon: 73.7639, tags: { landuse: 'residential', name: 'Blue Sky Residency' } },
    ],
  });
}

test('loadDotEnv reads KEY=VALUE pairs and never overrides real env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-env-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(
    file,
    ['# comment', '', 'DATABOX_TEST_A=one', 'DATABOX_TEST_B="two words"', 'DATABOX_TEST_C=three'].join('\n'),
  );
  const previous = process.env.DATABOX_TEST_C;
  process.env.DATABOX_TEST_C = 'from-env';
  try {
    const loaded = loadDotEnv(file);
    assert.equal(loaded.DATABOX_TEST_A, 'one');
    assert.equal(loaded.DATABOX_TEST_B, 'two words');
    assert.equal(process.env.DATABOX_TEST_A, 'one');
    assert.equal(process.env.DATABOX_TEST_C, 'from-env', 'real environment wins');
  } finally {
    delete process.env.DATABOX_TEST_A;
    delete process.env.DATABOX_TEST_B;
    if (previous === undefined) delete process.env.DATABOX_TEST_C;
    else process.env.DATABOX_TEST_C = previous;
  }
  assert.deepEqual(loadDotEnv(path.join(dir, 'nope.env')), {});
});

test('doctor reports a healthy project and never fails on warnings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-doctor-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });

  const result = await runDoctor({ pbf, dist: out });
  assert.equal(result.ok, true, 'no FAIL lines expected');
  assert.equal(result.fail, 0);
  assert.ok(result.pass >= 4, `expected several passing checks, got ${result.pass}`);
});

test('doctor flags a manifest whose files are missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-doctor-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });
  fs.rmSync(path.join(out, 'v-test'), { recursive: true, force: true });

  const result = await runDoctor({ pbf, dist: out });
  assert.equal(result.ok, false);
  assert.ok(result.fail >= 1);
});

test('inspect lists buckets and can grep records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-inspect-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });

  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await runInspect({ dist: out });
    await runInspect({ dist: out, city: 'pune' });
    await runInspect({ dist: out, city: 'pune', grep: 'wakad', limit: 5 });
  } finally {
    console.log = original;
  }
  const text = lines.join('\n');
  assert.match(text, /version\s+v-test/);
  assert.match(text, /PARTIAL/);
  assert.match(text, /pune\s+3\s+1\s+2/);
  assert.match(text, /area\s+Wakad/);
  assert.match(text, /place\s+Wakad Towers\s+\[in Wakad\]/);
});

test('decode writes a readable copy of a gzipped shard and overwrites it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-decode-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });

  const readable = path.join(dir, 'readable');
  const shard = path.join(out, 'v-test', 'pune', 'wa.json');
  const result = await runDecode({ dist: out, out: readable }, [shard]);

  const target = path.join(readable, 'v-test', 'pune', 'wa.json');
  assert.equal(result.files[0].target, target);
  assert.equal(result.files[0].gzip, true);
  assert.equal(result.files[0].overwritten, false);

  const text = fs.readFileSync(target, 'utf8');
  assert.ok(text.startsWith('['), 'plain pretty-printed JSON, not gzip');
  assert.ok(text.includes('\n  {\n'), 'indented with 2 spaces');
  assert.deepEqual(JSON.parse(text), JSON.parse(zlib.gunzipSync(fs.readFileSync(shard)).toString('utf8')));

  // A second run overwrites the existing file instead of failing.
  fs.writeFileSync(target, 'stale');
  const again = await runDecode({ dist: out, out: readable }, [shard]);
  assert.equal(again.files[0].overwritten, true);
  assert.ok(fs.readFileSync(target, 'utf8').includes('Wakad'), 'stale content replaced');
});

test('decode accepts a plain JSON file and a directory walk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-decode-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, version: 'v-test', city: 'pune', quiet: true });

  const readable = path.join(dir, 'readable');
  const plain = await runDecode({ dist: out, out: readable }, [path.join(out, 'manifest.json')]);
  assert.equal(plain.files[0].gzip, false);
  assert.equal(plain.files[0].target, path.join(readable, 'manifest.json'));

  const walk = await runDecode({ dist: out, out: readable }, [path.join(out, 'v-test')]);
  assert.ok(walk.files.length >= 2, `expected several json files, got ${walk.files.length}`);
  assert.ok(walk.files.every((f) => fs.existsSync(f.target)));
  assert.ok(walk.files.some((f) => f.target.endsWith(path.join('pune', 'wa.json'))));
});

test('decode rejects a missing path', async () => {
  await assert.rejects(() => runDecode({}, []), /Missing input path/);
  await assert.rejects(() => runDecode({}, ['does-not-exist.json']), /No such file or directory/);
});
