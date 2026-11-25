import assert from 'node:assert/strict';
import test from 'node:test';
import { readBoundaries } from './boundaries.js';
import { box, dbf, pointShp, polygonShp, shxFor } from './shapefileFixture.mjs';
import { zip } from './xlsxFixture.mjs';

// Synthetic fixtures only: every name and coordinate here is invented.

const FIELDS = [
  ['COMPNT_NM', 41],
  ['CREATE_DT', 10],
  ['VERSION', 4],
];
const POLY_ROWS = [
  { COMPNT_NM: 'Test North' },
  { COMPNT_NM: 'Test Süd-West' },
  { COMPNT_NM: 'Test East' },
];
const SHAPES = [
  [box(28.1, -26.2, 28.3, -26.1)],
  [box(18.1, -33.9, 18.4, -33.6), box(19.0, -33.0, 19.2, -32.8)],
  [box(30.1, -29.2, 30.3, -29.1)],
];
const POINT_FIELDS = [...FIELDS, ['LOCATION_X', 12], ['LOCATION_Y', 12]];
const POINTS = [
  [28.2, -26.15],
  [18.25, -33.75],
  [0, 0],
];

function inner(dir, base, shp, table) {
  return zip([
    [`${dir}/${base}.shp`, shp],
    [`${dir}/${base}.shx`, shxFor(shp)],
    [`${dir}/${base}.dbf`, table],
    [`${dir}/${base}.prj`, Buffer.from('GEOGCS["test"]')],
  ]);
}

function nested({
  polyName = 'Zone_a',
  pointName = 'Zone_b',
  shapes = SHAPES,
  rows = POLY_ROWS,
  points = POINTS,
  pointRows = POLY_ROWS,
} = {}) {
  const polys = inner(
    'set_one',
    polyName,
    polygonShp(shapes),
    dbf(FIELDS, rows),
  );
  const pts = inner(
    'set_two',
    pointName,
    pointShp(points),
    dbf(POINT_FIELDS, pointRows),
  );
  return zip([
    ['outer/first.zip', polys],
    ['outer/second.zip', pts],
  ]);
}

test('reads precincts and points from a nested zip', () => {
  const result = readBoundaries(nested());
  assert.deepEqual(
    result.precincts.map((p) => [p.key, p.name]),
    [
      ['TEST NORTH', 'Test North'],
      ['TEST SUD WEST', 'Test Süd-West'],
      ['TEST EAST', 'Test East'],
    ],
  );
  // A polygon with two parts keeps both.
  assert.equal(result.precincts[1].rings.length, 2);
  assert.equal(result.precincts[0].rings[0][0].length, 5);
  assert.deepEqual(result.points, [
    { key: 'TEST NORTH', name: 'Test North', lon: 28.2, lat: -26.15 },
    { key: 'TEST SUD WEST', name: 'Test Süd-West', lon: 18.25, lat: -33.75 },
  ]);
  assert.deepEqual(result.dropped, { points: 1, duplicates: 0, nullShapes: 0 });
});

test('sets are told apart by shape type, not file names', () => {
  // Names claim the opposite of what the files hold.
  const swapped = nested({
    polyName: 'Police_points',
    pointName: 'Police_bounds',
  });
  const result = readBoundaries(swapped);
  assert.equal(result.precincts.length, 3);
  assert.equal(result.points.length, 2);
});

test('the point set may come first and sit in the outer zip', () => {
  const pts = inner(
    'p',
    'x',
    pointShp([[28.2, -26.15]]),
    dbf(POINT_FIELDS, [POLY_ROWS[0]]),
  );
  const polys = inner(
    'q',
    'y',
    polygonShp([SHAPES[0]]),
    dbf(FIELDS, [POLY_ROWS[0]]),
  );
  const outer = zip([
    ['a/points.zip', pts],
    ['a/ignored.txt', Buffer.from('x')],
    ['b/bounds.shp', polygonShp([SHAPES[0]])],
    ['b/bounds.dbf', dbf(FIELDS, [POLY_ROWS[0]])],
    ['c/inner.zip', polys],
  ]);
  const result = readBoundaries(outer);
  assert.equal(result.precincts.length, 1);
  assert.equal(result.points.length, 1);
});

test('zips nested more than two deep are not opened', () => {
  const deep = zip([['l1/l2.zip', zip([['l3.zip', nested()]])]]);
  assert.throws(
    () => readBoundaries(deep),
    (error) => error.code === 'NO_SHAPEFILE',
  );
});

