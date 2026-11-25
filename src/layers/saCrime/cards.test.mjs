import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrecinctCard, buildStationCard, formatPeriod } from './cards.js';
import { NEUTRAL } from './records.js';

// Invented values only.
const periods = [
  { start: '2025-07', end: '2025-09' },
  { start: '2025-10', end: '2025-12' },
  { start: '2026-01', end: '2026-03' },
];
const categories = new Map([
  ['1', 'Murder'],
  ['2', 'Test offence B'],
  ['3', 'Test offence C'],
  ['Cat 01', 'Contact crime'],
  ['Full 17', 'Serious crimes'],
]);
const precinct = (extra = {}) => ({
  id: 'a',
  name: 'Test North',
  district: 'Test District',
  province: 'Test Province',
  counts: {
    'Full 17': [100, 110, 121],
    'Cat 01': [10, 10, 7],
    1: [0, 0, 2],
    2: [5, 9, 9],
    3: [1, 1, 0],
    'A 01': [null, null, null],
  },
  ...extra,
});
const args = (category = 'Full 17') => ({ category, periods, categories });

test('formatPeriod shows the year once and spans a year boundary', () => {
  assert.equal(
    formatPeriod({ start: '2026-07', end: '2026-09' }),
    'Jul–Sep 2026',
  );
  assert.equal(
    formatPeriod({ start: '2025-11', end: '2026-01' }),
    'Nov 2025–Jan 2026',
  );
  assert.equal(formatPeriod({ start: '2026-03', end: '2026-03' }), 'Mar 2026');
  assert.equal(formatPeriod({ start: 'x', end: 'y' }), '');
  assert.equal(formatPeriod(null), '');
});

test('the matched precinct card', () => {
  const card = buildPrecinctCard(precinct(), args('Cat 01'));
  assert.equal(card.id, 'sa-crime-precinct-card:a');
  assert.equal(card.title, 'Test North police precinct');
  assert.equal(card.selected, true);
  assert.equal(card.interactive, false);
  const d = card.details;
  assert.equal(d[0], 'Test District · Test Province');
  assert.equal(d[1], 'Serious 17: 121 (+11, +10% vs Oct–Dec 2025)');
  assert.equal(d[2], 'Contact: 7 (-3, -30% vs Oct–Dec 2025)');
  assert.ok(d.includes('Property: –'));
  assert.ok(d.includes('Murder: 2 (+2 vs Oct–Dec 2025)'));
  assert.ok(d.includes('TRIO: –'));
  assert.ok(d.includes('Contact by year: 2025 10 · 2025 10 · 2026 7'));
  assert.equal(
    d.at(-1),
    'SAPS crime statistics, Jan–Mar 2026 · counts, not rates',
  );
});

test('the by-year line uses the end year of each period', () => {
  const card = buildPrecinctCard(precinct(), args('Full 17'));
  assert.ok(
    card.details.includes('Serious 17 by year: 2025 100 · 2025 110 · 2026 121'),
  );
  const named = buildPrecinctCard(precinct(), args('2'));
  assert.ok(
    named.details.includes('Test offence B by year: 2025 5 · 2025 9 · 2026 9'),
  );
});

test('top this quarter lists individual offences above 0, count then name', () => {
  const card = buildPrecinctCard(precinct(), args());
  const at = card.details.indexOf('Top this quarter:');
  assert.ok(at > 0);
  assert.deepEqual(card.details.slice(at + 1, at + 3), [
    'Test offence B 9',
    'Murder 2',
  ]);
  assert.equal(card.details[at + 3], card.details.at(-1));
});

test('top this quarter is at most 8 lines, ties by name', () => {
  const many = {};
  const names = new Map();
  for (let i = 1; i <= 12; i++) {
    many[String(i)] = [1, 1, 4];
    names.set(String(i), `Offence ${String.fromCharCode(96 + i)}`);
  }
  const card = buildPrecinctCard(precinct({ counts: many }), {
    category: '1',
    periods,
    categories: names,
  });
  const at = card.details.indexOf('Top this quarter:');
  const lines = card.details.slice(at + 1, -1);
  assert.equal(lines.length, 8);
  assert.equal(lines[0], 'Offence a 4');
  assert.equal(lines[7], 'Offence h 4');
});

test('a precinct with no statistics', () => {
  const card = buildPrecinctCard(
    precinct({ counts: null, district: null, province: null }),
    args(),
  );
  assert.equal(card.title, 'Test North police precinct');
  assert.deepEqual(card.details, [
    'No statistics for this precinct in the Jan–Mar 2026 release',
    'SAPS crime statistics, Jan–Mar 2026 · counts, not rates',
  ]);
  assert.equal(card.accent, NEUTRAL);
});

test('a long name is cut at 90 characters', () => {
  const card = buildPrecinctCard(
    precinct({ name: 'Test '.concat('Süd-West '.repeat(30)) }),
    args(),
  );
  assert.equal(card.title.length, 90);
  assert.ok(card.title.endsWith('…'));
  assert.ok(card.details.every((line) => line.length <= 90));
});

test('a zero previous count leaves the percentage out', () => {
  const card = buildPrecinctCard(precinct(), args());
  assert.ok(card.details.includes('Murder: 2 (+2 vs Oct–Dec 2025)'));
  assert.ok(!card.details.some((l) => /Infinity|NaN/.test(l)));
});

test('the station card', () => {
  const card = buildStationCard({
    id: 's1',
    name: 'Test Süd-West',
    lon: 28,
    lat: -26,
  });
  assert.equal(card.id, 'sa-crime-station-card:s1');
  assert.equal(card.title, 'Test Süd-West police station');
  assert.deepEqual(card.details, []);
});
