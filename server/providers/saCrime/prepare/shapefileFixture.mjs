/**
 * Test helper: builds synthetic shapefile, shx and dbf bytes. Offline tests
 * only; every shape and row passed in is invented by the test.
 */

/** A closed clockwise ring (shapefile outer orientation) around a box. */
export function box(w, s, e, n) {
  return [
    [w, n],
    [e, n],
    [e, s],
    [w, s],
    [w, n],
  ];
}

function header(type, bodies) {
  const head = Buffer.alloc(100);
  head.writeInt32BE(9994, 0);
  const words =
    50 + bodies.reduce((sum, body) => sum + (8 + body.length) / 2, 0);
  head.writeInt32BE(words, 24);
  head.writeInt32LE(1000, 28);
  head.writeInt32LE(type, 32);
  return head;
}

function assemble(type, bodies) {
  const parts = [header(type, bodies)];
  bodies.forEach((body, i) => {
    const head = Buffer.alloc(8);
    head.writeInt32BE(i + 1, 0);
    head.writeInt32BE(body.length / 2, 4);
    parts.push(head, body);
  });
  return Buffer.concat(parts);
}

/** Polygon shapefile (type 5); a shape is a list of rings, [] is null. */
export function polygonShp(shapes) {
  const bodies = shapes.map((rings) => {
    if (!rings.length) {
      const b = Buffer.alloc(4);
      b.writeInt32LE(0, 0);
      return b;
    }
    const points = rings.flat();
    const b = Buffer.alloc(44 + rings.length * 4 + points.length * 16);
    b.writeInt32LE(5, 0);
    b.writeInt32LE(rings.length, 36);
    b.writeInt32LE(points.length, 40);
    let start = 0;
    rings.forEach((ring, i) => {
      b.writeInt32LE(start, 44 + i * 4);
      start += ring.length;
    });
    const at = 44 + rings.length * 4;
    points.forEach(([x, y], i) => {
      b.writeDoubleLE(x, at + i * 16);
      b.writeDoubleLE(y, at + i * 16 + 8);
    });
    return b;
  });
  return assemble(5, bodies);
}

/** Point shapefile (type 1); a shape is [x, y], or null for a null shape. */
export function pointShp(points) {
  const bodies = points.map((point) => {
    const b = Buffer.alloc(point ? 20 : 4);
    if (point) {
      b.writeInt32LE(1, 0);
      b.writeDoubleLE(point[0], 4);
      b.writeDoubleLE(point[1], 12);
    }
    return b;
  });
  return assemble(1, bodies);
}

/** The index file for a shapefile built by polygonShp or pointShp. */
export function shxFor(shp) {
  const entries = [];
  let offset = 100;
  while (offset < shp.length) {
    const length = shp.readInt32BE(offset + 4) * 2;
    const e = Buffer.alloc(8);
    e.writeInt32BE(offset / 2, 0);
    e.writeInt32BE(length / 2, 4);
    entries.push(e);
    offset += 8 + length;
  }
  const head = Buffer.from(shp.subarray(0, 100));
  head.writeInt32BE(50 + entries.length * 4, 24);
  return Buffer.concat([head, ...entries]);
}

/** dBASE table; `fields` is [[name, length], ...], rows are plain objects. */
export function dbf(fields, rows) {
  const recordLength = 1 + fields.reduce((sum, [, len]) => sum + len, 0);
  const headerLength = 32 + fields.length * 32 + 1;
  const head = Buffer.alloc(headerLength);
  head.writeUInt32LE(rows.length, 4);
  head.writeUInt16LE(headerLength, 8);
  head.writeUInt16LE(recordLength, 10);
  fields.forEach(([name, len], i) => {
    head.write(name, 32 + i * 32, 'latin1');
    head[32 + i * 32 + 16] = len;
  });
  head[headerLength - 1] = 0x0d;
  const body = rows.map((row) =>
    Buffer.concat([
      Buffer.from(' '),
      ...fields.map(([name, len]) =>
        Buffer.from(String(row[name] ?? '').padEnd(len, ' '), 'utf8'),
      ),
    ]),
  );
  return Buffer.concat([head, ...body]);
}
