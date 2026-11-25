/** The SA crime legend: classes with their labels, colours and precinct counts. */

import { formatNumber, msg, t } from '../../i18n/index.js';
import { CHANGE_COLORS, COUNT_COLORS, NEUTRAL, latestTwo } from './records.js';

const CHANGE_LABELS = [
  ['down-20', msg('Down 20%+')],
  ['down-5', msg('Down 5–20%')],
  ['flat', msg('Within 5%')],
  ['up-5', msg('Up 5–20%')],
  ['up-20', msg('Up 20%+')],
  ['too-few', msg('Too few to compare')],
];

/**
 * Legend entries `{label, color, count}` from `classify`'s result: only the
 * classes that hold precincts, in order, then "No statistics" for precincts
 * without counts or without a value for the category. The counts sum to
 * `precincts.length`.
 * @param {'count'|'change'} show
 */
export function legendFor(classified, { show, precincts, category }) {
  const byClass = new Map();
  let none = 0;
  for (const p of precincts) {
    const drawn = classified.byId.get(p.id) ?? null;
    if (!drawn || drawn.cls === null || drawn.cls === 'none') {
      none++;
      continue;
    }
    const group = byClass.get(drawn.cls) ?? {
      count: 0,
      min: Infinity,
      max: -Infinity,
    };
    group.count++;
    const [latest] = latestTwo(p, category);
    if (latest !== null) {
      group.min = Math.min(group.min, latest);
      group.max = Math.max(group.max, latest);
    }
    byClass.set(drawn.cls, group);
  }
  const entries = [];
  if (show === 'change') {
    for (const [cls, label] of CHANGE_LABELS) {
      const group = byClass.get(cls);
      if (group)
        entries.push({
          label: t(label),
          color: CHANGE_COLORS[cls],
          count: group.count,
        });
    }
  } else {
    for (let cls = 0; cls < COUNT_COLORS.length; cls++) {
      const group = byClass.get(cls);
      if (!group) continue;
      const low = formatNumber(group.min);
      const high = formatNumber(group.max);
      entries.push({
        label: cls === 0 || low === high ? low : `${low}–${high}`,
        color: COUNT_COLORS[cls],
        count: group.count,
      });
    }
  }
  if (none)
    entries.push({ label: t('No statistics'), color: NEUTRAL, count: none });
  return entries;
}
