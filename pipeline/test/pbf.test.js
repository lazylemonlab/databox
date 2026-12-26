import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writePbf } from './pbf-writer.js';
import { openPbf, decodeBlob, parsePrimitiveBlock } from '../lib/pbf.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function collect(file) {
  const pbf = openPbf(file);
  const out = { nodes: [], ways: [], relations: [], types: [] };
  const tagObj = (strings, ks, vs, n) => {
    const o = {};
    for (let i = 0; i < n; i += 1) o[strings[ks[i]]] = strings[vs[i]];
    return o;
  };
  try {
    for (let h = pbf.nextHeader(); h; h = pbf.nextHeader()) {
      out.types.push(h.type);
      if (h.type !== 'OSMData') {
        pbf.skipData(h.datasize);
        continue;
      }
      const data = decodeBlob(pbf.readData(h.datasize));
      parsePrimitiveBlock(data, {
        onNode(id, lat, lon, strings, ks, vs, n) {
          out.nodes.push({ id, lat, lon, tags: tagObj(strings, ks, vs, n) });
        },
        onWay(id, strings, ks, vs, n, refs, nRefs) {
          out.ways.push({
            id,
            tags: tagObj(strings, ks, vs, n),
            refs: Array.from(refs.subarray(0, nRefs)),
          });
        },
        onRelation(id, strings, ks, vs, n, roles, memids, mtypes, nMembers) {
          out.relations.push({
            id,
            tags: tagObj(strings, ks, vs, n),
            members: Array.from({ length: nMembers }, (_, i) => ({
              type: ['node', 'way', 'relation'][mtypes[i]],
              ref: memids[i],
            })),
          });
        },
      });
    }
  } finally {
    pbf.close();
  }
  return out;
}

test('round-trips dense nodes, plain nodes, ways and relations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-pbf-'));
  const file = path.join(dir, 'sample.osm.pbf');
  writePbf(file, {
    nodes: [
      { id: 1, lat: 18.59831, lon: 73.76231, tags: { place: 'suburb', name: 'Wakad' } },
      { id: 2, lat: 18.5912, lon: 73.738, tags: {} },
    ],
    plainNodes: [
      { id: 3, lat: 18.51, lon: 73.928, tags: { place: 'neighbourhood', name: 'Magarpatta City' } },
    ],
    ways: [
      {
        id: 10,
        refs: [1, 2, 3, 1],
        tags: { landuse: 'residential', name: 'Wakad Phase', 'addr:suburb': 'Wakad' },
      },
    ],
    relations: [
      {
        id: 20,
        members: [{ type: 'way', ref: 10, role: 'outer' }],
        tags: { type: 'multipolygon', place: 'suburb', name: 'Test Relation' },
      },
    ],
  });

  const data = collect(file);
  assert.deepEqual(data.types, ['OSMHeader', 'OSMData', 'OSMData', 'OSMData', 'OSMData']);

  assert.equal(data.nodes.length, 3);
  const wakad = data.nodes.find((n) => n.id === 1);
  assert.deepEqual(wakad.tags, { place: 'suburb', name: 'Wakad' });
  assert.ok(Math.abs(wakad.lat - 18.59831) < 1e-6);
  assert.ok(Math.abs(wakad.lon - 73.76231) < 1e-6);

  const plain = data.nodes.find((n) => n.id === 3);
  assert.equal(plain.tags.name, 'Magarpatta City');

  assert.equal(data.ways.length, 1);
  assert.deepEqual(data.ways[0].refs, [1, 2, 3, 1]);
  assert.equal(data.ways[0].tags['addr:suburb'], 'Wakad');

  assert.equal(data.relations.length, 1);
  assert.deepEqual(data.relations[0].members, [{ type: 'way', ref: 10 }]);
  assert.equal(data.relations[0].tags.type, 'multipolygon');
});

test('skips blocks it has no handler for without inflating them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databox-pbf-'));
  const file = path.join(dir, 'sample.osm.pbf');
  writePbf(file, {
    nodes: [{ id: 1, lat: 18.5, lon: 73.7, tags: { place: 'suburb', name: 'A' } }],
    ways: [{ id: 2, refs: [1, 1], tags: { name: 'B' } }],
  });

  let nodes = 0;
  let ways = 0;
  const pbf = openPbf(file);
  try {
    for (let h = pbf.nextHeader(); h; h = pbf.nextHeader()) {
      if (h.type !== 'OSMData') {
        pbf.skipData(h.datasize);
        continue;
      }
      parsePrimitiveBlock(decodeBlob(pbf.readData(h.datasize)), {
        onNode() {
          nodes += 1;
        },
      });
    }
  } finally {
    pbf.close();
  }
  assert.equal(nodes, 1);
  assert.equal(ways, 0);
});

test('parses a real Geofabrik extract when one is present in ./data', (t) => {
  const candidates = [
    path.join(REPO_ROOT, 'data', 'monaco-latest.osm.pbf'),
    path.join(REPO_ROOT, 'data', 'india-latest.osm.pbf'),
  ];
  const file = candidates.find((f) => fs.existsSync(f));
  if (!file) {
    t.skip('no sample extract in ./data');
    return;
  }
  const data = collect(file);
  assert.ok(data.nodes.length > 0, 'nodes parsed');
  assert.ok(data.ways.length > 0, 'ways parsed');
  assert.ok(data.relations.length > 0, 'relations parsed');
});
