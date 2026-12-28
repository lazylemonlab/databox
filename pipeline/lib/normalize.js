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

/**
 * English-only names: drop letters and combining marks of every non-Latin
 * script (Devanagari, Urdu, Tamil, ...) while keeping Latin letters, digits,
 * punctuation and spaces. A purely non-Latin name becomes "" (the feature is
 * dropped); a mixed name keeps its Latin part.
 */
export function stripNonLatin(s) {
  let out = '';
  for (const ch of String(s ?? '')) {
    if (/\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) continue;
    if (/\p{M}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) continue;
    out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function stripDiacritics(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// ---- display-name cleanup (v2 direction, section 4) ------------------------

export const MAX_NAME_LEN = 60;

const EMOJI_RE = /\p{Extended_Pictographic}|\uFE0F|\u200D/gu;
const URL_RE = /(?:https?:\/\/|www\.)|[a-z0-9-]+\.(?:com|in|org|net|co\.in|info|biz|shop|online)\b/i;
const PHONE_RE = /(?:\+?91[\s-]?)?\b[6-9](?:[\s-]?\d){9}\b|\b\d{10,}\b/;

/** ALL CAPS -> Title Case (single letters keep their case). */
export function fixCaps(s) {
  if (/[a-z]/.test(s) || !/[A-Z]/.test(s)) return s;
  return s.replace(/[A-Za-z]+/g, (w) =>
    w.length === 1 ? w : w[0].toUpperCase() + w.slice(1).toLowerCase(),
  );
}

/**
 * Clean a display name: keep Latin only, strip emoji, collapse spaces, drop
 * names carrying a URL or a phone number, drop names longer than 60 chars and
 * fix ALL-CAPS. Returns "" when the name must be dropped.
 */
export function cleanName(raw) {
  let s = stripNonLatin(String(raw ?? '')).replace(EMOJI_RE, ' ');
  s = collapseSpace(s);
  if (!s) return '';
  if (s.length > MAX_NAME_LEN) return '';
  if (URL_RE.test(s) || PHONE_RE.test(s)) return '';
  return fixCaps(s);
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

/**
 * Fold a string for SEARCH matching. The app ships the same algorithm (in
 * placeSearch.ts) and the same `tokenAliases` (from index.json), so a query and
 * a record name compare identically on both sides:
 *   1. lowercase, diacritics removed, `&` read as "and";
 *   2. punctuation -> single space;
 *   3. runs of single letters joined ("d y patil" -> "dy patil");
 *   4. each word mapped through tokenAliases ("shree" -> "shri").
 * Returns the folded, space-separated words.
 */
export function fold(text, tokenAliases = null) {
  const base = normalizeName(text);
  if (!base) return '';
  const words = base.split(' ');
  const joined = [];
  for (let i = 0; i < words.length; i += 1) {
    let word = words[i];
    if (word.length === 1) {
      let j = i + 1;
      while (j < words.length && words[j].length === 1) {
        word += words[j];
        j += 1;
      }
      i = j - 1;
    }
    joined.push(word);
  }
  if (!tokenAliases) return joined.join(' ');
  const map = tokenAliases instanceof Map
    ? tokenAliases
    : new Map(
        Object.entries(tokenAliases).map(([k, v]) => [normalizeToken(k), normalizeToken(v)]),
      );
  if (map.size === 0) return joined.join(' ');
  const out = joined.map((word) => {
    let cur = word;
    for (let i = 0; i < 3; i += 1) {
      const next = map.get(cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  });
  return out.join(' ');
}

/** True when `name` is empty or only punctuation. */
export function isBlankName(name) {
  return normalizeName(name).length === 0;
}

/** Levenshtein edit distance (used on short dedupe keys). */
export function levenshtein(a, b) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  let prev = new Array(lb + 1);
  let cur = new Array(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;
  for (let i = 1; i <= la; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= lb; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[lb];
}

/** 1 for identical keys, 0 when nothing matches. */
export function nameSimilarity(a, b) {
  const max = Math.max(a.length, b.length);
  if (max === 0) return 1;
  return 1 - levenshtein(a, b) / max;
}

/** Digit groups in a dedupe key, so "Phase 1" and "Phase 2" never merge. */
export function numbersOf(key) {
  return (key.match(/\d+/g) ?? []).join(',');
}
