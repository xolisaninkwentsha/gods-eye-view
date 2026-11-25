import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AIR_QUALITY_CLASSES,
  EPA_PM25_CATEGORIES,
  NO_RECENT_PM25,
  classifyStation,
  normaliseAirQuality,
  pm25Category,
} from './records.js';
import { setMessageOverrides } from '../../i18n/index.js';

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const minutesAgo = (m) => new Date(NOW - m * 60000).toISOString();

const station = (id, extra = {}) => ({
  id,
  name: `Example Ridge Monitor ${id}`,
  lat: -29.5,
  lon: 25.5,
  provider: 'Sample Network',
  isMonitor: true,
  licences: [],
  readings: { pm25: { value: 12, units: 'µg/m³', at: minutesAgo(30) } },
  ...extra,
});
const payload = (stations, status = { state: 'ok', stale: false }) => ({
  fetchedAt: minutesAgo(5),
  stations,
  status,
});

test('the EPA table is frozen and holds the spec breakpoints and colours', () => {
  assert.ok(Object.isFrozen(EPA_PM25_CATEGORIES));
  assert.deepEqual(
    EPA_PM25_CATEGORIES.map((c) => [c.label(), c.max, c.color]),
    [
      ['Good', 9.0, '#00e400'],
      ['Moderate', 35.4, '#ffff00'],
      ['Unhealthy for Sensitive Groups', 55.4, '#ff7e00'],
      ['Unhealthy', 125.4, '#ff0000'],
      ['Very Unhealthy', 225.4, '#8f3f97'],
      ['Hazardous', Infinity, '#7e0023'],
    ],
  );
  assert.equal(NO_RECENT_PM25.color, '#9e9e9e');
  assert.equal(NO_RECENT_PM25.label(), 'No recent PM2.5');
  assert.equal(AIR_QUALITY_CLASSES.length, 7);
});

test('category edges: each upper bound is in its own category, the next tenth is not', () => {
  const key = (v) => pm25Category(v).key;
  const cases = [
    [9.0, 'good'],
    [9.1, 'moderate'],
    [35.4, 'moderate'],
    [35.5, 'usg'],
    [55.4, 'usg'],
    [55.5, 'unhealthy'],
    [125.4, 'unhealthy'],
    [125.5, 'very-unhealthy'],
    [225.4, 'very-unhealthy'],
    [225.5, 'hazardous'],
    [0, 'good'],
    [-1.2, 'good'],
    [900, 'hazardous'],
  ];
  for (const [value, want] of cases) assert.equal(key(value), want, `${value}`);
});

test('the value is truncated to one decimal before comparing, as the EPA does', () => {
  assert.equal(pm25Category(9.04).key, 'good');
  assert.equal(pm25Category(9.099).key, 'good');
  assert.equal(pm25Category(35.49).key, 'moderate');
  assert.equal(pm25Category(55.46).key, 'usg');
  assert.equal(pm25Category(125.44).key, 'unhealthy');
  assert.equal(pm25Category(225.49).key, 'very-unhealthy');
});

test('a value that is not a finite number has no category', () => {
  for (const v of [NaN, Infinity, '12', null, undefined])
    assert.equal(pm25Category(v), null);
});

test('a small negative calibration offset is Good; below −5 there is no category and the dot is grey', () => {
  assert.equal(pm25Category(-0.5).key, 'good');
  assert.equal(pm25Category(-5).key, 'good');
  assert.equal(pm25Category(-5.01), null);
  assert.equal(pm25Category(-999), null);
  const at = (value) =>
    normaliseAirQuality(
      payload([
        station('a', {
          readings: { pm25: { value, units: 'µg/m³', at: minutesAgo(10) } },
        }),
      ]),
      NOW,
    ).stations[0];
  assert.equal(classifyStation(at(-0.5), NOW).key, 'good');
  assert.equal(classifyStation(at(-999), NOW), NO_RECENT_PM25);
});

test('PM2.5 colours its station only while the reading is 3 h old or less', () => {
  const at = (m) =>
    station('a', {
      readings: { pm25: { value: 20, units: 'µg/m³', at: minutesAgo(m) } },
    });
  const norm = (s) => normaliseAirQuality(payload([s]), NOW).stations[0];
  assert.equal(classifyStation(norm(at(0)), NOW).key, 'moderate');
  assert.equal(classifyStation(norm(at(180)), NOW).key, 'moderate');
  assert.equal(classifyStation(norm(at(181)), NOW).key, 'none');
  assert.equal(classifyStation(norm(at(-30)), NOW).key, 'moderate');
});

