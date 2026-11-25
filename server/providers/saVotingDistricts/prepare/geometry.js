/**
 * Pure geometry step of the SA voting-districts prepare script: read the
 * 2026 district shapefile (zip) and voting-station DBF, simplify, tile and
 * write the local geometry cache. Offline only; the server never imports this.
 *
 * The zip, shapefile and DBF readers are the ones in
 * `scripts/build-admin-packs.mjs` (importing that module has no side effects;
 * it only builds when run as the entry point). The boundary check allows the
 * import, so they are reused rather than copied.
 */

import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  readDbf,
  readShp,
  shpPolygons,
  simplifyPolygons,
  unzip,
} from '../../../../scripts/build-admin-packs.mjs';

export const TILE_DEG = 0.5;
const DECIMALS = 5;
const MAX_ZIP_BYTES = 200 * 1024 * 1024;
const VD_PATTERN = /^\d{8}$/;
// South Africa, with a margin for the islands and border stations.
const SA_BOX = { west: 16, east: 33.5, south: -35.5, north: -22 };
// Keep every part and hole; triangles are valid at this scale.
const SIMPLIFY_PARAMS = Object.freeze({
  minRingVertices: 3,
  minHoleKm2: 0,
  minPartKm2: 0,
  minPartShare: 0,
});

function fail(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

/**
 * The upstream readers loop forever (growing memory) on a truncated or
 * garbage file, so check the structure first; these throw, and `guarded`
 * turns that into BAD_SHAPEFILE.
 */
function checkShp(buffer) {
  if (buffer.length < 100) throw new Error('shp header');
  let offset = 100;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) throw new Error('shp record header');
    const length = buffer.readInt32BE(offset + 4) * 2;
    if (length < 4 || offset + 8 + length > buffer.length)
      throw new Error('shp record length');
    offset += 8 + length;
  }
}

function checkDbf(buffer) {
  if (buffer.length < 33) throw new Error('dbf header');
  const headerLength = buffer.readUInt16LE(8);
  const recordLength = buffer.readUInt16LE(10);
  const count = buffer.readUInt32LE(4);
  if (
    headerLength < 33 ||
    headerLength > buffer.length ||
    buffer[headerLength - 1] !== 0x0d ||
    buffer.length < headerLength + count * recordLength
  )
    throw new Error('dbf layout');
}

/** Run an upstream reader, re-throwing anything it throws as a coded error. */
function readShpChecked(buffer) {
  checkShp(buffer);
  return readShp(buffer);
}

function readDbfChecked(buffer) {
  checkDbf(buffer);
  return readDbf(buffer);
}

function guarded(code, message, fn) {
  try {
    return fn();
  } catch (error) {
    // The original stays as `cause` only; callers print the code, never it.
    throw fail(code, message, error);
  }
}

function isShapefilePart(name, ext) {
  if (name.startsWith('__MACOSX/')) return false;
  const base = name.split('/').pop();
  return !base.startsWith('._') && base.toLowerCase().endsWith(ext);
}

/**
 * Districts from the zip: `[{vd, wardId, muniCode, muniName, province,
 * sType, rings}]`. `rings` is a list of polygons, each `[outer, ...holes]`
 * of closed `[lon, lat]` rings. Throws with `.code` NO_SHAPEFILE (no .shp
 * or .dbf outside __MACOSX), COUNT_MISMATCH (shp and dbf disagree) or
 * BAD_VD (a district or ward number that is not 8 digits, or a repeat),
 * BAD_ZIP (over 200 MiB, or the zip cannot be read) or BAD_SHAPEFILE (the
 * shp or dbf cannot be read). Districts with a null shape are skipped and
 * counted in the returned array's `skipped` property.
 */
export function readDistricts(zipBuffer) {
  if (zipBuffer.length > MAX_ZIP_BYTES)
    throw fail('BAD_ZIP', 'zip is larger than 200 MiB');
  const files = guarded('BAD_ZIP', 'zip cannot be read', () =>
    unzip(zipBuffer),
  );
  const names = [...files.keys()];
  const shpName = names.find((name) => isShapefilePart(name, '.shp'));
  const dbfName = names.find((name) => isShapefilePart(name, '.dbf'));
  if (!shpName || !dbfName)
    throw fail('NO_SHAPEFILE', 'zip holds no shapefile and dbf');
  const shapes = guarded('BAD_SHAPEFILE', 'shp cannot be read', () =>
    readShpChecked(files.get(shpName)),
  );
  const records = guarded('BAD_SHAPEFILE', 'dbf cannot be read', () =>
    readDbfChecked(files.get(dbfName)),
  );
  if (shapes.length !== records.length)
    throw fail(
      'COUNT_MISMATCH',
      `shp has ${shapes.length} shapes, dbf ${records.length} records`,
    );
  const seen = new Set();
  const districts = [];
  let skipped = 0;
  records.forEach((record, index) => {
    const vd = record.VDNumber;
    const wardId = record.WardId;
    if (!VD_PATTERN.test(vd) || !VD_PATTERN.test(wardId) || seen.has(vd))
      throw fail('BAD_VD', `record ${index} has a bad or repeated number`);
    seen.add(vd);
    const rings = guarded('BAD_SHAPEFILE', 'shape cannot be read', () =>
      shpPolygons(shapes[index]),
    );
    if (!rings.length) {
      skipped++; // a null shape draws nothing
      return;
    }
    districts.push({
      vd,
      wardId,
      muniCode: record.MunicCode,
      muniName: record.Municipali,
      province: record.Province,
      sType: record.sType,
      rings,
    });
  });
  districts.skipped = skipped;
  return districts;
}

function coordinate(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed === '' ? NaN : Number(trimmed);
}

