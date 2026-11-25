import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readDistricts,
  readStations,
  simplifyDistrict,
  writeAtomic,
  writeGeometryCache,
} from './geometry.js';
import { tileKey, tilesFor } from '../tileKeys.js';

// Synthetic fixtures only: every district, ward, station and coordinate here
// is invented. Real IEC / SA-Maps values never appear in tests.

/** A closed clockwise ring (shapefile outer orientation) around a box. */
function box(w, s, e, n) {
  return [
    [w, n],
    [e, n],
    [e, s],
    [w, s],
    [w, n],
  ];
}

function shp(shapes) {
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
  const parts = [Buffer.alloc(100)];
  bodies.forEach((body, i) => {
    const head = Buffer.alloc(8);
    head.writeInt32BE(i + 1, 0);
    head.writeInt32BE(body.length / 2, 4);
    parts.push(head, body);
  });
  return Buffer.concat(parts);
}

function dbf(fields, rows) {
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

/** A stored (uncompressed) zip; unzip() does not check CRCs. */
function zip(entries) {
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

const DISTRICT_FIELDS = [
  ['Province', 12],
  ['Municipali', 20],
  ['MunicCode', 8],
  ['WardId', 8],
  ['VDNumber', 8],
  ['sType', 6],
];

// D1 sits inside one tile; D2 straddles the 28.5 tile edge; D3 is in the
// southern hemisphere's negative-edge tile and has a hole.
const D1 = box(28.1, -26.2, 28.3, -26.1);
const D2 = box(28.4, -26.3, 28.6, -26.1);
const D3 = box(18.1, -33.9, 18.4, -33.6);
// Holes run counter-clockwise, the opposite of outers.
const D3_HOLE = [
  [18.2, -33.8],
  [18.3, -33.8],
  [18.3, -33.7],
  [18.2, -33.7],
  [18.2, -33.8],
];

const DISTRICT_ROWS = [
  {
    Province: 'Testland',
    Municipali: 'Alpha Metro',
    MunicCode: 'TST001',
    WardId: '99999001',
    VDNumber: '99999011',
    sType: 'Urban',
  },
  {
    Province: 'Testland',
    Municipali: 'Alpha Metro',
    MunicCode: 'TST001',
    WardId: '99999001',
    VDNumber: '99999012',
    sType: 'Urban',
  },
  {
    Province: 'Otherland',
    Municipali: 'Beta Local',
    MunicCode: 'OTH002',
    WardId: '99999002',
    VDNumber: '99999021',
    sType: 'Rural',
  },
];

function districtZip({ rows = DISTRICT_ROWS, shapes, extra = [] } = {}) {
  const shapeList = shapes ?? [[D1], [D2], [D3, D3_HOLE]];
  return zip([
    ['__MACOSX/', Buffer.alloc(0)],
    ['__MACOSX/2026/._Test_Districts.shp', Buffer.from('junk')],
    ['__MACOSX/2026/._Test_Districts.dbf', Buffer.from('junk')],
    ['2026/Test_Districts.shp', shp(shapeList)],
    ['2026/Test_Districts.dbf', dbf(DISTRICT_FIELDS, rows)],
    ...extra,
  ]);
}

const STATION_FIELDS = [
  ['PROVINCE', 10],
  ['VOTING_DIS', 8],
  ['VOTING_STA', 30],
  ['LATITUDE', 12],
  ['LONGITUDE', 12],
  ['VS_TYPE', 12],
  ['ADDRESS', 30],
  ['VENUE_DESC', 20],
  ['OWNERSHIP', 20],
];

const STATION_ROWS = [
  {
    VOTING_DIS: '99999011',
    VOTING_STA: 'Invented Hall',
    LATITUDE: '-26.15',
    LONGITUDE: '28.2',
    VS_TYPE: 'Permanent',
    ADDRESS: '1 Made Up Road',
    VENUE_DESC: 'Test Venue Hall',
    OWNERSHIP: 'OWNER-SENTINEL',
  },
  {
    VOTING_DIS: '99999012',
    VOTING_STA: 'Null Island School',
    LATITUDE: '0',
    LONGITUDE: '0',
    VENUE_DESC: 'School',
  },
  {
    VOTING_DIS: '99999021',
    VOTING_STA: 'Overseas Tent',
    LATITUDE: '51.5',
    LONGITUDE: '-0.1',
    VENUE_DESC: 'Tent',
  },
  {
    VOTING_DIS: '99999021',
    VOTING_STA: 'Cape Church',
    LATITUDE: '-33.75',
    LONGITUDE: '18.25',
    VS_TYPE: 'Temporary',
    VENUE_DESC: 'Church',
  },
];

function stationDbf(rows = STATION_ROWS) {
  return dbf(STATION_FIELDS, rows);
}

test('readDistricts reads the shapefile, skipping __MACOSX junk', () => {
  const districts = readDistricts(districtZip());
  assert.equal(districts.length, 3);
  assert.deepEqual(
    districts.map((d) => d.vd),
    ['99999011', '99999012', '99999021'],
  );
  const [a, , c] = districts;
  assert.equal(a.wardId, '99999001');
  assert.equal(a.muniCode, 'TST001');
  assert.equal(a.muniName, 'Alpha Metro');
  assert.equal(a.province, 'Testland');
  assert.equal(a.sType, 'Urban');
  assert.equal(a.rings.length, 1);
  assert.equal(a.rings[0][0].length >= 4, true);
  // The hole is assigned to its outer ring.
  assert.equal(c.rings.length, 1);
  assert.equal(c.rings[0].length, 2);
});

test('readDistricts fails with NO_SHAPEFILE when the zip has none', () => {
  const noShp = zip([
    ['readme.txt', Buffer.from('hi')],
    ['__MACOSX/2026/._Test.shp', Buffer.from('junk')],
  ]);
  assert.throws(() => readDistricts(noShp), { code: 'NO_SHAPEFILE' });
  const noDbf = zip([['2026/Test.shp', shp([[D1]])]]);
  assert.throws(() => readDistricts(noDbf), { code: 'NO_SHAPEFILE' });
});

test('readDistricts fails with COUNT_MISMATCH when shp and dbf disagree', () => {
  assert.throws(() => readDistricts(districtZip({ shapes: [[D1], [D2]] })), {
    code: 'COUNT_MISMATCH',
  });
});

test('readDistricts fails with BAD_VD on a malformed or repeated number', () => {
  const rows = (vd, ward = '99999001') =>
    DISTRICT_ROWS.slice(0, 1).map((row) => ({
      ...row,
      VDNumber: vd,
      WardId: ward,
    }));
  const one = { shapes: [[D1]] };
  for (const bad of ['1234567', '9999901a', '']) {
    assert.throws(
      () => readDistricts(districtZip({ rows: rows(bad), ...one })),
      { code: 'BAD_VD' },
      `vd ${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => readDistricts(districtZip({ rows: rows('99999011', 'x'), ...one })),
    { code: 'BAD_VD' },
  );
  const twice = [rows('99999011')[0], rows('99999011')[0]];
  assert.throws(
    () => readDistricts(districtZip({ rows: twice, shapes: [[D1], [D2]] })),
    { code: 'BAD_VD' },
  );
});

test('readStations drops 0,0, outside-SA and non-finite points and omits OWNERSHIP', () => {
  const stations = readStations(
    stationDbf([
      ...STATION_ROWS,
      { VOTING_DIS: '99999011', VOTING_STA: 'No coords' },
      {
        VOTING_DIS: '99999011',
        VOTING_STA: 'NaN',
        LATITUDE: 'x',
        LONGITUDE: '1',
      },
      {
        VOTING_DIS: '99999011',
        VOTING_STA: 'Far west',
        LATITUDE: '-30',
        LONGITUDE: '15.9',
      },
      {
        VOTING_DIS: '99999011',
        VOTING_STA: 'Far south',
        LATITUDE: '-35.6',
        LONGITUDE: '20',
      },
      {
        VOTING_DIS: '99999011',
        VOTING_STA: 'Far north',
        LATITUDE: '-21.9',
        LONGITUDE: '28',
      },
    ]),
  );
  assert.deepEqual(
    stations.map((s) => s.name),
    ['Invented Hall', 'Cape Church'],
  );
  assert.deepEqual(stations[0], {
    vd: '99999011',
    name: 'Invented Hall',
    venueType: 'Test Venue Hall',
    address: '1 Made Up Road',
    lat: -26.15,
    lon: 28.2,
  });
  assert.equal(JSON.stringify(stations).includes('SENTINEL'), false);
  assert.equal('OWNERSHIP' in stations[0], false);
});

test('simplifyDistrict keeps a valid, rounded ring and at least a triangle', () => {
  const wiggly = [[0, 0]];
  for (let i = 1; i <= 100; i++) wiggly.push([i * 0.0001, 0.00001 * (i % 2)]);
  wiggly.push([0.01, 0.01], [0, 0.01], [0, 0]);
  const out = simplifyDistrict([[wiggly]], 0.0005);
  assert.equal(out.length, 1);
  const ring = out[0][0];
  assert.equal(ring.length >= 3, true);
  assert.equal(ring.length < wiggly.length, true);
  for (const [lon, lat] of ring) {
    assert.equal(lon, Math.round(lon * 1e5) / 1e5);
    assert.equal(lat, Math.round(lat * 1e5) / 1e5);
  }
  // A sliver far below the tolerance still survives as a triangle.
  const tiny = [
    [
      [
        [10, 10],
        [10.00002, 10],
        [10.00002, 10.00002],
        [10, 10],
      ],
    ],
  ];
  const kept = simplifyDistrict(tiny, 0.01);
  assert.equal(kept.length, 1);
  assert.equal(kept[0][0].length >= 3, true);
});

test('tileKey floors on negative edges', () => {
  assert.equal(tileKey(28.2, -26.15), '-26.5_28');
  assert.equal(tileKey(28.5, -26.5), '-26.5_28.5');
  assert.equal(tileKey(-0.1, -0.1), '-0.5_-0.5');
  assert.equal(tileKey(0, 0), '0_0');
  assert.equal(tileKey(18.25, -33.75), '-34_18');
});

test('tilesFor lists every tile a box touches', () => {
  assert.deepEqual(tilesFor([28.1, -26.2, 28.3, -26.1]), ['-26.5_28']);
  assert.deepEqual(tilesFor([28.4, -26.3, 28.6, -26.1]).sort(), [
    '-26.5_28',
    '-26.5_28.5',
  ]);
  assert.equal(tilesFor([27.9, -27.1, 28.6, -25.9]).length, 3 * 4);
});

test('writeGeometryCache writes tiles atomically and a district in every tile it touches', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    const districts = readDistricts(districtZip());
    const stations = readStations(stationDbf());
    // A stale file from a previous run is removed; unrelated files are not.
    await writeFile(path.join(dir, 'stale.txt'), 'keep');
    const summary = await writeGeometryCache(dir, districts, stations, {
      toleranceDeg: 0.000135,
    });
    const tileFiles = (await readdir(path.join(dir, 'tiles'))).sort();
    assert.deepEqual(tileFiles, [
      '-26.5_28.5.json',
      '-26.5_28.json',
      '-34_18.json',
    ]);
    assert.equal(
      (await readdir(path.join(dir, 'stations'))).sort().join(),
      '-26.5_28.json,-34_18.json',
    );
    assert.equal(summary.districts, 3);
    assert.equal(summary.stations, 2);
    assert.equal(summary.tiles, 3);
    assert.equal(summary.bytes > 0, true);
    const read = async (rel) =>
      JSON.parse(await readFile(path.join(dir, rel), 'utf8'));
    const west = (await read('tiles/-26.5_28.json')).districts;
    const east = (await read('tiles/-26.5_28.5.json')).districts;
    assert.deepEqual(west.map((d) => d.vd).sort(), ['99999011', '99999012']);
    assert.deepEqual(
      east.map((d) => d.vd),
      ['99999012'],
    );
    const d2 = east[0];
    assert.deepEqual(Object.keys(d2).sort(), [
      'bbox',
      'muniCode',
      'muniName',
      'rings',
      'sType',
      'vd',
      'wardId',
    ]);
    assert.deepEqual(d2.bbox, [28.4, -26.3, 28.6, -26.1]);
    const cape = await read('stations/-34_18.json');
    assert.equal(cape.stations.length, 1);
    assert.equal(cape.stations[0].name, 'Cape Church');
    // No temp files are left behind, and unrelated files survive.
    for (const sub of ['tiles', 'stations'])
      for (const name of await readdir(path.join(dir, sub)))
        assert.equal(name.endsWith('.json'), true, name);
    assert.equal(await readFile(path.join(dir, 'stale.txt'), 'utf8'), 'keep');

    // A rerun with fewer districts removes the tiles that are no longer produced.
    await writeGeometryCache(dir, districts.slice(0, 1), [], {
      toleranceDeg: 0.000135,
    });
    assert.deepEqual(await readdir(path.join(dir, 'tiles')), ['-26.5_28.json']);
    assert.deepEqual(await readdir(path.join(dir, 'stations')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeGeometryCache stamps geometry.json after the sweep, new on every run', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    const districts = readDistricts(districtZip());
    const options = { toleranceDeg: 0.000135 };
    await writeGeometryCache(dir, districts, [], options);
    const stamp = async () =>
      JSON.parse(await readFile(path.join(dir, 'geometry.json'), 'utf8'));
    const first = await stamp();
    assert.deepEqual(Object.keys(first), ['generatedAt']);
    assert.equal(new Date(first.generatedAt).toISOString(), first.generatedAt);
    await new Promise((r) => setTimeout(r, 5));
    await writeGeometryCache(dir, districts, [], options);
    assert.notEqual((await stamp()).generatedAt, first.generatedAt);
    assert.equal(
      (await readdir(dir)).some((name) => name.endsWith('.tmp')),
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeAtomic never touches the target when the write cannot complete', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    const file = path.join(dir, 'tile.json');
    await writeFile(file, 'old');
    // Block the temp name with a directory: an atomic writer fails there and
    // leaves the target alone; a plain writeFile would overwrite it.
    await mkdir(`${file}.${process.pid}.tmp`);
    await assert.rejects(writeAtomic(file, 'new'));
    assert.equal(await readFile(file, 'utf8'), 'old');
    await rm(`${file}.${process.pid}.tmp`, { recursive: true });
    await writeAtomic(file, 'new');
    assert.equal(await readFile(file, 'utf8'), 'new');
    assert.deepEqual(await readdir(dir), ['tile.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeAtomic removes its temp file when the rename fails', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    const file = path.join(dir, 'tile.json');
    await mkdir(file); // renaming a file over a directory throws
    await assert.rejects(writeAtomic(file, 'new'));
    assert.deepEqual(await readdir(dir), ['tile.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeGeometryCache fails on a blocked tile and leaves no temp files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    const districts = readDistricts(districtZip());
    await mkdir(path.join(dir, 'tiles', '-26.5_28.json'), { recursive: true });
    await assert.rejects(
      writeGeometryCache(dir, districts, [], { toleranceDeg: 0.000135 }),
    );
    for (const name of await readdir(path.join(dir, 'tiles')))
      assert.equal(name.endsWith('.tmp'), false, name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeGeometryCache fails before writing when a district is bad', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    const districts = readDistricts(districtZip());
    await writeGeometryCache(dir, districts, [], { toleranceDeg: 0.000135 });
    const file = path.join(dir, 'tiles', '-26.5_28.json');
    const before = await readFile(file, 'utf8');
    await assert.rejects(
      writeGeometryCache(dir, [{ ...districts[0], rings: null }], [], {
        toleranceDeg: 0.000135,
      }),
    );
    assert.equal(await readFile(file, 'utf8'), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a district emptied by simplification is kept from its rounded source and counted', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    // Smaller than the 5-decimal precision: rounding collapses every point.
    const speck = box(10, -30, 10.000001, -29.999999);
    const zipBytes = zip([
      ['a.shp', shp([[box(28.1, -26.2, 28.3, -26.1)], [speck]])],
      ['a.dbf', dbf(DISTRICT_FIELDS, DISTRICT_ROWS.slice(0, 2))],
    ]);
    const districts = readDistricts(zipBytes);
    const summary = await writeGeometryCache(dir, districts, [], {
      toleranceDeg: 0.000135,
    });
    assert.equal(summary.fallbacks, 1);
    assert.equal(summary.districts, 2);
    const tile = JSON.parse(
      await readFile(
        path.join(dir, 'tiles', `${tileKey(10, -30)}.json`),
        'utf8',
      ),
    );
    const kept = tile.districts.find((d) => d.vd === '99999012');
    assert.ok(kept);
    assert.equal(kept.bbox.every(Number.isFinite), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readDistricts counts null shapes it skips', () => {
  const zipBytes = zip([
    ['a.shp', shp([[D1], []])],
    ['a.dbf', dbf(DISTRICT_FIELDS, DISTRICT_ROWS.slice(0, 2))],
  ]);
  const districts = readDistricts(zipBytes);
  assert.equal(districts.length, 1);
  assert.equal(districts.skipped, 1);
});

test('the stale sweep also removes leftover temp files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vd-geometry-'));
  try {
    const districts = readDistricts(districtZip());
    await mkdir(path.join(dir, 'tiles'), { recursive: true });
    await mkdir(path.join(dir, 'stations'), { recursive: true });
    await writeFile(path.join(dir, 'tiles', '-26.5_28.json.123.tmp'), 'x');
    await writeFile(path.join(dir, 'stations', 'a.json.9.tmp'), 'x');
    await writeGeometryCache(dir, districts, [], { toleranceDeg: 0.000135 });
    for (const sub of ['tiles', 'stations'])
      for (const name of await readdir(path.join(dir, sub)))
        assert.equal(name.endsWith('.tmp'), false, name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bad zips fail with BAD_ZIP or BAD_SHAPEFILE, keeping the cause internal', () => {
  const good = districtZip();
  for (const bad of [
    Buffer.from('not a zip at all, just text'),
    good.subarray(0, good.length - 30),
    good.subarray(0, 40),
    Buffer.alloc(0),
  ])
    assert.throws(() => readDistricts(bad), { code: 'BAD_ZIP' });
  try {
    readDistricts(Buffer.from('garbage garbage garbage garbage'));
  } catch (error) {
    assert.equal(error.message.includes('garbage'), false);
    assert.ok(error.cause);
  }
  const garbageShp = zip([
    ['a.shp', Buffer.alloc(120, 7)],
    ['a.dbf', dbf(DISTRICT_FIELDS, DISTRICT_ROWS.slice(0, 1))],
  ]);
  assert.throws(() => readDistricts(garbageShp), { code: 'BAD_SHAPEFILE' });
  const garbageDbf = zip([
    ['a.shp', shp([[D1]])],
    ['a.dbf', Buffer.alloc(40, 1)],
  ]);
  assert.throws(() => readDistricts(garbageDbf), { code: 'BAD_SHAPEFILE' });
});

test('a zip over 200 MiB is rejected before it is read', () => {
  const huge = Buffer.alloc(200 * 1024 * 1024 + 1);
  assert.throws(() => readDistricts(huge), { code: 'BAD_ZIP' });
});
