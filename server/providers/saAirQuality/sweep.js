// The OpenAQ sweep for /api/sa-air-quality: the South African locations (kept a
// day), then each location's latest readings (swept hourly while the stations
// are asked for), under a token bucket that counts every request. State lives
// in memory and in .gev-cache/sa-air-quality/{locations,sweep}.json; neither
// file holds the key.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  readJsonFile,
  removeOrphanTemps,
  writeJsonAtomic,
} from '../saElections/cache.js';
import {
  LATEST_MAX_BYTES,
  LOCATIONS_MAX_BYTES,
  LOCATION_MAX_AGE_MS,
  OpenAqError,
  PARAMETERS,
  normaliseLatest,
  normaliseLocations,
  openaqGet,
} from './openaq.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LOCATIONS_PAGE = 1000;
const MAX_LOCATION_PAGES = 10;
const CONSECUTIVE_FAILURES = 5;
const PERSIST_EVERY = 10;
const KEY_FORMAT = /^[\x21-\x7e]{1,256}$/;
const CODE = /^[A-Z0-9_]{1,40}$/;

/** A log label that never carries upstream text: a code, else a fixed name. */
export function errorLabel(error) {
  const code = error?.code;
  return typeof code === 'string' && CODE.test(code) ? code : 'FETCH_FAILED';
}

const isObject = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const fingerprint = (key) => createHash('sha256').update(key).digest('hex');

const validReading = (r) =>
  isObject(r) &&
  Number.isFinite(r.value) &&
  typeof r.units === 'string' &&
  Number.isFinite(Date.parse(r.at));
function cleanReadings(raw) {
  const out = {};
  if (!isObject(raw)) return out;
  for (const name of PARAMETERS) {
    const r = raw[name];
    if (validReading(r))
      out[name] = { value: r.value, units: r.units.slice(0, 40), at: r.at };
  }
  return out;
}

const locationToJson = (l) => ({ ...l, sensors: [...l.sensors] });
function locationFromJson(raw) {
  if (
    !isObject(raw) ||
    !Number.isSafeInteger(raw.id) ||
    !Number.isFinite(raw.lat) ||
    !Number.isFinite(raw.lon) ||
    !Number.isFinite(raw.lastAt) ||
    !Array.isArray(raw.sensors)
  )
    return null;
  const sensors = new Map();
  for (const entry of raw.sensors) {
    const [id, meta] = Array.isArray(entry) ? entry : [];
    if (
      Number.isSafeInteger(id) &&
      PARAMETERS.includes(meta?.parameter) &&
      typeof meta?.units === 'string'
    )
      sensors.set(id, { parameter: meta.parameter, units: meta.units });
  }
  if (sensors.size === 0) return null;
  return {
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 120) : '',
    lat: raw.lat,
    lon: raw.lon,
    provider:
      typeof raw.provider === 'string' ? raw.provider.slice(0, 120) : '',
    isMonitor: raw.isMonitor === true,
    licences: (Array.isArray(raw.licences) ? raw.licences : [])
      .filter((l) => isObject(l) && typeof l.name === 'string')
      .slice(0, 3)
      .map((l) => ({
        name: l.name.slice(0, 120),
        attribution:
          typeof l.attribution === 'string' ? l.attribution.slice(0, 120) : '',
        url:
          typeof l.url === 'string' && /^https:\/\/\S+$/i.test(l.url)
            ? l.url.slice(0, 200)
            : '',
      })),
    lastAt: raw.lastAt,
    sensors,
  };
}

/**
 * The sweeper. `key` is the key or a function returning it, read every cycle
 * and trimmed; only a hash of it is held, in memory, to notice a change.
 * `sleep(ms)` waits out a per-minute pause (a test advances its clock there).
 * The schedule parks when no request for the stations (`requested()`) has
 * come in `idleAfterMs`; the next one resumes it.
 */
