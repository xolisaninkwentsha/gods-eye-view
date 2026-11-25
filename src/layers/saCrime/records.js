/** Records for the SA crime layer: the route normaliser, count and change classes. Pure — no Cesium, no i18n. */

/** A precinct's fill alpha. */
export const FILL_ALPHA = 0.4;
/** Outline colour of a precinct without statistics, and fill of one without a value. */
export const NEUTRAL = '#9aa4ad';
/** Count classes 0 to 5, from none to the highest fifth. */
export const COUNT_COLORS = Object.freeze([
  '#d9d9d9',
  '#fee5d9',
  '#fcae91',
  '#fb6a4a',
  '#de2d26',
  '#a50f15',
]);
export const CHANGE_COLORS = Object.freeze({
  'down-20': '#1a9641',
  'down-5': '#a6d96a',
  flat: '#ffffbf',
  'up-5': '#fdae61',
  'up-20': '#d7191c',
  'too-few': NEUTRAL,
  none: NEUTRAL,
});

// Text from the route is untrusted: kept as plain text only.
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const id = (v) =>
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
    ? String(v).trim()
    : '';
const num = (v) => (Number.isFinite(v) ? v : null);

const validPoint = (p) =>
  Array.isArray(p) &&
  Number.isFinite(p[0]) &&
  Number.isFinite(p[1]) &&
  Math.abs(p[0]) <= 180 &&
  Math.abs(p[1]) <= 90;

/** A ring with its first point repeated at the end (a copy; a closed ring stays as it is). */
export function closeRing(ring) {
  const first = ring[0];
  const last = ring[ring.length - 1];
  return first[0] === last[0] && first[1] === last[1]
    ? ring.slice()
    : [...ring, first];
}

/** A ring closed, or null when it has a bad point or fewer than three corners. */
function cleanRing(ring) {
  if (!Array.isArray(ring) || !ring.length || !ring.every(validPoint))
    return null;
  const closed = closeRing(ring.map(([lon, lat]) => [lon, lat]));
  return closed.length >= 4 ? closed : null;
}

/**
 * A precinct's polygons, each `[outer, ...holes]` of closed `[lon, lat]`
 * rings, or null when any ring is bad. A bare list of rings is taken as one
 * polygon.
 */
function polygonsOf(rings) {
  if (!Array.isArray(rings) || !rings.length) return null;
  const polygons = Number.isFinite(rings[0]?.[0]?.[0]) ? [rings] : rings;
  const out = [];
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length) return null;
    const clean = polygon.map(cleanRing);
    if (clean.some((ring) => !ring)) return null;
    out.push(clean);
  }
  return out;
}

const validBox = (bbox) =>
  Array.isArray(bbox) &&
  bbox.length === 4 &&
  bbox.every(Number.isFinite) &&
  bbox[0] <= bbox[2] &&
  bbox[1] <= bbox[3];

const validPeriod = (p) =>
  p &&
  typeof p === 'object' &&
  /^\d{4}-\d{2}$/.test(p.start) &&
  /^\d{4}-\d{2}$/.test(p.end);

/** Counts as `{code: number|null[]}`, one value per period; null for no statistics. */
function countsOf(value, length) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [code, series] of Object.entries(value)) {
    if (!Array.isArray(series)) continue;
    out[code] = Array.from({ length }, (_, i) => num(series[i]));
  }
  return out;
}

function precinctOf(value, length) {
  if (!value || typeof value !== 'object') return null;
  const key = id(value.id);
  const polygons = polygonsOf(value.rings);
  if (!key || !polygons || !validBox(value.bbox)) return null;
  return {
    id: key,
    name: text(value.name),
    district: text(value.district) || null,
    province: text(value.province) || null,
    polygons,
    bbox: value.bbox.slice(),
    counts: countsOf(value.counts, length),
  };
}

function stationOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (!validPoint([value.lon, value.lat])) return null;
  return { name: text(value.name), lat: value.lat, lon: value.lon };
}

/**
 * The route payload, normalised: `{state, generatedAt, periods,
 * categories: Map<code, name>, precincts, stations, unmatched}`, or null when
 * it is malformed. `no-data` gives empty lists. Each precinct's `counts` are
 * aligned to `periods`; precincts without an id, box or valid rings and
 * stations without a position are dropped, and a precinct id repeated is kept
 * once. Each station gets an `id` unique in the payload.
 */
