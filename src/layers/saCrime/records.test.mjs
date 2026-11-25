import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHANGE_COLORS,
  COUNT_COLORS,
  FILL_ALPHA,
  NEUTRAL,
  changeClass,
  classify,
  countBreaks,
  countClass,
  normaliseCrime,
} from './records.js';

// Invented values only.
const ring = [
  [28, -26],
  [28.01, -26],
  [28.01, -25.99],
  [28, -25.99],
];
const bbox = [28, -26, 28.01, -25.99];
const periods = [
  { start: '2025-10', end: '2025-12' },
  { start: '2026-01', end: '2026-03' },
];
const precinct = (id, counts, extra = {}) => ({
  id,
  name: `Test ${id}`,
  district: counts ? 'Test District' : null,
  province: counts ? 'Test Province' : null,
  bbox,
  rings: [[ring]],
  counts,
  ...extra,
});
const payload = (extra = {}) => ({
  state: 'ok',
  generatedAt: '2026-06-01T00:00:00.000Z',
  periods,
  categories: [
    { code: '1', name: 'Murder' },
    { code: 'Cat 01', name: 'Contact crime' },
  ],
  precincts: [precinct('a', { 1: [2, 3], 'Cat 01': [10, 12] })],
  stations: [{ name: 'Test North', lon: 28.005, lat: -25.995 }],
  unmatched: { workbookOnly: 1, shapeOnly: 2 },
  ...extra,
});

test('constants', () => {
  assert.equal(FILL_ALPHA, 0.4);
  assert.equal(NEUTRAL, '#9aa4ad');
  assert.deepEqual(COUNT_COLORS, [
    '#d9d9d9',
    '#fee5d9',
    '#fcae91',
    '#fb6a4a',
    '#de2d26',
    '#a50f15',
  ]);
  assert.deepEqual(CHANGE_COLORS, {
    'down-20': '#1a9641',
    'down-5': '#a6d96a',
    flat: '#ffffbf',
    'up-5': '#fdae61',
    'up-20': '#d7191c',
    'too-few': NEUTRAL,
    none: NEUTRAL,
  });
});

test('normaliseCrime reads an ok payload', () => {
  const data = normaliseCrime(payload());
  assert.equal(data.state, 'ok');
  assert.equal(data.generatedAt, '2026-06-01T00:00:00.000Z');
  assert.deepEqual(data.periods, periods);
  assert.equal(data.categories.get('Cat 01'), 'Contact crime');
  assert.deepEqual(data.unmatched, { workbookOnly: 1, shapeOnly: 2 });
  const [p] = data.precincts;
  assert.equal(p.id, 'a');
  assert.deepEqual(p.bbox, bbox);
  assert.deepEqual(p.counts, { 1: [2, 3], 'Cat 01': [10, 12] });
  assert.equal(p.polygons.length, 1);
  const closed = p.polygons[0][0];
  assert.equal(closed.length, 5);
  assert.deepEqual(closed[0], closed[4]);
  assert.equal(data.stations.length, 1);
  assert.equal(data.stations[0].name, 'Test North');
  assert.ok(data.stations[0].id);
});

test('a precinct with no statistics keeps null counts, district and province', () => {
  const data = normaliseCrime(payload({ precincts: [precinct('b', null)] }));
  const [p] = data.precincts;
  assert.equal(p.counts, null);
  assert.equal(p.district, null);
  assert.equal(p.province, null);
});

test('counts stay aligned to the periods', () => {
  const data = normaliseCrime(
    payload({
      precincts: [precinct('a', { 1: [5], 27: [1, 'x', 9], bad: 'no' })],
    }),
  );
  assert.deepEqual(data.precincts[0].counts, {
    1: [5, null],
    27: [1, null],
  });
});

test('malformed precincts and stations are dropped; a repeated id is kept once', () => {
  const data = normaliseCrime(
    payload({
      precincts: [
        precinct('ok', { 1: [1, 2] }),
        precinct('ok', { 1: [9, 9] }),
        precinct('', { 1: [1, 2] }),
        precinct('nobox', { 1: [1, 2] }, { bbox: [1, 2] }),
        precinct(
          'badring',
          { 1: [1, 2] },
          {
            rings: [
              [
                [
                  [1, 2],
                  [3, 4],
                ],
              ],
            ],
          },
        ),
        precinct('norings', { 1: [1, 2] }, { rings: [] }),
        null,
        'x',
      ],
      stations: [
        { name: 'Test A', lon: 28, lat: -26 },
        { name: 'Test B', lon: 'x', lat: -26 },
        { name: 'Test A', lon: 28, lat: -26 },
        null,
      ],
    }),
  );
  assert.deepEqual(
    data.precincts.map((p) => p.id),
    ['ok'],
  );
  assert.deepEqual(data.precincts[0].counts, { 1: [1, 2] });
  assert.equal(data.stations.length, 2);
  assert.notEqual(data.stations[0].id, data.stations[1].id);
});

test('a bare list of rings is taken as one polygon', () => {
  const data = normaliseCrime(
    payload({ precincts: [precinct('a', { 1: [1, 2] }, { rings: [ring] })] }),
  );
  assert.equal(data.precincts[0].polygons.length, 1);
});

test('no-data gives empty lists; a malformed payload gives null', () => {
  const data = normaliseCrime({ state: 'no-data', reason: 'missing' });
  assert.equal(data.state, 'no-data');
  assert.deepEqual(data.periods, []);
  assert.deepEqual(data.precincts, []);
  assert.deepEqual(data.stations, []);
  assert.equal(data.categories.size, 0);
  for (const bad of [null, 'x', { state: 'other' }, { state: 'ok' }])
    assert.equal(normaliseCrime(bad), null);
});

