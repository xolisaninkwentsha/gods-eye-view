import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildCrimeCache, TOLERANCE_DEG, writeCrimeCache } from './build.js';
import { stationKey } from './workbook.js';
import { box } from './shapefileFixture.mjs';

// Synthetic fixtures only: every name, count and coordinate here is invented.

const CATEGORIES = [
  { code: 'Full 17', name: 'Serious 17 crimes' },
  { code: '1', name: 'Murder' },
];
const PERIODS = [
  { start: '2026-07', end: '2026-09' },
  { start: '2026-10', end: '2026-12' },
];

function station(name, counts) {
  return [
    stationKey(name),
    {
      name,
      district: 'Test District',
      province: 'Test Province',
      counts: { 'Full 17': counts, 1: counts.map((c) => c && c - 1) },
    },
  ];
}

function precinct(name, rings) {
  return { key: stationKey(name), name, rings };
}

function inputs({ workbookNames, shapeNames, points = [] }) {
  const stations = new Map(
    workbookNames.map((n, i) => station(n, [i + 5, i + 6])),
  );
  return {
    workbook: {
      periods: PERIODS,
      categories: CATEGORIES,
      stations,
      skipped: {},
    },
    boundaries: {
      precincts: shapeNames.map((n, i) =>
        precinct(n, [[box(28 + i, -26.2, 28.2 + i, -26.1)]]),
      ),
      points,
      dropped: { points: 0, duplicates: 0 },
    },
  };
}

const NOW = () => Date.UTC(2026, 10, 26, 8, 0, 0);

test('joins matched, workbook-only and shape-only', () => {
  // 19 of 20 workbook stations match, which is the coverage floor.
  const filler = Array.from({ length: 17 }, (_, i) => `Test Filler ${i}`);
  const { workbook, boundaries } = inputs({
    workbookNames: ['Test North', 'Test Süd-West', ...filler, 'Test Lonely'],
    shapeNames: ['TEST NORTH', 'Test Sud West', ...filler, 'Test Shapeonly'],
    points: [
      { key: 'TEST NORTH', name: 'Test North', lon: 28.123456789, lat: -26.15 },
    ],
  });
  const { cache, report } = buildCrimeCache({ workbook, boundaries, now: NOW });
  assert.equal(cache.version, 1);
  assert.equal(cache.generatedAt, '2026-11-26T08:00:00.000Z');
  assert.deepEqual(cache.periods, PERIODS);
  assert.deepEqual(cache.categories, CATEGORIES);
  assert.deepEqual(
    cache.precincts.map((p) => p.id),
    [
      'TEST NORTH',
      'TEST SUD WEST',
      ...filler.map(stationKey),
      'TEST SHAPEONLY',
    ],
  );
  const [north, sud] = cache.precincts;
  const only = cache.precincts.at(-1);
  // The workbook name wins when matched; the shape name otherwise.
  assert.equal(north.name, 'Test North');
  assert.equal(sud.name, 'Test Süd-West');
  assert.equal(only.name, 'Test Shapeonly');
  assert.equal(north.district, 'Test District');
  assert.equal(north.province, 'Test Province');
  assert.deepEqual(north.counts['Full 17'], [5, 6]);
  assert.equal(only.counts, null);
  assert.equal(only.district, null);
  assert.equal(only.province, null);
  assert.deepEqual(only.bbox, [47, -26.2, 47.2, -26.1]);
  assert.ok(Array.isArray(north.rings[0][0]));
  assert.deepEqual(cache.unmatched, {
    workbookOnly: 1,
    shapeOnly: 1,
  });
  assert.deepEqual(cache.stations, [
    { name: 'Test North', lon: 28.12346, lat: -26.15 },
  ]);
  assert.equal(report.workbookOnly, cache.unmatched.workbookOnly);
  assert.equal(report.shapeOnly, cache.unmatched.shapeOnly);
  assert.deepEqual(report, {
    workbookStations: 20,
    shapes: 20,
    matched: 19,
    workbookOnly: 1,
    shapeOnly: 1,
    vertices: 80,
  });
  assert.equal(TOLERANCE_DEG, 0.0005);
});

test('bbox comes from the simplified rings', () => {
  const wiggle = [
    [28.0, -26.0],
    [28.5, -25.9999],
    [29.0, -26.0],
    [29.0, -27.0],
    [28.0, -27.0],
    [28.0, -26.0],
  ];
  const { workbook, boundaries } = inputs({
    workbookNames: ['Test North'],
    shapeNames: ['Test North'],
  });
  boundaries.precincts[0].rings = [[wiggle]];
  const { cache } = buildCrimeCache({ workbook, boundaries, now: NOW });
  const xs = cache.precincts[0].rings[0][0].map((p) => p[0]);
  const ys = cache.precincts[0].rings[0][0].map((p) => p[1]);
  assert.deepEqual(cache.precincts[0].bbox, [
    Math.min(...xs),
    Math.min(...ys),
    Math.max(...xs),
    Math.max(...ys),
  ]);
});

function coverage(total, matchedCount) {
  const workbookNames = Array.from(
    { length: total },
    (_, i) => `Test Station ${i}`,
  );
  const shapeNames = workbookNames.slice(0, matchedCount);
  return inputs({ workbookNames, shapeNames });
}

test('the coverage floor passes at exactly 95%', () => {
  const { workbook, boundaries } = coverage(20, 19);
  const { report } = buildCrimeCache({ workbook, boundaries, now: NOW });
  assert.equal(report.matched, 19);
  assert.equal(report.workbookOnly, 1);
});

test('just below 95% fails with LOW_COVERAGE', () => {
  const { workbook, boundaries } = coverage(21, 19);
  assert.throws(
    () => buildCrimeCache({ workbook, boundaries, now: NOW }),
    (error) => error.code === 'LOW_COVERAGE' && !/Test/.test(error.message),
  );
});

test('writeCrimeCache writes sa-crime.json atomically', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sa-crime-'));
  try {
    const out = path.join(dir, 'nested', 'cache');
    const cache = { version: 1, precincts: [] };
    const written = await writeCrimeCache(out, cache);
    assert.deepEqual(await readdir(out), ['sa-crime.json']);
    const text = await readFile(path.join(out, 'sa-crime.json'), 'utf8');
    assert.deepEqual(JSON.parse(text), cache);
    assert.equal(written.bytes, Buffer.byteLength(text));
    // A second write replaces it and leaves no temp file.
    await writeCrimeCache(out, { version: 1, precincts: [1] });
    assert.deepEqual(await readdir(out), ['sa-crime.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
