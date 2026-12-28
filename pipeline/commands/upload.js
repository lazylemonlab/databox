/**
 * `databox upload` - publish a v2 release from ./dist to Cloudflare R2.
 *
 * Uploads, in order: city files, then r/<release>/index.json, then
 * latest.json LAST, so a client never sees a pointer to files that are not
 * there yet. Only city files whose sha256 differs from the published index are
 * uploaded. Old `v2026-12/` shards are left untouched so installed apps keep
 * working.
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../lib/config.js';
import { R2Client } from '../lib/r2.js';
import { fileExists, sha256Hex } from '../lib/fsutil.js';
import { createLogger, formatBytes, formatInt } from '../lib/log.js';
import { boolFlag, strFlag } from '../lib/cli.js';

const JSON_TYPE = 'application/json; charset=utf-8';

export async function runUpload(flags) {
  const outDir = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const dryRun = boolFlag(flags, 'dry-run', false);
  const force = boolFlag(flags, 'force', false);
  const verbose = boolFlag(flags, 'verbose', false);
  const concurrency = Math.max(1, Number(strFlag(flags, 'concurrency', '8')) || 8);
  const log = createLogger({ prefix: 'upload' });

  const latestPath = path.join(outDir, 'latest.json');
  if (!fileExists(latestPath)) {
    throw new Error(`No latest.json at ${latestPath}. Run "npm run build" first.`);
  }
  const latestBuf = fs.readFileSync(latestPath);
  const latest = JSON.parse(latestBuf.toString('utf8'));
  const indexAbs = path.join(outDir, ...String(latest.index).split('/'));
  if (!fileExists(indexAbs)) {
    throw new Error(`latest.json points at ${latest.index}, which is missing.`);
  }
  const indexBuf = fs.readFileSync(indexAbs);
  const index = JSON.parse(indexBuf.toString('utf8'));

  if (index.partial && !boolFlag(flags, 'allow-partial', false)) {
    if (dryRun) {
      log.warn(
        `this release is PARTIAL (--city ${index.city_filter}); a real upload would be refused ` +
          'unless you pass --allow-partial',
      );
    } else {
      throw new Error(
        `Refusing to publish a partial build (city_filter=${index.city_filter}). ` +
          'Re-run without --city, or pass --allow-partial.',
      );
    }
  }

  const cityObjects = [];
  let totalBytes = 0;
  for (const city of index.cities) {
    const abs = path.join(outDir, ...city.file.split('/'));
    if (!fileExists(abs)) throw new Error(`index lists ${city.file} but the file is missing: ${abs}`);
    const buf = fs.readFileSync(abs);
    if (sha256Hex(buf) !== city.sha256) {
      throw new Error(`${city.file} changed on disk after the build; rebuild first`);
    }
    cityObjects.push({ key: city.file, buf, bytes: buf.length, sha256: city.sha256 });
    totalBytes += buf.length;
  }

  let client = null;
  let remoteLatest = null;
  let remoteIndex = null;
  if (!dryRun) {
    client = R2Client.fromEnv();
    log.step(`target: r2://${client.bucket} (${client.endpoint})`);
    const rl = await client.getObject('latest.json');
    if (rl) {
      try {
        remoteLatest = JSON.parse(rl.body.toString('utf8'));
      } catch {
        remoteLatest = null;
      }
    }
    if (remoteLatest?.index) {
      const ri = await client.getObject(remoteLatest.index);
      if (ri) {
        try {
          remoteIndex = JSON.parse(ri.body.toString('utf8'));
        } catch {
          remoteIndex = null;
        }
      }
    }
    log.info(
      remoteLatest
        ? `remote latest: ${remoteLatest.release}${remoteIndex ? ` (${remoteIndex.cities?.length ?? 0} cities)` : ''}`
        : 'remote latest: none yet (first publish)',
    );
  } else {
    log.step('dry run - nothing will be written to R2');
  }

  const remoteCitySha = new Map((remoteIndex?.cities ?? []).map((c) => [c.file, c.sha256]));
  const toUpload = cityObjects.filter((o) => force || remoteCitySha.get(o.key) !== o.sha256);
  const uploadBytes = toUpload.reduce((sum, o) => sum + o.bytes, 0);
  const sameIndex = Boolean(remoteIndex) && JSON.stringify(remoteIndex) === JSON.stringify(index);
  const indexNeeds = force || !sameIndex;
  const sameLatest =
    Boolean(remoteLatest) &&
    remoteLatest.release === latest.release &&
    remoteLatest.index === latest.index;
  const latestNeeds = force || !sameLatest;

  log.step(
    `${formatInt(toUpload.length)}/${formatInt(cityObjects.length)} city file(s) to upload ` +
      `(${formatBytes(uploadBytes)}), index ${indexNeeds ? 'will be updated' : 'is up to date'}, ` +
      `latest ${latestNeeds ? 'will be updated' : 'is up to date'}`,
  );

  let uploaded = 0;
  let done = 0;
  const total = toUpload.length;
  const putCity = async (o) => {
    if (dryRun) {
      log.info(`would PUT ${o.key} (${formatInt(o.bytes)} bytes)`);
    } else {
      await client.putObject(o.key, o.buf, { contentType: JSON_TYPE, contentEncoding: 'gzip' });
      uploaded += 1;
    }
    done += 1;
    if (verbose || done % 25 === 0 || done === total) log.info(`  ${done}/${total} ${o.key}`);
  };

  if (dryRun) {
    for (const o of toUpload) await putCity(o);
  } else if (total > 0) {
    const workers = Math.max(1, Math.min(concurrency, total));
    let next = 0;
    await Promise.all(
      Array.from({ length: workers }, async () => {
        for (;;) {
          const i = next;
          next += 1;
          if (i >= total) return;
          await putCity(toUpload[i]);
        }
      }),
    );
  }

  // index, then latest.json LAST.
  if (indexNeeds) {
    if (dryRun) log.info(`would PUT ${latest.index} (${formatInt(indexBuf.length)} bytes)`);
    else {
      await client.putObject(latest.index, indexBuf, { contentType: JSON_TYPE });
      log.step(`uploaded ${latest.index}`);
    }
  }
  if (latestNeeds) {
    if (dryRun) log.info(`would PUT latest.json (${formatInt(latestBuf.length)} bytes)`);
    else {
      await client.putObject('latest.json', latestBuf, { contentType: JSON_TYPE });
      log.step(`published latest.json -> release ${latest.release}`);
    }
  }

  log.step(
    dryRun
      ? `dry run complete - ${formatInt(toUpload.length)} city file(s) + index + latest would be uploaded`
      : `done - ${formatInt(uploaded)} city file(s) uploaded`,
  );

  return {
    dryRun,
    uploaded,
    cityFiles: cityObjects.length,
    toUpload: toUpload.length,
    bytes: uploadBytes,
    indexNeeds,
    latestNeeds,
  };
}
