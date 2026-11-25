// OpenAQ v3 client and normalisers for /api/sa-air-quality. The key is sent only
// as the X-API-Key header of a request to the fixed host; it is never put in a
// URL, an error or a log. Every error carries a code and nothing else.
import { readResponseTextCapped } from '../../../src/sources/httpBody.js';

const HOST = 'https://api.openaq.org/v3/';
const USER_AGENT = 'GodsEyeView (sa-air-quality)';
export const LOCATIONS_MAX_BYTES = 4 * 1024 * 1024;
export const LATEST_MAX_BYTES = 256 * 1024;
export const LOCATION_MAX_AGE_MS = 7 * 86_400_000;
export const SA_BOX = Object.freeze({
  minLon: 16,
  maxLon: 33.5,
  minLat: -35.5,
  maxLat: -22,
});
/** OpenAQ parameter names kept, as the layer shows them. */
export const PARAMETERS = Object.freeze(['pm25', 'pm10', 'no2', 'o3']);
const STRING_CAP = 120;
const URL_CAP = 200;
const MAX_LICENCES = 3;
const PATH = /^[A-Za-z0-9_/-]{1,80}$/;

/** An error that carries a code, never upstream text, a URL or the key. */
export class OpenAqError extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.name = 'OpenAqError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function rateLimitReset(headers) {
  const raw = headers?.get?.('x-ratelimit-reset');
  const seconds =
    raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return 60;
  return Math.min(Math.max(Math.ceil(seconds), 1), 3600);
}

/**
 * GET https://api.openaq.org/v3/<path>?<query> with the key in `X-API-Key`.
 * Resolves `{json, headers}` or throws an OpenAqError coded OPENAQ_KEY_REJECTED
 * (401, 403), OPENAQ_RATE_LIMITED (429, with `resetSeconds`), OPENAQ_HTTP_<n>,
 * OPENAQ_BAD_JSON, OPENAQ_FETCH_FAILED (a network error or a refused
 * redirect), RESPONSE_TOO_LARGE, TIMEOUT or ABORTED.
 */
export async function openaqGet(
  path,
  {
    query = {},
    key,
    fetchImpl = (...args) => globalThis.fetch(...args),
    signal,
    timeoutMs = 30_000,
    maxBytes = LATEST_MAX_BYTES,
  } = {},
) {
  if (typeof path !== 'string' || !PATH.test(path) || path.includes('..'))
    throw new OpenAqError('OPENAQ_BAD_PATH');
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query))
    params.set(name, String(value));
  const search = params.toString();
  const url = `${HOST}${path}${search ? `?${search}` : ''}`;

  const control = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    control.abort();
  }, timeoutMs);
  timer.unref?.();
  const onAbort = () => control.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) control.abort();

  const fail = (error) => {
    if (error instanceof OpenAqError) return error;
    if (timedOut) return new OpenAqError('TIMEOUT');
    if (signal?.aborted || error?.name === 'AbortError')
      return new OpenAqError('ABORTED');
    if (error?.code === 'RESPONSE_TOO_LARGE')
      return new OpenAqError('RESPONSE_TOO_LARGE');
    return new OpenAqError('OPENAQ_FETCH_FAILED');
  };

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-API-Key': key,
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      redirect: 'error',
      signal: control.signal,
    });
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => {});
      if (response.status === 401 || response.status === 403)
        throw new OpenAqError('OPENAQ_KEY_REJECTED');
      if (response.status === 429)
        throw new OpenAqError('OPENAQ_RATE_LIMITED', {
          resetSeconds: rateLimitReset(response.headers),
        });
      throw new OpenAqError(`OPENAQ_HTTP_${Number(response.status) || 0}`);
    }
    const text = await readResponseTextCapped(
      response,
      maxBytes,
      control.signal,
    );
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new OpenAqError('OPENAQ_BAD_JSON');
    }
    return { json, headers: response.headers };
  } catch (error) {
    throw fail(error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const isObject = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;
const text = (v, cap = STRING_CAP) =>
  typeof v === 'string' ? v.replace(CONTROL, ' ').trim().slice(0, cap) : '';
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const utcMs = (v) => {
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};

function normaliseLicences(licenses) {
  const out = [];
  for (const licence of Array.isArray(licenses) ? licenses : []) {
    if (!isObject(licence) || out.length >= MAX_LICENCES) continue;
    const name = text(licence.name);
    const attribution = text(licence.attribution?.name);
    // The whole URL is checked, then kept or dropped: cut short, it is a
    // broken link.
    const link = text(licence.attribution?.url, Infinity);
    const url =
      link.length <= URL_CAP && /^https:\/\/\S+$/i.test(link) ? link : '';
    if (name || attribution || url) out.push({ name, attribution, url });
  }
  return out;
}

/**
 * Keeps the locations inside the South Africa box whose last reading is no
 * more than LOCATION_MAX_AGE_MS before `now`, and only their pm25, pm10, no2
 * and o3 sensors. `pages` are parsed /v3/locations responses.
 */
export function normaliseLocations(pages, now) {
  const byId = new Map();
  for (const page of Array.isArray(pages) ? pages : []) {
    for (const item of Array.isArray(page?.results) ? page.results : []) {
      if (!isObject(item)) continue;
      const id = posInt(item.id);
      const lat = finite(item.coordinates?.latitude);
      const lon = finite(item.coordinates?.longitude);
      const lastAt = utcMs(item.datetimeLast?.utc);
      if (id === null || lat === null || lon === null || lastAt === null)
        continue;
      if (
        lon < SA_BOX.minLon ||
        lon > SA_BOX.maxLon ||
        lat < SA_BOX.minLat ||
        lat > SA_BOX.maxLat
      )
        continue;
      if (now - lastAt > LOCATION_MAX_AGE_MS) continue;
      const sensors = new Map();
      for (const sensor of Array.isArray(item.sensors) ? item.sensors : []) {
        const sensorId = posInt(sensor?.id);
        const parameter = text(sensor?.parameter?.name, 20).toLowerCase();
        if (sensorId === null || !PARAMETERS.includes(parameter)) continue;
        sensors.set(sensorId, {
          parameter,
          units: text(sensor.parameter?.units, 40),
        });
      }
      if (sensors.size === 0) continue;
      byId.set(id, {
        id,
        name: text(item.name),
        lat,
        lon,
        provider: text(item.provider?.name),
        isMonitor: item.isMonitor === true,
        licences: normaliseLicences(item.licenses),
        lastAt,
        sensors,
      });
    }
  }
  return [...byId.values()];
}

/**
 * The readings of one /v3/locations/{id}/latest response, by parameter. An
 * item whose sensor is not one of the location's, whose value is not a finite
 * number or whose datetime.utc is missing is skipped; of two readings of one
 * parameter the later is kept.
 */
export function normaliseLatest(location, json) {
  const readings = {};
  const held = {};
  for (const item of Array.isArray(json?.results) ? json.results : []) {
    if (!isObject(item)) continue;
    const sensor = location?.sensors?.get(item.sensorsId);
    const value = finite(item.value);
    const at = utcMs(item.datetime?.utc);
    if (!sensor || value === null || at === null) continue;
    if (held[sensor.parameter] >= at) continue;
    held[sensor.parameter] = at;
    readings[sensor.parameter] = {
      value,
      units: sensor.units,
      at: new Date(at).toISOString(),
    };
  }
  return readings;
}
