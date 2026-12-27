import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePbf } from './pbf-writer.js';
import { runAudit } from '../commands/audit.js';

/** Pune fixture: named nodes, an address, a non-Latin name, a way, an outsider. */
function auditFixture(file) {
  return writePbf(file, {
    nodes: [
      { id: 1, lat: 18.59831, lon: 73.76231, tags: { place: 'suburb', name: 'Wakad' } },
      {
        id: 2,
        lat: 18.5985,
        lon: 73.7625,
        tags: { building: 'apartments', name: 'Shree Residency', 'addr:suburb': 'Wakad' },
      },
      // non-Latin primary name, no English fallback -> counted as non-Latin
      { id: 3, lat: 18.6, lon: 73.76, tags: { place: 'village', name: 'ओगणज' } },
      // non-Latin name but an English name:en -> display name is Latin
      {
        id: 4,
        lat: 18.601,
        lon: 73.761,
        tags: { place: 'suburb', name: 'हिंजवडी', 'name:en': 'Hinjewadi' },
      },
      // outside the pune bbox -> ignored
      { id: 5, lat: 20.0, lon: 78.0, tags: { place: 'suburb', name: 'Outsider' } },
      // untagged geometry nodes for the way below
      { id: 11, lat: 18.56, lon: 73.77, tags: {} },
      { id: 12, lat: 18.56, lon: 73.772, tags: {} },
      { id: 13, lat: 18.562, lon: 73.772, tags: {} },
      { id: 14, lat: 18.562, lon: 73.77, tags: {} },
      // untagged geometry nodes outside the bbox
      { id: 21, lat: 20.0, lon: 78.0, tags: {} },
      { id: 22, lat: 20.01, lon: 78.01, tags: {} },
      { id: 23, lat: 20.0, lon: 78.01, tags: {} },
      // member node for the multipolygon relation (in the pune bbox)
      { id: 31, lat: 18.51, lon: 73.927, tags: {} },
    ],
    ways: [
      {
        id: 101,
        refs: [11, 12, 13, 14, 11],
        tags: { building: 'yes', name: 'Baner Towers', 'addr:street': 'Baner Road' },
      },
      { id: 102, refs: [21, 22, 23], tags: { building: 'yes', name: 'Outside Towers' } },
    ],
    relations: [
      {
        id: 901,
        members: [{ type: 'node', ref: 31, role: '' }],
        tags: { type: 'multipolygon', place: 'neighbourhood', name: 'Magarpatta City' },
      },
    ],
  });
}

test('audit profiles named features, addresses and non-Latin names in a bucket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-audit-'));
  const pbf = auditFixture(path.join(dir, 'pune.osm.pbf'));

  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  let result;
  try {
    result = await runAudit({ pbf, city: 'pune', quiet: true });
  } finally {
    console.log = original;
  }

  // named features in bbox: Wakad, Shree Residency, ओगणज, Hinjewadi, Baner Towers,
  // plus the Magarpatta City relation (node member inside the bbox)
  assert.equal(result.stats.named, 6);
  // addresses: Shree Residency (addr:suburb) + Baner Towers (addr:street)
  assert.equal(result.stats.withAddress, 2);
  // non-Latin: only ओगणज (Hinjewadi has a Latin name:en)
  assert.equal(result.stats.nonLatin, 1);
  assert.equal(result.stats.relationsInBucket, 1);
  assert.equal(result.stats.categories.place, 4);
  assert.equal(result.stats.categories.building, 2);

  // "Wakad" appears in one name and one address; "Baner" in one of each
  assert.deepEqual(result.stats.mentions.Wakad, { name: 1, address: 1 });
  assert.deepEqual(result.stats.mentions.Baner, { name: 1, address: 1 });
  assert.deepEqual(result.stats.mentions.Pashan, { name: 0, address: 0 });

  const text = lines.join('\n');
  assert.match(text, /named features \(nodes \+ ways \+ relations\)\s+6/);
  assert.match(text, /with an address \(addr:\*\)\s+2\s+\(33\.3%\)/);
  assert.match(text, /non-Latin display name\s+1\s+\(16\.7%\)/);
  assert.match(text, /named feature relations in bucket\s+1/);
});
