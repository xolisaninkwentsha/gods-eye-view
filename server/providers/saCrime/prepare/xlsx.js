/**
 * A minimal, dependency-free XLSX/XLSM sheet reader for the SA crime prepare
 * step. Offline only; the server never imports this.
 *
 * It reads one sheet into a sparse row array and nothing else: no styles, no
 * dates, no formulas. The zip layer is `unzip` from
 * `scripts/build-admin-packs.mjs` (importing that module has no side effects).
 */
import path from 'node:path';
import { unzip } from '../../../../scripts/build-admin-packs.mjs';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decode the five XML entities and numeric character references. */
function decode(text) {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (m, e) => {
      if (e[0] !== '#') return ENTITIES[e];
      const code =
        e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    },
  );
}

/** Attribute map of one start tag's attribute text, with decoded values. */
function attributes(text) {
  const out = {};
  for (const m of text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
    out[m[1]] = decode(m[2] ?? m[3]);
  return out;
}

/** Every `<t>` text in a fragment, joined; `<rPh>` phonetic runs are ignored. */
function joinText(xml) {
  const clean = xml.replace(/<rPh\b[^>]*?(?:\/>|>[\s\S]*?<\/rPh>)/g, '');
  let out = '';
  for (const m of clean.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g))
    out += decode(m[1]);
  return out;
}

function readSharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  for (const m of xml.matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g))
    out.push(joinText(m[1] ?? ''));
  return out;
}

/** 0-based column index of a cell reference such as `AA12`. */
function columnIndex(ref) {
  let n = 0;
  for (const ch of ref.match(/^[A-Za-z]+/)?.[0] ?? '')
    n = n * 26 + (ch.toUpperCase().charCodeAt(0) - 64);
  return n - 1;
}

function cellValue(attrs, inner, shared) {
  const type = attrs.t;
  if (type === 'inlineStr') {
    const is = inner.match(/<is\b[^>]*>([\s\S]*?)<\/is>/);
    return is ? joinText(is[1]) : undefined;
  }
  const v = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
  if (!v) return undefined;
  const raw = decode(v[1]);
  if (type === 's') return shared[Number(raw)];
  if (type === 'str' || type === 'd') return raw;
  if (type === 'e') return null;
  if (raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function readSheetRows(xml, shared) {
  const rows = [];
  let previous = -1;
  for (const row of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowAttrs = attributes(row[1]);
    const rowIndex = rowAttrs.r ? Number(rowAttrs.r) - 1 : previous + 1;
    previous = rowIndex;
    let nextColumn = 0;
    for (const c of (row[2] ?? '').matchAll(
      /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
    )) {
      const attrs = attributes(c[1]);
      const column = attrs.r ? columnIndex(attrs.r) : nextColumn;
      nextColumn = column + 1;
      const value = cellValue(attrs, c[2] ?? '', shared);
      if (value === undefined || !Number.isFinite(rowIndex) || rowIndex < 0)
        continue;
      (rows[rowIndex] ??= [])[column] = value;
    }
  }
  return rows;
}

const norm = (s) => s.trim().toLowerCase();

/**
 * Read one worksheet. `rows[rowNumber - 1]` is a sparse array indexed by
 * column (A = 0, AA = 26); rows and cells that are empty stay holes.
 * Throws errors with `.code` NO_WORKBOOK or NO_RAW_SHEET.
 */
export function readXlsxSheet(buffer, sheetName) {
  let parts;
  try {
    parts = unzip(buffer);
  } catch (err) {
    throw fail('NO_WORKBOOK', `not an XLSX file (${err.message})`);
  }
  const text = (name) => parts.get(name)?.toString('utf8');
  const workbook = text('xl/workbook.xml');
  if (workbook === undefined)
    throw fail('NO_WORKBOOK', 'xl/workbook.xml is missing');

  const wanted = norm(String(sheetName));
  let relId = null;
  for (const m of workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const attrs = attributes(m[1]);
    if (attrs.name !== undefined && norm(attrs.name) === wanted) {
      relId = Object.entries(attrs).find(([k]) => /(^|:)id$/.test(k))?.[1];
      break;
    }
  }
  if (!relId) throw fail('NO_RAW_SHEET', 'sheet not found in the workbook');

  let target = null;
  for (const m of (text('xl/_rels/workbook.xml.rels') ?? '').matchAll(
    /<Relationship\b([^>]*?)\/?>/g,
  )) {
    const attrs = attributes(m[1]);
    if (attrs.Id === relId) target = attrs.Target;
  }
  if (!target) throw fail('NO_RAW_SHEET', 'sheet relationship is missing');
  const file = target.startsWith('/')
    ? target.slice(1)
    : path.posix.normalize(`xl/${target}`);
  const sheetXml = text(file);
  if (sheetXml === undefined)
    throw fail('NO_RAW_SHEET', 'sheet part is missing from the archive');

  const shared = readSharedStrings(text('xl/sharedStrings.xml'));
  return { rows: readSheetRows(sheetXml, shared) };
}
