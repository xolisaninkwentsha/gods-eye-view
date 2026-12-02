import assert from 'node:assert/strict';
import test from 'node:test';
import { HEADLINE_CODES } from '../headlines.js';
import { readCrimeWorkbook, stationKey } from './workbook.js';
import { buildXlsx } from './xlsxFixture.mjs';

// Same quarter in successive years, like the real workbook's Q2 columns.
const P1 = 'July 2025 to \nSeptember 2025';
const P2 = 'July 2026 to \nSeptember 2026';
const P3 = 'July 2027 to September 2027';

const CATEGORIES = [
  ['Full 17', 'Serious 17 crimes'],
  ['Cat 01', 'Contact crime (Crimes against the person)'],
  ['Cat 03', 'Property-related crime'],
  [1, 'Murder'],
  ['A 01', 'Sexual offences'],
  ['A 02', 'TRIO crime'],
];

/** Heading cells: placement text in A, B and D, headings elsewhere. */
function headingRow(periods, { omit = [] } = {}) {
  const row = ['x', 'x', 'Comp level', 'x'];
  const names = ['Station', 'District', 'Province', 'Crime_Category', 'Code'];
  for (const n of names) if (!omit.includes(n)) row.push(n);
  row.push(1, 2, 3);
  for (const p of periods) row.push(p);
  return row;
}

function dataRow(level, station, category, code, counts, periodsLength) {
  // Same column order as headingRow: placement, Station.., numeric months.
  const out = [
    null,
    null,
    level,
    null,
    station,
    'Test District',
    'Test Province',
    category,
    code,
  ];
  out.push(0, 0, 0);
  for (let i = 0; i < periodsLength; i++) out.push(counts[i]);
  return out;
}

function sheetRows({ headingAt = 3, periods = [P1, P2], rows, omit }) {
  const out = [];
  out[0] = [{ s: 'Test title' }];
  out[1] = [{ s: 'Test subtitle' }];
  out[headingAt - 1] = headingRow(periods, { omit });
  let r = headingAt;
  for (const row of rows) out[r++] = row;
  return out;
}

function workbook(options = {}) {
  const periods = options.periods ?? [P1, P2];
  const stations = options.stations ?? [
    ['Test North', [10, 12]],
    ['Test Süd-West', [0, 3]],
  ];
  const rows = [];
  for (const [name, counts] of stations)
    for (const [code, cat] of CATEGORIES)
      rows.push(dataRow('station', name, cat, code, counts, periods.length));
  return buildXlsx({
    extraParts: options.extraParts,
    sheets: [
      { name: 'Summary', rows: [['ignored']] },
      {
        name: 'RAW Data',
        state: 'veryHidden',
        rows: sheetRows({
          headingAt: options.headingAt ?? 3,
          periods,
          rows: [...rows, ...(options.extraRows ?? [])],
          omit: options.omit,
        }),
      },
    ],
  });
}

test('reads periods, categories and stations from heading row 3', () => {
  const result = readCrimeWorkbook(workbook());
  assert.deepEqual(result.periods, [
    { start: '2025-07', end: '2025-09' },
    { start: '2026-07', end: '2026-09' },
  ]);
  assert.deepEqual(
    result.categories.map((c) => c.code),
    ['Full 17', 'Cat 01', 'Cat 03', '1', 'A 01', 'A 02'],
  );
  assert.equal(result.categories[3].name, 'Murder');
  assert.equal(result.stations.size, 2);
  const north = result.stations.get('TEST NORTH');
  assert.equal(north.name, 'Test North');
  assert.equal(north.district, 'Test District');
  assert.equal(north.province, 'Test Province');
  assert.deepEqual(north.counts['1'], [10, 12]);
  assert.deepEqual(result.skipped, {
    notStation: 0,
    noCategory: 0,
    duplicate: 0,
  });
});

test('a moved heading row (row 5) still reads', () => {
  const result = readCrimeWorkbook(workbook({ headingAt: 5 }));
  assert.equal(result.stations.size, 2);
  assert.equal(result.periods.length, 2);
});

test('five yearly period columns, one with odd case', () => {
  const periods = [
    'April 2022 to June 2022',
    'April 2023 to \nJune 2023',
    'April 2024 to June 2024',
    'April 2025 to June 2025',
    'april 2026 to JUNE 2026',
  ];
  const counts = [1, 2, 3, 4, 5];
  const result = readCrimeWorkbook(
    workbook({ periods, stations: [['Test North', counts]] }),
  );
  assert.equal(result.periods.length, 5);
  assert.deepEqual(result.periods[2], { start: '2024-04', end: '2024-06' });
  assert.deepEqual(result.periods[4], { start: '2026-04', end: '2026-06' });
  assert.deepEqual(result.stations.get('TEST NORTH').counts['Cat 01'], counts);
});

