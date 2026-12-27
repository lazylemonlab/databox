/** Raised when a command is invoked with a missing or unknown argument. */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * What each command accepts: its flags (with their type) and how many
 * positional arguments. Anything else is a mistake and fails with exit code 2,
 * so a typo or a forgotten value never silently falls back to a default.
 */
export const COMMAND_SPECS = {
  doctor: {
    flags: { r2: 'bool', url: 'value', pbf: 'value', dist: 'value' },
    positional: 0,
  },
  audit: {
    flags: { pbf: 'value', city: 'value', names: 'value', quiet: 'bool' },
    positional: 0,
  },
  build: {
    flags: {
      pbf: 'value',
      out: 'value',
      release: 'value',
      version: 'value',
      city: 'value',
      'allow-drop': 'bool',
      quiet: 'bool',
    },
    positional: 0,
  },
  validate: {
    flags: { dist: 'value', release: 'value', verbose: 'bool' },
    positional: 0,
  },
  inspect: {
    flags: { dist: 'value', city: 'value', grep: 'value', limit: 'value' },
    positional: 0,
  },
  decode: {
    flags: { file: 'value', out: 'value', dist: 'value', verbose: 'bool', quiet: 'bool' },
    positional: 1,
    positionalName: '<file-or-dir>',
  },
  upload: {
    flags: {
      dist: 'value',
      'dry-run': 'bool',
      force: 'bool',
      'allow-partial': 'bool',
      verbose: 'bool',
      concurrency: 'value',
    },
    positional: 0,
  },
};

const BOOL_VALUES = new Set(['true', 'false', '1', '0', 'yes', 'no']);

/** Levenshtein distance, for the "did you mean" hint. */
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

function closest(name, options) {
  let best = null;
  let bestDistance = 3;
  for (const opt of options) {
    const d = distance(name, opt);
    if (d < bestDistance) {
      bestDistance = d;
      best = opt;
    }
  }
  return best;
}

/**
 * Reject unknown flags, value flags given no value, non-boolean values on
 * switches, and positional arguments the command does not take.
 */
export function validateArgs(cmd, flags = {}, positional = []) {
  const spec = COMMAND_SPECS[cmd];
  if (!spec) return; // unknown commands are reported by the dispatcher
  const allowed = Object.keys(spec.flags);
  const valid = allowed.map((f) => `--${f}`).join(', ') || '(none)';

  for (const [key, value] of Object.entries(flags)) {
    if (key === 'help') continue;
    const type = spec.flags[key];
    if (!type) {
      const hint = closest(key, allowed);
      throw new UsageError(
        `Unknown option --${key} for "${cmd}".${hint ? ` Did you mean --${hint}?` : ''}\n` +
          `  valid options: ${valid}`,
      );
    }
    if (type === 'value' && value === true) {
      throw new UsageError(`--${key} needs a value, e.g. --${key} <value>.`);
    }
    if (type === 'bool' && typeof value === 'string' && !BOOL_VALUES.has(value.toLowerCase())) {
      throw new UsageError(`--${key} expects true or false, got "${value}".`);
    }
  }

  if (positional.length > spec.positional) {
    const extra = positional.slice(spec.positional);
    const takes =
      spec.positional === 0
        ? 'no positional arguments'
        : `${spec.positional} positional argument ${spec.positionalName ?? ''}`.trim();
    const hint =
      spec.positional === 0 && allowed.length > 0
        ? `\n  Flags go after --: npm run ${cmd} -- --<option> <value>\n  valid options: ${valid}`
        : '';
    throw new UsageError(
      `Unexpected argument${extra.length > 1 ? 's' : ''}: ${extra.map((a) => `"${a}"`).join(', ')}. ` +
        `"${cmd}" takes ${takes}.${hint}`,
    );
  }
}

/** Minimal argv parser: `cmd --flag value --switch --key=value`. */
export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { cmd, flags, positional };
}

export function boolFlag(flags, name, fallback = false) {
  const v = flags[name];
  if (v === undefined) return fallback;
  if (v === true) return true;
  if (v === false) return false;
  const s = String(v).toLowerCase();
  if (s === 'false' || s === '0' || s === 'no') return false;
  return true;
}

export function strFlag(flags, name, fallback = undefined) {
  const v = flags[name];
  if (v === undefined || v === true) return fallback;
  return String(v);
}

export function numFlag(flags, name, fallback) {
  const v = strFlag(flags, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Current UTC month as the default dataset version, e.g. v2026-12. */
export function defaultVersion(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `v${y}-${m}`;
}
