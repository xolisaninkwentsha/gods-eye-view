import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { box, dbf, pointShp, polygonShp, shxFor } from './shapefileFixture.mjs';
import { buildXlsx, zip } from './xlsxFixture.mjs';

// Synthetic fixtures only: every name, count and coordinate here is invented.

const SCRIPT = fileURLToPath(
  new URL('../../../../scripts/sa-crime-prepare.mjs', import.meta.url),
);
const CATEGORIES = [
  ['Full 17', 'Serious 17 crimes'],
  ['Cat 01', 'Contact crime'],
  ['Cat 03', 'Property-related crime'],
  [1, 'Murder'],
  ['A 01', 'Sexual offences'],
  ['A 02', 'TRIO crime'],
];
const NAMES = ['Test North', 'Test Süd-West'];

function workbook(names = NAMES) {
  const heading = [
    'x',
    'x',
    'Comp level',
    'x',
    'Station',
    'District',
    'Province',
    'Crime_Category',
    'Code',
    1,
    2,
    3,
    'July 2026 to September 2026',
    'October 2026 to December 2026',
  ];
  const rows = [[{ s: 'Test title' }], [{ s: 'Test subtitle' }], heading];
  names.forEach((name, n) => {
    for (const [code, cat] of CATEGORIES)
      rows.push([
        null,
        null,
        'station',
        null,
        name,
        'Test District',
        'Test Province',
        cat,
        code,
        0,
        0,
        0,
        7 + n,
        8 + n,
      ]);
  });
  return buildXlsx({ sheets: [{ name: 'RAW Data', rows }] });
}

function boundaries() {
  const fields = [['COMPNT_NM', 41]];
  const rows = NAMES.map((n) => ({ COMPNT_NM: n }));
  const polys = polygonShp([
    [box(28.1, -26.2, 28.3, -26.1)],
    [box(18.1, -33.9, 18.4, -33.6)],
  ]);
  const pts = pointShp([
    [28.2, -26.15],
    [18.25, -33.75],
  ]);
  const inner = (dir, shp, table) =>
    zip([
      [`${dir}/a.shp`, shp],
      [`${dir}/a.shx`, shxFor(shp)],
      [`${dir}/a.dbf`, table],
    ]);
  return zip([
    ['outer/one.zip', inner('x', polys, dbf(fields, rows))],
    ['outer/two.zip', inner('y', pts, dbf(fields, rows))],
  ]);
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

test('the CLI writes the cache and prints counts, never station names', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sa-crime-cli-'));
  try {
    const xlsx = path.join(dir, 'in.xlsx');
    const zipFile = path.join(dir, 'in.zip');
    const out = path.join(dir, 'out');
    await writeFile(xlsx, workbook());
    await writeFile(zipFile, boundaries());
    const result = run([
      '--workbook',
      xlsx,
      '--boundaries',
      zipFile,
      '--out',
      out,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const text = result.stdout + result.stderr;
    assert.doesNotMatch(text, /Test|Süd|North/);
    assert.match(text, /periods: 2026-07\.\.2026-09, 2026-10\.\.2026-12/);
    assert.match(text, /categories: 6 \(5 aggregate\)/);
    assert.match(text, /stations: 2/);
    assert.match(text, /matched 2, workbook-only 0, shape-only 0/);
    assert.match(text, /rss at end \d+ MB/);
    assert.deepEqual(await readdir(out), ['sa-crime.json']);
    const cache = JSON.parse(
      await readFile(path.join(out, 'sa-crime.json'), 'utf8'),
    );
    assert.equal(cache.version, 1);
    assert.equal(cache.precincts.length, 2);
    assert.match(
      text,
      new RegExp(
        `file: ${(await readFile(path.join(out, 'sa-crime.json'))).length} bytes`,
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the CLI prints the error code and exits 1, without names', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sa-crime-cli-'));
  try {
    const xlsx = path.join(dir, 'in.xlsx');
    const zipFile = path.join(dir, 'in.zip');
    const out = path.join(dir, 'out');
    await writeFile(xlsx, workbook());
    await writeFile(zipFile, Buffer.from('not a zip'));
    const bad = run([
      '--workbook',
      xlsx,
      '--boundaries',
      zipFile,
      '--out',
      out,
    ]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^error NO_BOUNDARIES: /);
    // Low coverage writes nothing.
    const stranger = path.join(dir, 'stranger.xlsx');
    await writeFile(stranger, workbook(['Test Other', 'Test Another']));
    await writeFile(zipFile, boundaries());
    const low = run([
      '--workbook',
      stranger,
      '--boundaries',
      zipFile,
      '--out',
      out,
    ]);
    assert.equal(low.status, 1);
    assert.match(low.stderr, /^error LOW_COVERAGE: /);
    assert.doesNotMatch(low.stdout + low.stderr, /Test|Süd/);
    await assert.rejects(readdir(out), { code: 'ENOENT' });
    // A missing file is a code too.
    const missing = run([
      '--workbook',
      path.join(dir, 'none.xlsx'),
      '--boundaries',
      zipFile,
      '--out',
      out,
    ]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^error NO_WORKBOOK: /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
