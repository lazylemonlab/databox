import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

function cityFile(out) {
  const latest = JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8'));
  const index = JSON.parse(fs.readFileSync(path.join(out, ...latest.index.split('/')), 'utf8'));
  return path.join(out, ...index.cities[0].file.split('/'));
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
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });

  const result = await runDoctor({ pbf, dist: out });
  assert.equal(result.ok, true, 'no FAIL lines expected');
  assert.equal(result.fail, 0);
  assert.ok(result.pass >= 4, `expected several passing checks, got ${result.pass}`);
});

test('doctor flags a release whose city files are missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-doctor-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });
  fs.rmSync(path.join(out, 'f'), { recursive: true, force: true });

  const result = await runDoctor({ pbf, dist: out });
  assert.equal(result.ok, false);
  assert.ok(result.fail >= 1);
});

test('inspect lists cities and can grep records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-inspect-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });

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
  assert.match(text, /release\s+v-test/);
  assert.match(text, /PARTIAL/);
  assert.match(text, /pune\s+3\s+f\/pune-/);
  assert.match(text, /area\s+Wakad/);
  assert.match(text, /place\s+Wakad Towers\s+\[in Wakad\]/);
});

test('decode writes a readable copy of a gzipped city file and overwrites it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-decode-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });

  const readable = path.join(dir, 'readable');
  const file = cityFile(out);
  const result = await runDecode({ dist: out, out: readable }, [file]);

  const target = path.join(readable, 'f', path.basename(file));
  assert.equal(result.files[0].target, target);
  assert.equal(result.files[0].gzip, true);
  assert.equal(result.files[0].overwritten, false);

  const text = fs.readFileSync(target, 'utf8');
  assert.ok(text.startsWith('{'), 'plain pretty-printed JSON object, not gzip');
  assert.ok(text.includes('"records"'));
  assert.ok(text.includes('Wakad'));

  fs.writeFileSync(target, 'stale');
  const again = await runDecode({ dist: out, out: readable }, [file]);
  assert.equal(again.files[0].overwritten, true);
  assert.ok(fs.readFileSync(target, 'utf8').includes('Wakad'), 'stale content replaced');
});

test('decode accepts a plain JSON file and a directory walk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-decode-'));
  const pbf = fixturePbf(path.join(dir, 'pune.osm.pbf'));
  const out = path.join(dir, 'dist');
  await runBuild({ pbf, out, release: 'v-test', city: 'pune', quiet: true });

  const readable = path.join(dir, 'readable');
  const plain = await runDecode({ dist: out, out: readable }, [path.join(out, 'latest.json')]);
  assert.equal(plain.files[0].gzip, false);
  assert.equal(plain.files[0].target, path.join(readable, 'latest.json'));

  const walk = await runDecode({ dist: out, out: readable }, [path.join(out, 'f')]);
  assert.ok(walk.files.length >= 1, `expected at least one city file, got ${walk.files.length}`);
  assert.ok(walk.files.every((f) => fs.existsSync(f.target)));
  assert.ok(walk.files.some((f) => f.target.endsWith(path.join('f', path.basename(cityFile(out))))));
});

test('decode rejects a missing path', async () => {
  await assert.rejects(() => runDecode({}, []), /Missing input path/);
  await assert.rejects(() => runDecode({}, ['does-not-exist.json']), /No such file or directory/);
});