test('a heading with an unknown month is not a period column', () => {
  const periods = [P1, P2, 'Smarch 2026 to Blorch 2026'];
  const result = readCrimeWorkbook(
    workbook({ periods, stations: [['Test North', [1, 2, 3]]] }),
  );
  assert.equal(result.periods.length, 2);
  assert.deepEqual(result.stations.get('TEST NORTH').counts['1'], [1, 2]);
});

test('extra columns before and between headings do not disturb the read', () => {
  const result = readCrimeWorkbook(
    workbook({ periods: [P1, P2, P3], stations: [['Test North', [1, 2, 3]]] }),
  );
  assert.equal(result.periods.length, 3);
});

test('an xlsm vbaProject.bin part is ignored', () => {
  const result = readCrimeWorkbook(
    workbook({ extraParts: { 'xl/vbaProject.bin': Buffer.from([9, 9, 9]) } }),
  );
  assert.equal(result.stations.size, 2);
});

test('aggregate rows (District, Province, National) are skipped', () => {
  const extraRows = ['District', 'Province', 'National'].map((level) =>
    dataRow(level, 'Test Aggregate', 'Murder', 1, [99, 99], 2),
  );
  const result = readCrimeWorkbook(workbook({ extraRows }));
  assert.equal(result.stations.size, 2);
  assert.equal(result.skipped.notStation, 3);
});

test('Comp level matches in any case', () => {
  const extraRows = [dataRow('STATION', 'Test East', 'Murder', 1, [1, 2], 2)];
  const result = readCrimeWorkbook(workbook({ extraRows }));
  assert.equal(result.stations.has('TEST EAST'), true);
});

test('numeric Station cells and rows with no category are skipped', () => {
  const extraRows = [
    dataRow('station', 4021, 'Murder', 1, [1, 2], 2),
    dataRow('station', 'Test East', null, 1, [1, 2], 2),
    dataRow('station', 'Test East', '  ', 1, [1, 2], 2),
    dataRow('station', 'Test East', 7, 1, [1, 2], 2),
  ];
  const result = readCrimeWorkbook(workbook({ extraRows }));
  assert.equal(result.stations.has('TEST EAST'), false);
  assert.equal(result.skipped.notStation, 1);
  assert.equal(result.skipped.noCategory, 3);
});

test('shared strings with rich text and entities decode; inline strings read', () => {
  const rows = [
    dataRow(
      'station',
      { si: '<r><t>Test </t></r><r><t>A &amp; B</t></r><rPh><t>zz</t></rPh>' },
      'Murder',
      1,
      [1, 2],
      2,
    ),
    dataRow('station', { inline: 'Test Inline' }, 'Murder', 1, [3, 4], 2),
  ];
  const result = readCrimeWorkbook(workbook({ extraRows: rows }));
  assert.equal(result.stations.get('TEST A B').name, 'Test A & B');
  assert.deepEqual(result.stations.get('TEST INLINE').counts['1'], [3, 4]);
});

test('a mostly-zero category keeps its zeros', () => {
  const result = readCrimeWorkbook(
    workbook({
      stations: [
        ['Test North', [0, 0]],
        ['Test East', [0, 2]],
      ],
    }),
  );
  assert.deepEqual(result.stations.get('TEST NORTH').counts['1'], [0, 0]);
  assert.deepEqual(result.stations.get('TEST EAST').counts['1'], [0, 2]);
});

test('counts: finite numbers >= 0 are rounded, anything else is null', () => {
  const extraRows = [
    dataRow('station', 'Test East', 'Murder', 1, [3.6, -1], 2),
    dataRow(
      'station',
      'Test East',
      'Other',
      'Z 9',
      [{ err: '#N/A' }, 'n/a'],
      2,
    ),
    dataRow('station', 'Test East', 'Third', 'Z 10', [null, Infinity], 2),
  ];
  // Test East is built from CATEGORIES too, so use a fresh station list.
  const result = readCrimeWorkbook(
    workbook({ stations: [['Test North', [1, 1]]], extraRows }),
  );
  const east = result.stations.get('TEST EAST');
  assert.deepEqual(east.counts['1'], [4, null]);
  assert.deepEqual(east.counts['Z 9'], [null, null]);
  assert.deepEqual(east.counts['Z 10'], [null, null]);
});

test('Code may be a number or a string and is trimmed to a string', () => {
  const result = readCrimeWorkbook(workbook());
  const north = result.stations.get('TEST NORTH');
  assert.ok(north.counts['1']);
  assert.ok(north.counts['Full 17']);
  assert.ok(north.counts['A 02']);
});

test('a repeated station and code keeps the first row and counts a duplicate', () => {
  const extraRows = [
    dataRow('station', 'TEST NORTH', 'Murder', 1, [77, 88], 2),
  ];
  const result = readCrimeWorkbook(workbook({ extraRows }));
  assert.deepEqual(result.stations.get('TEST NORTH').counts['1'], [10, 12]);
  assert.equal(result.stations.get('TEST NORTH').name, 'Test North');
  assert.equal(result.skipped.duplicate, 1);
});

