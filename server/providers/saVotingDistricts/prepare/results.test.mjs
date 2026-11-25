import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateProvince,
  csvRecords,
  wardOutcome,
} from '../../saElections/results.js';
import {
  MAX_DISTRICTS,
  districtOutcome,
  provinceOfMunicCode,
  countUnmappedShapes,
  provinceCoverage,
  tallyDistricts,
} from './results.js';

// Synthetic rows only: every ward, district, party and count is invented.

const HEADER =
  'Municipality,Ward,VotingDistrict,RegisteredVoters,BallotType,SpoiltVotes,PartyName,TotalValidVotes';

async function* lines(rows) {
  for (const row of [HEADER, ...rows]) yield row;
}
const records = (rows) => csvRecords(lines(rows));
const row = (ward, vd, reg, ballot, spoilt, party, valid) =>
  `ABC - Test Muni,${ward},${vd},${reg},${ballot},${spoilt},${party},${valid}`;

test('registered counts once per district across ward and PR rows', async () => {
  const tally = await tallyDistricts(
    records([
      row('11111001', '90000001', 100, 'Ward', 2, 'ALPHA', 30),
      row('11111001', '90000001', 100, 'Ward', 2, 'BETA', 20),
      row('11111001', '90000001', 100, 'PR', 1, 'ALPHA', 40),
      row('11111001', '90000001', 100, 'PR', 1, 'BETA', 10),
    ]),
  );
  assert.equal(tally.size, 1);
  const d = tally.get('90000001');
  assert.equal(d.wardId, '11111001');
  assert.equal(d.registered, 100);
  assert.deepEqual(
    [...d.votes],
    [
      ['ALPHA', 30],
      ['BETA', 20],
    ],
  );
});

test('spoilt votes count once per district and ballot', async () => {
  const tally = await tallyDistricts(
    records([
      row('11111001', '90000001', 100, 'Ward', 5, 'ALPHA', 30),
      row('11111001', '90000001', 100, 'Ward', 5, 'BETA', 20),
      row('11111001', '90000001', 100, 'PR', 7, 'ALPHA', 40),
      row('11111001', '90000001', 100, 'PR', 7, 'BETA', 10),
    ]),
  );
  const d = tally.get('90000001');
  assert.equal(d.wardCast, 5 + 30 + 20);
  assert.equal(d.prCast, 7 + 40 + 10);
});

test('DC ballots and other ballot types are ignored', async () => {
  const tally = await tallyDistricts(
    records([
      row('11111001', '90000001', 100, 'Ward', 0, 'ALPHA', 30),
      row('11111001', '90000001', 100, 'DC 40%', 3, 'GAMMA', 999),
      row('11111001', '90000002', 50, 'DC 40%', 3, 'GAMMA', 999),
    ]),
  );
  assert.deepEqual([...tally.keys()], ['90000001']);
  const d = tally.get('90000001');
  assert.deepEqual([...d.votes], [['ALPHA', 30]]);
  assert.equal(d.prCast, 0);
  assert.equal(d.wardCast, 30);
});

test('rows without a ward or a district are skipped', async () => {
  const tally = await tallyDistricts(
    records([
      row('', '90000001', 100, 'Ward', 0, 'ALPHA', 30),
      row('11111001', '', 100, 'Ward', 0, 'ALPHA', 30),
    ]),
  );
  assert.equal(tally.size, 0);
});

test('an exact tie has no winner', async () => {
  const tally = await tallyDistricts(
    records([
      row('11111001', '90000001', 100, 'Ward', 0, 'ALPHA', 25),
      row('11111001', '90000001', 100, 'Ward', 0, 'BETA', 25),
      row('11111001', '90000001', 100, 'Ward', 0, 'GAMMA', 10),
    ]),
  );
  const out = districtOutcome(tally.get('90000001'));
  assert.equal(out.tie, true);
  assert.equal(out.winner, null);
  assert.equal(out.runnerUp.votes, 25);
  assert.equal(out.registered, 100);
});

test('turnout is the larger of ward or PR cast over registered', async () => {
  const wardBigger = districtOutcome(
    (
      await tallyDistricts(
        records([
          row('11111001', '90000001', 200, 'Ward', 10, 'ALPHA', 90),
          row('11111001', '90000001', 200, 'PR', 0, 'ALPHA', 50),
        ]),
      )
    ).get('90000001'),
  );
  assert.equal(wardBigger.turnout, 0.5);
  const prBigger = districtOutcome(
    (
      await tallyDistricts(
        records([
          row('11111001', '90000001', 200, 'Ward', 0, 'ALPHA', 50),
          row('11111001', '90000001', 200, 'PR', 20, 'ALPHA', 80),
        ]),
      )
    ).get('90000001'),
  );
  assert.equal(prBigger.turnout, 0.5);
  const none = districtOutcome({
    wardId: '1',
    votes: new Map(),
    registered: 0,
    wardCast: 4,
    prCast: 0,
  });
  assert.equal(none.turnout, null);
  assert.equal(none.winner, null);
});

