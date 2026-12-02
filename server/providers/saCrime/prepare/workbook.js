/**
 * SAPS "Detailed Stats" workbook reader for the SA crime prepare step.
 * Offline only; the server never imports this.
 *
 * Reads the `RAW Data` sheet into periods, categories and per-station counts.
 * Anything that drifts (renamed sheet, missing headings, no period columns,
 * a missing headline code, out-of-order periods, no numeric counts) fails with a `.code` rather than producing an
 * empty cache. Error messages carry codes and counts only, never a station
 * name or a count for one station.
 */
import { HEADLINE_CODES } from '../headlines.js';
import { readXlsxSheet } from './xlsx.js';

const SHEET = 'RAW Data';
const HEADING_ROWS = 10;
const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const PERIOD = /^([A-Za-z]+) (\d{4}) to ([A-Za-z]+) (\d{4})$/;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Normalised station name used to join the workbook to boundaries. */
export function stationKey(name) {
  return String(name)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

const collapse = (value) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

function monthOf(name, year) {
  const m = MONTHS.indexOf(name.toLowerCase());
  return m < 0 ? null : `${year}-${String(m + 1).padStart(2, '0')}`;
}

function periodOf(heading) {
  const m = PERIOD.exec(collapse(heading));
  if (!m) return null;
  const start = monthOf(m[1], m[2]);
  const end = monthOf(m[3], m[4]);
  return start && end ? { start, end } : null;
}

const monthIndex = (ym) =>
  Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5)) - 1;

/**
 * The layer takes the last period as latest and the one before as its base,
 * so the columns must run oldest to newest, share one span, and end a year
 * apart (the same quarter a year earlier). Reasons only, no data values.
 */
function checkPeriods(periods) {
  for (let i = 1; i < periods.length; i++)
    if (periods[i].start <= periods[i - 1].start)
      throw fail('NO_PERIODS', 'period columns are not in ascending order');
  const span = (p) => monthIndex(p.end) - monthIndex(p.start) + 1;
  const first = span(periods[0]);
  if (first < 1 || periods.some((p) => span(p) !== first))
    throw fail('NO_PERIODS', 'period columns do not all span the same months');
  const [prev, last] = periods.slice(-2);
  if (monthIndex(last.start) - monthIndex(prev.start) !== 12)
    throw fail(
      'NO_PERIODS',
      'the last two periods are not 12 months apart (same quarter a year earlier)',
    );
}

const count = (v) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

function findHeadings(rows) {
  for (let r = 0; r < Math.min(HEADING_ROWS, rows.length); r++) {
    const row = rows[r];
    if (!row) continue;
    const at = new Map();
    row.forEach((cell, c) => {
      const key = collapse(cell).toLowerCase();
      if (key && !at.has(key)) at.set(key, c);
    });
    if (!['comp level', 'station', 'crime_category'].every((k) => at.has(k)))
      continue;
    const missing = ['district', 'province', 'code'].filter((k) => !at.has(k));
    if (missing.length)
      throw fail('NO_HEADINGS', `heading row lacks ${missing.join(', ')}`);
    return {
      index: r,
      level: at.get('comp level'),
      station: at.get('station'),
      district: at.get('district'),
      province: at.get('province'),
      category: at.get('crime_category'),
      code: at.get('code'),
      row,
    };
  }
  throw fail(
    'NO_HEADINGS',
    `no heading row with Comp level, Station and Crime_Category in rows 1-${HEADING_ROWS}`,
  );
}

const text = (v) => (typeof v === 'string' ? v : '');

/**
 * Read the workbook. Returns { periods, categories, stations, skipped }.
 * Rows without a station-level Comp level or a string Station count as
 * `skipped.notStation`; station rows with no usable category name or code
 * count as `skipped.noCategory`; a repeated station and code counts as
 * `skipped.duplicate` and keeps the first row.
 */
export function readCrimeWorkbook(buffer) {
  const { rows } = readXlsxSheet(buffer, SHEET);
  const h = findHeadings(rows);

  const periods = [];
  const periodColumns = [];
  h.row.forEach((cell, c) => {
    const period = periodOf(cell);
    if (!period) return;
    periods.push(period);
    periodColumns.push(c);
  });
  if (periods.length < 2)
    throw fail('NO_PERIODS', `found ${periods.length} period columns, need 2+`);
  checkPeriods(periods);

  const categories = [];
  const seen = new Set();
  const stations = new Map();
  const skipped = { notStation: 0, noCategory: 0, duplicate: 0 };

  for (let r = h.index + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;
    const station = text(row[h.station]);
    if (collapse(row[h.level]).toLowerCase() !== 'station' || !station.trim()) {
      skipped.notStation++;
      continue;
    }
    const name = text(row[h.category]);
    const rawCode = row[h.code];
    const code =
      typeof rawCode === 'number' || typeof rawCode === 'string'
        ? String(rawCode).trim()
        : '';
    if (!name.trim() || !code) {
      skipped.noCategory++;
      continue;
    }
    if (!seen.has(code)) {
      seen.add(code);
      categories.push({ code, name });
    }
    const key = stationKey(station);
    let entry = stations.get(key);
    if (!entry) {
      entry = {
        name: station,
        district: text(row[h.district]),
        province: text(row[h.province]),
        counts: {},
      };
      stations.set(key, entry);
    }
    if (Object.hasOwn(entry.counts, code)) {
      skipped.duplicate++;
      continue;
    }
    entry.counts[code] = periodColumns.map((c) => count(row[c]));
  }

  const missing = HEADLINE_CODES.filter((code) => !seen.has(code));
  if (missing.length)
    throw fail(
      'MISSING_HEADLINE',
      `missing headline codes: ${missing.join(', ')}`,
    );
  const last = periods.length - 1;
  const anyCount = [...stations.values()].some((entry) =>
    HEADLINE_CODES.some((code) => Number.isFinite(entry.counts[code]?.[last])),
  );
  if (!anyCount)
    throw fail('NO_COUNTS', 'no station has a numeric latest-period count');
  return { periods, categories, stations, skipped };
}
