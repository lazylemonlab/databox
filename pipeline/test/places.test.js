import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { makeAliasContext, dedupeKey } from '../lib/normalize.js';
import { applyPlaceFilter, classOf, countNearMentions, hasBrand, prepareClasses } from '../lib/places.js';

const config = loadConfig();
const pipeline = config.pipeline;
const placesConfig = config.places;
const classes = prepareClasses(placesConfig);
const ctx = makeAliasContext({}, 'pune');
const bucket = {
  id: 'pune',
  n: 'Pune & Pimpri-Chinchwad',
  displayName: 'Pune',
  kind: 'metro',
  bbox: [18.35, 73.62, 18.72, 74.05],
};

function place(n, type, extra = {}) {
  return {
    k: 'p',
    n,
    key: dedupeKey(n, ctx),
    type,
    rich: 1,
    polygon: 0,
    areaM2: 0,
    wikidata: false,
    lat: 18.6,
    lon: 73.76,
    x: [],
    addr: null,
    ...extra,
  };
}

test('keep classes match on the feature type or a residential word in the name', () => {
  assert.equal(classOf(place('Blue Sky', 'building=apartments'), classes).name, 'residential');
  assert.equal(classOf(place('X', 'landuse=residential'), classes).name, 'residential');
  assert.equal(classOf(place('Shri Residency', 'building=yes'), classes).name, 'residential');
  assert.equal(classOf(place('Wakad Towers', 'building=yes'), classes).name, 'residential');
  assert.equal(classOf(place('K.K. Wagh College', 'amenity=college'), classes).name, 'education');
  assert.equal(classOf(place('Ruby Hall', 'amenity=hospital'), classes).name, 'health');
  assert.equal(classOf(place('Pune Station', 'railway=station'), classes).name, 'transit');
  assert.equal(classOf(place('Phoenix Mall', 'shop=mall'), classes).name, 'retail');
  assert.equal(classOf(place('Kalyani Park', 'leisure=park'), classes).name, 'leisure');
  assert.equal(classOf(place('Wakad Chowk', 'place=suburb'), classes).name, 'junction');
  assert.equal(classOf(place('Dhayari Phata', 'place=suburb'), classes).name, 'junction');
  // noise: no class at all
  assert.equal(classOf(place('Random Building', 'building=yes'), classes), null);
  assert.equal(classOf(place('Some Cafe', 'amenity=cafe'), classes), null);
  assert.equal(classOf(place('Corner Shop', 'shop=clothes'), classes), null);
  assert.equal(classOf(place("Walimbe's Bunglow", 'building=house'), classes), null);
});

test('brands match as whole words on the folded name', () => {
  const brands = new Set(config.brands);
  assert.equal(hasBrand('DMart', brands), true);
  assert.equal(hasBrand('D-Mart Wakad', brands), true);
  assert.equal(hasBrand('Zudio', brands), true);
  assert.equal(hasBrand('Decathlon Kharadi', brands), true);
  assert.equal(hasBrand('Maxwell Residency', brands), false);
  assert.equal(hasBrand('Shri Residency', brands), false);
});

test('near mentions count addresses that say "near <name>"', () => {
  const target = place('Wakad Chowk', 'place=suburb');
  const places = [target];
  for (let i = 0; i < 3; i += 1) {
    places.push(place(`Tower ${i}`, 'building=apartments', { addr: 'Near Wakad Chowk, Wakad' }));
  }
  places.push(place('Other', 'building=apartments', { addr: 'Near Wakad' }));
  const counts = countNearMentions(places);
  assert.equal(counts.get(target), 3);
  assert.equal(counts.get(places[1]) ?? 0, 0);
});

test('filter keeps classes, brands, near mentions and big polygons; scores them', () => {
  const places = [
    place('Blue Sky Apartments', 'building=apartments'),
    place('DMart', 'shop=supermarket', { areaM2: 0 }),
    place('Wakad Chowk', 'place=suburb'),
    place('Big Farmhouse', 'building=yes', { areaM2: 20000 }),
    place('Small Bungalow', 'building=yes', { areaM2: 200 }),
    place('Random Building', 'building=yes'),
    place('Some Cafe', 'amenity=cafe'),
  ];
  for (let i = 0; i < 12; i += 1) {
    places.push(place(`Tower ${i}`, 'building=apartments', { addr: 'Near Wakad Chowk' }));
  }
  const city = { bucket, ctx, areas: [], places };
  const stats = {};
  applyPlaceFilter({ city, pipeline, placesConfig, brands: config.brands, stats });

  const names = city.places.map((p) => p.n);
  assert.ok(names.includes('Blue Sky Apartments'));
  assert.ok(names.includes('DMart'));
  assert.ok(names.includes('Wakad Chowk'), 'chowk kept through its near mentions');
  assert.ok(names.includes('Big Farmhouse'), '10,000 m2 polygon keeps a place');
  assert.ok(!names.includes('Small Bungalow'));
  assert.ok(!names.includes('Random Building'));
  assert.ok(!names.includes('Some Cafe'));

  const byName = new Map(city.places.map((p) => [p.n, p]));
  assert.equal(byName.get('Blue Sky Apartments').s, 30); // class weight 1.0
  assert.equal(byName.get('Wakad Chowk').s, 41); // junction 30 x 0.7 + 20 x L(near), max 12
  assert.equal(byName.get('Big Farmhouse').s, 10); // large polygon only
  assert.equal(stats.droppedPlaces, 3);
  assert.equal(stats.placeClasses.residential, 13);
});

test('manual places are always kept', () => {
  const places = [place('Bhujbal Knowledge City', 'manual', { manual: true })];
  const city = { bucket, ctx, areas: [], places };
  applyPlaceFilter({ city, pipeline, placesConfig, brands: config.brands, stats: {} });
  assert.equal(city.places.length, 1);
  assert.equal(city.places[0].s, 30);
});