test('outcome has exactly the documented keys', () => {
  const out = districtOutcome({
    wardId: '1',
    votes: new Map([['ALPHA', 3]]),
    registered: 10,
    wardCast: 3,
    prCast: 0,
  });
  assert.deepEqual(Object.keys(out).sort(), [
    'margin',
    'registered',
    'runnerUp',
    'tie',
    'turnout',
    'winner',
  ]);
  assert.equal(out.winner.party, 'ALPHA');
  assert.equal(out.winner.share, 1);
});

test('parity with aggregateProvince and wardOutcome for a one-district ward', async () => {
  const sets = {
    decided: [
      row('11111001', '90000001', 120, 'Ward', 3, 'ALPHA', 40),
      row('11111001', '90000001', 120, 'Ward', 3, 'BETA', 25),
      row('11111001', '90000001', 120, 'Ward', 3, 'GAMMA', 5),
      row('11111001', '90000001', 120, 'PR', 2, 'ALPHA', 30),
      row('11111001', '90000001', 120, 'PR', 2, 'BETA', 50),
      row('11111001', '90000001', 120, 'DC 40%', 9, 'ALPHA', 77),
    ],
    tied: [
      row('11111002', '90000002', 80, 'Ward', 1, 'ALPHA', 20),
      row('11111002', '90000002', 80, 'Ward', 1, 'BETA', 20),
      row('11111002', '90000002', 80, 'PR', 4, 'GAMMA', 60),
    ],
    prHeavier: [
      row('11111003', '90000003', 60, 'Ward', 0, 'ALPHA', 10),
      row('11111003', '90000003', 60, 'PR', 6, 'ALPHA', 30),
    ],
  };
  for (const rows of Object.values(sets)) {
    const wards = (await aggregateProvince(records(rows))).wards;
    assert.equal(wards.size, 1);
    const [wardId, ward] = [...wards][0];
    const expected = wardOutcome(ward);
    const vd = rows[0].split(',')[2];
    const got = districtOutcome((await tallyDistricts(records(rows))).get(vd));
    assert.equal(wardId, rows[0].split(',')[1]);
    assert.deepEqual(got.winner, expected.winner);
    assert.deepEqual(got.runnerUp, expected.runnerUp);
    assert.equal(got.tie, expected.tie);
    assert.equal(got.margin, expected.margin);
    assert.equal(got.turnout, expected.turnout);
    assert.equal(got.registered, ward.registered);
  }
});

test('a header without a required column fails with csv_header', async () => {
  async function* bad() {
    yield 'Municipality,Ward,VotingDistrict';
    yield 'x,1,2';
  }
  await assert.rejects(tallyDistricts(csvRecords(bad())), {
    message: 'csv_header',
  });
});

test('an empty file fails rather than giving an empty tally', async () => {
  async function* none() {}
  await assert.rejects(tallyDistricts(csvRecords(none())), {
    message: 'csv_header',
  });
});

test('more districts than the cap throws TOO_MANY_DISTRICTS', async () => {
  async function* many() {
    yield HEADER.split(',');
    for (let i = 0; i <= MAX_DISTRICTS; i++)
      yield [
        'ABC - T',
        '11111001',
        String(80000000 + i),
        '1',
        'Ward',
        '0',
        'A',
        '1',
      ];
  }
  await assert.rejects(tallyDistricts(many()), { code: 'TOO_MANY_DISTRICTS' });
  assert.equal(MAX_DISTRICTS, 6000);
});

test('exactly the cap is accepted', async () => {
  async function* exact() {
    yield HEADER.split(',');
    for (let i = 0; i < MAX_DISTRICTS; i++)
      yield [
        'ABC - T',
        '11111001',
        String(80000000 + i),
        '1',
        'Ward',
        '0',
        'A',
        '1',
      ];
  }
  assert.equal((await tallyDistricts(exact())).size, MAX_DISTRICTS);
});

test('municipality codes map to their province', () => {
  assert.equal(provinceOfMunicCode('EC923'), 'EC');
  assert.equal(provinceOfMunicCode('XYZ'), null);
  assert.equal(provinceOfMunicCode(undefined), null);
  for (const [prefix, province] of [
    ['BUF', 'EC'],
    ['NMA', 'EC'],
    ['MAN', 'FS'],
    ['FS', 'FS'],
    ['GT', 'GP'],
    ['JHB', 'GP'],
    ['EKU', 'GP'],
    ['TSH', 'GP'],
    ['KZN', 'KN'],
    ['ETH', 'KN'],
    ['LIM', 'NP'],
    ['MP', 'MP'],
    ['NW', 'NW'],
    ['NC', 'NC'],
    ['WC', 'WP'],
    ['CPT', 'WP'],
  ])
    assert.equal(provinceOfMunicCode(`${prefix}012`), province, prefix);
});

