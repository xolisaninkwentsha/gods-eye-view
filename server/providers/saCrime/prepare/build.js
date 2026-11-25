/**
 * Join step of the SA crime prepare script: match workbook stations to
 * precinct polygons by name key, simplify, and write the one cache file the
 * provider serves. Offline only; the server never imports this.
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  simplifyDistrict,
  writeAtomic,
} from '../../saVotingDistricts/prepare/geometry.js';

export const TOLERANCE_DEG = 0.0005; // provisional
export const DECIMALS = 5;
export const CACHE_FILE = 'sa-crime.json';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

const round = (v) => Math.round(v * 10 ** DECIMALS) / 10 ** DECIMALS;

function bboxOf(polygons) {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const [outer] of polygons)
    for (const [lon, lat] of outer) {
      if (lon < w) w = lon;
      if (lon > e) e = lon;
      if (lat < s) s = lat;
      if (lat > n) n = lat;
    }
  return [w, s, e, n];
}

/**
 * Build the cache object and a counts-only report. `workbook` is the result
 * of `readCrimeWorkbook`, `boundaries` of `readBoundaries`. Precincts keep
 * the shapefile order. Throws LOW_COVERAGE (no write should follow) when
 * fewer than 95% of the workbook stations match a precinct.
 */
export function buildCrimeCache({
  workbook,
  boundaries,
  toleranceDeg = TOLERANCE_DEG,
  now = Date.now,
}) {
  const { stations } = workbook;
  const precinctKeys = new Set(boundaries.precincts.map((p) => p.key));
  const workbookOnly = [];
  let matched = 0;
  for (const [key, station] of stations)
    if (precinctKeys.has(key)) matched++;
    else workbookOnly.push(station.name);
  if (matched * 20 < stations.size * 19)
    throw fail(
      'LOW_COVERAGE',
      `${matched} of ${stations.size} workbook stations match a precinct; need 95%`,
    );

  const shapeOnly = [];
  const precincts = [];
  let vertices = 0;
  for (const precinct of boundaries.precincts) {
    const rings = simplifyDistrict(precinct.rings, toleranceDeg);
    if (!rings.length) continue;
    const station = stations.get(precinct.key);
    if (!station) shapeOnly.push(precinct.name);
    for (const polygon of rings)
      for (const ring of polygon) vertices += ring.length;
    precincts.push({
      id: precinct.key,
      name: station ? station.name : precinct.name,
      district: station ? station.district : null,
      province: station ? station.province : null,
      bbox: bboxOf(rings),
      rings,
      counts: station ? station.counts : null,
    });
  }

  const points = boundaries.points.map((point) => ({
    name: stations.get(point.key)?.name ?? point.name,
    lon: round(point.lon),
    lat: round(point.lat),
  }));

  const cache = {
    version: 1,
    generatedAt: new Date(now()).toISOString(),
    periods: workbook.periods,
    categories: workbook.categories,
    precincts,
    stations: points,
    unmatched: { workbookOnly, shapeOnly },
  };
  const report = {
    workbookStations: stations.size,
    shapes: precincts.length,
    matched,
    workbookOnly: workbookOnly.length,
    shapeOnly: shapeOnly.length,
    vertices,
  };
  return { cache, report };
}

/** Write `sa-crime.json` under `dir` (created if missing); returns bytes. */
export async function writeCrimeCache(dir, cache) {
  await mkdir(dir, { recursive: true });
  const text = JSON.stringify(cache);
  await writeAtomic(path.join(dir, CACHE_FILE), text);
  return { file: path.join(dir, CACHE_FILE), bytes: Buffer.byteLength(text) };
}
