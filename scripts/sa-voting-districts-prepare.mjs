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
 *
 * Defaults read the gitignored `local-data/sa/voting-districts/` and write
 * `.gev-cache/sa-voting-districts/`. Task 2 adds the election results step.
 *
 * Prints counts, timings and the cache size only; never names or numbers of
 * individual districts. Exits 1 with a code (NO_SHAPEFILE, COUNT_MISMATCH,
 * BAD_VD, NO_STATIONS) and writes nothing wrong.
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

async function main() {
  const zipPath = path.resolve(option('zip', path.join(DATA, 'vd-2026.zip')));
  const stationsPath = option('stations') ?? findStationsDbf();
  const out = path.resolve(
    option('out', path.join(ROOT, '.gev-cache/sa-voting-districts')),
  );
  const toleranceDeg = Number(option('tolerance', DEFAULT_TOLERANCE_DEG));
  if (!Number.isFinite(toleranceDeg) || toleranceDeg < 0)
    throw Object.assign(new Error('bad tolerance'), { code: 'BAD_TOLERANCE' });
  if (!stationsPath || !existsSync(stationsPath))
    throw Object.assign(new Error('no stations dbf'), { code: 'NO_STATIONS' });

  let t = performance.now();
  const districts = readDistricts(readFileSync(zipPath));
  console.log(`districts read: ${districts.length} in ${seconds(t)}s`);
  t = performance.now();
  const stations = readStations(readFileSync(path.resolve(stationsPath)));
  console.log(`stations kept: ${stations.length} in ${seconds(t)}s`);
  t = performance.now();
  const summary = await writeGeometryCache(out, districts, stations, {
    toleranceDeg,
  });
  console.log(
    `geometry cache: ${summary.tiles} district tiles, ${summary.stationTiles} station tiles, ${summary.bytes} bytes, tolerance ${toleranceDeg} deg, in ${seconds(t)}s`,
  );
  console.log(
    `rss peak ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`,
  );
}

main().catch((error) => {
  console.error(`failed: ${error.code ?? 'ERROR'}`);
  process.exit(1);
});
