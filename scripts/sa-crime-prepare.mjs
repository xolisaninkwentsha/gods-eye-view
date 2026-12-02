#!/usr/bin/env node
/**
 * Hand-run prepare script for the personal-only "SA crime by police
 * precinct" layer. Reads the SAPS crime workbook and the police-precinct
 * boundaries zip, joins them by station name, simplifies the polygons and
 * writes one cache file that the server reads instead.
 *
 * Usage:
 *   node scripts/sa-crime-prepare.mjs [--workbook <.xlsx|.xlsm>]
 *     [--boundaries <station_boundaries_points.zip>] [--out <cache dir>]
 *
 * Defaults: the newest .xlsx/.xlsm in the gitignored `local-data/sa/saps/`,
 * `local-data/sa/saps/station_boundaries_points.zip`, and
 * `.gev-cache/sa-crime/` (writes `sa-crime.json`).
 *
 * Prints codes, counts, periods as YYYY-MM and timings only, never a station
 * name or the count for one station. On failure it prints
 * `error <CODE>: <message>` to stderr, exits 1 and writes nothing.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBoundaries } from '../server/providers/saCrime/prepare/boundaries.js';
import {
  buildCrimeCache,
  writeCrimeCache,
} from '../server/providers/saCrime/prepare/build.js';
import { readCrimeWorkbook } from '../server/providers/saCrime/prepare/workbook.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'local-data/sa/saps');

// Fixed messages per code, so nothing from a file can reach the output.
const MESSAGES = {
  NO_WORKBOOK: 'the workbook file is missing or is not a readable xlsx',
  NO_RAW_SHEET: 'the workbook has no RAW Data sheet',
  NO_HEADINGS: 'the workbook has no usable heading row',
  NO_PERIODS:
    'the workbook period columns are missing, out of order or not a year apart',
  NO_COUNTS: 'the workbook has no numeric counts for the headline codes',
  MISSING_HEADLINE: 'the workbook lacks one of the six headline codes',
  NO_BOUNDARIES: 'the boundaries zip is missing or cannot be read',
  NO_SHAPEFILE: 'the boundaries zip has no polygon shapefile with names',
  COUNT_MISMATCH: 'a shapefile and its dbf have different record counts',
  LOW_COVERAGE: 'fewer than 95% of workbook stations match a precinct',
  BAD_ARGUMENT: 'a flag is missing its value or is not recognised',
};

function fail(code) {
  return Object.assign(new Error(MESSAGES[code]), { code });
}

function parseArgs(argv) {
  const known = new Set(['workbook', 'boundaries', 'out']);
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]?.replace(/^--/, '');
    if (!argv[i]?.startsWith('--') || !known.has(name) || !argv[i + 1])
      throw fail('BAD_ARGUMENT');
    options[name] = argv[i + 1];
  }
  return options;
}

function newestWorkbook() {
  let best = null;
  try {
    for (const name of readdirSync(DATA)) {
      if (!/\.xls[xm]$/i.test(name) || name.startsWith('~$')) continue;
      const file = path.join(DATA, name);
      const mtime = statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { file, mtime };
    }
  } catch {
    // No folder: the read below reports NO_WORKBOOK.
  }
  return best?.file ?? path.join(DATA, 'missing.xlsx');
}

function readFile(file, code) {
  try {
    return readFileSync(file);
  } catch {
    throw fail(code);
  }
}

const seconds = (start) => ((performance.now() - start) / 1000).toFixed(1);

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workbookPath = path.resolve(options.workbook ?? newestWorkbook());
  const boundariesPath = path.resolve(
    options.boundaries ?? path.join(DATA, 'station_boundaries_points.zip'),
  );
  const out = path.resolve(
    options.out ?? path.join(ROOT, '.gev-cache/sa-crime'),
  );

  let t = performance.now();
  const workbook = readCrimeWorkbook(readFile(workbookPath, 'NO_WORKBOOK'));
  const aggregates = workbook.categories.filter((c) => !/^\d+$/.test(c.code));
  const period = (p) => `${p.start}..${p.end}`;
  console.log(`periods: ${workbook.periods.map(period).join(', ')}`);
  console.log(
    `categories: ${workbook.categories.length} (${aggregates.length} aggregate)`,
  );
  console.log(`stations: ${workbook.stations.size}`);
  const s = workbook.skipped;
  console.log(
    `skipped rows: not-station ${s.notStation}, no-category ${s.noCategory}, duplicate ${s.duplicate}`,
  );
  console.log(`workbook read in ${seconds(t)}s`);

  t = performance.now();
  const boundaries = readBoundaries(readFile(boundariesPath, 'NO_BOUNDARIES'));
  const d = boundaries.dropped;
  console.log(
    `shapes: ${boundaries.precincts.length} (${d.nullShapes} null shapes skipped)`,
  );
  console.log(
    `points: ${boundaries.points.length} (${d.points} dropped, ${d.duplicates} duplicates skipped across shapes and points)`,
  );
  console.log(`boundaries read in ${seconds(t)}s`);

  t = performance.now();
  const { cache, report } = buildCrimeCache({ workbook, boundaries });
  console.log(
    `matched ${report.matched}, workbook-only ${report.workbookOnly}, shape-only ${report.shapeOnly}`,
  );
  console.log(`vertices: ${report.vertices}`);
  console.log(`joined and simplified in ${seconds(t)}s`);

  t = performance.now();
  const written = await writeCrimeCache(out, cache);
  console.log(`file: ${written.bytes} bytes, written in ${seconds(t)}s`);
  console.log(
    `rss at end ${Math.round(process.memoryUsage().rss / 1048576)} MB`,
  );
}

main().catch((error) => {
  // Known codes get this script's own message; anything else is a bare code.
  const code = typeof error.code === 'string' ? error.code : 'ERROR';
  console.error(
    `error ${code}: ${MESSAGES[code] ?? 'the prepare step failed'}`,
  );
  process.exit(1);
});
