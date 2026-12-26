/**
 * `databox upload` - sync ./dist to Cloudflare R2.
 *
 * Only objects whose SHA-256 differs from the manifest already published at
 * the bucket root are uploaded, and manifest.json is always written LAST so a
 * client never sees a manifest pointing at shards that are not there yet.
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../lib/config.js';
import { R2Client } from '../lib/r2.js';
import { fileExists, sha256Hex } from '../lib/fsutil.js';
import { createLogger, formatBytes, formatInt } from '../lib/log.js';
import { boolFlag, strFlag } from '../lib/cli.js';

const CONTENT_TYPE = 'application/json; charset=utf-8';

export async function runUpload(flags) {
  const outDir = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const dryRun = boolFlag(flags, 'dry-run', false);
  const prune = boolFlag(flags, 'prune', false);
  const force = boolFlag(flags, 'force', false);
  const verbose = boolFlag(flags, 'verbose', false);
  const concurrency = Math.max(1, Number(strFlag(flags, 'concurrency', '8')) || 8);
  const log = createLogger({ prefix: 'upload' });

  const manifestPath = path.join(outDir, 'manifest.json');
  if (!fileExists(manifestPath)) {
    throw new Error(`No manifest.json at ${manifestPath}. Run "npm run build" first.`);
  }
  const manifestBuf = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const objects = manifest.objects ?? [];
  if (objects.length === 0) throw new Error('manifest.json has no objects to upload');

  if (manifest.partial && !boolFlag(flags, 'allow-partial', false)) {
    if (dryRun) {
      log.warn(
        `this dist/ is a PARTIAL build (--city ${manifest.city_filter}); a real upload would be refused ` +
          'unless you pass --allow-partial, because it would replace the published manifest ' +
          'with a single-bucket dataset',
      );
    } else {
      throw new Error(
        `Refusing to publish a partial build (city_filter=${manifest.city_filter}).\n` +
          '  This dist/ was produced with --city and would replace the published manifest\n' +
          '  with a single-bucket dataset. Re-run the build without --city, or pass\n' +
          '  --allow-partial if that is really what you want.',
      );
    }
  }

  let client = null;
  let remoteManifest = null;
  if (!dryRun) {
    client = R2Client.fromEnv();
    log.step(`target: r2://${client.bucket} (${client.endpoint})`);
    const remote = await client.getObject('manifest.json');
    if (remote) {
      try {
        remoteManifest = JSON.parse(remote.body.toString('utf8'));
      } catch {
        remoteManifest = null;
      }
    }
    log.info(
      remoteManifest
        ? `remote manifest: ${remoteManifest.version} (${(remoteManifest.objects ?? []).length} objects)`
        : 'remote manifest: none yet (first publish)',
    );
  } else {
    log.step('dry run - nothing will be written to R2');
  }

  const prevByKey = new Map((remoteManifest?.objects ?? []).map((o) => [o.key, o]));
  const toUpload = [];
  let skipped = 0;
  let uploadBytes = 0;
  for (const obj of objects) {
    const prev = prevByKey.get(obj.key);
    if (!force && prev && prev.sha256 === obj.sha256) {
      skipped += 1;
      continue;
    }
    const abs = path.join(outDir, ...obj.key.split('/'));
    if (!fileExists(abs)) throw new Error(`Manifest lists ${obj.key} but the file is missing: ${abs}`);
    toUpload.push(obj);
    uploadBytes += obj.bytes;
  }

  const manifestNeedsUpload = force || !remoteManifest || !sameManifest(remoteManifest, manifest);

  log.step(
    `${formatInt(toUpload.length)} object(s) to upload (${formatBytes(uploadBytes)}), ` +
      `${formatInt(skipped)} unchanged, manifest ${manifestNeedsUpload ? 'will be updated' : 'is up to date'}`,
  );

  let uploaded = 0;
  let done = 0;
  const total = toUpload.length;

  const putOne = async (obj) => {
    const abs = path.join(outDir, ...obj.key.split('/'));
    const buf = fs.readFileSync(abs);
    if (sha256Hex(buf) !== obj.sha256) {
      throw new Error(`${obj.key} changed on disk after the build (sha256 mismatch); rebuild first`);
    }
    if (dryRun) {
      log.info(`would PUT ${obj.key} (${formatInt(buf.length)} bytes)`);
    } else {
      await client.putObject(obj.key, buf, { contentType: CONTENT_TYPE, contentEncoding: 'gzip' });
      uploaded += 1;
    }
    done += 1;
    if (verbose || done % 100 === 0 || done === total) {
      log.info(`  ${done}/${total} ${obj.key}`);
    }
  };

  if (dryRun) {
    for (const obj of toUpload) await putOne(obj);
  } else {
    // Small worker pool: an all-India build is ~13k objects, and sequential
    // PUTs would take far longer than the build itself.
    const workers = Math.max(1, Math.min(concurrency, total));
    let next = 0;
    await Promise.all(
      Array.from({ length: workers }, async () => {
        for (;;) {
          const i = next;
          next += 1;
          if (i >= total) return;
          await putOne(toUpload[i]);
        }
      }),
    );
  }

  // manifest.json LAST - only after every shard succeeded.
  if (manifestNeedsUpload) {
    if (dryRun) {
      log.info(`would PUT manifest.json (${formatInt(manifestBuf.length)} bytes)`);
    } else {
      await client.putObject('manifest.json', manifestBuf, { contentType: CONTENT_TYPE });
      log.step(`published manifest.json -> version ${manifest.version}`);
    }
  }

  // Optional cleanup of objects that existed in the previous manifest only.
  let pruned = 0;
  if (prune) {
    const currentKeys = new Set(objects.map((o) => o.key));
    const stale = [...prevByKey.keys()].filter((k) => !currentKeys.has(k));
    for (const key of stale) {
      if (dryRun) {
        log.info(`would DELETE ${key}`);
      } else {
        await client.deleteObject(key);
        pruned += 1;
      }
    }
    if (stale.length > 0) log.step(`pruned ${formatInt(stale.length)} stale object(s)`);
  }

  log.step(
    dryRun
      ? `dry run complete - ${formatInt(toUpload.length)} object(s) + manifest would be uploaded`
      : `done - ${formatInt(uploaded)} object(s) uploaded, ${formatInt(skipped)} skipped, ${formatInt(pruned)} pruned`,
  );

  return { dryRun, uploaded, skipped, pruned, toUpload: toUpload.length, bytes: uploadBytes };
}

/** Compare the meaningful parts of two manifests (ignore generated_at). */
function sameManifest(a, b) {
  if (!a || !b) return false;
  if (a.version !== b.version) return false;
  const ao = a.objects ?? [];
  const bo = b.objects ?? [];
  if (ao.length !== bo.length) return false;
  for (let i = 0; i < ao.length; i += 1) {
    if (ao[i].key !== bo[i].key || ao[i].sha256 !== bo[i].sha256 || ao[i].bytes !== bo[i].bytes) {
      return false;
    }
  }
  return true;
}
