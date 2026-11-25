#!/usr/bin/env node
/**
 * One-off prepare script for the personal-only "SA voting districts 2026"
 * layer. The district shapefile is ~119 MB and needs about 1 GB to parse, far
 * too heavy for the always-on dev server, so it is read here, simplified and
 * written as a small tiled cache that the server reads instead.
 *
 * Usage:
 *   node scripts/sa-voting-districts-prepare.mjs [--zip <vd zip>]
 *     [--stations <stations .dbf>] [--out <cache dir>] [--tolerance <deg>]
 *     [--step geometry|results|all]
 *
 * Defaults read the gitignored `local-data/sa/voting-districts/` and write
 * `.gev-cache/sa-voting-districts/`. The geometry step writes the tiles; the
 * results step streams the nine IEC province CSVs (about 245 MB, two at a
 * time), tallies each voting district with the ward rule, and writes
 * `results.json` and `index.json`. The results step needs the geometry
 * tiles (it reads them for the coverage check), so run `all` or geometry first.
 *
 * Prints counts, timings and the cache size only; never names or numbers of
 * individual districts. Exits 1 with a code (NO_SHAPEFILE, BAD_ZIP, BAD_SHAPEFILE, COUNT_MISMATCH,
 * BAD_VD, NO_STATIONS, NO_GEOMETRY, NO_RESULTS, DUPLICATE_VD,
 * TOO_MANY_DISTRICTS, csv_header, ...) and writes nothing wrong.
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IEC_PROVINCES,
  streamProvince,
} from '../server/providers/saElections/iec.js';
import {
  districtOutcome,
  provinceCoverage,
  tallyDistricts,
} from '../server/providers/saVotingDistricts/prepare/results.js';
import {
  readDistricts,
  readStations,
  writeGeometryCache,
} from '../server/providers/saVotingDistricts/prepare/geometry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'local-data/sa/voting-districts');
// Provisional (about 15 m); the tolerance is fixed by the controller at the gate.
const DEFAULT_TOLERANCE_DEG = 0.000135;

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

function findStationsDbf() {
  const dir = path.join(DATA, 'stations-2026');
  if (!existsSync(dir)) return null;
  const name = readdirSync(dir).find((n) => n.toLowerCase().endsWith('.dbf'));
  return name ? path.join(dir, name) : null;
}

function seconds(start) {
  return ((performance.now() - start) / 1000).toFixed(1);
}

const CONCURRENCY = 2;

/** Run `task` over `items`, at most `limit` at a time; the first failure aborts the rest. */
async function pool(items, limit, task) {
  const controller = new AbortController();
  const queue = [...items];
  const worker = async () => {
    while (queue.length && !controller.signal.aborted) {
      try {
        await task(queue.shift(), controller.signal);
      } catch (error) {
        controller.abort();
        throw error;
      }
    }
  };
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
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

function readJsonFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(readFileSync(path.join(dir, n), 'utf8')));
}

/** Shape districts (vd, muniCode) and the station count, from the geometry cache. */
function readGeometryCache(out) {
  const shapes = new Map();
  for (const { districts } of readJsonFiles(path.join(out, 'tiles')))
    for (const { vd, muniCode } of districts) shapes.set(vd, { vd, muniCode });
  if (!shapes.size)
    throw Object.assign(new Error('no geometry cache'), {
      code: 'NO_GEOMETRY',
    });
  let stations = 0;
  for (const tile of readJsonFiles(path.join(out, 'stations')))
    stations += tile.stations.length;
  return { shapes: [...shapes.values()], stations };
}

