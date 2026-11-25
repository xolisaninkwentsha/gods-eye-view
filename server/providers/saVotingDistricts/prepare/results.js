/**
 * Results step of the SA voting-districts prepare script: tally an IEC
 * province CSV per voting district, with the same rules as the ward layer
 * (`saElections/results.js`). Offline only; the server never imports this.
 */

import {
  REQUIRED_COLUMNS,
  addTo,
  csvNumber,
  wardOutcome,
} from '../../saElections/results.js';
import { normalizePartyName } from '../../../../src/layers/saElections/parties.js';

/** More than this many districts in one province CSV is a hostile or wrong file. */
export const MAX_DISTRICTS = 6000;
// Same rule as the shape side (geometry.js): an 8-digit voting district number.
const VD_PATTERN = /^\d{8}$/;

/**
 * Municipality-code prefix to IEC province code. The shapefile's MunicCode
 * is the province's own prefix for local municipalities and a metro's own
 * code for the eight metros (BUF, NMA, MAN, JHB, EKU, TSH, ETH, CPT).
 */
const PROVINCE_BY_PREFIX = Object.freeze({
  EC: 'EC',
  BUF: 'EC',
  NMA: 'EC',
  FS: 'FS',
  MAN: 'FS',
  GT: 'GP',
  JHB: 'GP',
  EKU: 'GP',
  TSH: 'GP',
  KZN: 'KN',
  ETH: 'KN',
  LIM: 'NP',
  MP: 'MP',
  NW: 'NW',
  NC: 'NC',
  WC: 'WP',
  CPT: 'WP',
});

/** IEC province code for a MunicCode such as `EC101`, or null. */
export function provinceOfMunicCode(code) {
  const prefix = String(code ?? '').match(/^[A-Za-z]+/)?.[0];
  return prefix ? (PROVINCE_BY_PREFIX[prefix] ?? null) : null;
}

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Sum a province CSV per voting district: `Map<vd, {wardId, votes, registered,
 * wardCast, prCast}>`. Same columns, party names and dedupe keys as
 * `aggregateProvince`: ward and PR ballots only (DC rows ignored), registered
 * once per `wardId|VotingDistrict`, spoilt once per district and ballot.
 * The district number is trimmed and must be 8 digits; other rows are skipped
 * and counted in `tally.skipped`. A district seen under two ward ids is
 * listed in `tally.conflicts` and gets no further tallying.
 * Throws `csv_header` for a missing column or an empty file, and
 * `TOO_MANY_DISTRICTS` past the cap.
 * @param {AsyncIterable<string[]>} records
 */
export async function tallyDistricts(records) {
  const tally = new Map();
  tally.skipped = 0;
  tally.conflicts = new Set();
  const seenDistricts = new Set();
  const seenSpoilt = new Set();
  let col = null;
  for await (const rec of records) {
    if (col === null) {
      col = {};
      for (const name of REQUIRED_COLUMNS) {
        const at = rec.findIndex((h) => h.trim() === name);
        if (at < 0) throw new Error('csv_header');
        col[name] = at;
      }
      continue;
    }
    const ballot = (rec[col.BallotType] ?? '').trim();
    if (ballot !== 'Ward' && ballot !== 'PR') continue;
    const wardId = (rec[col.Ward] ?? '').replace(/\D/g, '');
    if (wardId === '') continue;
    const vd = (rec[col.VotingDistrict] ?? '').trim();
    if (!VD_PATTERN.test(vd)) {
      tally.skipped++;
      continue;
    }

    let district = tally.get(vd);
    if (district && district.wardId !== wardId) {
      // One district under two wards: its result is ambiguous, so it gets none.
      tally.conflicts.add(vd);
      continue;
    }
    if (!district) {
      if (tally.size >= MAX_DISTRICTS)
        throw fail('TOO_MANY_DISTRICTS', 'csv has too many voting districts');
      district = {
        wardId,
        votes: new Map(),
        registered: 0,
        wardCast: 0,
        prCast: 0,
      };
      tally.set(vd, district);
    }

    const key = `${wardId}|${vd}`;
    if (!seenDistricts.has(key)) {
      seenDistricts.add(key);
      district.registered += csvNumber(rec[col.RegisteredVoters]);
    }
    const cast = ballot === 'Ward' ? 'wardCast' : 'prCast';
    const spoiltKey = `${key}|${ballot}`;
    if (!seenSpoilt.has(spoiltKey)) {
      seenSpoilt.add(spoiltKey);
      district[cast] += csvNumber(rec[col.SpoiltVotes]);
    }
    const valid = csvNumber(rec[col.TotalValidVotes]);
    district[cast] += valid;
    if (ballot === 'Ward')
      addTo(district.votes, normalizePartyName(rec[col.PartyName]), valid);
  }
  if (col === null) throw new Error('csv_header');
  return tally;
}

/**
 * A district's result by exactly the ward rule (`wardOutcome`): winner and
 * runner-up shares of ward-ballot votes, an exact tie has no winner, turnout
 * is the larger of ward or PR cast over registered.
 */
export function districtOutcome(tally) {
  const { winner, runnerUp, tie, margin, turnout } = wardOutcome(tally);
  return {
    winner,
    runnerUp,
    tie,
    margin,
    turnout,
    registered: tally.registered,
  };
}

/** How many shape districts have a MunicCode prefix that maps to no province. */
export function countUnmappedShapes(shapes) {
  let n = 0;
  for (const { muniCode } of shapes) if (!provinceOfMunicCode(muniCode)) n++;
  return n;
}

/**
 * Per province, how the CSV district set lines up with the shape districts
 * whose MunicCode maps to that province: `{both, csvOnly, shapeOnly}`.
 * @param {Map<string, Set<string>>} csvByProvince
 * @param {{vd: string, muniCode: string}[]} shapes
 * @param {readonly string[]} provinces
 */
export function provinceCoverage(csvByProvince, shapes, provinces) {
  const shapeByProvince = new Map(provinces.map((p) => [p, new Set()]));
  for (const { vd, muniCode } of shapes)
    shapeByProvince.get(provinceOfMunicCode(muniCode))?.add(vd);
  const coverage = {};
  for (const province of provinces) {
    const csv = csvByProvince.get(province) ?? new Set();
    const shape = shapeByProvince.get(province);
    let both = 0;
    for (const vd of csv) if (shape.has(vd)) both++;
    coverage[province] = {
      both,
      csvOnly: csv.size - both,
      shapeOnly: shape.size - both,
    };
  }
  return coverage;
}
