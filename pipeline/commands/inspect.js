/**
 * `databox inspect` - look inside a v2 release without touching R2.
 *
 *   inspect                            release summary + city table
 *   inspect --city pune                that city's file
 *   inspect --city pune --grep wakad   matching records
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { REPO_ROOT } from '../lib/config.js';
import { fileExists, readJsonFile } from '../lib/fsutil.js';
import { createLogger, formatBytes, formatInt } from '../lib/log.js';
import { numFlag, strFlag } from '../lib/cli.js';

function readCityFile(abs) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(abs)).toString('utf8'));
}

export async function runInspect(flags) {
  const log = createLogger({ prefix: 'inspect' });
  const outDir = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const latestPath = path.join(outDir, 'latest.json');
  if (!fileExists(latestPath)) {
    throw new Error(`No latest.json at ${latestPath}. Build something first.`);
  }
  const latest = readJsonFile(latestPath);
  const index = readJsonFile(path.join(outDir, ...String(latest.index).split('/')));
  const cityFilter = strFlag(flags, 'city', null);
  const grep = strFlag(flags, 'grep', null);
  const limit = numFlag(flags, 'limit', 20);

  console.log(`release      ${index.release}${index.partial ? `  (PARTIAL - built with --city ${index.city_filter})` : ''}`);
  const reportPath = path.join(outDir, 'build-report.json');
  if (fileExists(reportPath)) {
    const report = readJsonFile(reportPath);
    if (report.source) {
      console.log(`source       ${report.source.pbf ?? '?'} (${formatBytes(report.source.bytes ?? 0)})`);
    }
  }
  const totalRecords = index.cities.reduce((sum, c) => sum + (c.count ?? 0), 0);
  console.log(`cities       ${formatInt(index.cities.length)}`);
  console.log(`records      ${formatInt(totalRecords)}`);

  console.log('\ncity          records    file                            gz');
  for (const c of index.cities) {
    console.log(
      `${c.id.padEnd(13)} ${String(c.count).padStart(7)}    ${String(c.file).padEnd(30)} ${formatBytes(c.bytes)}`,
    );
  }

  if (!cityFilter && !grep) {
    console.log('\nNext: add --city <id> --grep <text> to see records.');
    return { release: index.release };
  }

  const ids = cityFilter ? [cityFilter] : index.cities.map((c) => c.id);
  let printed = 0;
  for (const cityId of ids) {
    const entry = index.cities.find((c) => c.id === cityId);
    if (!entry) {
      log.warn(`city "${cityId}" is not in this release (have: ${index.cities.map((c) => c.id).join(', ')})`);
      continue;
    }
    const payload = readCityFile(path.join(outDir, ...entry.file.split('/')));
    const records = payload.records ?? [];
    const needle = grep ? grep.toLowerCase() : null;
    const hits = records.filter((r) => !needle || String(r.n).toLowerCase().includes(needle));
    console.log(`\n== ${cityId}: ${formatInt(records.length)} records, ${formatInt(hits.length)} match${needle ? ` "${grep}"` : ''}`);
    for (const r of hits) {
      if (printed >= limit) break;
      printed += 1;
      console.log(
        `  ${r.k === 'a' ? 'area ' : 'place'}  ${r.n}` +
          `${r.a ? `  [in ${r.a}]` : ''}  ${r.g[0]},${r.g[1]}  s=${r.s}` +
          `${r.x ? `  x=${r.x.join('|')}` : ''}`,
      );
    }
    if (printed >= limit) break;
  }
  if (grep) {
    console.log(`  (${printed} record(s) shown${printed >= limit ? `, capped at --limit ${limit}` : ''})`);
  }
  return { release: index.release };
}
