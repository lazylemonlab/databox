/**
 * Build report (v2 direction, section 11).
 *
 * `report.md` is written by every build, with no manual step:
 *   - per city: records, areas (majors), places, file sizes, share of places
 *     within 3 km of a major locality (target 90%), number of major localities
 *     and the top 50 of them
 *   - India Post office names found: skipped (decision D5)
 *   - the record-count change against the previous release in the output dir
 */

import path from 'node:path';
import { GridIndex } from './geo.js';
import { formatBytes, formatInt } from './log.js';
import { parseParent } from './parents.js';
import { writeFileEnsured } from './fsutil.js';

const COVERAGE_RADIUS_M = 3000;

/**
 * Per-city numbers for the report table. `radiusM` is the §5.4 coverage
 * radius for the bucket kind (3 km metro, 15 km state).
 */
export function summariseCity(list, radiusM = COVERAGE_RADIUS_M) {
  const areas = list.filter((r) => r.k === 'a');
  const places = list.filter((r) => r.k === 'p');
  const majors = areas.filter((r) => r.a === undefined);
  const areaNameSet = new Set(areas.map((a) => a.n));
  const majorNameSet = new Set(majors.map((m) => m.n));

  const majorGrid = new GridIndex(0.02);
  for (const m of majors) majorGrid.insert(m, m.g[0], m.g[1]);
  let covered = 0;
  for (const p of places) {
    if (majorGrid.near(p.g[0], p.g[1], radiusM).length > 0) covered += 1;
  }

  const under = new Map();
  for (const p of places) {
    if (typeof p.a !== 'string' || !p.a) continue;
    const parts = parseParent(p.a, areaNameSet, majorNameSet);
    const major = parts ? parts[parts.length - 1] : null;
    if (major && majorNameSet.has(major)) under.set(major, (under.get(major) ?? 0) + 1);
  }
  const top = majors
    .map((m) => ({ n: m.n, s: m.s, under: under.get(m.n) ?? 0 }))
    .sort((a, b) => b.under - a.under || b.s - a.s || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0))
    .slice(0, 50);

  return {
    records: list.length,
    areas: areas.length,
    places: places.length,
    majors: majors.length,
    coverage: places.length > 0 ? covered / places.length : 1,
    top,
  };
}

/**
 * Write `report.md` into the output folder.
 *
 * @param {{outDir:string, result:object, records:Array<object>, report:object, previous:object|null, config:object}} opts
 */
export function writeReport({ outDir, result, records, report, previous, config }) {
  const byCity = new Map();
  for (const rec of records) {
    let list = byCity.get(rec.c);
    if (!list) {
      list = [];
      byCity.set(rec.c, list);
    }
    list.push(rec);
  }

  const lines = [];
  lines.push(`# Databox build report — ${result.release}`);
  lines.push('');
  lines.push(`- source: \`${report.source.pbf}\` (${formatBytes(report.source.bytes)}, sha256 \`${report.source.sha256}\`)`);
  lines.push(`- built: ${report.generated_at}${report.city_filter ? ` (partial: --city ${report.city_filter})` : ''}`);
  lines.push(
    `- cities: ${formatInt(result.counts.buckets)} · records: ${formatInt(result.counts.records)} ` +
      `(areas ${formatInt(result.counts.areas)}, places ${formatInt(result.counts.places)})`,
  );
  lines.push(`- written: ${formatBytes(report.bytes_written)} gzipped in ${formatInt(result.counts.files)} city file(s)`);
  lines.push(
    `- §7 filter dropped ${formatInt(report.assemble.droppedPlaces)} place(s); ` +
      `capped at ${formatInt(config.pipeline.limits?.maxPlacesPerCity ?? 30000)}: ${formatInt(report.assemble.cappedPlaces ?? 0)}; ` +
      `dropped for the 8 MB cap: ${formatInt(result.counts.droppedForSize ?? 0)}`,
  );
  lines.push(
    `- major localities: ${formatInt(report.assemble.majorLocalities ?? 0)} ` +
      `(mined ${formatInt(report.assemble.minedLocalities ?? 0)}); lowest city coverage ` +
      `${((report.assemble.majorCoverageMin ?? 1) * 100).toFixed(1)}% (target 90%); ` +
      `${formatInt(report.assemble.scoreFallbackCities ?? 0)} city file(s) on the fallback score`,
  );
  lines.push('- India Post office names found: **skipped** (decision D5)');
  if (previous) {
    const changed = [];
    for (const city of result.index.cities) {
      const prev = previous.counts.get(city.id);
      if (prev === undefined || prev === 0) continue;
      const pct = ((city.count - prev) / prev) * 100;
      if (Math.abs(pct) >= 1) changed.push(`${city.id} ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`);
    }
    lines.push(
      `- previous release in this folder: \`${previous.release}\`${previous.partial ? ' (partial)' : ''}` +
        (changed.length > 0 ? ` — count changes: ${changed.join(', ')}` : ' — no city count changed by 1% or more'),
    );
  } else {
    lines.push('- previous release in this folder: none');
  }
  lines.push('');

  lines.push('## Cities');
  lines.push('');
  lines.push('| city | name | records | areas (majors) | places | gz | decoded | places within the coverage radius of a major | top majors |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  const metroRadiusM = config.pipeline?.localities?.cellCoverRadiusM ?? COVERAGE_RADIUS_M;
  const stateRadiusM = config.pipeline?.localities?.stateCoverageRadiusM ?? 15000;
  const radiusFor = (cityId) => {
    const bucket = config.byId?.get(cityId);
    return bucket?.kind === 'state' ? stateRadiusM : metroRadiusM;
  };
  const summaries = new Map();
  for (const entry of result.index.cities) {
    const list = byCity.get(entry.id) ?? [];
    const s = summariseCity(list, radiusFor(entry.id));
    summaries.set(entry.id, s);
    const file = result.files.find((f) => f.file === entry.file);
    const topNames = s.top.slice(0, 3).map((m) => m.n).join(', ');
    lines.push(
      `| ${entry.id} | ${entry.name} | ${formatInt(s.records)} | ${formatInt(s.areas)} (${formatInt(s.majors)}) | ` +
        `${formatInt(s.places)} | ${formatBytes(entry.bytes)} | ${formatBytes(file?.decoded ?? 0)} | ` +
        `${(s.coverage * 100).toFixed(1)}% | ${topNames} |`,
    );
  }
  lines.push('');

  lines.push('## Major localities (top 50 per city)');
  lines.push('');
  for (const entry of result.index.cities) {
    const s = summaries.get(entry.id);
    if (!s || s.majors === 0) continue;
    const radiusM = radiusFor(entry.id);
    lines.push(`### ${entry.id} — ${entry.name}`);
    lines.push('');
    lines.push(
      `${formatInt(s.majors)} major localit${s.majors === 1 ? 'y' : 'ies'}, ` +
        `${(s.coverage * 100).toFixed(1)}% of ${formatInt(s.places)} places within ` +
        `${(radiusM / 1000).toFixed(0)} km of one.`,
    );
    lines.push('');
    lines.push('| major | s | places under it |');
    lines.push('| --- | ---: | ---: |');
    for (const m of s.top) lines.push(`| ${m.n} | ${m.s} | ${formatInt(m.under)} |`);
    lines.push('');
  }

  const target = path.join(outDir, 'report.md');
  writeFileEnsured(target, `${lines.join('\n')}\n`);
  return target;
}
