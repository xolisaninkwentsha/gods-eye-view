import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, COUNT_COLORS, CHANGE_COLORS, NEUTRAL } from './records.js';
import { legendFor } from './legend.js';

// Invented values only.
const bbox = [28, -26, 28.01, -25.99];
const precinct = (id, counts) => ({ id, bbox, counts });
const sum = (entries) => entries.reduce((n, e) => n + e.count, 0);

const set = [
  precinct('p0', { 1: [0, 0] }),
  precinct('p1', { 1: [0, 3] }),
  precinct('p2', { 1: [2, 6] }),
  precinct('p3', { 1: [4, 9] }),
  precinct('p4', { 1: [4, 12] }),
  precinct('p5', { 1: [4, 30] }),
  precinct('p6', { 1: [4, 31] }),
  precinct('none', null),
  precinct('lack', { 'Cat 01': [1, 1] }),
];

test('Count legend: class 0, classes 1 to 5 as min-max, then No statistics', () => {
  const classified = classify(set, { category: '1', show: 'count' });
  const legend = legendFor(classified, {
    show: 'count',
    precincts: set,
    category: '1',
  });
  assert.deepEqual(
    legend.map((e) => [e.label, e.count]),
    [
      ['0', 1],
      ['3–6', 2],
      ['9', 1],
      ['12', 1],
      ['30', 1],
      ['31', 1],
      ['No statistics', 2],
    ],
  );
  assert.equal(legend[0].color, COUNT_COLORS[0]);
  assert.equal(legend[1].color, COUNT_COLORS[1]);
  assert.equal(legend[5].color, COUNT_COLORS[5]);
  assert.equal(legend.at(-1).color, NEUTRAL);
  assert.equal(sum(legend), set.length);
});

test('empty classes are omitted and counts still sum', () => {
  const same = [
    precinct('a', { 1: [1, 4] }),
    precinct('b', { 1: [1, 4] }),
    precinct('c', { 1: [1, 0] }),
  ];
  const legend = legendFor(classify(same, { category: '1', show: 'count' }), {
    show: 'count',
    precincts: same,
    category: '1',
  });
  assert.deepEqual(
    legend.map((e) => [e.label, e.count]),
    [
      ['0', 1],
      ['4', 2],
    ],
  );
  assert.equal(sum(legend), same.length);
});

test('an all-zero category shows only class 0', () => {
  const zero = [precinct('a', { 1: [0, 0] }), precinct('b', { 1: [0, 0] })];
  const legend = legendFor(classify(zero, { category: '1', show: 'count' }), {
    show: 'count',
    precincts: zero,
    category: '1',
  });
  assert.deepEqual(
    legend.map((e) => [e.label, e.count]),
    [['0', 2]],
  );
});

test('Change legend: ordered classes, Too few, then No statistics', () => {
  const rows = [
    precinct('d20', { 1: [50, 30] }),
    precinct('d5', { 1: [50, 45] }),
    precinct('flat', { 1: [50, 50] }),
    precinct('u5', { 1: [50, 55] }),
    precinct('u20', { 1: [50, 70] }),
    precinct('u20b', { 1: [0, 70] }),
    precinct('few', { 1: [2, 3] }),
    precinct('lack', { 'Cat 01': [1, 1] }),
    precinct('null', { 1: [4, null] }),
    precinct('nostats', null),
  ];
  const legend = legendFor(classify(rows, { category: '1', show: 'change' }), {
    show: 'change',
    precincts: rows,
    category: '1',
  });
  assert.deepEqual(
    legend.map((e) => [e.label, e.count]),
    [
      ['Down 20%+', 1],
      ['Down 5–20%', 1],
      ['Within 5%', 1],
      ['Up 5–20%', 1],
      ['Up 20%+', 2],
      ['Too few to compare', 1],
      ['No statistics', 3],
    ],
  );
  assert.equal(legend[0].color, CHANGE_COLORS['down-20']);
  assert.equal(legend[4].color, CHANGE_COLORS['up-20']);
  assert.equal(sum(legend), rows.length);
});

test('no No statistics entry when every precinct has a value', () => {
  const rows = [precinct('a', { 1: [50, 50] })];
  const legend = legendFor(classify(rows, { category: '1', show: 'change' }), {
    show: 'change',
    precincts: rows,
    category: '1',
  });
  assert.deepEqual(
    legend.map((e) => e.label),
    ['Within 5%'],
  );
});