export function createSweeper({
  key = () => process.env.OPENAQ_API_KEY,
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  cacheDir = path.join(process.cwd(), '.gev-cache', 'sa-air-quality'),
  fsImpl = fs.promises,
  log = console,
  sleep,
  perMinute = 40,
  perHour = 1500,
  sweepEveryMs = HOUR,
  locationsEveryMs = DAY,
  failureBackoffMs = 5 * MINUTE,
  timeoutMs = 30_000,
  idleAfterMs = 6 * HOUR,
} = {}) {
  const abort = new AbortController();
  const timers = new Set();
  let stopped = false;
  let started = false;
  let stopping = null;
  let requestedAt = -Infinity; // the last request for the stations
  let parked = false; // no request lately: nothing is scheduled

  let locations = null; // {fetchedAt, list}
  let readingsById = {};
  let sweptAt = null;
  let cursor = null; // id of the last location swept in an unfinished pass
  let requestLog = []; // timestamps of the last hour's requests, ascending
  let pausedUntil = 0; // a 429's reset
  let resumeAt = 0; // when the hour cap frees a request
  let backoffUntil = 0;
  let locationsFailedAt = -Infinity;
  let lastSweepFailed = false;
  let rejectedFp = null; // hash of the key OpenAQ refused
  let currentFp = null;
  let sinceWrite = 0;
  let loading = null;
  let running = null;
  let loop = null;

  const warn = (what, label) => {
    if (!stopped) log.warn(`[sa-air-quality] ${what} ${label}`);
  };

  const readKey = () => {
    const raw = typeof key === 'function' ? key() : key;
    return typeof raw === 'string' ? raw.trim() : '';
  };

  // ---- cache

  let writeChain = Promise.resolve();
  const write = (name, value) => {
    writeChain = writeChain
      .then(() => writeJsonAtomic(fsImpl, cacheDir, name, value, { warn() {} }))
      .then((ok) => {
        if (!ok) warn('cache', 'WRITE_FAILED');
      })
      .catch(() => {});
    return writeChain;
  };
  const persistSweep = () => {
    sinceWrite = 0;
    return write('sweep.json', {
      version: 1,
      sweptAt,
      cursor,
      pausedUntil,
      readingsById: structuredClone(readingsById),
      requestLog: [...requestLog],
    });
  };
  const persistLocations = () =>
    write('locations.json', {
      version: 1,
      fetchedAt: locations.fetchedAt,
      locations: locations.list.map(locationToJson),
    });

  function loadDisk() {
    loading ??= (async () => {
      try {
        await removeOrphanTemps(fsImpl, cacheDir);
        const at = now();
        const savedLocations = await readJsonFile(
          fsImpl,
          path.join(cacheDir, 'locations.json'),
        );
        if (
          savedLocations?.version === 1 &&
          Number.isFinite(savedLocations.fetchedAt) &&
          savedLocations.fetchedAt <= at &&
          Array.isArray(savedLocations.locations)
        ) {
          const list = savedLocations.locations
            .map(locationFromJson)
            .filter(Boolean);
          if (list.length > 0)
            locations = { fetchedAt: savedLocations.fetchedAt, list };
        }
        const saved = await readJsonFile(
          fsImpl,
          path.join(cacheDir, 'sweep.json'),
        );
        if (saved?.version === 1 && isObject(saved.readingsById)) {
          if (Number.isFinite(saved.sweptAt) && saved.sweptAt <= at)
            sweptAt = saved.sweptAt;
          if (Number.isSafeInteger(saved.cursor)) cursor = saved.cursor;
          if (Number.isFinite(saved.pausedUntil) && saved.pausedUntil > at)
            pausedUntil = Math.min(saved.pausedUntil, at + HOUR);
          for (const [id, raw] of Object.entries(saved.readingsById)) {
            if (!/^\d{1,15}$/.test(id)) continue;
            const readings = cleanReadings(raw);
            if (Object.keys(readings).length) readingsById[id] = readings;
          }
          // A timestamp from the future is held as now: the cap stays safe.
          requestLog = (Array.isArray(saved.requestLog) ? saved.requestLog : [])
            .filter(Number.isFinite)
            .map((t) => Math.min(t, at))
            .filter((t) => at - t < HOUR)
            .sort((a, b) => a - b);
        }
      } catch {
        warn('cache', 'READ_FAILED');
      }
    })();
    return loading;
  }

  // ---- budget

  const sleepFor =
    sleep ??
    ((ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(done, ms);
        timer.unref?.();
        function done() {
          clearTimeout(timer);
          timers.delete(done);
          resolve();
        }
        timers.add(done);
      }));

  /**
   * Takes one request from the bucket. A per-minute wait is slept out; a 429
   * pause or the hour cap is not waited for: resolves false, with the time
   * recorded, so the pass ends and resumes later.
   */
  async function take() {
    for (;;) {
      if (stopped) return false;
      const t = now();
      while (requestLog.length > 0 && requestLog[0] <= t - HOUR)
        requestLog.shift();
      if (t < pausedUntil) return false;
      if (requestLog.length >= perHour) {
        resumeAt = requestLog[0] + HOUR;
        return false;
      }
      const recent = requestLog.filter((x) => x > t - MINUTE);
      if (recent.length >= perMinute) {
        await sleepFor(recent[0] + MINUTE - t);
        continue;
      }
      resumeAt = 0;
      requestLog.push(t);
      sinceWrite += 1;
      return true;
    }
  }

  // ---- upstream

  /** Records what a failed call means; true when the cycle must end. */
  function onError(error, what) {
    if (stopped || error?.code === 'ABORTED') return true;
    if (error?.code === 'OPENAQ_KEY_REJECTED') {
      rejectedFp = currentFp;
      lastSweepFailed = true;
      warn(what, 'KEY_REJECTED');
      return true;
    }
    if (error?.code === 'OPENAQ_RATE_LIMITED') {
      pausedUntil = now() + (error.resetSeconds ?? 60) * SECOND;
      warn(what, 'HTTP_429');
      return true;
    }
    warn(what, errorLabel(error));
    return false;
  }

  const get = (apiPath, query, maxBytes, apiKey) =>
    openaqGet(apiPath, {
      query,
      key: apiKey,
      fetchImpl,
      signal: abort.signal,
      timeoutMs,
      maxBytes,
    });

  /** Pages through the ZA locations. Resolves 'ok', 'wait' (cap or pause), 'ended' or 'failed'. */
  async function refreshLocations(apiKey) {
    const pages = [];
    try {
      for (let page = 1; page <= MAX_LOCATION_PAGES; page += 1) {
        if (!(await take())) return stopped ? 'ended' : 'wait';
        const { json } = await get(
          'locations',
          { iso: 'ZA', limit: LOCATIONS_PAGE, page },
          LOCATIONS_MAX_BYTES,
          apiKey,
        );
        pages.push(json);
        const n = Array.isArray(json?.results) ? json.results.length : 0;
        if (n < LOCATIONS_PAGE) break;
      }
      const list = normaliseLocations(pages, now());
      if (list.length === 0) throw new OpenAqError('OPENAQ_EMPTY');
      locations = { fetchedAt: now(), list };
      locationsFailedAt = -Infinity;
      await persistLocations();
      await persistSweep();
      return 'ok';
    } catch (error) {
      if (onError(error, 'locations')) return 'ended';
      locationsFailedAt = now();
      return 'failed';
    }
  }
  const freshList = () =>
    (locations?.list ?? []).filter(
      (l) => now() - l.lastAt <= LOCATION_MAX_AGE_MS,
    );

  async function sweepPass(apiKey) {
    const list = freshList().sort((a, b) => a.id - b.id);
    let i = 0;
    if (cursor !== null) {
      i = list.findIndex((l) => l.id > cursor);
      if (i < 0) i = list.length;
    }
    let attempted = 0;
    let succeeded = 0;
    let consecutive = 0;
    for (; i < list.length; i += 1) {
      const loc = list[i];
      if (!(await take())) {
        await persistSweep();
        return;
      }
      attempted += 1;
      try {
        const { json } = await get(
          `locations/${loc.id}/latest`,
          {},
          LATEST_MAX_BYTES,
          apiKey,
        );
        const readings = normaliseLatest(loc, json);
        if (Object.keys(readings).length > 0) readingsById[loc.id] = readings;
        else delete readingsById[loc.id];
        succeeded += 1;
        consecutive = 0;
      } catch (error) {
        if (onError(error, 'sweep')) {
          await persistSweep();
          return;
        }
        consecutive += 1;
        if (consecutive >= CONSECUTIVE_FAILURES) {
          lastSweepFailed = true;
          backoffUntil = now() + failureBackoffMs;
          await persistSweep();
          return;
        }
      }
      cursor = loc.id;
      if (sinceWrite >= PERSIST_EVERY) await persistSweep();
    }
    if (attempted > 0 && succeeded === 0) {
      lastSweepFailed = true;
      backoffUntil = now() + failureBackoffMs;
      cursor = null;
    } else {
      const keep = new Set(list.map((l) => String(l.id)));
      for (const id of Object.keys(readingsById))
        if (!keep.has(id)) delete readingsById[id];
      sweptAt = now();
      cursor = null;
      lastSweepFailed = false;
    }
    await persistSweep();
  }

  async function doCycle() {
    await loadDisk();
    if (stopped) return;
    const apiKey = readKey();
    if (!apiKey) return;
    currentFp = fingerprint(apiKey);
    if (rejectedFp !== null) {
      if (rejectedFp === currentFp) return;
      rejectedFp = null; // the key changed: try again
    }
    if (!KEY_FORMAT.test(apiKey)) {
      rejectedFp = currentFp;
      lastSweepFailed = true;
      warn('sweep', 'KEY_REJECTED');
      return;
    }
    const t = now();
    // Waiting out a 429, a failure backoff or the hour cap: no call, no write.
    if (t < pausedUntil || t < backoffUntil || t < resumeAt) return;
    const locationsDue =
      !locations ||
      (t - locations.fetchedAt >= locationsEveryMs &&
        t - locationsFailedAt >= failureBackoffMs);
    const sweepDue =
      cursor !== null || sweptAt === null || t - sweptAt >= sweepEveryMs;
    if (!locationsDue && !sweepDue) return;
    if (locationsDue) {
      const outcome = await refreshLocations(apiKey);
      if (outcome === 'ended' || outcome === 'wait') return;
      if (outcome === 'failed') {
        if (!locations) {
          lastSweepFailed = true;
          backoffUntil = now() + failureBackoffMs;
          return;
        }
      }
    }
    if (sweepDue && locations) await sweepPass(apiKey);
  }

  /** One cycle: refresh what is due, sweep what is due. Never rejects. */
  function cycle() {
    running ??= doCycle()
      .catch((error) => warn('cycle', errorLabel(error)))
      .finally(() => {
        running = null;
      });
    return running;
  }

  function nextDelay() {
    const t = now();
    let at = t + HOUR;
    const soonest = (when) => {
      if (when > t) at = Math.min(at, when);
    };
    soonest(pausedUntil);
    soonest(backoffUntil);
    soonest(resumeAt);
    if (locations) soonest(locations.fetchedAt + locationsEveryMs);
    // A pass cut short is picked up again at once only when nothing holds it.
    const held = pausedUntil > t || backoffUntil > t || resumeAt > t;
    if (cursor !== null && !held && rejectedFp === null) soonest(t + SECOND);
    else if (sweptAt !== null) soonest(sweptAt + sweepEveryMs);
    // No key, a refused key, or nothing swept yet: look again in a minute.
    if (!readKey() || rejectedFp !== null || sweptAt === null)
      at = Math.min(at, t + MINUTE);
    return Math.max(SECOND, at - t);
  }

  function later(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timer.unref?.();
    timers.add(timer);
  }

  /**
   * One scheduled turn. With no request for the stations in `idleAfterMs`
   * there is no sweep and no locations refresh, and nothing more is
   * scheduled: the loop parks until `requested()`.
   */
  async function step() {
    if (now() - requestedAt >= idleAfterMs) {
      parked = true;
      return;
    }
    await cycle();
    if (!stopped) later(step, nextDelay());
  }

  /**
   * Lazy start: reads the cache, then cycles while the stations are being
   * asked for (see `requested()`).
   */
  function start() {
    if (!started && !stopped) {
      started = true;
      loop = step();
    }
    return loadDisk();
  }

  /**
   * Notes a request for the stations (not for counts). Call it before
   * `start()`, so the first turn is not parked. A parked loop resumes at once;
   * the caller answers from what is held without waiting for that sweep.
   */
  function requested() {
    requestedAt = now();
    if (parked && !stopped) {
      parked = false;
      loop = step();
    }
  }

  /** Aborts what is in flight, clears timers and flushes the request log; idempotent. */
  function stop() {
    if (!stopping) {
      stopped = true;
      abort.abort();
      for (const timer of timers) {
        if (typeof timer === 'function') timer();
        else clearTimeout(timer);
      }
      timers.clear();
      stopping = (async () => {
        await Promise.resolve(loop).catch(() => {});
        await (running ?? Promise.resolve());
        if (loading !== null) await persistSweep();
        await writeChain;
      })();
    }
    return stopping;
  }

  // ---- views

  function reading24h(readings, at) {
    const out = {};
    for (const [name, r] of Object.entries(readings)) {
      const age = at - Date.parse(r.at);
      if (age <= DAY && age >= -HOUR) out[name] = r;
    }
    return out;
  }

  function stationsNow() {
    const at = now();
    const out = [];
    for (const loc of freshList()) {
      const held = readingsById[loc.id];
      if (!held) continue;
      const readings = reading24h(held, at);
      if (Object.keys(readings).length === 0) continue;
      out.push({
        id: loc.id,
        name: loc.name,
        lat: loc.lat,
        lon: loc.lon,
        provider: loc.provider,
        isMonitor: loc.isMonitor,
        licences: loc.licences,
        readings,
      });
    }
    return out;
  }

  function snapshot() {
    const apiKey = readKey();
    const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
    if (!apiKey)
      return {
        stations: [],
        status: {
          state: 'key-required',
          sweptAt: null,
          locations: 0,
          reporting24h: 0,
          stale: false,
        },
      };
    const stations = stationsNow();
    const stale = lastSweepFailed && sweptAt !== null;
    let state = 'ok';
    if (rejectedFp !== null && rejectedFp === fingerprint(apiKey))
      state = 'key-rejected';
    else if (now() < pausedUntil) state = 'rate-limited';
    else if (sweptAt === null) state = lastSweepFailed ? 'failed' : 'loading';
    return {
      stations,
      status: {
        state,
        sweptAt: iso(sweptAt),
        locations: freshList().length,
        reporting24h: stations.length,
        stale,
      },
    };
  }

  /** Numbers and provider names only. */
  function counts() {
    const list = freshList();
    // No prototype: a provider named `constructor` or `__proto__` is a key.
    const byProvider = Object.create(null);
    const byParameterUnit = Object.create(null);
    let monitors = 0;
    let sensors = 0;
    for (const loc of list) {
      if (loc.isMonitor) monitors += 1;
      byProvider[loc.provider || 'unknown'] =
        (byProvider[loc.provider || 'unknown'] ?? 0) + 1;
      for (const { parameter, units } of loc.sensors.values()) {
        sensors += 1;
        const label = `${parameter} ${units}`.trim();
        byParameterUnit[label] = (byParameterUnit[label] ?? 0) + 1;
      }
    }
    return {
      locations: list.length,
      reporting24h: readKey() ? stationsNow().length : 0,
      byProvider,
      byParameterUnit,
      monitors,
      sensors,
    };
  }

  return { start, requested, stop, cycle, snapshot, counts };
}