test('coverage counts both, csv-only and shape-only per province', () => {
  const csv = new Map([
    ['EC', new Set(['1', '2', '3'])],
    ['GP', new Set(['4'])],
  ]);
  const shapes = [
    { vd: '1', muniCode: 'EC901' },
    { vd: '2', muniCode: 'BUF' },
    { vd: '9', muniCode: 'NMA' },
    { vd: '4', muniCode: 'JHB' },
    { vd: '5', muniCode: 'WC911' },
    { vd: '6', muniCode: 'ZZZ' },
  ];
  assert.deepEqual(provinceCoverage(csv, shapes, ['EC', 'GP', 'WP']), {
    EC: { both: 2, csvOnly: 1, shapeOnly: 1 },
    GP: { both: 1, csvOnly: 0, shapeOnly: 0 },
    WP: { both: 0, csvOnly: 0, shapeOnly: 1 },
  });
});

test('a padded district number is trimmed; bad numbers are skipped and counted', async () => {
  const tally = await tallyDistricts(
    records([
      row('11111001', ' 99999001 ', 100, 'Ward', 0, 'ALPHA', 30),
      row('11111001', '99999001', 100, 'Ward', 0, 'BETA', 20),
      row('11111001', '9999900', 100, 'Ward', 0, 'ALPHA', 5),
      row('11111001', '999990012', 100, 'Ward', 0, 'ALPHA', 5),
      row('11111001', '9999900x', 100, 'Ward', 0, 'ALPHA', 5),
      row('11111001', '', 100, 'Ward', 0, 'ALPHA', 5),
      row('11111001', 'bad', 100, 'DC 40%', 0, 'ALPHA', 5),
    ]),
  );
  assert.deepEqual([...tally.keys()], ['99999001']);
  assert.equal(tally.get('99999001').registered, 100);
  assert.deepEqual(
    [...tally.get('99999001').votes],
    [
      ['ALPHA', 30],
      ['BETA', 20],
    ],
  );
  assert.equal(tally.skipped, 4);
});

test('a district under two ward ids is a conflict and is not tallied further', async () => {
  const tally = await tallyDistricts(
    records([
      row('11111001', '99999001', 100, 'Ward', 0, 'ALPHA', 30),
      row('11111002', '99999001', 100, 'Ward', 0, 'ALPHA', 30),
      row('11111003', '99999002', 50, 'Ward', 0, 'ALPHA', 10),
    ]),
  );
  assert.deepEqual([...tally.conflicts], ['99999001']);
  assert.equal(tally.get('99999001').registered, 100);
  assert.equal(tally.conflicts.has('99999002'), false);
});

test('two districts of one ward sum to the ward, with a party alias', async () => {
  const rows = [
    row('11111001', '99999001', 100, 'Ward', 2, 'ALPHA PARTY', 30),
    row('11111001', '99999001', 100, 'Ward', 2, 'BETA', 20),
    row('11111001', '99999001', 100, 'PR', 1, 'ALPHA PARTY', 45),
    row('11111001', '99999002', 60, 'Ward', 1, 'Alpha  Party (PF)', 25),
    row('11111001', '99999002', 60, 'Ward', 1, 'BETA*', 5),
    row('11111001', '99999002', 60, 'PR', 3, 'BETA', 40),
  ];
  const ward = [...(await aggregateProvince(records(rows))).wards.values()][0];
  const tally = await tallyDistricts(records(rows));
  const parts = [...tally.values()];
  const sum = (key) => parts.reduce((n, d) => n + d[key], 0);
  assert.equal(sum('registered'), ward.registered);
  assert.equal(sum('wardCast'), ward.wardCast);
  assert.equal(sum('prCast'), ward.prCast);
  const merged = new Map();
  for (const d of parts)
    for (const [party, v] of d.votes)
      merged.set(party, (merged.get(party) ?? 0) + v);
  assert.deepEqual([...merged].sort(), [...ward.votes].sort());
  assert.deepEqual(
    [...tally.get('99999002').votes.keys()],
    ['ALPHA PARTY', 'BETA'],
  );
});

test('unmapped municipality prefixes are counted', () => {
  assert.equal(
    countUnmappedShapes([
      { vd: '1', muniCode: 'EC901' },
      { vd: '2', muniCode: 'ZZ9' },
      { vd: '3', muniCode: '' },
    ]),
    2,
  );
});
