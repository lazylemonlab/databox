/** `databox build` - PBF -> one gzipped file per city + index + latest. */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, loadConfig } from '../lib/config.js';
import { extractFeatures } from '../lib/extract.js';
import { assemble } from '../lib/assemble.js';
import { defaultRelease, writeRelease } from '../lib/emit.js';
import { writeReport } from '../lib/report.js';
import { ensureDir, sha256File, writeFileEnsured } from '../lib/fsutil.js';
import { createLogger, formatBytes, formatInt } from '../lib/log.js';
import { boolFlag, strFlag, UsageError } from '../lib/cli.js';

/**
 * The release currently pointed at by `latest.json` in the output folder, if
 * any. Throws when the file exists but cannot be read: a broken previous
 * release must not silently disable the §11 count guard.
 */
function readPreviousRelease(outDir) {
  const latestPath = path.join(outDir, 'latest.json');
  if (!fs.existsSync(latestPath)) return null;
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const indexAbs = path.join(outDir, ...String(latest.index ?? '').split('/'));
  if (!fs.existsSync(indexAbs)) {
    throw new Error(
      `previous release: ${latest.index} (from ${latestPath}) is missing; rebuild or remove ${outDir} first`,
    );
  }
  const index = JSON.parse(fs.readFileSync(indexAbs, 'utf8'));
  const counts = new Map();
  for (const city of index.cities ?? []) counts.set(city.id, city.count ?? 0);
  return { release: index.release ?? latest.release, counts, partial: Boolean(index.partial) };
}

export async function runBuild(flags) {
  const pbfPath = path.resolve(
    strFlag(flags, 'pbf', path.join(REPO_ROOT, 'data', 'india-latest.osm.pbf')),
  );
  const outDir = path.resolve(strFlag(flags, 'out', path.join(REPO_ROOT, 'dist')));
  const release = strFlag(flags, 'release', strFlag(flags, 'version', defaultRelease()));
  const cityFilter = strFlag(flags, 'city', null);
  const quiet = boolFlag(flags, 'quiet', false);
  const log = createLogger({ quiet, prefix: 'build' });

  if (!/^[A-Za-z0-9._-]+$/.test(release)) {
    throw new UsageError(`Invalid --release "${release}" (allowed: letters, digits, . _ -)`);
  }
  if (!fs.existsSync(pbfPath)) {
    throw new UsageError(
      `Source PBF not found: ${pbfPath}\n` +
        '  Download it from https://download.geofabrik.de/asia/india-latest.osm.pbf\n' +
        '  and place it in ./data/ (git-ignored), or pass --pbf <path>.',
    );
  }

  const config = loadConfig();
  if (cityFilter && !config.byId.has(cityFilter)) {
    throw new UsageError(
      `Unknown --city "${cityFilter}". Known buckets: ${[...config.byId.keys()].join(', ')}`,
    );
  }

  const pbfBytes = fs.statSync(pbfPath).size;
  log.step(
    `build ${release} from ${path.basename(pbfPath)} (${formatBytes(pbfBytes)})` +
      (cityFilter ? ` - bucket filter: ${cityFilter}` : ''),
  );

  const { features, stats: extractStats } = extractFeatures({
    pbfPath,
    indiaBbox: config.indiaBbox,
    rules: config.extract.rules,
    exclude: config.extract.exclude ?? [],
    log,
  });
  log.step(`extracted ${formatInt(features.length)} candidate features`);

  const { records, stats: assembleStats, cityIds } = assemble({
    features,
    config,
    cityFilter,
    log,
  });
  log.step(`assembled ${formatInt(records.length)} records across ${cityIds.length} bucket(s)`);

  const source = {
    pbf: path.basename(pbfPath),
    bytes: pbfBytes,
    sha256: sha256File(pbfPath),
  };

  // §11: no city's record count may fall more than 20% from the last release
  // in this output folder without an explicit override.
  ensureDir(outDir);
  const previous = readPreviousRelease(outDir);
  const countsByCity = new Map();
  for (const rec of records) countsByCity.set(rec.c, (countsByCity.get(rec.c) ?? 0) + 1);
  if (previous) {
    const drops = [];
    for (const [cityId, prevCount] of previous.counts) {
      const now = countsByCity.get(cityId) ?? 0;
      if (prevCount > 0 && now < prevCount * 0.8) {
        drops.push(`${cityId}: ${formatInt(prevCount)} -> ${formatInt(now)} (${((now / prevCount - 1) * 100).toFixed(1)}%)`);
      }
    }
    if (drops.length > 0) {
      const detail = drops.join(', ');
      if (boolFlag(flags, 'allow-drop', false)) {
        log.warn(`record count fell > 20% vs ${previous.release} (allowed by --allow-drop): ${detail}`);
      } else {
        throw new Error(
          `Refusing to write ${release}: record count fell more than 20% vs ${previous.release} (${detail}). ` +
            'Re-run with --allow-drop if the drop is intended.',
        );
      }
    }
  }

  log.step(`writing release ${release} to ${outDir}`);
  const result = writeRelease({
    outDir,
    release,
    records,
    config,
    source,
    cityFilter,
    log,
  });

  const report = {
    release,
    generated_at: new Date().toISOString(),
    city_filter: cityFilter,
    source,
    extract: extractStats,
    assemble: assembleStats,
    counts: result.counts,
    bytes_written: result.files.reduce((sum, f) => sum + f.bytes, 0),
  };
  writeFileEnsured(path.join(outDir, 'build-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  const reportPath = writeReport({ outDir, result, records, report, previous, config });
  log.info(`  report: ${reportPath}`);

  log.step(
    `done: ${formatInt(result.counts.records)} records ` +
      `(${formatInt(result.counts.areas)} areas, ${formatInt(result.counts.places)} places) ` +
      `in ${formatInt(result.counts.files)} city file(s), ` +
      `${formatBytes(report.bytes_written)} gzipped`,
  );
  log.step(`latest: ${path.join(outDir, 'latest.json')}  index: ${result.indexRel}`);

  if (assembleStats.droppedOutsideBucket > 0) {
    log.info(`  dropped (outside every bucket): ${formatInt(assembleStats.droppedOutsideBucket)}`);
  }
  if (extractStats.droppedOutsideIndia > 0) {
    log.info(`  dropped (outside India bbox): ${formatInt(extractStats.droppedOutsideIndia)}`);
  }
  if (extractStats.droppedNoGeometry > 0) {
    log.info(`  dropped (no resolvable geometry): ${formatInt(extractStats.droppedNoGeometry)}`);
  }

  return { release, result, report };
}
