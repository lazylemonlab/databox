import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePbf } from './pbf-writer.js';
import { runBuild } from '../commands/build.js';
import { summariseCity } from '../lib/report.js';

test('summariseCity reports majors, coverage and places under each major', () => {
  const records = [
    { k: 'a', n: 'Wakad', c: 'pune', g: [18.598, 73.762], s: 95 },
    { k: 'a', n: 'Sutarwadi', c: 'pune', a: 'Wakad', g: [18.59, 73.76], s: 40 },
    { k: 'p', n: 'Wakad Towers', c: 'pune', a: 'Wakad', g: [18.598, 73.762], s: 30 },
    { k: 'p', n: 'Sutarwadi Home', c: 'pune', a: 'Sutarwadi, Wakad', g: [18.59, 73.76], s: 30 },
    { k: 'p', n: 'Far Tower', c: 'pune', a: 'Wakad', g: [18.4, 73.65], s: 30 },
  ];
  const s = summariseCity(records);
  assert.equal(s.records, 5);
  assert.equal(s.areas, 2);
  assert.equal(s.places, 3);
  assert.equal(s.majors, 1);
  assert.ok(Math.abs(s.coverage - 2 / 3) < 1e-9, `coverage ${s.coverage}`);
  assert.deepEqual(s.top, [{ n: 'Wakad', s: 95, under: 3 }]);
});

test('build writes report.md and refuses a >20% record drop without --allow-drop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-report-'));
  const towers = Array.from({ length: 6 }, (_, i) => ({
    id: 10 + i,
    lat: 18.5985 + i * 0.0001,
    lon: 73.7625,
    tags: { building: 'apartments', name: `Tower ${i}` },
  }));
  const big = writePbf(path.join(dir, 'big.osm.pbf'), {
    nodes: [{ id: 1, lat: 18.59831, lon: 73.76231, tags: { place: 'suburb', name: 'Wakad' } }, ...towers],
  });
  const small = writePbf(path.join(dir, 'small.osm.pbf'), {
    nodes: [{ id: 1, lat: 18.59831, lon: 73.76231, tags: { place: 'suburb', name: 'Wakad' } }, towers[0]],
  });
  const out = path.join(dir, 'dist');

  await runBuild({ pbf: big, out, release: 'r1', city: 'pune', quiet: true });
  const report = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
  assert.match(report, /# Databox build report — r1/);
  assert.match(report, /India Post office names found: \*\*skipped\*\*/);
  assert.match(report, /\| pune \| Pune \| 7 \| 1 \(1\) \| 6 \|/);
  assert.match(report, /### pune — Pune/);
  assert.match(report, /\| Wakad \| \d+ \| 6 \|/);

  // 7 records -> 2 is a 71% drop: refused without the override flag
  await assert.rejects(
    () => runBuild({ pbf: small, out, release: 'r2', city: 'pune', quiet: true }),
    /more than 20%/,
  );
  const forced = await runBuild({
    pbf: small,
    out,
    release: 'r2',
    city: 'pune',
    quiet: true,
    'allow-drop': true,
  });
  assert.equal(forced.release, 'r2');
  const second = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
  assert.match(second, /previous release in this folder: `r1` \(partial\)/);
});
