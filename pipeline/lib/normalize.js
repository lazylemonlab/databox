/**
 * Name normalisation shared by the build + validate steps.
 *
 * The shard key is derived ONLY from the stored display name (`n`), so the
 * client app can reproduce it with the same three lines of code:
 *
 *   key = n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
 *          .replace(/[^a-z0-9]/g, '').padEnd(2, '_').slice(0, 2)
 */

export const SHARD_KEY_LEN = 2;
export const SHARD_SPLIT_KEY_LEN = 3;
export const SHARD_SPLIT_THRESHOLD_BYTES = 60 * 1024;

export function collapseSpace(s) {
  return String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripDiacritics(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/** Lowercase, diacritics removed, punctuation -> single space. */
export function normalizeName(s) {
  return stripDiacritics(s)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeToken(t) {
  return normalizeName(t);
}

/**
 * Shard key for a display name. 2 chars by default, 3 chars for split shards.
 * Never throws; always returns exactly `len` characters from [a-z0-9_].
 */
export function shardKey(name, len = SHARD_KEY_LEN) {
  const flat = stripDiacritics(name)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (flat.length >= len) return flat.slice(0, len);
  return flat.padEnd(len, '_');
}

/**
 * Build the alias context for one bucket: global rules overridden by city rules.
 */
export function makeAliasContext(aliases, cityId) {
  const g = aliases?.global ?? {};
  const c = aliases?.cities?.[cityId] ?? {};

  const names = new Map();
  for (const src of [g.names ?? {}, c.names ?? {}]) {
    for (const [k, v] of Object.entries(src)) {
      names.set(collapseSpace(k).toLowerCase(), collapseSpace(v));
    }
  }

  const tokens = new Map();
  for (const src of [g.tokenAliases ?? {}, c.tokenAliases ?? {}]) {
    for (const [k, v] of Object.entries(src)) {
      tokens.set(normalizeToken(k), normalizeToken(v));
    }
  }

  const dropTokens = new Set();
  for (const src of [g.dropTokens ?? [], c.dropTokens ?? []]) {
    for (const t of src) {
      const n = normalizeToken(t);
      if (n) dropTokens.add(n);
    }
  }

  const displayTokens = new Map();
  for (const src of [g.displayTokens ?? {}, c.displayTokens ?? {}]) {
    for (const [k, v] of Object.entries(src)) {
      const key = collapseSpace(k).toLowerCase();
      const val = collapseSpace(v);
      if (key && val) displayTokens.set(key, val);
    }
  }

  return { cityId: cityId ?? '*', names, tokens, dropTokens, displayTokens };
}

const EMPTY_CTX = makeAliasContext({}, undefined);
export const defaultAliasContext = EMPTY_CTX;

/**
 * Display name after manual overrides: an exact `names` match wins, otherwise
 * every word is run through `displayTokens` (so "Hinjawadi Hills" becomes
 * "Hinjewadi Hills" without listing the whole name).
 */
export function canonicalName(raw, ctx = EMPTY_CTX) {
  const collapsed = collapseSpace(raw);
  if (!collapsed) return '';
  const mapped = ctx.names.get(collapsed.toLowerCase());
  if (mapped) return mapped;
  if (ctx.displayTokens && ctx.displayTokens.size > 0) {
    // Split into word runs and separators so "Hinjawadi," and "Hinjewadi-Phase"
    // are fixed too, while punctuation and spacing stay untouched.
    const parts = collapsed.split(/([^A-Za-z0-9]+)/);
    let changed = false;
    for (let i = 0; i < parts.length; i += 2) {
      const fix = ctx.displayTokens.get(parts[i].toLowerCase());
      if (fix) {
        parts[i] = fix;
        changed = true;
      }
    }
    if (changed) return parts.join('');
  }
  return collapsed;
}

/**
 * Key used to decide "same name" for dedup: tokens are alias-mapped and
 * society/legal noise (CHS, Co-op Housing Society, Pvt Ltd, ...) is dropped,
 * so "Shree Residency CHS" == "Shri Residency".
 */
export function dedupeKey(displayName, ctx = EMPTY_CTX) {
  const tokens = normalizeName(displayName).split(' ').filter(Boolean);
  const out = [];
  for (const tok of tokens) {
    let mapped = tok;
    for (let i = 0; i < 3; i += 1) {
      const next = ctx.tokens.get(mapped);
      if (!next || next === mapped) break;
      mapped = next;
    }
    if (ctx.dropTokens.has(mapped)) continue;
    if (!mapped) continue;
    out.push(mapped);
  }
  if (out.length === 0) return normalizeName(displayName) || collapseSpace(displayName).toLowerCase();
  return out.join(' ');
}

/** True when `name` is empty or only punctuation. */
export function isBlankName(name) {
  return normalizeName(name).length === 0;
}
