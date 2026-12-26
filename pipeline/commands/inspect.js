/**
 * `databox inspect` - look inside a finished build without touching R2.
 *
 *   inspect                      manifest + bucket table
 *   inspect --city pune          shard files of that bucket
 *   inspect --city pune --grep wakad   matching records
 *   inspect --city pune --shard wa     everything in one shard
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { REPO_ROOT } from '../lib/config.js';
import { fileExists, readJsonFile } from '../lib/fsutil.js';
import { createLogger, formatBytes, formatInt } from '../lib/log.js';
import { boolFlag, numFlag, strFlag } from '../lib/cli.js';

function readShard(abs) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(abs)).toString('utf8'));
}

/** Every shard file of a bucket, as { key2, key3, rel, abs, gzBytes }. */
function cityShardFiles(versionDir, cityId) {
  const dir = path.join(versionDir, cityId);
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const f of fs.readdirSync(p)) {
        out.push({
          key2: entry.name,
          key3: f.replace(/\.json$/, ''),
          rel: `${cityId}/${entry.name}/${f}`,
          abs: path.join(p, f),
          gzBytes: fs.statSync(path.join(p, f)).size,
        });
      }
    } else if (entry.name.endsWith('.json')) {
      out.push({
        key2: entry.name.replace(/\.json$/, ''),
        key3: null,
        rel: `${cityId}/${entry.name}`,
        abs: p,
        gzBytes: fs.statSync(p).size,
      });
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

export async function runInspect(flags) {
  const log = createLogger({ prefix: 'inspect' });
  const outDir = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const manifestPath = path.join(outDir, 'manifest.json');
  if (!fileExists(manifestPath)) {
    throw new Error(`No manifest.json at ${manifestPath}. Build something first.`);
  }
  const manifest = readJsonFile(manifestPath);
  const version = strFlag(flags, 'version', manifest.version);
  const versionDir = path.join(outDir, version);
  const cityFilter = strFlag(flags, 'city', null);
  const shardFilter = strFlag(flags, 'shard', null);
  const grep = strFlag(flags, 'grep', null);
  const limit = numFlag(flags, 'limit', 20);

  console.log(`version      ${manifest.version}${manifest.partial ? `  (PARTIAL - built with --city ${manifest.city_filter})` : ''}`);
  console.log(`generated    ${manifest.generated_at}`);
  console.log(`source       ${manifest.source?.pbf ?? '?'} (${formatBytes(manifest.source?.bytes ?? 0)})`);
  console.log(
    `totals       ${formatInt(manifest.counts.records)} records = ` +
      `${formatInt(manifest.counts.areas)} areas + ${formatInt(manifest.counts.places)} places, ` +
      `${formatInt(manifest.counts.objects)} objects`,
  );
  console.log(`buckets      ${formatInt(manifest.counts.buckets)}`);

  const perCity = manifest.per_city ?? {};
  const ids = Object.keys(perCity).sort();
  if (ids.length > 0) {
    console.log('\ncity          records   areas  places  shards  split');
    for (const id of ids) {
      const c = perCity[id];
      console.log(
        `${id.padEnd(13)} ${String(c.records).padStart(7)} ${String(c.areas).padStart(7)} ` +
          `${String(c.places).padStart(7)} ${String(c.shards).padStart(7)}  ${c.split.join(',') || '-'}`,
      );
    }
  }

  if (!cityFilter && !shardFilter && !grep) {
    console.log('\nNext: add --city <id> to list its shards, or --city <id> --grep <text> to see records.');
    return { version };
  }

  const cities = cityFilter ? [cityFilter] : ids;
  for (const cityId of cities) {
    if (!perCity[cityId]) {
      log.warn(`bucket "${cityId}" is not in this manifest (have: ${ids.join(', ')})`);
      continue;
    }
    const files = cityShardFiles(versionDir, cityId);
    console.log(`\n== ${cityId}: ${files.length} shard file(s)`);
    const show = shardFilter
      ? files.filter((f) => f.key2 === shardFilter || f.key3 === shardFilter)
      : files;
    if (shardFilter && show.length === 0) {
      log.warn(`no shard "${shardFilter}" in ${cityId}`);
      continue;
    }

    let printed = 0;
    const scanning = Boolean(grep || shardFilter);
    const filesToScan = scanning || boolFlag(flags, 'all', false) ? show : show.slice(0, 40);
    for (const file of filesToScan) {
      const records = readShard(file.abs);
      if (grep || shardFilter) {
        const needle = grep ? grep.toLowerCase() : null;
        const hits = records.filter((r) => !needle || r.n.toLowerCase().includes(needle));
        for (const r of hits) {
          if (printed >= limit) break;
          printed += 1;
          console.log(
            `  ${r.k === 'a' ? 'area ' : 'place'}  ${r.n}` +
              `${r.a ? `  [in ${r.a}]` : ''}  ${r.g[0]},${r.g[1]}  ${r.t}`,
          );
        }
      } else {
        console.log(
          `  ${file.rel.padEnd(24)} ${String(records.length).padStart(4)} records  ${formatBytes(file.gzBytes)}`,
        );
      }
    }
    if (!scanning && show.length > 40) {
      console.log(`  ... ${show.length - 40} more shard files (use --all to list them, or --grep <text>)`);
    }
    if (grep || shardFilter) {
      console.log(`  (${printed} record(s) shown${printed >= limit ? `, capped at --limit ${limit}` : ''})`);
    }
  }
  return { version };
}
