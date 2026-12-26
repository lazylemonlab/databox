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
