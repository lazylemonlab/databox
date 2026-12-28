/**
 * `databox decode` - write a human-readable copy of a dataset JSON file.
 *
 * Shards in `dist/` are gzipped (magic bytes 1F 8B), so a text editor shows
 * garbage. This command gunzips (when needed), pretty-prints the JSON and saves
 * the result under `readable/` (git-ignored). Existing files are overwritten.
 *
 *   decode dist/v2026-12/pune/wa.json   -> readable/v2026-12/pune/wa.json
 *   decode dist/manifest.json           -> readable/manifest.json
 *   decode dist/v2026-12                -> every .json below it, mirrored
 *   decode dist/v2026-12/pune/wa.json --out somewhere/else
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { REPO_ROOT } from '../lib/config.js';
import { ensureDir, fileExists, walkFiles } from '../lib/fsutil.js';
import { createLogger, formatBytes } from '../lib/log.js';
import { boolFlag, strFlag, UsageError } from '../lib/cli.js';

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

/** Gunzip when the bytes start with the gzip magic, otherwise use them as-is. */
export function readMaybeGzipJson(abs) {
  const buf = fs.readFileSync(abs);
  const gzip = buf.length >= 2 && buf[0] === GZIP_MAGIC_0 && buf[1] === GZIP_MAGIC_1;
  const raw = gzip ? zlib.gunzipSync(buf) : buf;
  return { value: JSON.parse(raw.toString('utf8')), gzip };
}

/**
 * Where the readable copy goes: mirror the path relative to the dist root when
 * the input lives there (so `pune/wa.json` and `delhi/wa.json` do not collide),
 * otherwise just use the file name.
 */
export function readableTarget(abs, outDir, distRoot) {
  const rel = path.relative(distRoot, abs);
  const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  return path.join(outDir, inside ? rel : path.basename(abs));
}

function decodeOne(abs, outDir, distRoot) {
  let parsed;
  try {
    parsed = readMaybeGzipJson(abs);
  } catch (err) {
    throw new Error(`Cannot decode ${abs}: ${err.message}`);
  }
  const target = readableTarget(abs, outDir, distRoot);
  const existed = fileExists(target);
  const text = `${JSON.stringify(parsed.value, null, 2)}\n`;
  ensureDir(path.dirname(target));
  fs.writeFileSync(target, text);
  return { abs, target, gzip: parsed.gzip, bytes: Buffer.byteLength(text), overwritten: existed };
}

const rel = (p) => path.relative(REPO_ROOT, p) || p;

export async function runDecode(flags, positional = []) {
  const log = createLogger({ quiet: boolFlag(flags, 'quiet', false), prefix: 'decode' });
  if (positional.length > 1) {
    throw new UsageError('decode takes exactly one path (a .json file or a directory).');
  }
  const input = positional[0] ?? strFlag(flags, 'file', null);
  if (!input) {
    throw new UsageError(
      'Missing input path. Usage: npm run decode dist/  (or: npm run decode -- <file-or-dir> [--out <dir>] [--dist <dir>])',
    );
  }
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) throw new Error(`No such file or directory: ${abs}`);

  const outDir = path.resolve(strFlag(flags, 'out', path.join(REPO_ROOT, 'readable')));
  const distRoot = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const verbose = boolFlag(flags, 'verbose', false);

  const stat = fs.statSync(abs);
  let files;
  if (stat.isDirectory()) {
    files = walkFiles(abs)
      .filter((f) => f.endsWith('.json'))
      .map((f) => path.join(abs, ...f.split('/')));
    if (files.length === 0) throw new Error(`No .json files under ${abs}`);
  } else {
    files = [abs];
  }

  const single = files.length === 1;
  const results = [];
  for (const file of files) {
    const r = decodeOne(file, outDir, distRoot);
    results.push(r);
    if (single || verbose) {
      log.info(
        `  ${rel(r.abs)} -> ${rel(r.target)}  (${r.gzip ? 'gunzipped' : 'plain'}, ` +
          `${formatBytes(r.bytes)}${r.overwritten ? ', overwritten' : ''})`,
      );
    }
  }

  const overwritten = results.filter((r) => r.overwritten).length;
  log.step(
    `decoded ${results.length} file(s) into ${rel(outDir)}` +
      (overwritten > 0 ? ` (${overwritten} overwritten)` : ''),
  );
  if (single) log.step(`readable copy: ${results[0].target}`);
  return { outDir, files: results };
}
