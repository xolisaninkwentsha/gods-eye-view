// /api/sa-air-quality: South African air quality stations and their latest
// pm25, pm10, no2 and o3 readings from OpenAQ v3, swept hourly with the key in
// OPENAQ_API_KEY (server side only; it never reaches a URL, a log or a
// response). Kept in memory and in .gev-cache/sa-air-quality/. The sweep starts
// on the first request, parks after 6 h with no request for the stations
// (/status does not count) until the next one, and stops when the server
// closes.
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter, clientKey } from '../common/rate-limit.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { createSweeper, errorLabel } from './sweep.js';

/**
 * Vite plugin for /api/sa-air-quality and /api/sa-air-quality/status. `key`
 * returns the OpenAQ key, read afresh every sweep cycle.
 */
export function saAirQualityProxy({
  fetchImpl = (...args) => globalThis.fetch(...args),
  cacheDir = path.join(process.cwd(), '.gev-cache', 'sa-air-quality'),
  now = () => Date.now(),
  fsImpl = fs.promises,
  log = console,
  key = () => process.env.OPENAQ_API_KEY,
  limits = {}, // sweeper budgets, for tests
} = {}) {
  const allow = makeRateLimiter({
    windowMs: 60_000,
    max: 60,
    globalMax: 600,
    now,
  });
  const sweeper = createSweeper({
    key,
    fetchImpl,
    now,
    cacheDir,
    fsImpl,
    log,
    ...limits,
  });

  async function handler(req, res) {
    const json = (status, value, stale = false) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(status === 405 ? { Allow: 'GET' } : {}),
        ...(status === 429 ? { 'Retry-After': '60' } : {}),
        ...(stale ? { 'X-Data-Stale': 'true' } : {}),
      });
      res.end(JSON.stringify(value));
    };
    // Keyless gate. A request never makes an upstream call of its own: the
    // sweep runs on its own capped schedule, which a request for the stations
    // only keeps going. Nor does a request ever reveal the OpenAQ key.
    if (admitSameSiteKeyless(req, res)) return;
    if (req.method !== 'GET') return json(405, { error: 'method_not_allowed' });
    const route = (req.url || '/').split('?')[0];
    if (route !== '/' && route !== '/status' && route !== '')
      return json(404, { error: 'unknown_route' });
    if (!allow(clientKey(req))) return json(429, { error: 'rate_limited' });
    try {
      // Only a request for the stations keeps the sweep going, and it is
      // noted before start() so the first turn is not parked.
      if (route !== '/status') sweeper.requested();
      await sweeper.start();
      if (route === '/status') return json(200, sweeper.counts());
      const { stations, status } = sweeper.snapshot();
      json(
        200,
        {
          fetchedAt: new Date(now()).toISOString(),
          stations,
          status: {
            state: status.state,
            sweptAt: status.sweptAt,
            stale: status.stale,
          },
        },
        status.stale,
      );
    } catch (error) {
      log.warn(`[sa-air-quality] request ${errorLabel(error)}`);
      json(500, { error: 'sa_air_quality_unavailable' });
    }
  }

  // Returned so Vite can await the final flush of the request log.
  const stop = () => sweeper.stop();

  function install(server) {
    server.middlewares.use('/api/sa-air-quality', handler);
    // Vite restarts the server in-process; the old sweeper must not live on.
    server.httpServer?.once('close', stop);
  }

  return {
    name: 'sa-air-quality',
    configureServer: install,
    configurePreviewServer: install,
    // Middleware mode has no httpServer to hang 'close' on.
    closeBundle: stop,
  };
}
