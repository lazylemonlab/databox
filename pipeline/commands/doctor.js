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
  const latestPath = path.join(outDir, 'latest.json');
  if (!fileExists(latestPath)) {
    line(
      'warn',
      'dist',
      'no latest.json yet',
      'Run a build: node pipeline/index.js build --pbf <file> --city pune',
    );
  } else {
    try {
      const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
      const indexAbs = path.join(outDir, ...String(latest.index ?? '').split('/'));
      if (!fileExists(indexAbs)) {
        line('fail', 'dist files', `${latest.index} is missing`, 'Rebuild: latest.json points at an index that does not exist.');
      } else {
        const index = JSON.parse(fs.readFileSync(indexAbs, 'utf8'));
        const total = (index.cities ?? []).reduce((sum, c) => sum + (c.count ?? 0), 0);
        const partial = index.partial ? `, partial (city=${index.city_filter})` : '';
        line(
          'pass',
          'dist',
          `release ${index.release}: ${formatInt(total)} records, ` +
            `${formatInt((index.cities ?? []).length)} city file(s)${partial}`,
        );
        const missing = (index.cities ?? []).filter(
          (c) => !fileExists(path.join(outDir, ...String(c.file).split('/'))),
        );
        if (missing.length === 0) line('pass', 'dist files', `${(index.cities ?? []).length} city file(s) present`);
        else {
          line('fail', 'dist files', `${missing.length} city file(s) missing (e.g. ${missing[0].file})`, 'Rebuild or restore dist/.');
        }
      }
    } catch (err) {
      line('fail', 'dist', `latest.json/index.json is not valid JSON: ${err.message}`, 'Delete dist/ and rebuild.');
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
      const remote = await client.getObject('latest.json');
      if (!remote) {
        line('pass', 'r2 remote', `bucket "${client.bucket}" reachable, no latest.json published yet`);
      } else {
        const latest = JSON.parse(remote.body.toString('utf8'));
        let detail = `latest.json -> release ${latest.release}`;
        let partial = false;
        let cityFilter = null;
        const ri = latest.index ? await client.getObject(latest.index) : null;
        if (ri) {
          const index = JSON.parse(ri.body.toString('utf8'));
          const total = (index.cities ?? []).reduce((sum, c) => sum + (c.count ?? 0), 0);
          detail += `, ${formatInt(total)} records, ${formatInt((index.cities ?? []).length)} city file(s)`;
          partial = Boolean(index.partial);
          cityFilter = index.city_filter;
        }
        line('pass', 'r2 remote', detail);
        if (partial) {
          line(
            'warn',
            'r2 remote',
            `the published release is a partial (--city ${cityFilter}) build`,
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
    const target = `${publicUrl.replace(/\/+$/, '')}/latest.json`;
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
