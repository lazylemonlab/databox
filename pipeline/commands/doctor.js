/**
 * `databox doctor` - "where am I, and is this step OK?"
 *
 * Read-only. Never uploads, never modifies anything. Prints one line per
 * check with PASS / WARN / FAIL and a hint for what to do next. Exits 1 only
 * when something is actually broken (FAIL), not for warnings.
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, loadConfig } from '../lib/config.js';
import { R2Client } from '../lib/r2.js';
import { fileExists } from '../lib/fsutil.js';
import { formatBytes, formatInt } from '../lib/log.js';
import { boolFlag, strFlag } from '../lib/cli.js';

const R2_VARS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'];

export async function runDoctor(flags) {
  const counts = { pass: 0, warn: 0, fail: 0 };

  // Plain stdout on purpose: this is a report, so the order of the lines
  // matters and mixing stderr would scramble it.
  const line = (level, title, detail, hint) => {
    const tag = level === 'pass' ? 'PASS' : level === 'warn' ? 'WARN' : 'FAIL';
    if (level === 'pass') counts.pass += 1;
    else if (level === 'warn') counts.warn += 1;
    else counts.fail += 1;
    console.log(`${tag}  ${title}${detail ? ` - ${detail}` : ''}`);
    if (hint) console.log(`      -> ${hint}`);
  };

  // 1. Node version -------------------------------------------------------
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) line('pass', 'node', `v${process.versions.node}`);
  else {
    line('fail', 'node', `v${process.versions.node} is too old`, 'Install Node 20 or newer (24 recommended).');
  }

  // 2. Config -------------------------------------------------------------
  let config = null;
  try {
    config = loadConfig();
    const metro = config.buckets.filter((b) => b.kind === 'metro').length;
    const state = config.buckets.filter((b) => b.kind === 'state').length;
    const ruleCount = config.extract.rules.filter((r) => r.enabled !== false).length;
    const overrideCities = config.cityOverrides.size;
    line(
      'pass',
      'config',
      `${config.buckets.length} buckets (${metro} metro, ${state} state), ` +
        `${ruleCount} extract rule(s), ${overrideCities} city override(s)`,
    );
  } catch (err) {
    line(
      'fail',
      'config',
      err.message,
      'Fix config/cities.json, config/extract.json, config/overrides.json or config/cities/<id>.json.',
    );
  }

  // 3. Source extract -----------------------------------------------------
  const pbf = path.resolve(strFlag(flags, 'pbf', path.join(REPO_ROOT, 'data', 'india-latest.osm.pbf')));
  const dataDir = path.join(REPO_ROOT, 'data');
  const found = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((f) => f.endsWith('.osm.pbf'))
    : [];
  if (fileExists(pbf)) {
    line('pass', 'source pbf', `${path.relative(REPO_ROOT, pbf)} (${formatBytes(fs.statSync(pbf).size)})`);
  } else if (found.length > 0) {
    line(
      'warn',
      'source pbf',
      `${path.relative(REPO_ROOT, pbf)} not found, but data/ has: ${found.join(', ')}`,
      `Pass --pbf data/${found[0]} to build from it.`,
    );
  } else {
    line(
      'warn',
      'source pbf',
      'no .osm.pbf in ./data',
      'Download one (see docs/01-local-build.md) or pass --pbf <path>.',
    );
  }

  // 4. Local build output -------------------------------------------------
  const outDir = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const manifestPath = path.join(outDir, 'manifest.json');
  let manifest = null;
  if (!fileExists(manifestPath)) {
    line(
      'warn',
      'dist',
      'no manifest.json yet',
      'Run a build: node pipeline/index.js build --pbf <file> --city pune',
    );
  } else {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const versionDir = path.join(outDir, manifest.version);
      const partial = manifest.partial ? `, partial (city=${manifest.city_filter})` : '';
      line(
        'pass',
        'dist',
        `manifest ${manifest.version}: ${formatInt(manifest.counts?.records ?? 0)} records, ` +
          `${formatInt(manifest.counts?.objects ?? 0)} objects${partial}`,
      );
      if (!fs.existsSync(versionDir)) {
        line('fail', 'dist files', `${manifest.version}/ is missing`, 'Rebuild: the manifest points at files that do not exist.');
      } else {
        const missing = (manifest.objects ?? []).filter(
          (o) => !fileExists(path.join(outDir, ...o.key.split('/'))),
        );
        if (missing.length === 0) line('pass', 'dist files', `${manifest.objects.length} objects present`);
        else {
          line('fail', 'dist files', `${missing.length} object(s) missing (e.g. ${missing[0].key})`, 'Rebuild or restore dist/.');
        }
      }
    } catch (err) {
      line('fail', 'dist', `manifest.json is not valid JSON: ${err.message}`, 'Delete dist/ and rebuild.');
    }
  }

  // 5. R2 credentials -----------------------------------------------------
  const missingVars = R2_VARS.filter((v) => !process.env[v]);
  const wantR2 = boolFlag(flags, 'r2', false);
  if (missingVars.length === 0) {
    line('pass', 'r2 credentials', `${R2_VARS.join(', ')} all set (bucket: ${process.env.R2_BUCKET})`);
  } else if (wantR2) {
    line(
      'fail',
      'r2 credentials',
      `missing ${missingVars.join(', ')}`,
      'Copy .env.example to .env and fill it in (see docs/02-r2-setup.md).',
    );
  } else {
    line(
      'warn',
      'r2 credentials',
      `missing ${missingVars.join(', ')}`,
      'Only needed to upload. See docs/02-r2-setup.md, then re-run with --r2 to test the connection.',
    );
  }

  // 6. R2 reachability (read-only) ---------------------------------------
  if (wantR2 && missingVars.length === 0) {
    try {
      const client = R2Client.fromEnv();
      const remote = await client.getObject('manifest.json');
      if (!remote) {
        line('pass', 'r2 remote', `bucket "${client.bucket}" reachable, no manifest.json published yet`);
      } else {
        const parsed = JSON.parse(remote.body.toString('utf8'));
        line(
          'pass',
          'r2 remote',
          `manifest ${parsed.version}, ${formatInt(parsed.counts?.records ?? 0)} records, ` +
            `${formatInt((parsed.objects ?? []).length)} objects`,
        );
        if (parsed.partial) {
          line(
            'warn',
            'r2 remote',
            `the published manifest is a partial (--city ${parsed.city_filter}) build`,
            'Publish a full build when you are ready: drop --city and upload again.',
          );
        }
      }
    } catch (err) {
      line(
        'fail',
        'r2 remote',
        err.message,
        'Check account id / token / bucket name (docs/02-r2-setup.md); the token needs Object Read & Write.',
      );
    }
  }

  // 7. Public read URL (optional) ----------------------------------------
  const publicUrl = strFlag(flags, 'url', process.env.DATABOX_PUBLIC_URL ?? null);
  if (publicUrl) {
    const target = `${publicUrl.replace(/\/+$/, '')}/manifest.json`;
    try {
      const res = await fetch(target, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) line('pass', 'public url', `${target} -> ${res.status}`);
      else {
        line(
          'warn',
          'public url',
          `${target} -> ${res.status}`,
          'Public access may still be disabled, or nothing is uploaded yet (docs/02-r2-setup.md).',
        );
      }
    } catch (err) {
      line('warn', 'public url', `${target} -> ${err.message}`, 'Check the URL, or that public access is enabled.');
    }
  } else {
    line(
      'warn',
      'public url',
      'DATABOX_PUBLIC_URL not set',
      'Set it once the bucket is publicly readable, e.g. DATABOX_PUBLIC_URL=https://pub-xxxx.r2.dev',
    );
  }

  console.log(`\nsummary: ${counts.pass} ok, ${counts.warn} warning(s), ${counts.fail} failed`);
  return { ok: counts.fail === 0, ...counts };
}
