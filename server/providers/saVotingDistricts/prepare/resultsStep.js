/**
 * The results step of the SA voting-districts prepare script, apart from the
 * CLI so it can be tested with a fake download. Offline only.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { IEC_PROVINCES, streamProvince } from '../../saElections/iec.js';
import { INDEX_VERSION } from '../tileKeys.js';
import {
  countUnmappedShapes,
  districtOutcome,
  provinceCoverage,
  provinceOfMunicCode,
  tallyDistricts,
} from './results.js';

export const CONCURRENCY = 2;
// A province must join at least 19 of every 20 of its shape districts.
const FLOOR = { joined: 19, of: 20 };

const seconds = (start) => ((performance.now() - start) / 1000).toFixed(1);
const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * Run `task` over `items`, at most `limit` at a time. The first failure in
 * time is the one thrown; it aborts the other workers, whose own abort
 * rejections are ignored.
 */
export async function pool(items, limit, task) {
  const controller = new AbortController();
  const queue = [...items];
  let first = null;
  const worker = async () => {
    while (queue.length && !controller.signal.aborted) {
      try {
        await task(queue.shift(), controller.signal);
      } catch (error) {
        first ??= { error };
        controller.abort();
        return;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  if (first) throw first.error;
}

async function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, text);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Parse the cache's JSON files one at a time, handing each to `visit`. */
function eachJsonFile(dir, visit) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir))
    if (name.endsWith('.json'))
      visit(JSON.parse(readFileSync(path.join(dir, name), 'utf8')));
}

/** Shape districts (vd, muniCode) and the station count, from the geometry cache. */
export function readGeometryCache(out) {
  const shapes = new Map();
  eachJsonFile(path.join(out, 'tiles'), ({ districts }) => {
    for (const { vd, muniCode } of districts) shapes.set(vd, { vd, muniCode });
  });
  if (!shapes.size) throw fail('NO_GEOMETRY', 'no geometry cache');
  let stations = 0;
  eachJsonFile(path.join(out, 'stations'), (tile) => {
    stations += tile.stations.length;
  });
  return { shapes: [...shapes.values()], stations };
}

/**
 * Stream the province CSVs, tally every district, join with the shape
 * districts and write `results.json` and `index.json` into `out`. Nothing is
 * written unless every province succeeds, joins at least one district
 * (`NO_JOIN`) and joins 95% of its shape districts (`LOW_COVERAGE`). `stream` and `log` are injectable for tests.
 */
export async function runResults({
  out,
  stream = streamProvince,
  log = console.log,
}) {
  const { shapes, stations } = readGeometryCache(out);
  const t = performance.now();
  const byProvince = new Map();
  await pool(IEC_PROVINCES, CONCURRENCY, async (code, signal) => {
    const start = performance.now();
    const tally = await stream(code, { signal, aggregate: tallyDistricts });
    if (!tally.size) throw fail('NO_RESULTS', 'empty province');
    byProvince.set(code, tally);
    log(`${code}: ${tally.size} districts in ${seconds(start)}s`);
  });

  const shapeProvince = new Map(
    shapes.map(({ vd, muniCode }) => [vd, provinceOfMunicCode(muniCode)]),
  );
  const csvByProvince = new Map();
  const outcomes = new Map();
  let skippedRows = 0;
  let wardConflicts = 0;
  for (const code of IEC_PROVINCES) {
    const tally = byProvince.get(code);
    skippedRows += tally.skipped;
    wardConflicts += tally.conflicts.size;
    const vds = new Set();
    for (const [vd, district] of tally) {
      if (tally.conflicts.has(vd)) continue;
      if (outcomes.has(vd)) throw fail('DUPLICATE_VD', 'repeated district');
      vds.add(vd);
      // Only a district with a shape in this province gets a result.
      if (shapeProvince.get(vd) === code)
        outcomes.set(vd, districtOutcome(district));
    }
    csvByProvince.set(code, vds);
  }
  const coverage = provinceCoverage(csvByProvince, shapes, IEC_PROVINCES);
  let joined = 0;
  let csvOnly = 0;
  for (const code of IEC_PROVINCES) {
    const { both, shapeOnly } = coverage[code];
    if (both === 0) throw fail('NO_JOIN', 'no district joins');
    // Integer form of both / (both + shapeOnly) < 0.95.
    if (both * FLOOR.of < (both + shapeOnly) * FLOOR.joined)
      throw fail('LOW_COVERAGE', `${code}: ${both} of ${both + shapeOnly}`);
    joined += coverage[code].both;
    csvOnly += coverage[code].csvOnly;
  }
  const byVd = Object.create(null);
  for (const [vd, outcome] of outcomes) byVd[vd] = outcome;

  const generatedAt = new Date().toISOString();
  const index = {
    version: INDEX_VERSION,
    generatedAt,
    counts: {
      districts: shapes.length,
      stations,
      joined,
      withResult: joined,
      csvOnly,
    },
    coverage,
    source: { boundaries: 'SA-Maps (IEC-derived)', results: 'IEC LGE 2026' },
  };
  await writeAtomic(
    path.join(out, 'results.json'),
    JSON.stringify({ version: 1, generatedAt, byVd }),
  );
  await writeAtomic(path.join(out, 'index.json'), JSON.stringify(index));
  log(
    `results: ${joined} of ${shapes.length} districts joined, ${csvOnly} csv only, ${stations} stations, in ${seconds(t)}s`,
  );
  log(
    `skipped ${skippedRows} csv rows with a bad district number, ${wardConflicts} districts under two wards, ${countUnmappedShapes(shapes)} shapes with an unmapped municipality prefix`,
  );
  for (const [code, c] of Object.entries(coverage))
    log(
      `coverage ${code}: both ${c.both}, csv only ${c.csvOnly}, shape only ${c.shapeOnly}`,
    );
  return index;
}
