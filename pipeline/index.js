#!/usr/bin/env node
/**
 * databox CLI
 *
 *   npm run doctor   -- [--r2] [--url <public-base-url>]
 *   npm run audit    -- [--pbf data/india-latest.osm.pbf] [--city pune]
 *   npm run build    -- [--pbf data/india-latest.osm.pbf] [--city pune] [--release <id>]
 *   npm run validate -- [--dist dist] [--release <id>] [--verbose]
 *   npm run inspect  -- [--city pune] [--grep wakad] [--limit 20]
 *   npm run decode dist/                                  (positional: no "--")
 *   npm run decode   -- <file-or-dir> [--out readable] [--dist dist]
 *   npm run upload   -- [--dist dist] [--dry-run] [--force] [--allow-partial]
 */

import path from 'node:path';
import { REPO_ROOT } from './lib/config.js';
import { loadDotEnv } from './lib/env.js';
import { parseArgs, validateArgs, UsageError } from './lib/cli.js';
import { runBuild } from './commands/build.js';
import { runValidate } from './commands/validate.js';
import { runUpload } from './commands/upload.js';
import { runDoctor } from './commands/doctor.js';
import { runInspect } from './commands/inspect.js';
import { runDecode } from './commands/decode.js';
import { runAudit } from './commands/audit.js';

const USAGE = `databox - offline India locality dataset pipeline

Run from the repo root. npm only forwards flags after "--", so put flags after
it: npm run inspect -- --city pune. Positional arguments need no "--":
npm run decode dist/  The same commands also work as
"node pipeline/index.js <command> [options]".

Where am I?  (read-only, safe to run any time)
  npm run doctor -- [options]
      --r2               also test the R2 connection (reads latest.json)
      --url <url>        also test the public read URL (or set DATABOX_PUBLIC_URL)
      --pbf <file>       source .osm.pbf (default: data/india-latest.osm.pbf)

Profile the source data (read-only)
  npm run audit -- [options]
      --pbf <file>       source .osm.pbf (default: data/india-latest.osm.pbf)
      --city <id>        bucket to profile (default: pune)
      --names <a,b,c>    locality names to count (default: Wakad,Baner,Pashan,Sutarwadi)

Build locally
  npm run build -- [options]
      --pbf <file>       source .osm.pbf (default: data/india-latest.osm.pbf)
      --out <dir>        output root (default: dist)
      --release <id>     release id (default: YYYY-MM-DD-1, UTC)
      --city <id>        build a single bucket, e.g. --city pune (marks the release "partial")
      --allow-drop       allow a city to lose more than 20% of its records vs the last release
      --quiet            only print step lines

Check the result
  npm run validate -- [options]
      --dist <dir>       output root (default: dist)
      --release <id>     release to check (default: taken from latest.json)
      --verbose          print every passing check

  npm run inspect -- [options]
      --city <id>        show that city's records (with --grep) or its file
      --grep <text>      show records whose name contains <text>
      --limit <n>        max records to print (default: 20)

Read a file
  npm run decode dist/                 every .json under dist/, mirrored into readable/
  npm run decode -- <file-or-dir> [options]
      <path>             a .json file (gzipped or plain) or a directory to walk
      --out <dir>        where readable copies go (default: readable)
      --dist <dir>       dist root used to mirror paths (default: dist)
      --verbose          list every file when decoding a directory
      --quiet            only print the final summary
      Existing readable files are overwritten. The input is never modified.

Publish
  npm run upload:dry                   same as upload -- --dry-run
  npm run upload -- [options]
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

  validateArgs(cmd, flags, positional);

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
    if (err instanceof UsageError) {
      console.error(`\n${err.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(`\n${err?.stack ?? err}`);
    process.exitCode = 1;
  });
