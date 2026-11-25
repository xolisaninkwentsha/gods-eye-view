/**
 * SAPS police-precinct boundary reader for the SA crime prepare step.
 * Offline only; the server never imports this.
 *
 * The download is a zip holding zips, each holding a shapefile and its dbf.
 * The two sets (precinct polygons and station points) are told apart by the
 * shape type in the .shp header, never by file name. Error messages carry
 * codes and counts only, never a station name.
 */
import {
  readDbf,
  readShp,
  shpPolygons,
  unzip,
} from '../../../../scripts/build-admin-packs.mjs';
import { stationKey } from './workbook.js';

const NAME_FIELD = 'COMPNT_NM';
const MAX_ZIP_DEPTH = 2;
const SHAPE_POLYGON = 5;
const SHAPE_POINT = 1;
// South Africa, with a margin for the islands and border stations.
const SA_BOX = { west: 16, east: 33.5, south: -35.5, north: -22 };

function fail(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function isPart(name) {
  if (name.startsWith('__MACOSX/')) return false;
  return !name.split('/').pop().startsWith('._');
}

/**
 * Every file of the zip, and of the zips inside it up to MAX_ZIP_DEPTH deep,
 * keyed by `<zip path>!/<entry>` so pairs are never mixed across zips.
 */
function collect(buffer, prefix, depth, out) {
  const files = unzip(buffer);
  for (const [name, data] of files) {
    if (!isPart(name)) continue;
    const lower = name.toLowerCase();
    if (lower.endsWith('.zip')) {
      if (depth < MAX_ZIP_DEPTH)
        collect(data, `${prefix}${name}!/`, depth + 1, out);
    } else out.set(`${prefix}${name}`, data);
  }
}

/**
 * The upstream readers loop forever on a truncated or garbage file, so check
 * the structure first.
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

/** Point records (type 1) as [x, y] or null for a null shape. */
function readPointShp(buffer) {
  const points = [];
  let offset = 100;
  while (offset < buffer.length) {
    const length = buffer.readInt32BE(offset + 4) * 2;
    const content = offset + 8;
    const type = buffer.readInt32LE(content);
    if (type === SHAPE_POINT) {
      if (length < 20) throw new Error('point record length');
      points.push([
        buffer.readDoubleLE(content + 4),
        buffer.readDoubleLE(content + 12),
      ]);
    } else if (type === 0) points.push(null);
    else throw new Error(`point shape type ${type}`);
    offset = content + length;
  }
  return points;
}

function guarded(code, message, fn) {
  try {
    return fn();
  } catch (error) {
    throw fail(code, message, error);
  }
}

const inSouthAfrica = (lon, lat) =>
  Number.isFinite(lon) &&
  Number.isFinite(lat) &&
  lon >= SA_BOX.west &&
  lon <= SA_BOX.east &&
  lat >= SA_BOX.south &&
  lat <= SA_BOX.north;

/** Pair each .shp with its .dbf and read the shape type from the header. */
function findSets(files) {
  const sets = [];
  for (const [name, shp] of files) {
    if (!name.toLowerCase().endsWith('.shp')) continue;
    const dbf =
      files.get(`${name.slice(0, -4)}.dbf`) ??
      files.get(`${name.slice(0, -4)}.DBF`);
    if (!dbf) continue;
    const type = guarded('NO_BOUNDARIES', 'shapefile cannot be read', () => {
      if (shp.length < 100) throw new Error('shp header');
      return shp.readInt32LE(32);
    });
    sets.push({ shp, dbf, type });
  }
  return sets;
}

function names(records) {
  if (records.length && !(NAME_FIELD in records[0]))
    throw fail('NO_SHAPEFILE', `dbf has no ${NAME_FIELD} field`);
  return records.map((record) => String(record[NAME_FIELD] ?? ''));
}

function readSet(set, read) {
  const shapes = guarded('NO_BOUNDARIES', 'shapefile cannot be read', () => {
    checkShp(set.shp);
    return read(set.shp);
  });
  const records = guarded('NO_BOUNDARIES', 'dbf cannot be read', () => {
    checkDbf(set.dbf);
    return readDbf(set.dbf);
  });
  if (shapes.length !== records.length)
    throw fail(
      'COUNT_MISMATCH',
      `shp has ${shapes.length} shapes, dbf ${records.length} records`,
    );
  return { shapes, names: names(records) };
}

/**
 * Precincts and station points from the boundaries download.
 *
 * Returns `{precincts: [{key, name, rings}], points: [{key, name, lon,
 * lat}], dropped: {points, duplicates, nullShapes}}`. `rings` is a list of
 * polygons, each `[outer, ...holes]` of closed `[lon, lat]` rings. Points
 * outside South Africa or without finite coordinates count in
 * `dropped.points`; a repeated key (in either set) keeps the first and counts
 * in `dropped.duplicates`; polygons with a null shape count in
 * `dropped.nullShapes`. Throws with `.code` NO_BOUNDARIES (a zip, shapefile
 * or dbf that cannot be read), NO_SHAPEFILE (no polygon set, or no COMPNT_NM
 * field) or COUNT_MISMATCH (shp and dbf record counts differ).
 */
export function readBoundaries(zipBuffer) {
  const files = new Map();
  guarded('NO_BOUNDARIES', 'zip cannot be read', () =>
    collect(zipBuffer, '', 0, files),
  );
  const sets = findSets(files);
  const polygonSet = sets.find((set) => set.type === SHAPE_POLYGON);
  if (!polygonSet)
    throw fail('NO_SHAPEFILE', 'no polygon shapefile with a dbf in the zip');
  const pointSet = sets.find((set) => set.type === SHAPE_POINT);

  const dropped = { points: 0, duplicates: 0, nullShapes: 0 };
  const precincts = [];
  const seen = new Set();
  const polygons = readSet(polygonSet, readShp);
  polygons.shapes.forEach((rings, i) => {
    const polys = guarded('NO_BOUNDARIES', 'shape cannot be read', () =>
      shpPolygons(rings),
    );
    if (!polys.length) {
      dropped.nullShapes++;
      return;
    }
    const key = stationKey(polygons.names[i]);
    if (seen.has(key)) {
      // `duplicates` counts repeats across both sets (precincts and points).
      dropped.duplicates++;
      return;
    }
    seen.add(key);
    precincts.push({ key, name: polygons.names[i], rings: polys });
  });

  const points = [];
  if (pointSet) {
    const read = readSet(pointSet, readPointShp);
    const seenPoints = new Set();
    read.shapes.forEach((point, i) => {
      if (!point || !inSouthAfrica(point[0], point[1])) {
        dropped.points++;
        return;
      }
      const key = stationKey(read.names[i]);
      if (seenPoints.has(key)) {
        dropped.duplicates++;
        return;
      }
      seenPoints.add(key);
      points.push({ key, name: read.names[i], lon: point[0], lat: point[1] });
    });
  }
  return { precincts, points, dropped };
}
