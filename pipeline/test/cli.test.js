import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, validateArgs, UsageError } from '../lib/cli.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');

function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('parseArgs: command, --flag value, --key=value, --switch, positionals', () => {
  const { cmd, flags, positional } = parseArgs([
    'decode',
    'dist/',
    '--out',
    'readable',
    '--quiet',
    '--dist=other',
  ]);
  assert.equal(cmd, 'decode');
  assert.deepEqual(positional, ['dist/']);
  assert.equal(flags.out, 'readable');
  assert.equal(flags.quiet, true);
  assert.equal(flags.dist, 'other');
});

test('validateArgs accepts the documented invocations', () => {
  assert.doesNotThrow(() => validateArgs('decode', {}, ['dist/']));
  assert.doesNotThrow(() => validateArgs('decode', { out: 'readable', quiet: true }, ['dist/latest.json']));
  assert.doesNotThrow(() => validateArgs('inspect', { city: 'pune', grep: 'wakad', limit: '10' }, []));
  assert.doesNotThrow(() => validateArgs('upload', { 'dry-run': true }, []));
  assert.doesNotThrow(() => validateArgs('upload', { 'dry-run': 'false' }, []));
  assert.doesNotThrow(() => validateArgs('build', { pbf: 'data/india-latest.osm.pbf', city: 'pune' }, []));
  assert.doesNotThrow(() => validateArgs('doctor', { r2: true, url: 'https://example.test' }, []));
  assert.doesNotThrow(() => validateArgs('nope', { anything: true }, ['x']), 'unknown commands are the dispatcher\'s job');
});

test('validateArgs rejects an unknown flag with a suggestion', () => {
  assert.throws(
    () => validateArgs('inspect', { cty: 'pune' }, []),
    (err) => {
      assert.ok(err instanceof UsageError);
      assert.match(err.message, /Unknown option --cty for "inspect"/);
      assert.match(err.message, /Did you mean --city\?/);
      assert.match(err.message, /valid options: --dist, --city, --grep, --limit/);
      return true;
    },
  );
});

test('validateArgs rejects a flag that is missing its value', () => {
  assert.throws(() => validateArgs('build', { city: true }, []), /--city needs a value/);
  assert.throws(() => validateArgs('inspect', { grep: true }, []), /--grep needs a value/);
  assert.throws(() => validateArgs('upload', { 'dry-run': 'maybe' }, []), /--dry-run expects true or false/);
});

test('validateArgs rejects stray positional arguments', () => {
  assert.throws(
    () => validateArgs('inspect', {}, ['pune']),
    /Unexpected argument: "pune"\. "inspect" takes no positional arguments\.[\s\S]*npm run inspect -- --<option> <value>/,
  );
  assert.throws(() => validateArgs('decode', {}, ['a.json', 'b.json']), /Unexpected argument: "b\.json"/);
});

test('CLI: a flag without a value exits 2 with a one-line message', async () => {
  const res = await runCli(['inspect', '--city']);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /--city needs a value/);
  assert.doesNotMatch(res.stderr, /\n\s+at /, 'no stack trace for a usage mistake');
});

test('CLI: a stray positional exits 2 and shows the npm form', async () => {
  const res = await runCli(['inspect', 'pune']);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /Unexpected argument: "pune"/);
  assert.match(res.stderr, /Flags go after --: npm run inspect -- --<option> <value>/);
});

test('CLI: decode with no path exits 2', async () => {
  const res = await runCli(['decode']);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /Missing input path\. Usage: npm run decode dist\//);
});