async function geometryStep(out, zipPath, stationsPath, toleranceDeg) {
  if (!stationsPath || !existsSync(stationsPath))
    throw Object.assign(new Error('no stations dbf'), { code: 'NO_STATIONS' });
  let t = performance.now();
  const districts = readDistricts(readFileSync(zipPath));
  console.log(
    `districts read: ${districts.length} in ${seconds(t)}s (${districts.skipped} null shapes skipped)`,
  );
  t = performance.now();
  const stations = readStations(readFileSync(path.resolve(stationsPath)));
  console.log(`stations kept: ${stations.length} in ${seconds(t)}s`);
  t = performance.now();
  const summary = await writeGeometryCache(out, districts, stations, {
    toleranceDeg,
  });
  console.log(
    `geometry cache: ${summary.tiles} district tiles, ${summary.stationTiles} station tiles, ${summary.bytes} bytes, tolerance ${toleranceDeg} deg, ${summary.fallbacks} unsimplified fallbacks, in ${seconds(t)}s`,
  );
}

async function resultsStep(out) {
  const { shapes, stations } = readGeometryCache(out);
  const t = performance.now();
  const byProvince = new Map();
  await pool(IEC_PROVINCES, CONCURRENCY, async (code, signal) => {
    const start = performance.now();
    const tally = await streamProvince(code, {
      signal,
      aggregate: tallyDistricts,
    });
    if (!tally.size)
      throw Object.assign(new Error('empty province'), { code: 'NO_RESULTS' });
    byProvince.set(code, tally);
    console.log(`${code}: ${tally.size} districts in ${seconds(start)}s`);
  });
  const byVd = {};
  const csvByProvince = new Map();
  for (const code of IEC_PROVINCES) {
    const tally = byProvince.get(code);
    csvByProvince.set(code, new Set(tally.keys()));
    for (const [vd, district] of tally) {
      if (Object.hasOwn(byVd, vd))
        throw Object.assign(new Error('repeated district'), {
          code: 'DUPLICATE_VD',
        });
      byVd[vd] = districtOutcome(district);
    }
  }
  const coverage = provinceCoverage(csvByProvince, shapes, IEC_PROVINCES);
  const generatedAt = new Date().toISOString();
  const index = {
    version: 1,
    generatedAt,
    counts: {
      districts: shapes.length,
      stations,
      withResult: Object.keys(byVd).length,
    },
    coverage,
    source: { boundaries: 'SA-Maps (IEC-derived)', results: 'IEC LGE 2026' },
  };
  await writeAtomic(
    path.join(out, 'results.json'),
    JSON.stringify({ version: 1, generatedAt, byVd }),
  );
  await writeAtomic(path.join(out, 'index.json'), JSON.stringify(index));
  console.log(
    `results: ${index.counts.withResult} of ${index.counts.districts} districts, ${index.counts.stations} stations, in ${seconds(t)}s`,
  );
  for (const [code, c] of Object.entries(coverage))
    console.log(
      `coverage ${code}: both ${c.both}, csv only ${c.csvOnly}, shape only ${c.shapeOnly}`,
    );
}

async function main() {
  const zipPath = path.resolve(option('zip', path.join(DATA, 'vd-2026.zip')));
  const stationsPath = option('stations') ?? findStationsDbf();
  const out = path.resolve(
    option('out', path.join(ROOT, '.gev-cache/sa-voting-districts')),
  );
  const toleranceDeg = Number(option('tolerance', DEFAULT_TOLERANCE_DEG));
  if (!Number.isFinite(toleranceDeg) || toleranceDeg < 0)
    throw Object.assign(new Error('bad tolerance'), { code: 'BAD_TOLERANCE' });
  const step = option('step', 'all');
  if (!['geometry', 'results', 'all'].includes(step))
    throw Object.assign(new Error('bad step'), { code: 'BAD_STEP' });
  if (step !== 'results')
    await geometryStep(out, zipPath, stationsPath, toleranceDeg);
  if (step !== 'geometry') await resultsStep(out);
  console.log(
    `rss peak ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`,
  );
}

main().catch((error) => {
  // Codes and fixed error names only, never a message that could carry data.
  const name = /^[a-z_]+$/.test(error.message) ? error.message : 'ERROR';
  console.error(`failed: ${error.code ?? name}`);
  process.exit(1);
});
