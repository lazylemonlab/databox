/** `databox build` - PBF -> gzipped shards + manifest. */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, loadConfig } from '../lib/config.js';
import { extractFeatures } from '../lib/extract.js';
import { assemble } from '../lib/assemble.js';
import { writeVersion } from '../lib/shard.js';
import { ensureDir, sha256File, writeFileEnsured } from '../lib/fsutil.js';
import { createLogger, formatBytes, formatInt } from '../lib/log.js';
import { boolFlag, defaultVersion, strFlag } from '../lib/cli.js';

export async function runBuild(flags) {
  const pbfPath = path.resolve(
    strFlag(flags, 'pbf', path.join(REPO_ROOT, 'data', 'india-latest.osm.pbf')),
  );
  const outDir = path.resolve(strFlag(flags, 'out', path.join(REPO_ROOT, 'dist')));
  const version = strFlag(flags, 'version', defaultVersion());
  const cityFilter = strFlag(flags, 'city', null);
  const quiet = boolFlag(flags, 'quiet', false);
  const log = createLogger({ quiet, prefix: 'build' });

  if (!/^[A-Za-z0-9._-]+$/.test(version)) {
    throw new Error(`Invalid --version "${version}" (allowed: letters, digits, . _ -)`);
  }
  if (!fs.existsSync(pbfPath)) {
    throw new Error(
      `Source PBF not found: ${pbfPath}\n` +
        '  Download it from https://download.geofabrik.de/asia/india-latest.osm.pbf\n' +
        '  and place it in ./data/ (git-ignored), or pass --pbf <path>.',
    );
  }

  const config = loadConfig();
  if (cityFilter && !config.byId.has(cityFilter)) {
    throw new Error(
      `Unknown --city "${cityFilter}". Known buckets: ${[...config.byId.keys()].join(', ')}`,
    );
  }

  const pbfBytes = fs.statSync(pbfPath).size;
  log.step(
    `build ${version} from ${path.basename(pbfPath)} (${formatBytes(pbfBytes)})` +
      (cityFilter ? ` - bucket filter: ${cityFilter}` : ''),
  );

  const { features, stats: extractStats } = extractFeatures({
    pbfPath,
    indiaBbox: config.indiaBbox,
    rules: config.extract.rules,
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

  ensureDir(outDir);
  log.step(`writing shards to ${path.join(outDir, version)}`);
  const { manifest, manifestPath } = writeVersion({
    outDir,
    version,
    records,
    config,
    cityIds,
    source,
    cityFilter,
    log,
  });

  const report = {
    version,
    generated_at: manifest.generated_at,
    city_filter: cityFilter,
    source,
    extract: extractStats,
    assemble: assembleStats,
    counts: manifest.counts,
    bytes_written: manifest.objects.reduce((sum, o) => sum + o.bytes, 0),
  };
  writeFileEnsured(path.join(outDir, 'build-report.json'), `${JSON.stringify(report, null, 2)}\n`);

  log.step(
    `done: ${formatInt(manifest.counts.records)} records ` +
      `(${formatInt(manifest.counts.areas)} areas, ${formatInt(manifest.counts.places)} places) ` +
      `in ${formatInt(manifest.counts.objects)} objects, ` +
      `${formatBytes(report.bytes_written)} gzipped`,
  );
  log.step(`manifest: ${manifestPath}`);

  if (assembleStats.droppedOutsideBucket > 0) {
    log.info(`  dropped (outside every bucket): ${formatInt(assembleStats.droppedOutsideBucket)}`);
  }
  if (extractStats.droppedOutsideIndia > 0) {
    log.info(`  dropped (outside India bbox): ${formatInt(extractStats.droppedOutsideIndia)}`);
  }
  if (extractStats.droppedNoGeometry > 0) {
    log.info(`  dropped (no resolvable geometry): ${formatInt(extractStats.droppedNoGeometry)}`);
  }

  return { manifest, report };
}
