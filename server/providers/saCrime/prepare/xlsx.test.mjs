import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { readXlsxSheet } from './xlsx.js';
import { buildXlsx, zip } from './xlsxFixture.mjs';

const sheet = (rows, extra = {}) => ({ name: 'RAW Data', rows, ...extra });

test('reads strings, numbers, booleans and error cells by column', () => {
  const buffer = buildXlsx({
    sheets: [
      sheet([
        ['Test North', 12, { bool: true }, { err: '#DIV/0!' }, { str: 'f' }],
      ]),
    ],
  });
  const { rows } = readXlsxSheet(buffer, 'RAW Data');
  assert.deepEqual(rows[0], ['Test North', 12, 1, null, 'f']);
});

test('rows are 1-based by index and absent rows and cells stay holes', () => {
  const rows3 = [null, null, ['A', null, 'C']];
  const { rows } = readXlsxSheet(
    buildXlsx({ sheets: [sheet(rows3)] }),
    'RAW Data',
  );
  assert.equal(rows[0], undefined);
  assert.equal(rows[1], undefined);
  assert.equal(rows[2][0], 'A');
  assert.equal(rows[2][1], undefined);
  assert.equal(rows[2][2], 'C');
});

test('column letters past Z index correctly (AA is 26)', () => {
  const row = [];
  row[26] = 'AA';
  row[27] = 'AB';
  row[701] = 'ZZ';
  const { rows } = readXlsxSheet(
    buildXlsx({ sheets: [sheet([row])] }),
    'RAW Data',
  );
  assert.equal(rows[0][26], 'AA');
  assert.equal(rows[0][27], 'AB');
  assert.equal(rows[0][701], 'ZZ');
});

test('shared strings join rich-text runs and ignore phonetic runs', () => {
  const buffer = buildXlsx({
    sheets: [
      sheet([
        [
          {
            si: '<r><rPr><b/></rPr><t>Test </t></r><r><t>North</t></r><rPh sb="0" eb="1"><t>IGNORED</t></rPh>',
          },
          { si: '<t>Plain</t><phoneticPr fontId="1"/>' },
        ],
      ]),
    ],
  });
  const { rows } = readXlsxSheet(buffer, 'RAW Data');
  assert.deepEqual(rows[0], ['Test North', 'Plain']);
});

test('an empty shared string and an sst index pointing to a raw entry', () => {
  const buffer = buildXlsx({
    sharedStrings: ['<t>Zero</t>', '<t/>'],
    sheets: [sheet([[{ sst: 0 }, { sst: 1 }]])],
  });
  const { rows } = readXlsxSheet(buffer, 'RAW Data');
  assert.equal(rows[0][0], 'Zero');
  assert.equal(rows[0][1], '');
});

test('decodes the five entities and numeric references', () => {
  const buffer = buildXlsx({
    sheets: [
      sheet([
        [
          {
            si: '<t>A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos; &#38; &#x42; &amp;lt;</t>',
          },
          { inlineXml: '<t>&#252;&#xFC;</t>' },
        ],
      ]),
    ],
  });
  const { rows } = readXlsxSheet(buffer, 'RAW Data');
  assert.equal(rows[0][0], 'A & B <C> "D" \'E\' & B &lt;');
  assert.equal(rows[0][1], 'üü');
});

test('inline strings, including rich runs, are read', () => {
  const buffer = buildXlsx({
    sheets: [
      sheet([
        [
          { inline: 'Test Inline' },
          {
            inlineXml:
              '<r><t>Part </t></r><r><t>Two</t></r><rPh><t>x</t></rPh>',
          },
        ],
      ]),
    ],
  });
  const { rows } = readXlsxSheet(buffer, 'RAW Data');
  assert.deepEqual(rows[0], ['Test Inline', 'Part Two']);
});

test('finds a veryHidden sheet by trimmed, case-insensitive name', () => {
  const buffer = buildXlsx({
    sheets: [
      { name: 'Summary', rows: [['no']] },
      { name: 'RAW Data', state: 'veryHidden', rows: [['yes']] },
    ],
  });
  assert.equal(readXlsxSheet(buffer, '  raw DATA ').rows[0][0], 'yes');
  assert.equal(readXlsxSheet(buffer, 'summary').rows[0][0], 'no');
});

test('resolves both relative and absolute relationship targets', () => {
  for (const absoluteTargets of [false, true]) {
    const buffer = buildXlsx({
      absoluteTargets,
      sheets: [sheet([['ok']])],
    });
    assert.equal(readXlsxSheet(buffer, 'RAW Data').rows[0][0], 'ok');
  }
});

test('an extra vbaProject.bin part (xlsm) is ignored', () => {
  const buffer = buildXlsx({
    sheets: [sheet([['ok']])],
    extraParts: { 'xl/vbaProject.bin': Buffer.from([0, 1, 2, 3, 255]) },
  });
  assert.equal(readXlsxSheet(buffer, 'RAW Data').rows[0][0], 'ok');
});

test('reads deflated zip entries through the shared unzip', () => {
  const stored = buildXlsx({ sheets: [sheet([['ok']])] });
  // Rebuild every part deflated: method 8 in the central directory.
  const parts = new Map();
  let eocd = stored.length - 22;
  const count = stored.readUInt16LE(eocd + 10);
  let offset = stored.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const size = stored.readUInt32LE(offset + 20);
    const nameLength = stored.readUInt16LE(offset + 28);
    const local = stored.readUInt32LE(offset + 42);
    const name = stored.toString('utf8', offset + 46, offset + 46 + nameLength);
    const start = local + 30 + nameLength;
    parts.set(name, stored.subarray(start, start + size));
    offset += 46 + nameLength;
  }
  const entries = [...parts].map(([n, d]) => [n, deflateRawSync(d)]);
  const buffer = zip(entries);
  // zip() writes method 0; patch each central entry to method 8.
  let at = buffer.length - 22;
  let central = buffer.readUInt32LE(at + 16);
  for (let i = 0; i < entries.length; i++) {
    buffer.writeUInt16LE(8, central + 10);
    central += 46 + buffer.readUInt16LE(central + 28);
  }
  assert.equal(readXlsxSheet(buffer, 'RAW Data').rows[0][0], 'ok');
});

test('NO_WORKBOOK for bytes that are not a zip', () => {
  assert.throws(
    () => readXlsxSheet(Buffer.from('not a zip at all, just text'), 'RAW Data'),
    { code: 'NO_WORKBOOK' },
  );
  assert.throws(() => readXlsxSheet(Buffer.alloc(0), 'RAW Data'), {
    code: 'NO_WORKBOOK',
  });
});

test('NO_WORKBOOK for a zip without xl/workbook.xml', () => {
  const buffer = zip([['hello.txt', Buffer.from('hi')]]);
  assert.throws(() => readXlsxSheet(buffer, 'RAW Data'), {
    code: 'NO_WORKBOOK',
  });
});

test('NO_RAW_SHEET when the sheet is absent', () => {
  const buffer = buildXlsx({ sheets: [{ name: 'Other', rows: [['x']] }] });
  assert.throws(() => readXlsxSheet(buffer, 'RAW Data'), {
    code: 'NO_RAW_SHEET',
  });
});
