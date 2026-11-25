// /api/sa-crime: South African police-precinct crime statistics, read from
// the cache the prepare script writes to .gev-cache/sa-crime/sa-crime.json.
// The provider makes no network call. The file is stat'ed on every request;
// the parsed, whitelisted body is rebuilt only when its mtime or size change,
// so a cache rewritten while the server runs is served without a restart.
import path from 'node:path';
import fs from 'node:fs';
import { makeRateLimiter, clientKey } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';

const CACHE_VERSION = 1;
const FILE = 'sa-crime.json';

const list = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => (Number.isFinite(value) ? value : 0);

const period = (p) => ({ start: p?.start, end: p?.end });
const category = (c) => ({ code: c?.code, name: c?.name });
const precinct = (p) => ({
  id: p?.id,
  name: p?.name,
  district: p?.district,
  province: p?.province,
  bbox: p?.bbox,
  rings: p?.rings,
  counts: p?.counts,
});
const station = (s) => ({ name: s?.name, lon: s?.lon, lat: s?.lat });

/** The ok payload: exactly the whitelisted fields, nothing else. */
function payload(data) {
  return {
    state: 'ok',
    generatedAt: data.generatedAt,
    periods: list(data.periods).filter(isObject).map(period),
    categories: list(data.categories).filter(isObject).map(category),
    precincts: list(data.precincts).filter(isObject).map(precinct),
    stations: list(data.stations).filter(isObject).map(station),
    unmatched: {
      workbookOnly: count(data.unmatched?.workbookOnly),
      shapeOnly: count(data.unmatched?.shapeOnly),
    },
  };
}

/** Vite plugin for /api/sa-crime. */
export function saCrimeProxy({
  cacheDir = path.join(process.cwd(), '.gev-cache', 'sa-crime'),
  now = () => Date.now(),
  fsImpl = fs.promises,
  log = console,
} = {}) {
  const file = path.join(cacheDir, FILE);
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 120,
    globalMax: 1200,
    now,
  });
  const noData = (reason) => JSON.stringify({ state: 'no-data', reason });
  // Only `ok` results are kept: { sig, body } for the file generation served,
  // and { sig, promise } for a load in flight.
  let held = null;
  let loading = null;

  async function load(sig) {
    let data;
    try {
      data = JSON.parse(await fsImpl.readFile(file, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return { body: noData('missing') };
      log.warn(
        `[sa-crime] read ${error?.code ?? (error instanceof SyntaxError ? 'PARSE' : 'FAILED')}`,
      );
      return { body: noData('unreadable') };
    }
    if (!isObject(data)) {
      log.warn('[sa-crime] read SHAPE');
      return { body: noData('unreadable') };
    }
    if (data.version !== CACHE_VERSION) return { body: noData('version') };
    return { sig, body: JSON.stringify(payload(data)), cache: true };
  }

  /** The serialised body for the file as it is now. */
  async function body() {
    let info;
    try {
      info = await fsImpl.stat(file);
    } catch (error) {
      if (error?.code === 'ENOENT') return noData('missing');
      log.warn(`[sa-crime] stat ${error?.code ?? 'FAILED'}`);
      return noData('unreadable');
    }
    const sig = `${info.mtimeMs}:${info.size}`;
    if (held?.sig === sig) return held.body;
    if (loading?.sig !== sig) {
      const entry = { sig };
      entry.promise = load(sig).then((result) => {
        if (loading === entry) loading = null;
        if (result.cache) held = { sig, body: result.body };
        return result.body;
      });
      loading = entry;
    }
    return loading.promise;
  }

  async function handler(req, res) {
    const send = (status, text) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(status === 405 ? { Allow: 'GET' } : {}),
        ...(status === 429 ? { 'Retry-After': '60' } : {}),
      });
      res.end(text);
    };
    const json = (status, value) => send(status, JSON.stringify(value));
    if (admitSameSiteKeyless(req, res)) return;
    if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' });
    const [route] = (req.url || '/').split('?');
    if (route !== '/' && route !== '')
      return json(404, { error: 'unknown_route' });
    if (!allow(clientKey(req))) return json(429, { error: 'rate_limited' });
    try {
      send(200, await body());
    } catch (error) {
      log.warn(`[sa-crime] request ${error?.code ?? 'FAILED'}`);
      json(500, { error: 'sa_crime_unavailable' });
    }
  }

  const stop = () => {
    held = null;
    loading = null;
  };

  function install(server) {
    server.middlewares.use('/api/sa-crime', handler);
    // Vite restarts the server in-process; drop what the old one held.
    server.httpServer?.once('close', stop);
  }

  return {
    name: 'sa-crime',
    configureServer: install,
    configurePreviewServer: install,
    closeBundle: stop,
  };
}
