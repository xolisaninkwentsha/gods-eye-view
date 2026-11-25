/** Records for the SA air quality layer: EPA categories and normaliser. No Cesium. */

import { t } from '../../i18n/index.js';

const HOUR_MS = 3600000;
/** A PM2.5 reading colours its station only while it is this fresh. */
export const PM25_COLOUR_MAX_AGE_MS = 3 * HOUR_MS;
/** A station with no reading newer than this is not drawn. */
export const READING_MAX_AGE_MS = 24 * HOUR_MS;

// Each `label()` is a literal t() call under the "air quality" context, so
// "Good", "Moderate" and "Unhealthy" never take another feature's translation.
// The catalogs key them `context|text`; English shows the text.

/**
 * The US EPA PM2.5 categories (µg/m³, 24-hour breakpoints), as the spec
 * lists them. `max` is the inclusive upper bound; the last has none.
 */
export const EPA_PM25_CATEGORIES = Object.freeze([
  Object.freeze({
    key: 'good',
    max: 9.0,
    color: '#00e400',
    label: () => t('Good', { context: 'air quality' }),
  }),
  Object.freeze({
    key: 'moderate',
    max: 35.4,
    color: '#ffff00',
    label: () => t('Moderate', { context: 'air quality' }),
  }),
  Object.freeze({
    key: 'usg',
    max: 55.4,
    color: '#ff7e00',
    label: () =>
      t('Unhealthy for Sensitive Groups', { context: 'air quality' }),
  }),
  Object.freeze({
    key: 'unhealthy',
    max: 125.4,
    color: '#ff0000',
    label: () => t('Unhealthy', { context: 'air quality' }),
  }),
  Object.freeze({
    key: 'very-unhealthy',
    max: 225.4,
    color: '#8f3f97',
    label: () => t('Very Unhealthy', { context: 'air quality' }),
  }),
  Object.freeze({
    key: 'hazardous',
    max: Number.POSITIVE_INFINITY,
    color: '#7e0023',
    label: () => t('Hazardous', { context: 'air quality' }),
  }),
]);

/** The class of a station with no PM2.5 reading fresh enough to colour it. */
export const NO_RECENT_PM25 = Object.freeze({
  key: 'none',
  color: '#9e9e9e',
  label: () => t('No recent PM2.5', { context: 'air quality' }),
});

/** Every legend class, in order. */
export const AIR_QUALITY_CLASSES = Object.freeze([
  ...EPA_PM25_CATEGORIES,
  NO_RECENT_PM25,
]);

/** The parameters a station reports, in card order. */
export const PARAMETERS = Object.freeze(['pm25', 'pm10', 'no2', 'o3']);

/**
 * A PM2.5 value truncated to one decimal, as the EPA document does (35.49 is
 * 35.4). The category and the card both use it, so they never disagree.
 */
export const truncatePm25 = (value) => Math.floor(value * 10) / 10;

/** Below this a PM2.5 value is no reading at all, not calibration noise. */
const PM25_MIN = -5;

/**
 * The EPA category of a PM2.5 value, compared after `truncatePm25` (35.49 is
 * Moderate). A small negative calibration offset (−5 to 0) is Good. Null when
 * the value is not a finite number or is below −5.
 */
export function pm25Category(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < PM25_MIN) return null;
  const truncated = truncatePm25(value);
  return EPA_PM25_CATEGORIES.find((c) => truncated <= c.max);
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const atMs = (iso) => (typeof iso === 'string' ? Date.parse(iso) : NaN);

/**
 * The legend class of a normalised station at `nowMs`: its PM2.5 category
 * when that reading is no more than 3 h old, else "No recent PM2.5" (as for
 * a value with no category). A reading dated in the future counts as fresh.
 */
export function classifyStation(station, nowMs) {
  const reading = station.readings.pm25;
  if (!reading) return NO_RECENT_PM25;
  if (nowMs - Date.parse(reading.at) > PM25_COLOUR_MAX_AGE_MS)
    return NO_RECENT_PM25;
  return pm25Category(reading.value) ?? NO_RECENT_PM25;
}

function normaliseReadings(raw) {
  const readings = {};
  if (!raw || typeof raw !== 'object') return readings;
  for (const key of PARAMETERS) {
    const r = raw[key];
    if (
      r &&
      typeof r === 'object' &&
      finite(r.value) &&
      typeof r.units === 'string' &&
      Number.isFinite(atMs(r.at))
    )
      readings[key] = { value: r.value, units: r.units, at: r.at };
  }
  return readings;
}

function normaliseLicences(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((l) => l && typeof l === 'object')
    .map((l) => ({
      name: typeof l.name === 'string' ? l.name : '',
      attribution: typeof l.attribution === 'string' ? l.attribution : '',
      url: typeof l.url === 'string' ? l.url : '',
    }));
}

export const AIR_QUALITY_STATES = Object.freeze([
  'ok',
  'loading',
  'key-required',
  'key-rejected',
  'rate-limited',
  'failed',
]);

/**
 * `{stations, fetchedAt, state, stale}` from a `/api/sa-air-quality`
 * payload; null when the payload is unusable. Stations without a numeric or
 * string id (coerced to a string), finite in-range coordinates or a reading made in the last 24 h (as of
 * `nowMs`) are dropped, as are unusable readings and repeated ids. All
 * strings stay as sent: render them as plain text.
 */
export function normaliseAirQuality(payload, nowMs = Date.now()) {
  if (!payload || !Array.isArray(payload.stations)) return null;
  const seen = new Set();
  const stations = [];
  for (const s of payload.stations) {
    if (!s || typeof s !== 'object') continue;
    // OpenAQ location ids are numbers; the id is a string from here on.
    const id =
      typeof s.id === 'number' && Number.isFinite(s.id)
        ? String(s.id)
        : typeof s.id === 'string'
          ? s.id
          : '';
    if (
      id === '' ||
      seen.has(id) ||
      !finite(s.lat) ||
      !finite(s.lon) ||
      Math.abs(s.lat) > 90 ||
      Math.abs(s.lon) > 180
    )
      continue;
    const readings = normaliseReadings(s.readings);
    const fresh = Object.values(readings).some(
      (r) => nowMs - Date.parse(r.at) <= READING_MAX_AGE_MS,
    );
    if (!fresh) continue;
    seen.add(id);
    stations.push({
      id,
      name: typeof s.name === 'string' ? s.name : '',
      lat: s.lat,
      lon: s.lon,
      provider: typeof s.provider === 'string' ? s.provider : '',
      isMonitor: s.isMonitor === true,
      licences: normaliseLicences(s.licences),
      readings,
    });
  }
  const status =
    payload.status && typeof payload.status === 'object' ? payload.status : {};
  return {
    stations,
    fetchedAt:
      typeof payload.fetchedAt === 'string' &&
      Number.isFinite(Date.parse(payload.fetchedAt))
        ? payload.fetchedAt
        : null,
    state: AIR_QUALITY_STATES.includes(status.state) ? status.state : 'ok',
    stale: status.stale === true,
  };
}