export function normaliseCrime(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const empty = {
    state: payload.state,
    generatedAt: null,
    periods: [],
    categories: new Map(),
    precincts: [],
    stations: [],
    unmatched: { workbookOnly: 0, shapeOnly: 0 },
  };
  if (payload.state === 'no-data') return empty;
  if (
    payload.state !== 'ok' ||
    !Array.isArray(payload.precincts) ||
    !Array.isArray(payload.stations)
  )
    return null;
  const periods = (Array.isArray(payload.periods) ? payload.periods : [])
    .filter(validPeriod)
    .map(({ start, end }) => ({ start, end }));
  const categories = new Map();
  for (const c of Array.isArray(payload.categories) ? payload.categories : []) {
    const code = id(c?.code);
    if (code) categories.set(code, text(c.name) || code);
  }
  const precincts = [];
  const seen = new Set();
  for (const value of payload.precincts) {
    const precinct = precinctOf(value, periods.length);
    if (!precinct || seen.has(precinct.id)) continue;
    seen.add(precinct.id);
    precincts.push(precinct);
  }
  const stations = [];
  const keys = new Map();
  for (const value of payload.stations) {
    const station = stationOf(value);
    if (!station) continue;
    const base = `${station.name}:${station.lat},${station.lon}`;
    const n = keys.get(base) ?? 0;
    keys.set(base, n + 1);
    stations.push({ id: n ? `${base}:${n}` : base, ...station });
  }
  return {
    ...empty,
    generatedAt: text(payload.generatedAt) || null,
    periods,
    categories,
    precincts,
    stations,
    unmatched: {
      workbookOnly: num(payload.unmatched?.workbookOnly) ?? 0,
      shapeOnly: num(payload.unmatched?.shapeOnly) ?? 0,
    },
  };
}

/**
 * The four count breaks from the sorted non-zero values (zero is class 0 on
 * its own); empty when every value is zero or missing. Repeated breaks are
 * kept, so a class a break shares is simply empty.
 */
export function countBreaks(values) {
  const nz = values
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (!nz.length) return [];
  return [0.2, 0.4, 0.6, 0.8].map((q) => nz[Math.floor(q * (nz.length - 1))]);
}

/** The count class 0 to 5: zero alone is 0; the rest 1 plus the breaks it is above. */
export function countClass(v, breaks) {
  return v <= 0 ? 0 : 1 + breaks.filter((b) => v > b).length;
}

/** The change class of the latest count against the one before. */
export function changeClass(latest, previous) {
  if (!Number.isFinite(latest) || !Number.isFinite(previous)) return 'none';
  if (latest < 10 && previous < 10) return 'too-few';
  if (previous === 0) return 'up-20';
  const pct = ((latest - previous) / previous) * 100;
  if (pct <= -20) return 'down-20';
  if (pct <= -5) return 'down-5';
  if (pct < 5) return 'flat';
  if (pct < 20) return 'up-5';
  return 'up-20';
}

/** The last two values of a precinct's series for a category; null when missing. */
export function latestTwo(precinct, category) {
  const series = precinct?.counts?.[category];
  if (!Array.isArray(series) || !series.length) return [null, null];
  return [num(series.at(-1)), series.length > 1 ? num(series.at(-2)) : null];
}

/**
 * How every precinct is drawn for a category: `byId` maps a precinct id to
 * `{cls, color}`, or to null for a precinct without statistics (outline only).
 * In Count `cls` is 0 to 5, from breaks across the country, or null when the
 * category has no latest value; in Change it is the change class. `breaks`
 * is empty in Change.
 * @param {'count'|'change'} show
 */
export function classify(precincts, { category, show }) {
  const byId = new Map();
  if (show === 'change') {
    for (const p of precincts) {
      if (!p.counts) {
        byId.set(p.id, null);
        continue;
      }
      const [latest, previous] = latestTwo(p, category);
      const cls = changeClass(latest, previous);
      byId.set(p.id, { cls, color: CHANGE_COLORS[cls] });
    }
    return { byId, breaks: [] };
  }
  const breaks = countBreaks(
    precincts.map((p) => latestTwo(p, category)[0]).filter((v) => v !== null),
  );
  for (const p of precincts) {
    if (!p.counts) {
      byId.set(p.id, null);
      continue;
    }
    const [latest] = latestTwo(p, category);
    if (latest === null) {
      byId.set(p.id, { cls: null, color: NEUTRAL });
      continue;
    }
    const cls = countClass(latest, breaks);
    byId.set(p.id, { cls, color: COUNT_COLORS[cls] });
  }
  return { byId, breaks };
}