/**
 * Stations from the DBF: `[{vd, name, venueType, address, lat, lon}]`.
 * Drops points at 0,0, outside South Africa, or without finite coordinates.
 * `OWNERSHIP` is never read. venueType is the venue description
 * (VENUE_DESC), falling back to VS_TYPE when that is empty.
 */
export function readStations(dbfBuffer) {
  const stations = [];
  const records = guarded('BAD_SHAPEFILE', 'dbf cannot be read', () =>
    readDbfChecked(dbfBuffer),
  );
  for (const record of records) {
    const lat = coordinate(record.LATITUDE);
    const lon = coordinate(record.LONGITUDE);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat === 0 && lon === 0) continue;
    if (
      lon < SA_BOX.west ||
      lon > SA_BOX.east ||
      lat < SA_BOX.south ||
      lat > SA_BOX.north
    )
      continue;
    stations.push({
      vd: record.VOTING_DIS,
      name: record.VOTING_STA,
      venueType: record.VENUE_DESC || record.VS_TYPE || '',
      address: record.ADDRESS || '',
      lat,
      lon,
    });
  }
  return stations;
}

/**
 * Simplify a district's polygons to `toleranceDeg` with 5-decimal
 * coordinates. Output rings are open (no repeated closing point). Every
 * polygon keeps its outer ring, as a triangle at least: one that would
 * collapse is kept from the unsimplified ring.
 */
export function simplifyDistrict(rings, toleranceDeg) {
  const out = [];
  for (const polygon of rings) {
    let kept = simplifyPolygons(
      [polygon],
      SIMPLIFY_PARAMS,
      toleranceDeg,
      DECIMALS,
    );
    if (!kept.length)
      kept = simplifyPolygons([polygon], SIMPLIFY_PARAMS, 0, DECIMALS);
    out.push(...kept);
  }
  return out;
}

/** Tile key for a point: the south-west corner of its 0.5 degree tile. */
export function tileKey(lon, lat) {
  const south = Math.floor(lat / TILE_DEG) * TILE_DEG;
  const west = Math.floor(lon / TILE_DEG) * TILE_DEG;
  return `${south}_${west}`.replace(/(^|_)-0(?=$|_)/g, '$10');
}

/** Every tile key a `[west, south, east, north]` box touches. */
export function tilesFor(bbox) {
  const [west, south, east, north] = bbox;
  const keys = [];
  const lat1 = Math.floor(north / TILE_DEG);
  const lon1 = Math.floor(east / TILE_DEG);
  for (let la = Math.floor(south / TILE_DEG); la <= lat1; la++)
    for (let lo = Math.floor(west / TILE_DEG); lo <= lon1; lo++)
      keys.push(tileKey(lo * TILE_DEG, la * TILE_DEG));
  return keys;
}

function roundedRings(polygons) {
  const factor = 10 ** DECIMALS;
  return polygons.map((polygon) =>
    polygon.map((ring) =>
      ring
        .slice(0, -1)
        .map(([lon, lat]) => [
          Math.round(lon * factor) / factor,
          Math.round(lat * factor) / factor,
        ]),
    ),
  );
}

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

export async function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, text);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function writeGroup(dir, name, items, wrap) {
  const sub = path.join(dir, name);
  await mkdir(sub, { recursive: true });
  const wanted = new Set();
  let bytes = 0;
  for (const [key, list] of items) {
    const file = `${key}.json`;
    const text = JSON.stringify(wrap(list));
    wanted.add(file);
    bytes += Buffer.byteLength(text);
    await writeAtomic(path.join(sub, file), text);
  }
  // Tiles from an earlier run that this run no longer produces, and temp
  // files a crashed run left behind.
  for (const existing of await readdir(sub))
    if (
      existing.endsWith('.tmp') ||
      (existing.endsWith('.json') && !wanted.has(existing))
    )
      await rm(path.join(sub, existing));
  return { count: items.size, bytes };
}

/**
 * Write `tiles/<key>.json` ({districts}) and `stations/<key>.json`
 * ({stations}) under `dir`. A district goes into every tile its box touches;
 * readers dedupe by vd. All geometry is prepared before any file is written,
 * and each file is written to a temp name then renamed. Returns counts and
 * the bytes written; `fallbacks` counts districts kept from their rounded
 * source rings because simplification left nothing.
 */
export async function writeGeometryCache(
  dir,
  districts,
  stations,
  { toleranceDeg },
) {
  const tiles = new Map();
  let fallbacks = 0;
  for (const district of districts) {
    let rings = simplifyDistrict(district.rings, toleranceDeg);
    if (!rings.length) {
      // Simplification and rounding emptied it: keep the rounded source
      // rings rather than let the district vanish.
      rings = roundedRings(district.rings);
      fallbacks++;
    }
    const bbox = bboxOf(rings).map((v) => Math.round(v * 1e5) / 1e5);
    const entry = {
      vd: district.vd,
      wardId: district.wardId,
      muniCode: district.muniCode,
      muniName: district.muniName,
      sType: district.sType,
      bbox,
      rings,
    };
    for (const key of tilesFor(bbox)) {
      if (!tiles.has(key)) tiles.set(key, []);
      tiles.get(key).push(entry);
    }
  }
  const stationTiles = new Map();
  for (const station of stations) {
    const key = tileKey(station.lon, station.lat);
    if (!stationTiles.has(key)) stationTiles.set(key, []);
    stationTiles.get(key).push(station);
  }
  const t = await writeGroup(dir, 'tiles', tiles, (list) => ({
    districts: list,
  }));
  const s = await writeGroup(dir, 'stations', stationTiles, (list) => ({
    stations: list,
  }));
  return {
    districts: districts.length,
    stations: stations.length,
    tiles: t.count,
    stationTiles: s.count,
    fallbacks,
    bytes: t.bytes + s.bytes,
  };
}
