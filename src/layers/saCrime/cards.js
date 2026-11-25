/** Card models for a selected SA crime precinct or police station. Pure — no Cesium types. */

import { formatNumber, getLocale, t } from '../../i18n/index.js';
import { HEADLINES, isIndividual } from './categories.js';
import { NEUTRAL, latestTwo } from './records.js';

const LINE_CAP = 90;
const cut = (line) =>
  line.length > LINE_CAP ? `${line.slice(0, LINE_CAP - 1)}…` : line;
const TOP_LINES = 8;
const DASH = '–';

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

const parse = (ym) => {
  const match = /^(\d{4})-(\d{2})$/.exec(ym ?? '');
  const month = match ? Number(match[2]) : 0;
  return month >= 1 && month <= 12 ? { year: match[1], month } : null;
};

/** `Jul–Sep 2026`; `Nov 2025–Jan 2026` across a year; '' when the period is unreadable. */
export function formatPeriod(period) {
  const a = parse(period?.start);
  const b = parse(period?.end);
  if (!a || !b) return '';
  const month = new Intl.DateTimeFormat(getLocale(), {
    month: 'short',
    timeZone: 'UTC',
  });
  const name = (m) => month.format(new Date(Date.UTC(2000, m.month - 1, 1)));
  if (a.year !== b.year) return `${name(a)} ${a.year}–${name(b)} ${b.year}`;
  if (a.month === b.month) return `${name(a)} ${a.year}`;
  return `${name(a)}–${name(b)} ${a.year}`;
}

const signed = (n) =>
  formatNumber(n, { signDisplay: 'exceptZero', maximumFractionDigits: 0 });

function headlineLine(precinct, { code, label }, periods) {
  const name = t(label);
  const [latest, previous] = latestTwo(precinct, code);
  if (latest === null) return t('{label}: –', { label: name });
  const count = formatNumber(latest);
  const before = periods.length > 1 ? formatPeriod(periods.at(-2)) : '';
  if (previous === null || !before)
    return t('{label}: {count}', { label: name, count });
  const delta = signed(latest - previous);
  if (previous === 0)
    return t('{label}: {count} ({delta} vs {period})', {
      label: name,
      count,
      delta,
      period: before,
    });
  const percent = formatNumber((latest - previous) / previous, {
    style: 'percent',
    signDisplay: 'exceptZero',
    maximumFractionDigits: 0,
  });
  return t('{label}: {count} ({delta}, {percent} vs {period})', {
    label: name,
    count,
    delta,
    percent,
    period: before,
  });
}

function yearLine(precinct, category, periods, categories) {
  const headline = HEADLINES.find((h) => h.code === category);
  const label = headline
    ? t(headline.label)
    : (categories.get(category) ?? category);
  const series = precinct.counts[category] ?? [];
  const years = periods
    .map((period, i) => {
      const n = Number.isFinite(series[i]) ? formatNumber(series[i]) : DASH;
      return `${period.end.slice(0, 4)} ${n}`;
    })
    .join(' · ');
  return t('{label} by year: {years}', { label, years });
}

function topLines(precinct, categories) {
  const rows = [];
  for (const code of Object.keys(precinct.counts)) {
    if (!isIndividual(code)) continue;
    const [latest] = latestTwo(precinct, code);
    if (latest > 0)
      rows.push({ name: categories.get(code) ?? code, n: latest });
  }
  rows.sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  // Offence names are SAPS's own wording and are not translated.
  return rows.slice(0, TOP_LINES).map((r) => `${r.name} ${formatNumber(r.n)}`);
}

// Names, district and province come from the cache and are untrusted: each is
// only ever a line of plain text in the card.

/** The card for one precinct, from records.js's normalised form. */
export function buildPrecinctCard(precinct, { category, periods, categories }) {
  const period = formatPeriod(periods.at(-1));
  const source = t('SAPS crime statistics, {period} · counts, not rates', {
    period,
  });
  const details = [];
  if (!precinct.counts) {
    details.push(
      t('No statistics for this precinct in the {period} release', { period }),
    );
  } else {
    const place = [precinct.district, precinct.province]
      .filter(Boolean)
      .join(' · ');
    if (place) details.push(place);
    for (const headline of HEADLINES)
      details.push(headlineLine(precinct, headline, periods));
    details.push(yearLine(precinct, category, periods, categories));
    const top = topLines(precinct, categories);
    if (top.length) details.push(t('Top this quarter:'), ...top);
  }
  details.push(source);
  return entry(
    `sa-crime-precinct-card:${precinct.id}`,
    t('{name} police precinct', { name: precinct.name }),
    details,
    NEUTRAL,
  );
}

/** The card for one police station: its name only. */
export function buildStationCard(station) {
  return entry(
    `sa-crime-station-card:${station.id}`,
    t('{name} police station', { name: station.name }),
    [],
    NEUTRAL,
  );
}