test('countBreaks takes the quintile cut-offs of the non-zero values', () => {
  const values = [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  // nz = 1..10, so indexes floor(q * 9) = 1, 3, 5, 7
  assert.deepEqual(countBreaks(values), [2, 4, 6, 8]);
});

test('a mostly-zero category keeps class 0 apart', () => {
  const values = [0, 0, 0, 0, 0, 0, 1, 1, 2, 5];
  const breaks = countBreaks(values);
  assert.deepEqual(breaks, [1, 1, 1, 2]);
  assert.equal(countClass(0, breaks), 0);
  assert.equal(countClass(1, breaks), 1);
  assert.equal(countClass(2, breaks), 4);
  assert.equal(countClass(5, breaks), 5);
});

test('an all-zero category has no breaks and every value is class 0', () => {
  const breaks = countBreaks([0, 0, 0]);
  assert.deepEqual(breaks, []);
  assert.equal(countClass(0, breaks), 0);
  assert.deepEqual(countBreaks([]), []);
});

test('all-equal non-zero values are class 1', () => {
  const breaks = countBreaks([4, 4, 4, 4]);
  assert.deepEqual(breaks, [4, 4, 4, 4]);
  assert.equal(countClass(4, breaks), 1);
});

test('changeClass boundaries at exactly -20, -5, 5 and 20', () => {
  assert.equal(changeClass(80, 100), 'down-20');
  assert.equal(changeClass(79, 100), 'down-20');
  assert.equal(changeClass(81, 100), 'down-5');
  assert.equal(changeClass(95, 100), 'down-5');
  assert.equal(changeClass(96, 100), 'flat');
  assert.equal(changeClass(100, 100), 'flat');
  assert.equal(changeClass(104, 100), 'flat');
  assert.equal(changeClass(105, 100), 'up-5');
  assert.equal(changeClass(119, 100), 'up-5');
  assert.equal(changeClass(120, 100), 'up-20');
});

test('changeClass: too few, previous 0 and missing', () => {
  assert.equal(changeClass(9, 9), 'too-few');
  assert.equal(changeClass(0, 0), 'too-few');
  assert.equal(changeClass(9, 0), 'too-few');
  assert.equal(changeClass(10, 0), 'up-20');
  assert.equal(changeClass(0, 10), 'down-20');
  assert.equal(changeClass(null, 5), 'none');
  assert.equal(changeClass(5, null), 'none');
  assert.equal(changeClass(undefined, undefined), 'none');
});

const set = [
  precinct('p0', { 1: [0, 0] }),
  precinct('p1', { 1: [0, 3] }),
  precinct('p2', { 1: [2, 6] }),
  precinct('p3', { 1: [4, 9] }),
  precinct('p4', { 1: [4, 12] }),
  precinct('p5', { 1: [4, 30] }),
  precinct('none', null),
  precinct('lack', { 'Cat 01': [1, 1] }),
  precinct('null-latest', { 1: [3, null] }),
];

test('classify in Count: breaks from the non-null latest values', () => {
  const { byId, breaks } = classify(set, { category: '1', show: 'count' });
  // non-zero latest values: 3, 6, 9, 12, 30
  assert.deepEqual(breaks, [3, 6, 9, 12]);
  assert.deepEqual(byId.get('p0'), { cls: 0, color: COUNT_COLORS[0] });
  assert.deepEqual(byId.get('p1'), { cls: 1, color: COUNT_COLORS[1] });
  assert.deepEqual(byId.get('p5'), { cls: 5, color: COUNT_COLORS[5] });
  assert.equal(byId.get('none'), null);
  assert.deepEqual(byId.get('lack'), { cls: null, color: NEUTRAL });
  assert.deepEqual(byId.get('null-latest'), { cls: null, color: NEUTRAL });
});

test('classify in Change: latest against the period before', () => {
  const { byId, breaks } = classify(set, { category: '1', show: 'change' });
  assert.deepEqual(breaks, []);
  assert.deepEqual(byId.get('p0'), { cls: 'too-few', color: NEUTRAL });
  assert.deepEqual(byId.get('p1'), { cls: 'too-few', color: NEUTRAL });
  assert.equal(byId.get('p4').cls, 'up-20');
  assert.equal(byId.get('none'), null);
  assert.deepEqual(byId.get('lack'), { cls: 'none', color: NEUTRAL });
  assert.deepEqual(byId.get('null-latest'), { cls: 'none', color: NEUTRAL });
  const big = classify(
    [precinct('x', { 1: [50, 70] }), precinct('y', { 1: [50, 10] })],
    { category: '1', show: 'change' },
  ).byId;
  assert.deepEqual(big.get('x'), {
    cls: 'up-20',
    color: CHANGE_COLORS['up-20'],
  });
  assert.deepEqual(big.get('y'), {
    cls: 'down-20',
    color: CHANGE_COLORS['down-20'],
  });
});

test('classify an all-zero category draws every precinct as class 0', () => {
  const zero = [precinct('a', { 1: [0, 0] }), precinct('b', { 1: [0, 0] })];
  const { byId, breaks } = classify(zero, { category: '1', show: 'count' });
  assert.deepEqual(breaks, []);
  for (const id of ['a', 'b'])
    assert.deepEqual(byId.get(id), { cls: 0, color: COUNT_COLORS[0] });
});
