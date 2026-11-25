/** Card model for a selected SA air quality station. Pure — no Cesium types, no link opening. */

import { formatNumber, t } from '../../i18n/index.js';
import { formatSastTime } from '../saWeather/cards.js';
import {
  classifyStation,
  NO_RECENT_PM25,
  pm25Category,
  truncatePm25,
} from './records.js';

const LINE_CAP = 90;
const cut = (line) =>
  line.length > LINE_CAP ? `${line.slice(0, LINE_CAP - 1)}…` : line;
const MAX_LICENCE_LINES = 3;

// Station text comes from upstream and is untrusted: it is only ever put in
// a line of plain text, and a link is made only from an https URL.
const text = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : '');

/**
 * PM2.5 to one decimal, truncated as its category is (35.46 shows 35.4,
 * Moderate), in the viewer's locale.
 */
const PM25_DIGITS = Object.freeze({
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const shownPm25 = (value) => formatNumber(truncatePm25(value), PM25_DIGITS);

/**
 * A gas or PM10 value to 3 significant figures in the viewer's locale: free of
 * float noise, 0.0004 ppm stays 0.0004, and never in exponent notation.
 */
const GAS_DIGITS = Object.freeze({ maximumSignificantDigits: 3 });
const shown = (value) => formatNumber(value, GAS_DIGITS);

/** The URL when it is an absolute https one; else ''. */
export function httpsUrl(value) {
  try {
    const url = new URL(text(value));
    return url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

/**
 * The card for one station at `nowMs`; the layer attaches the click-through.
 * `link` is the first licence URL that is https, or null.
 */
export function buildSaAirQualityCard(station, nowMs) {
  const cls = classifyStation(station, nowMs);
  const { readings } = station;
  const details = [];
  const provider = text(station.provider);
  // Labelled: most stations carry no licence line, and a bare "South Africa"
  // (the national network's name) reads as the country.
  if (provider) details.push(t('Provider: {name}', { name: provider }));
  details.push(
    station.isMonitor ? t('Reference monitor') : t('Low-cost sensor'),
  );

  // A value with no category (below −5) is no usable reading.
  const pm25 =
    readings.pm25 && pm25Category(readings.pm25.value) ? readings.pm25 : null;
  if (pm25) {
    const values = { value: shownPm25(pm25.value), units: pm25.units };
    details.push(
      cls === NO_RECENT_PM25
        ? t('PM2.5 {value} {units} · too old to colour', values)
        : t('PM2.5 {value} {units} · {category}', {
            ...values,
            category: cls.label(),
          }),
    );
  } else {
    details.push(NO_RECENT_PM25.label());
  }
  for (const [key, label] of [
    ['pm10', 'PM10'],
    ['no2', 'NO₂'],
    ['o3', 'O₃'],
  ]) {
    const r = readings[key];
    if (r) details.push(`${label} ${shown(r.value)} ${r.units}`);
  }
  // The headline is PM2.5, so its time is shown even when another reading is
  // newer; with no PM2.5, the newest reading's time is.
  const newest =
    pm25 ??
    Object.values(readings).reduce(
      (a, b) => (a && Date.parse(a.at) >= Date.parse(b.at) ? a : b),
      null,
    );
  if (newest)
    details.push(
      t('Measured {time} SAST', {
        time: formatSastTime(Date.parse(newest.at)),
      }),
    );

  let link = null;
  const seen = new Set();
  for (const licence of station.licences) {
    const line = text(licence.attribution) || text(licence.name);
    if (!line || seen.has(line) || seen.size >= MAX_LICENCE_LINES) continue;
    seen.add(line);
    const url = httpsUrl(licence.url);
    if (url && !link) link = url;
    details.push(url && url === link ? `${line} ↗` : line);
  }
  details.push(
    t('Latest hourly reading; the categories are US EPA 24-hour breakpoints'),
  );
  details.push(t('Data via OpenAQ'));

  return {
    id: `sa-air-quality-card:${station.id}`,
    selected: true,
    interactive: false,
    title: cut(text(station.name) || t('Unnamed station')),
    details: details.map(cut),
    accent: cls.color,
    priority: Number.MAX_SAFE_INTEGER,
    gapPx: 15,
    verticalOnly: true,
    placement: 'above',
    link,
  };
}
