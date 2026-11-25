/** Card models for a selected voting district or voting station. Pure — no Cesium types. */

import { formatNumber, t } from '../../i18n/index.js';
import { partyStyle } from '../saElections/parties.js';
import { districtColor, NEUTRAL, wardNumber } from './records.js';

const LINE_CAP = 90;
const cut = (line) =>
  line.length > LINE_CAP ? `${line.slice(0, LINE_CAP - 1)}…` : line;

const ONE_DIGIT = Object.freeze({
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const pct = (share) => formatNumber(share, { style: 'percent', ...ONE_DIGIT });

/**
 * Urban or rural in the viewer's language, under the "voting district"
 * context so neither takes another feature's translation; null for any other
 * value the cache holds.
 */
export function settlementLabel(sType) {
  const value = typeof sType === 'string' ? sType.trim().toLowerCase() : '';
  if (value === 'urban') return t('Urban', { context: 'voting district' });
  if (value === 'rural') return t('Rural', { context: 'voting district' });
  return null;
}

function entry(id, title, details, accent) {
  return {
    id,
    selected: true,
    interactive: false,
    title: cut(title),
    details: details.map(cut),
    accent,
    priority: Number.MAX_SAFE_INTEGER,
    gapPx: 15,
    verticalOnly: true,
    placement: 'above',
  };
}

// Municipality, station name, venue and address come from the cache and are
// untrusted: each is only ever a line of plain text in the card.

/** The card for one district, from records.js's normalised form. */
export function buildVotingDistrictCard(district) {
  const details = [];
  const ward = district.wardId
    ? t('Ward {ward}', { ward: wardNumber(district.wardId) })
    : '';
  const place = [district.muniName, ward].filter(Boolean).join(' · ');
  if (place) details.push(place);
  const settlement = settlementLabel(district.sType);
  if (settlement) details.push(settlement);
  const { result } = district;
  if (result?.tie) details.push(t('Tie'));
  else if (result?.winner) {
    const { winner, runnerUp } = result;
    details.push(`${partyStyle(winner.party).short} ${pct(winner.share)}`);
    if (runnerUp)
      details.push(
        t('Runner-up {party} {share}', {
          party: partyStyle(runnerUp.party).short,
          share: pct(runnerUp.share),
        }),
      );
  } else details.push(t('No result for this voting district'));
  if (result) {
    // The ward layer's own message: the same percentage, translated once.
    if (Number.isFinite(result.turnout))
      details.push(t('Turnout {share}', { share: pct(result.turnout) }));
    if (Number.isFinite(result.registered))
      details.push(
        t('{n} registered voters', { n: formatNumber(result.registered) }),
      );
  }
  details.push(t('IEC 2026 results · boundaries via SA-Maps'));
  return entry(
    `sa-voting-district-card:${district.vd}`,
    t('Voting district {vd}', { vd: district.vd }),
    details,
    districtColor(district).fill ?? NEUTRAL,
  );
}

/** The card for one voting station: name, venue type, address and its district. */
export function buildVotingStationCard(station) {
  const details = [station.venueType, station.address].filter(Boolean);
  if (station.vd) details.push(t('Voting district {vd}', { vd: station.vd }));
  return entry(
    `sa-voting-station-card:${station.key}`,
    station.name || t('Unnamed station', { context: 'voting station' }),
    details,
    NEUTRAL,
  );
}
