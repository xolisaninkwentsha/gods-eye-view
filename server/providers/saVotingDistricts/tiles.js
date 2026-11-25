// Reads the prepared voting-district cache (.gev-cache/sa-voting-districts/)
// lazily: index.json, results.json once, and the 0.5 degree tiles through a
// small LRU. Nothing here touches the network. Logs carry codes only.
import fs from 'node:fs';
import path from 'node:path';
import { INDEX_VERSION } from './tileKeys.js';

export const TILE_LRU = 48;

const CODE = /^[A-Za-z0-9_]{1,40}$/;
/** A log label that never carries file contents: an fs code, else a fixed name. */
export function readErrorCode(error) {
  if (error instanceof SyntaxError) return 'BAD_JSON';
  if (typeof error?.code === 'string' && CODE.test(error.code))
    return error.code;
  return 'READ_FAILED';
}

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Least-recently-used map of fixed capacity. */
export class Lru {
  #max;
  #map = new Map();
  constructor(max) {
    this.#max = Math.max(1, max);
  }
  get size() {
    return this.#map.size;
  }
  has(key) {
    return this.#map.has(key);
  }
  get(key) {
    if (!this.#map.has(key)) return undefined;
    const value = this.#map.get(key);
    this.#map.delete(key);
    this.#map.set(key, value);
    return value;
  }
  set(key, value) {
    this.#map.delete(key);
    this.#map.set(key, value);
    while (this.#map.size > this.#max)
      this.#map.delete(this.#map.keys().next().value);
  }
  clear() {
    this.#map.clear();
  }
}

/**
 * The cache reader. `load()` returns the index (or null when there is none,
 * or it is of an unknown version) and drops every held tile and the results
 * when the index's or the geometry stamp's `generatedAt` changed. A read that
 * started before such a drop is never stored into the new generation.
 */
export function createCacheReader({
  cacheDir = path.join(process.cwd(), '.gev-cache', 'sa-voting-districts'),
  fsImpl = fs.promises,
  log = console,
  capacity = TILE_LRU,
} = {}) {
  const tiles = new Lru(capacity);
  const stations = new Lru(capacity);
  let seen = null; // the index and stamp generatedAt the held data belongs to
  let generation = 0;
  let results = null; // Promise of byVd, or null when not loaded

  const readJson = async (...parts) =>
    JSON.parse(await fsImpl.readFile(path.join(cacheDir, ...parts), 'utf8'));

  function reset() {
    generation += 1;
    tiles.clear();
    stations.clear();
    results = null;
  }

  /** The geometry stamp's `generatedAt`, or null when there is none. */
  async function readStamp() {
    try {
      const stamp = await readJson('geometry.json');
      return isObject(stamp) && typeof stamp.generatedAt === 'string'
        ? stamp.generatedAt
        : null;
    } catch (error) {
      if (error?.code !== 'ENOENT')
        log.warn(`[sa-voting-districts] stamp ${readErrorCode(error)}`);
      return null;
    }
  }

  async function load() {
    let index;
    try {
      index = await readJson('index.json');
    } catch (error) {
      if (error?.code !== 'ENOENT')
        log.warn(`[sa-voting-districts] index ${readErrorCode(error)}`);
      seen = null;
      reset();
      return null;
    }
    if (!isObject(index) || typeof index.generatedAt !== 'string') {
      log.warn('[sa-voting-districts] index BAD_SHAPE');
      seen = null;
      reset();
      return null;
    }
    if (index.version !== INDEX_VERSION) {
      log.warn('[sa-voting-districts] index BAD_VERSION');
      seen = null;
      reset();
      return null;
    }
    const key = `${index.generatedAt}|${await readStamp()}`;
    if (key !== seen) {
      reset();
      seen = key;
    }
    return index;
  }

  /** `byVd`, loaded once; an unreadable file is logged and joins nothing. */
  function loadResults() {
    if (!results) {
      const started = generation;
      const pending = readJson('results.json').then((file) => {
        if (!isObject(file) || !isObject(file.byVd)) throw new Error('shape');
        return file.byVd;
      });
      const held = pending.catch((error) => {
        log.warn(
          `[sa-voting-districts] results ${
            error?.message === 'shape' ? 'BAD_SHAPE' : readErrorCode(error)
          }`,
        );
        // Try again on the next request, unless a reset already replaced us.
        if (generation === started) results = null;
        return {};
      });
      results = held;
      return held;
    }
    return results;
  }

  async function readTile(cache, dir, field, key) {
    const hit = cache.get(key);
    if (hit) return hit;
    const started = generation;
    let list = [];
    try {
      const file = await readJson(dir, `${key}.json`);
      if (!isObject(file) || !Array.isArray(file[field]))
        throw new Error('shape');
      list = file[field];
    } catch (error) {
      // A tile that does not exist is an empty stretch of country.
      if (error?.code !== 'ENOENT')
        log.warn(
          `[sa-voting-districts] ${dir} tile skipped ${
            error?.message === 'shape' ? 'BAD_SHAPE' : readErrorCode(error)
          }`,
        );
    }
    if (generation === started) cache.set(key, list);
    return list;
  }

  return {
    load,
    loadResults,
    districtTile: (key) => readTile(tiles, 'tiles', 'districts', key),
    stationTile: (key) => readTile(stations, 'stations', 'stations', key),
    held: () => ({ tiles: tiles.size, stations: stations.size }),
    clear: () => {
      seen = null;
      reset();
    },
  };
}
