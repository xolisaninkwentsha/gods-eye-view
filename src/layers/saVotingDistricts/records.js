/** Records for the SA voting districts layer: the route normaliser and fill colours. Pure — no Cesium, no i18n. */

import { partyStyle } from '../saElections/parties.js';

/** A district's fill alpha: its winner's party colour, see-through. */
export const FILL_ALPHA = 0.35;
/** The elections layer's neutral grey: the outline of a tie or of a district without a result. */
export const NEUTRAL = '#9aa4ad';
/**
 * The most districts the route answers with (`MAX_DISTRICTS` in
 * `server/providers/saVotingDistricts/index.js`): reaching it, with
 * `truncated` set, means districts were left out.
 */
export const DISTRICT_CAP = 3000;

const STATES = new Set(['ok', 'no-data', 'too-large']);

// Text from the prepared cache is untrusted: kept as plain text only.
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const id = (v) =>
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
    ? String(v).trim()
    : '';
const finite = (v) => (Number.isFinite(v) ? v : null);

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
 * A district's polygons, each `[outer, ...holes]` of closed `[lon, lat]`
 * rings, or null when any ring is bad. The cache keeps a list of polygons;
 * a bare list of rings is taken as one polygon.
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

function candidate(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.party !== 'string' || !value.party.trim()) return null;
  if (!Number.isFinite(value.share)) return null;
  return { party: value.party, votes: finite(value.votes), share: value.share };
}

function resultOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    winner: candidate(value.winner),
    runnerUp: candidate(value.runnerUp),
    tie: value.tie === true,
    margin: finite(value.margin),
    turnout: finite(value.turnout),
    registered: finite(value.registered),
  };
}

function stationOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (!validPoint([value.lon, value.lat])) return null;
  return {
    vd: id(value.vd),
    name: text(value.name),
    venueType: text(value.venueType),
    address: text(value.address),
    lat: value.lat,
    lon: value.lon,
  };
}

/**
 * The route payload, normalised: `{state, generatedAt, truncated,
 * districtsCapped, districts, stations}`, or null when it is malformed.
 * `truncated` is the route's flag, set when districts or stations were cut;
 * `districtsCapped` only when the districts were (the route sent its cap).
 * Districts without an id or with a bad ring are dropped, as are stations
 * without a usable position; a district repeated is kept once. Each station
 * gets a `key` unique in the payload, stable from one view to the next.
 */
export function normaliseVotingDistricts(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (!STATES.has(payload.state)) return null;
  if (!Array.isArray(payload.districts) || !Array.isArray(payload.stations))
    return null;
  const ok = payload.state === 'ok';
  const districts = [];
  const seen = new Set();
  for (const value of ok ? payload.districts : []) {
    if (!value || typeof value !== 'object') continue;
    const vd = id(value.vd);
    if (!vd || seen.has(vd)) continue;
    const polygons = polygonsOf(value.rings);
    if (!polygons) continue;
    seen.add(vd);
    districts.push({
      vd,
      wardId: id(value.wardId),
      muniCode: text(value.muniCode),
      muniName: text(value.muniName),
      sType: text(value.sType),
      polygons,
      result: resultOf(value.result),
    });
  }
  const stations = [];
  const keys = new Map();
  for (const value of ok ? payload.stations : []) {
    const station = stationOf(value);
    if (!station) continue;
    const base = `${station.vd}:${station.lat},${station.lon}`;
    const n = keys.get(base) ?? 0;
    keys.set(base, n + 1);
    stations.push({ key: n ? `${base}:${n}` : base, ...station });
  }
  return {
    state: payload.state,
    generatedAt: text(payload.generatedAt) || null,
    truncated: payload.truncated === true,
    districtsCapped:
      payload.truncated === true && payload.districts.length >= DISTRICT_CAP,
    districts,
    stations,
  };
}

/**
 * How a district is drawn: its winner's party colour (fill and outline); a
 * tie, as on the ward layer, and a district without a result (or with one
 * that has neither a winner nor a tie) as an outline only, in the neutral
 * grey.
 * @returns {{kind: 'party'|'tie'|'none', party: string|null, fill: string|null, outline: string}}
 */
export function districtColor(district) {
  const result = district?.result;
  if (result?.tie)
    return { kind: 'tie', party: null, fill: null, outline: NEUTRAL };
  if (result?.winner) {
    const { short, color } = partyStyle(result.winner.party);
    return { kind: 'party', party: short, fill: color, outline: color };
  }
  return { kind: 'none', party: null, fill: null, outline: NEUTRAL };
}

/**
 * The ward number of an IEC ward id: the last three digits of the eight
 * (municipality code, then ward), as the ward layer's WardNo reads; any
 * other id as given.
 */
export function wardNumber(wardId) {
  const value = id(wardId);
  return /^\d{8}$/.test(value) ? String(Number(value.slice(-3))) : value;
}

/**
 * Legend counts: parties by short name, most districts first (then by
 * name), with ties and districts without a result counted apart.
 */
export function tallyDistricts(districts) {
  const parties = new Map();
  let tie = 0;
  let none = 0;
  for (const district of districts) {
    const { kind, party, fill } = districtColor(district);
    if (kind === 'tie') tie++;
    else if (kind === 'none') none++;
    else {
      const entry = parties.get(party) ?? {
        label: party,
        color: fill,
        count: 0,
      };
      entry.count++;
      parties.set(party, entry);
    }
  }
  return {
    parties: [...parties.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    ),
    tie,
    none,
  };
}