test('a stale PM2.5 reading is grey even when a gas reading is fresh; no PM2.5 is grey', () => {
  const s = station('a', {
    readings: {
      pm25: { value: 5, units: 'µg/m³', at: minutesAgo(600) },
      no2: { value: 0.01, units: 'ppm', at: minutesAgo(10) },
    },
  });
  const norm = normaliseAirQuality(payload([s]), NOW).stations[0];
  assert.equal(classifyStation(norm, NOW), NO_RECENT_PM25);
  const gas = station('b', {
    readings: { o3: { value: 30, units: 'ppb', at: minutesAgo(10) } },
  });
  const g = normaliseAirQuality(payload([gas]), NOW).stations[0];
  assert.equal(classifyStation(g, NOW), NO_RECENT_PM25);
});

test('the normaliser keeps good stations and reports the status', () => {
  const out = normaliseAirQuality(
    payload([station('a')], { state: 'failed', stale: true }),
    NOW,
  );
  assert.equal(out.stations.length, 1);
  assert.equal(out.state, 'failed');
  assert.equal(out.stale, true);
  assert.equal(out.fetchedAt, minutesAgo(5));
  const s = out.stations[0];
  assert.deepEqual(Object.keys(s).sort(), [
    'id',
    'isMonitor',
    'lat',
    'licences',
    'lon',
    'name',
    'provider',
    'readings',
  ]);
  assert.equal(s.isMonitor, true);
});

test('bad stations, bad readings and repeated ids are dropped', () => {
  const out = normaliseAirQuality(
    payload([
      station('ok'),
      station('ok', { lat: -30 }),
      station('', {}),
      station('nan', { lat: NaN }),
      station('far', { lon: 181 }),
      station('str', { lat: '-29' }),
      null,
      'x',
      station('norf', { readings: {} }),
      station('badrd', {
        readings: {
          pm25: { value: 'x', units: 'µg/m³', at: minutesAgo(5) },
          pm10: { value: 5, units: 3, at: minutesAgo(5) },
          no2: { value: 5, units: 'ppm', at: 'nope' },
        },
      }),
    ]),
    NOW,
  );
  assert.deepEqual(
    out.stations.map((s) => [s.id, s.lat]),
    [['ok', -29.5]],
  );
});

test('a station with nothing in the last 24 h is not drawn; one reading inside 24 h keeps it', () => {
  const old = station('old', {
    readings: {
      pm25: { value: 5, units: 'µg/m³', at: minutesAgo(24 * 60 + 1) },
    },
  });
  const edge = station('edge', {
    readings: {
      pm25: { value: 5, units: 'µg/m³', at: minutesAgo(24 * 60 + 1) },
      no2: { value: 5, units: 'ppm', at: minutesAgo(24 * 60) },
    },
  });
  const out = normaliseAirQuality(payload([old, edge]), NOW);
  assert.deepEqual(
    out.stations.map((s) => s.id),
    ['edge'],
  );
});

test('an unusable payload is null; an unknown or missing state reads as ok', () => {
  for (const bad of [null, undefined, {}, { stations: 'x' }, 'x'])
    assert.equal(normaliseAirQuality(bad, NOW), null);
  assert.equal(
    normaliseAirQuality(payload([], { state: 'weird' }), NOW).state,
    'ok',
  );
  assert.equal(normaliseAirQuality({ stations: [] }, NOW).state, 'ok');
  assert.equal(normaliseAirQuality({ stations: [] }, NOW).fetchedAt, null);
});

test('class labels read the "air quality" context, not the shared keys', (t) => {
  t.after(() => setMessageOverrides({}));
  setMessageOverrides({
    en: {
      Good: 'WRONG',
      Moderate: 'WRONG',
      Unhealthy: 'WRONG',
      Hazardous: 'WRONG',
      'air quality|Good': 'c-Good',
      'air quality|Moderate': 'c-Moderate',
      'air quality|Unhealthy for Sensitive Groups': 'c-USG',
      'air quality|Unhealthy': 'c-Unhealthy',
      'air quality|Very Unhealthy': 'c-Very',
      'air quality|Hazardous': 'c-Hazardous',
      'air quality|No recent PM2.5': 'c-None',
    },
  });
  assert.deepEqual(
    AIR_QUALITY_CLASSES.map((c) => c.label()),
    [
      'c-Good',
      'c-Moderate',
      'c-USG',
      'c-Unhealthy',
      'c-Very',
      'c-Hazardous',
      'c-None',
    ],
  );
  assert.equal(NO_RECENT_PM25.label(), 'c-None');
});

test('numeric ids (as OpenAQ sends them) are kept as strings; non-finite and repeated ones are dropped', () => {
  const out = normaliseAirQuality(
    payload([
      station(4101),
      station(4102, { licences: [] }),
      station(4101, { lat: -30 }),
      station('4102', { lat: -31 }),
      station(NaN),
      station(Infinity),
      station(null),
      station({}),
    ]),
    NOW,
  );
  assert.deepEqual(
    out.stations.map((s) => [s.id, s.licences.length]),
    [
      ['4101', 0],
      ['4102', 0],
    ],
  );
  assert.ok(out.stations.every((s) => typeof s.id === 'string'));
});