test('stationKey folds diacritics, case and punctuation', () => {
  assert.equal(stationKey('Test Süd-West'), 'TEST SUD WEST');
  assert.equal(stationKey('TEST SUD WEST'), stationKey('Test Süd-West'));
  assert.equal(stationKey('  Test   (North) '), 'TEST NORTH');
  assert.equal(stationKey("St. Mary's"), 'ST MARY S');
  assert.equal(stationKey(''), '');
});

test('NO_RAW_SHEET when the data sheet is renamed', () => {
  const buffer = buildXlsx({ sheets: [{ name: 'Data', rows: [['x']] }] });
  assert.throws(() => readCrimeWorkbook(buffer), { code: 'NO_RAW_SHEET' });
});

test('NO_WORKBOOK for bytes that are not a workbook', () => {
  assert.throws(() => readCrimeWorkbook(Buffer.from('plain text')), {
    code: 'NO_WORKBOOK',
  });
});

test('NO_HEADINGS when a required heading is missing', () => {
  for (const omit of [
    'Station',
    'District',
    'Province',
    'Crime_Category',
    'Code',
  ])
    assert.throws(() => readCrimeWorkbook(workbook({ omit: [omit] })), {
      code: 'NO_HEADINGS',
    });
});

test('NO_HEADINGS when no heading row sits within rows 1 to 10', () => {
  assert.throws(() => readCrimeWorkbook(workbook({ headingAt: 11 })), {
    code: 'NO_HEADINGS',
  });
});

test('NO_PERIODS with fewer than two period columns', () => {
  assert.throws(
    () =>
      readCrimeWorkbook(
        workbook({ periods: [P1], stations: [['Test North', [1]]] }),
      ),
    { code: 'NO_PERIODS' },
  );
  assert.throws(
    () =>
      readCrimeWorkbook(
        workbook({ periods: [], stations: [['Test North', []]] }),
      ),
    { code: 'NO_PERIODS' },
  );
});

test('NO_PERIODS when the periods are newest first', () => {
  assert.throws(
    () => readCrimeWorkbook(workbook({ periods: [P2, P1] })),
    (err) => err.code === 'NO_PERIODS' && /order/.test(err.message),
  );
});

test('NO_PERIODS when an extra cumulative column is added', () => {
  // Starts earlier than the latest quarter (the reviewer's case), and one
  // that starts later but spans six months.
  for (const extra of [
    'April 2026 to September 2026',
    'October 2026 to March 2027',
  ]) {
    const stations = [['Test North', [1, 2, 3]]];
    assert.throws(
      () => readCrimeWorkbook(workbook({ periods: [P1, P2, extra], stations })),
      { code: 'NO_PERIODS' },
    );
  }
  assert.throws(
    () =>
      readCrimeWorkbook(
        workbook({
          periods: [P1, P2, 'October 2026 to March 2027'],
          stations: [['Test North', [1, 2, 3]]],
        }),
      ),
    (err) => /same months/.test(err.message),
  );
});

test('NO_PERIODS when the last two periods are consecutive quarters', () => {
  const periods = ['April 2026 to June 2026', 'July 2026 to September 2026'];
  assert.throws(
    () => readCrimeWorkbook(workbook({ periods })),
    (err) => err.code === 'NO_PERIODS' && /12 months/.test(err.message),
  );
});

test('NO_COUNTS when every count is stored as text', () => {
  assert.throws(
    () =>
      readCrimeWorkbook(
        workbook({
          stations: [
            ['Test North', ['50', '60']],
            ['Test Süd-West', ['0', '3']],
          ],
        }),
      ),
    (err) => err.code === 'NO_COUNTS' && !/Test/.test(err.message),
  );
});

test('MISSING_HEADLINE names every absent headline code', () => {
  const buffer = buildXlsx({
    sheets: [
      {
        name: 'RAW Data',
        rows: sheetRows({
          rows: [
            dataRow('station', 'Test North', 'Murder', 1, [1, 2], 2),
            dataRow('station', 'Test North', 'Serious', 'Full 17', [1, 2], 2),
          ],
        }),
      },
    ],
  });
  assert.throws(
    () => readCrimeWorkbook(buffer),
    (err) => {
      assert.equal(err.code, 'MISSING_HEADLINE');
      for (const code of ['Cat 01', 'Cat 03', 'A 01', 'A 02'])
        assert.match(err.message, new RegExp(code));
      assert.doesNotMatch(err.message, /Full 17/);
      return true;
    },
  );
});

test('HEADLINE_CODES is the frozen six-code list in order', () => {
  assert.deepEqual(
    [...HEADLINE_CODES],
    ['Full 17', 'Cat 01', 'Cat 03', '1', 'A 01', 'A 02'],
  );
  assert.equal(Object.isFrozen(HEADLINE_CODES), true);
});
