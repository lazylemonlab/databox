import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalName,
  dedupeKey,
  fold,
  makeAliasContext,
  normalizeName,
  shardKey,
  stripNonLatin,
} from '../lib/normalize.js';
import { loadConfig } from '../lib/config.js';

const config = loadConfig();
const puneCtx = makeAliasContext(config.aliases, 'pune');
const globalCtx = makeAliasContext(config.aliases, null);

test('shardKey uses the first two alphanumeric characters of the display name', () => {
  assert.equal(shardKey('Wakad'), 'wa');
  assert.equal(shardKey('Hinjawadi Phase 1'), 'hi');
  assert.equal(shardKey('  Éclair  '), 'ec');
  assert.equal(shardKey('A'), 'a_');
  assert.equal(shardKey('!!!'), '__');
  assert.equal(shardKey('Shri Residency', 3), 'shr');
  assert.equal(shardKey('Om', 3), 'om_');
});

test('normalizeName folds case, punctuation and diacritics', () => {
  assert.equal(normalizeName('Shri  Residency, CHS'), 'shri residency chs');
  assert.equal(normalizeName('Aundh & Baner'), 'aundh and baner');
  assert.equal(normalizeName('Résidence'), 'residence');
});

test('pune aliases canonicalise Hinjawadi -> Hinjewadi', () => {
  assert.equal(canonicalName('Hinjewadi', puneCtx), 'Hinjewadi');
  assert.equal(canonicalName('Hinjawadi', puneCtx), 'Hinjewadi');
  assert.equal(canonicalName('hinjewadi phase 2', puneCtx), 'Hinjewadi Phase 2');
  assert.equal(canonicalName('Hinjawadi Hills', puneCtx), 'Hinjewadi Hills');
  assert.equal(canonicalName('Aspiria Society, Hinjawadi, Pune', puneCtx), 'Aspiria Society, Hinjewadi, Pune');
  assert.equal(canonicalName('Pimpri Chinchwad', puneCtx), 'Pimpri-Chinchwad');
  assert.equal(canonicalName('Baner', puneCtx), 'Baner');
});

test('aliases are scoped to their city', () => {
  assert.equal(canonicalName('Hinjewadi', globalCtx), 'Hinjewadi');
  assert.equal(canonicalName('Hinjawadi', globalCtx), 'Hinjawadi');
});

test('dedupeKey collapses society prefixes and legal noise', () => {
  assert.equal(dedupeKey('Shree Residency CHS', puneCtx), dedupeKey('Shri Residency', puneCtx));
  assert.equal(dedupeKey('Shree Residency CHS Ltd', puneCtx), 'shri residency');
  assert.equal(dedupeKey('Blue Sky Apartments', puneCtx), dedupeKey('Blue Sky Apts', puneCtx));
  assert.equal(dedupeKey('Hinjewadi', puneCtx), dedupeKey('Hinjawadi', puneCtx));
});

test('dedupeKey keeps genuinely different names apart', () => {
  assert.notEqual(dedupeKey('Shri Residency', puneCtx), dedupeKey('Shri Residency Phase 2', puneCtx));
  assert.notEqual(dedupeKey('Wakad', puneCtx), dedupeKey('Wakad Towers', puneCtx));
});

test('every name normalises to a dedupe key (never empty)', () => {
  assert.ok(dedupeKey('The CHS', puneCtx).length > 0);
  assert.ok(dedupeKey('!!!', puneCtx).length > 0);
});

test('cities.json includes pune covering Pimpri-Chinchwad', () => {
  const pune = config.byId.get('pune');
  assert.ok(pune, 'pune bucket exists');
  assert.equal(pune.kind, 'metro');
  assert.match(pune.n, /Pimpri/);
  assert.ok(config.byId.has('mh-rest'), 'mh-rest fallback exists');
});

test('per-city displayName overrides the default name', () => {
  assert.equal(config.byId.get('pune').displayName, 'Pune');
  assert.equal(config.byId.get('mumbai').displayName, 'Mumbai');
  // A bucket without an override keeps its default name.
  assert.equal(config.byId.get('delhi').displayName, config.byId.get('delhi').n);
});

test('stripNonLatin keeps Latin and drops other scripts', () => {
  assert.equal(stripNonLatin('Wakad'), 'Wakad');
  assert.equal(stripNonLatin('ओगणज'), '');
  assert.equal(stripNonLatin('Shree Rang Oasis શ્રી રંગ ઓએસિસ'), 'Shree Rang Oasis');
});

test('fold normalises for search: case, diacritics, single letters, aliases', () => {
  const aliases = { shree: 'shri', residancy: 'residency' };
  assert.equal(fold('D Y Patil College', aliases), 'dy patil college');
  assert.equal(fold('Shree Residency', aliases), 'shri residency');
  assert.equal(fold('Shree Residancy', aliases), 'shri residency');
  assert.equal(fold('Hinjewadi Phase-2', aliases), 'hinjewadi phase 2');
  assert.equal(fold('Aundh & Baner', aliases), 'aundh and baner');
  assert.equal(fold('  Éclair  ', aliases), 'eclair');
  assert.equal(fold('', aliases), '');
  // no aliases: still folds case, punctuation and single letters
  assert.equal(fold('P T O'), 'pto');
});

test('metro buckets win over state fallbacks, smallest bbox wins', () => {
  const wakad = config.findBucket(18.59831, 73.76231);
  assert.equal(wakad.id, 'pune');
  const rural = config.findBucket(19.0, 74.5);
  assert.equal(rural.id, 'mh-rest');
  const pimpri = config.findBucket(18.6298, 73.7997);
  assert.equal(pimpri.id, 'pune');
  const outside = config.findBucket(43.73, 7.42);
  assert.equal(outside, null);
});
