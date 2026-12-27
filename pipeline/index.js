#!/usr/bin/env node
/**
 * databox CLI
 *
 *   node pipeline/index.js doctor   [--r2] [--url <public-base-url>]
 *   node pipeline/index.js audit    [--pbf data/india-latest.osm.pbf] [--city pune]
 *   node pipeline/index.js build    --pbf data/india-latest.osm.pbf [--city pune] [--release <id>]
 *   node pipeline/index.js validate [--dist dist] [--release <id>] [--verbose]
 *   node pipeline/index.js inspect  [--city pune] [--grep wakad] [--limit 20]
 *   node pipeline/index.js decode   <file-or-dir> [--out readable] [--dist dist]
 *   node pipeline/index.js upload   [--dist dist] [--dry-run] [--force] [--allow-partial]
 */

import path from 'node:path';
import { REPO_ROOT } from './lib/config.js';
import { loadDotEnv } from './lib/env.js';
import { parseArgs } from './lib/cli.js';
import { runBuild } from './commands/build.js';
import { runValidate } from './commands/validate.js';
import { runUpload } from './commands/upload.js';
import { runDoctor } from './commands/doctor.js';
import { runInspect } from './commands/inspect.js';
import { runDecode } from './commands/decode.js';
import { runAudit } from './commands/audit.js';

const USAGE = `databox - offline India locality dataset pipeline

Where am I?  (read-only, safe to run any time)
  node pipeline/index.js doctor   [--r2] [--url <public-base-url>] [--pbf <file>]
      --r2               also test the R2 connection (reads latest.json)
      --url <url>        also test the public read URL (or set DATABOX_PUBLIC_URL)

Profile the source data (read-only)
  node pipeline/index.js audit    [options]
      --pbf <file>       source .osm.pbf (default: data/india-latest.osm.pbf)
      --city <id>        bucket to profile (default: pune)
      --names <a,b,c>    locality names to count (default: Wakad,Baner,Pashan,Sutarwadi)

Build locally
  node pipeline/index.js build    [options]
      --pbf <file>       source .osm.pbf (default: data/india-latest.osm.pbf)
      --out <dir>        output root (default: dist)
      --release <id>     release id (default: YYYY-MM-DD-1, UTC)
      --city <id>        build a single bucket, e.g. --city pune (marks the release "partial")
      --allow-drop       allow a city to lose more than 20% of its records vs the last release
      --quiet            only print step lines

Check the result
  node pipeline/index.js validate [options]
      --dist <dir>       output root (default: dist)
      --release <id>     release to check (default: taken from latest.json)
      --verbose          print every passing check

  node pipeline/index.js inspect  [options]
      --city <id>        show that city's records (with --grep) or its file
      --grep <text>      show records whose name contains <text>
      --limit <n>        max records to print (default: 20)

Read a file
  node pipeline/index.js decode   <file-or-dir> [options]
      <path>             a .json file (gzipped or plain) or a directory to walk
      --out <dir>        where readable copies go (default: readable)
      --dist <dir>       dist root used to mirror paths (default: dist)
      --verbose          list every file when decoding a directory
      --quiet            only print the final summary
      Existing readable files are overwritten. The input is never modified.

Publish
  node pipeline/index.js upload   [options]
      --dry-run          print the upload plan, touch nothing
      --force            re-upload every city file even when the sha256 matches
      --allow-partial    allow publishing a dist/ that was built with --city
      --verbose          log every object

Environment (read from .env, or the real environment which always wins):
      R2_ACCOUNT_ID  R2_ACCESS_KEY_ID  R2_SECRET_ACCESS_KEY  R2_BUCKET
      DATABOX_PUBLIC_URL   public read base URL, used by \`doctor\` only
`;

async function main() {
  loadDotEnv(path.join(REPO_ROOT, '.env'));
  const { cmd, flags, positional } = parseArgs(process.argv.slice(2));

  if (!cmd || cmd === 'help' || flags.help || cmd === '--help') {
    console.log(USAGE);
    return 0;
  }

  switch (cmd) {
    case 'doctor': {
      const result = await runDoctor(flags);
      return result.ok ? 0 : 1;
    }
    case 'build': {
      await runBuild(flags);
      return 0;
    }
    case 'validate': {
      const result = await runValidate(flags);
      return result.ok ? 0 : 1;
    }
    case 'inspect': {
      await runInspect(flags);
      return 0;
    }
    case 'decode': {
      await runDecode(flags, positional);
      return 0;
    }
    case 'audit': {
      await runAudit(flags);
      return 0;
    }
    case 'upload': {
      await runUpload(flags);
      return 0;
    }
    default: {
      console.error(`Unknown command "${cmd}".\n`);
      console.log(USAGE);
      return 2;
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`\n${err?.stack ?? err}`);
    process.exitCode = 1;
  });
