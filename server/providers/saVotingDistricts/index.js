// /api/sa-voting-districts?bbox=west,south,east,north: South African voting
// districts (outline rings, ward and municipality, joined result) and voting
// stations inside the box, read from the prepared cache in
// .gev-cache/sa-voting-districts/. The provider makes no network call.
import path from 'node:path';
import fs from 'node:fs';
import { makeRateLimiter, clientKey } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { tilesFor } from './tileKeys.js';
import { createCacheReader } from './tiles.js';

export const MAX_SPAN_DEG = 2;
export const MAX_DISTRICTS = 3000;
export const MAX_STATIONS = 3000;

/** `west,south,east,north` as four finite numbers in range, else null. */
export function parseBbox(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(',');
  if (parts.length !== 4 || parts.some((part) => part.trim() === ''))
    return null;
  const [west, south, east, north] = parts.map(Number);
  if (![west, south, east, north].every(Number.isFinite)) return null;
  if (west < -180 || east > 180 || south < -90 || north > 90) return null;
  if (!(west < east) || !(south < north)) return null;
  return [west, south, east, north];
}

const finiteBox = (box) =>
  Array.isArray(box) && box.length === 4 && box.every(Number.isFinite);

/**
 * Vite plugin for /api/sa-voting-districts. `caps` and `tileCapacity` exist
 * for tests.
 */
export function saVotingDistrictsProxy({
  cacheDir = path.join(process.cwd(), '.gev-cache', 'sa-voting-districts'),
  now = () => Date.now(),
  fsImpl = fs.promises,
  log = console,
  caps = {},
  tileCapacity,
} = {}) {
  const maxDistricts = caps.districts ?? MAX_DISTRICTS;
  const maxStations = caps.stations ?? MAX_STATIONS;
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 120,
    globalMax: 1200,
    now,
  });
  const reader = createCacheReader({
    cacheDir,
    fsImpl,
    log,
    ...(tileCapacity ? { capacity: tileCapacity } : {}),
  });

  async function query([west, south, east, north], generatedAt) {
    const keys = tilesFor([west, south, east, north]);
    const [byVd, districtTiles, stationTiles] = await Promise.all([
      reader.loadResults(),
      Promise.all(keys.map((key) => reader.districtTile(key))),
      Promise.all(keys.map((key) => reader.stationTile(key))),
    ]);
    const districts = [];
    const seenDistricts = new Set();
    let truncated = false;
    for (const list of districtTiles)
      for (const d of list) {
        if (!d || d.vd == null || !finiteBox(d.bbox) || !Array.isArray(d.rings))
          continue;
        const [w, s, e, n] = d.bbox;
        if (w > east || e < west || s > north || n < south) continue;
        const id = String(d.vd);
        if (seenDistricts.has(id)) continue;
        seenDistricts.add(id);
        if (districts.length >= maxDistricts) {
          truncated = true;
          continue;
        }
        districts.push({
          vd: d.vd,
          wardId: d.wardId,
          muniCode: d.muniCode,
          muniName: d.muniName,
          sType: d.sType,
          rings: d.rings,
          result: Object.hasOwn(byVd, id) ? byVd[id] : null,
        });
      }
    const stations = [];
    const seenStations = new Set();
    for (const list of stationTiles)
      for (const st of list) {
        if (!st || !Number.isFinite(st.lat) || !Number.isFinite(st.lon))
          continue;
        if (st.lon < west || st.lon > east || st.lat < south || st.lat > north)
          continue;
        const id = `${st.vd}|${st.lat}|${st.lon}|${st.name}`;
        if (seenStations.has(id)) continue;
        seenStations.add(id);
        if (stations.length >= maxStations) {
          truncated = true;
          continue;
        }
        stations.push({
          vd: st.vd,
          name: st.name,
          venueType: st.venueType,
          address: st.address,
          lat: st.lat,
          lon: st.lon,
        });
      }
    return { state: 'ok', generatedAt, districts, stations, truncated };
  }

  async function handler(req, res) {
    const json = (status, value) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(status === 405 ? { Allow: 'GET' } : {}),
        ...(status === 429 ? { 'Retry-After': '60' } : {}),
      });
      res.end(JSON.stringify(value));
    };
    if (admitSameSiteKeyless(req, res)) return;
    if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' });
    const [route, queryString = ''] = (req.url || '/').split('?');
    if (route !== '/' && route !== '')
      return json(404, { error: 'unknown_route' });
    if (!allow(clientKey(req))) return json(429, { error: 'rate_limited' });
    const box = parseBbox(new URLSearchParams(queryString).get('bbox'));
    if (!box) return json(400, { error: 'bad_bbox' });
    try {
      const index = await reader.load();
      const empty = (state) => ({
        state,
        generatedAt: index?.generatedAt ?? null,
        districts: [],
        stations: [],
        truncated: false,
      });
      if (!index) return json(200, empty('no-data'));
      const [west, south, east, north] = box;
      if (east - west > MAX_SPAN_DEG || north - south > MAX_SPAN_DEG)
        return json(200, empty('too-large'));
      json(200, await query(box, index.generatedAt));
    } catch (error) {
      log.warn(`[sa-voting-districts] request ${error?.code ?? 'FAILED'}`);
      json(500, { error: 'sa_voting_districts_unavailable' });
    }
  }

  const stop = () => reader.clear();

  function install(server) {
    server.middlewares.use('/api/sa-voting-districts', handler);
    // Vite restarts the server in-process; drop what the old one held.
    server.httpServer?.once('close', stop);
  }

  return {
    name: 'sa-voting-districts',
    configureServer: install,
    configurePreviewServer: install,
    closeBundle: stop,
  };
}
