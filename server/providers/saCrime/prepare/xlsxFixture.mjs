/**
 * Test helper: builds stored-zip XLSX bytes from plain JavaScript values.
 * Offline tests only; nothing here reads or writes a real workbook.
 *
 * buildXlsx({ sheets: [{ name, state?, rows }], sharedStrings?, extraParts?,
 *             absoluteTargets? })
 *
 * `rows` is an array of rows (row number is index + 1; a hole is an absent
 * row) and each row an array of cell specs (column is index; a hole or null
 * is an empty cell):
 *   number            numeric cell
 *   string            shared string (escaped, added to the table once)
 *   { s: text }       the same, explicit
 *   { si: xml }       shared string from raw <si> inner XML (rich text, rPh)
 *   { inline: text }  inline string; { inlineXml: xml } for raw <is> inner XML
 *   { str: text }     formula string (t="str")
 *   { bool: true }    boolean cell
 *   { err: '#N/A' }   error cell
 *   { raw: xml }      a <c> element written verbatim
 * `sharedStrings` is raw <si> inner XML entries placed before the generated
 * ones, so a test can index them directly with { sst: n }.
 */
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

export function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function columnName(index) {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function textElement(text) {
  return `<t xml:space="preserve">${escapeXml(text)}</t>`;
}

function cellXml(spec, ref, shared) {
  if (spec === null || spec === undefined) return '';
  if (typeof spec === 'number') return `<c r="${ref}"><v>${spec}</v></c>`;
  if (typeof spec === 'string') spec = { s: spec };
  if (spec.raw !== undefined) return spec.raw;
  if (spec.s !== undefined)
    return `<c r="${ref}" t="s"><v>${shared(`<si>${textElement(spec.s)}</si>`)}</v></c>`;
  if (spec.si !== undefined)
    return `<c r="${ref}" t="s"><v>${shared(`<si>${spec.si}</si>`)}</v></c>`;
  if (spec.sst !== undefined)
    return `<c r="${ref}" t="s"><v>${spec.sst}</v></c>`;
  if (spec.inline !== undefined)
    return `<c r="${ref}" t="inlineStr"><is>${textElement(spec.inline)}</is></c>`;
  if (spec.inlineXml !== undefined)
    return `<c r="${ref}" t="inlineStr"><is>${spec.inlineXml}</is></c>`;
  if (spec.str !== undefined)
    return `<c r="${ref}" t="str"><f>A1</f><v>${escapeXml(spec.str)}</v></c>`;
  if (spec.bool !== undefined)
    return `<c r="${ref}" t="b"><v>${spec.bool ? 1 : 0}</v></c>`;
  if (spec.err !== undefined)
    return `<c r="${ref}" t="e"><v>${escapeXml(spec.err)}</v></c>`;
  throw new Error(`xlsxFixture: unknown cell spec ${JSON.stringify(spec)}`);
}

export function buildXlsx({
  sheets,
  sharedStrings = [],
  extraParts = {},
  absoluteTargets = false,
}) {
  const table = sharedStrings.map((xml) => `<si>${xml}</si>`);
  const index = new Map();
  const shared = (siXml) => {
    if (!index.has(siXml)) {
      index.set(siXml, table.length);
      table.push(siXml);
    }
    return index.get(siXml);
  };

  const sheetParts = sheets.map(({ rows }) => {
    const out = [];
    rows.forEach((row, r) => {
      if (!row) return;
      const cells = [];
      row.forEach((spec, c) => {
        const xml = cellXml(spec, `${columnName(c)}${r + 1}`, shared);
        if (xml) cells.push(xml);
      });
      out.push(`<row r="${r + 1}">${cells.join('')}</row>`);
    });
    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      `<sheetData>${out.join('')}</sheetData></worksheet>`
    );
  });

  const sheetTags = sheets.map(({ name, state }, i) => {
    const stateAttr = state ? ` state="${state}"` : '';
    return `<sheet name="${escapeXml(name)}" sheetId="${i + 1}"${stateAttr} r:id="rId${i + 1}"/>`;
  });
  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheetTags.join('')}</sheets></workbook>`;
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ` +
          `Target="${absoluteTargets ? '/xl/' : ''}worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('') +
    '</Relationships>';

  const entries = [
    ['[Content_Types].xml', Buffer.from('<Types/>')],
    ['xl/workbook.xml', Buffer.from(workbook)],
    ['xl/_rels/workbook.xml.rels', Buffer.from(rels)],
    ...sheetParts.map((xml, i) => [
      `xl/worksheets/sheet${i + 1}.xml`,
      Buffer.from(xml),
    ]),
  ];
  if (table.length)
    entries.push([
      'xl/sharedStrings.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${table.length}" uniqueCount="${table.length}">` +
          `${table.join('')}</sst>`,
      ),
    ]);
  for (const [name, data] of Object.entries(extraParts))
    entries.push([name, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
  return zip(entries);
}