test('null polygon shapes are skipped', () => {
  const result = readBoundaries(nested({ shapes: [SHAPES[0], [], SHAPES[2]] }));
  assert.deepEqual(
    result.precincts.map((p) => p.key),
    ['TEST NORTH', 'TEST EAST'],
  );
  assert.equal(result.dropped.nullShapes, 1);
});

test('a repeated key keeps the first and is counted', () => {
  const rows = [
    { COMPNT_NM: 'Test North' },
    { COMPNT_NM: 'TEST  north' },
    { COMPNT_NM: 'Test East' },
  ];
  const result = readBoundaries(
    nested({
      rows,
      pointRows: rows,
      points: [
        [28.2, -26.15],
        [28.3, -26.2],
        [30.2, -29.1],
      ],
    }),
  );
  assert.equal(result.precincts.length, 2);
  assert.equal(result.precincts[0].name, 'Test North');
  assert.equal(result.points.length, 2);
  assert.deepEqual(result.points[0].lon, 28.2);
  assert.deepEqual(result.dropped, { points: 0, duplicates: 2, nullShapes: 0 });
});

test('points outside South Africa or not finite are dropped', () => {
  const points = [
    [15.9, -30],
    [33.6, -30],
    [25, -35.6],
    [25, -21.9],
    [Number.NaN, -30],
    null,
    [16, -35.5],
    [33.5, -22],
  ];
  const rows = points.map((_, i) => ({ COMPNT_NM: `Test Point ${i}` }));
  const result = readBoundaries(nested({ points, pointRows: rows }));
  assert.deepEqual(
    result.points.map((p) => p.name),
    ['Test Point 6', 'Test Point 7'],
  );
  assert.equal(result.dropped.points, 6);
});

test('a zip with no points still reads', () => {
  const polys = inner(
    's',
    'z',
    polygonShp([SHAPES[0]]),
    dbf(FIELDS, [POLY_ROWS[0]]),
  );
  const result = readBoundaries(zip([['a/one.zip', polys]]));
  assert.equal(result.precincts.length, 1);
  assert.deepEqual(result.points, []);
});

test('an unreadable zip fails with NO_BOUNDARIES', () => {
  assert.throws(
    () => readBoundaries(Buffer.from('not a zip at all')),
    (error) => error.code === 'NO_BOUNDARIES',
  );
});

test('a zip with only points fails with NO_SHAPEFILE', () => {
  const pts = inner(
    'p',
    'x',
    pointShp([[28.2, -26.15]]),
    dbf(POINT_FIELDS, [POLY_ROWS[0]]),
  );
  assert.throws(
    () => readBoundaries(zip([['a/points.zip', pts]])),
    (error) => error.code === 'NO_SHAPEFILE',
  );
  assert.throws(
    () => readBoundaries(zip([['readme.txt', Buffer.from('x')]])),
    (error) => error.code === 'NO_SHAPEFILE',
  );
});

test('shp and dbf record counts that differ fail with COUNT_MISMATCH', () => {
  assert.throws(
    () => readBoundaries(nested({ rows: POLY_ROWS.slice(0, 2) })),
    (error) => error.code === 'COUNT_MISMATCH',
  );
  assert.throws(
    () => readBoundaries(nested({ pointRows: POLY_ROWS.slice(0, 2) })),
    (error) => error.code === 'COUNT_MISMATCH',
  );
});

test('a polygon dbf without COMPNT_NM fails with NO_SHAPEFILE', () => {
  const polys = inner(
    's',
    'z',
    polygonShp([SHAPES[0]]),
    dbf([['OTHER', 10]], [{}]),
  );
  assert.throws(
    () => readBoundaries(zip([['a/one.zip', polys]])),
    (error) => error.code === 'NO_SHAPEFILE',
  );
});

test('a truncated shp fails with a code, not a hang', () => {
  const bad = zip([
    ['a/b.shp', polygonShp([SHAPES[0]]).subarray(0, 130)],
    ['a/b.dbf', dbf(FIELDS, [POLY_ROWS[0]])],
  ]);
  assert.throws(
    () => readBoundaries(bad),
    (error) => error.code === 'NO_BOUNDARIES',
  );
});

test('error messages carry no station names', () => {
  try {
    readBoundaries(nested({ rows: POLY_ROWS.slice(0, 2) }));
    assert.fail('expected a throw');
  } catch (error) {
    assert.doesNotMatch(error.message, /Test/);
  }
});
