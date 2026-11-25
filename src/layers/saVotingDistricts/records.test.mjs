import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DISTRICT_CAP,
  FILL_ALPHA,
  NEUTRAL,
  closeRing,
  districtColor,
  normaliseVotingDistricts,
  tallyDistricts,
  wardNumber,
} from './records.js';
import {
  OTHER_COLOR,
  PARTY_STYLES,
  partyStyle,
} from '../saElections/parties.js';

// Everything here is invented: ids 99999xxx, made-up names and parties.
const square = (lon, lat, d = 0.01) => [
  [lon, lat],
  [lon + d, lat],
  [lon + d, lat + d],
  [lon, lat + d],
];
const won = (party, share = 0.6, extra = {}) => ({
  winner: { party, votes: 60, share },
  runnerUp: { party: 'SAMPLE FRONT', votes: 40, share: 0.4 },
  tie: false,
  margin: 0.2,
  turnout: 0.5,
  registered: 200,
  ...extra,
});
const district = (vd, extra = {}) => ({
  vd,
  wardId: '99999012',
  muniCode: 'XX001',
  muniName: 'Example Municipality',
  sType: 'Urban',
  rings: [[square(28, -26)]],
  result: won('EXAMPLE PARTY'),
  ...extra,
});
const station = (vd, extra = {}) => ({
  vd,
  name: 'Example Hall',
  venueType: 'Hall',
  address: '1 Nowhere Road',
  lat: -26.005,
  lon: 28.005,
  ...extra,
});
const payload = (districts, stations = [], extra = {}) => ({
  state: 'ok',
  generatedAt: '2026-01-01T00:00:00.000Z',
  districts,
  stations,
  truncated: false,
  ...extra,
});

test('closeRing repeats the first point once, and leaves a closed ring as it is', () => {
  const open = square(1, 2);
  const closed = closeRing(open);
  assert.equal(closed.length, 5);
  assert.deepEqual(closed.at(-1), open[0]);
  assert.equal(open.length, 4, 'the input is not changed');
  assert.deepEqual(closeRing(closed), closed);
});

test('a district keeps its polygons (outer and holes) with every ring closed', () => {
  const hole = square(28.002, -25.998, 0.002);
  const n = normaliseVotingDistricts(
    payload([
      district('99999001', {
        rings: [[square(28, -26), hole], [square(28.1, -26)]],
      }),
    ]),
  );
  assert.equal(n.state, 'ok');
  assert.equal(n.generatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(n.truncated, false);
  const [d] = n.districts;
  assert.equal(d.vd, '99999001');
  assert.equal(d.wardId, '99999012');
  assert.equal(d.muniName, 'Example Municipality');
  assert.equal(d.sType, 'Urban');
  assert.equal(d.polygons.length, 2);
  assert.equal(d.polygons[0].length, 2, 'the hole is kept');
  for (const polygon of d.polygons)
    for (const ring of polygon) assert.deepEqual(ring.at(-1), ring[0]);
});

test('a bare list of rings is taken as one polygon', () => {
  const n = normaliseVotingDistricts(
    payload([district('99999001', { rings: [square(28, -26)] })]),
  );
  assert.equal(n.districts[0].polygons.length, 1);
  assert.equal(n.districts[0].polygons[0][0].length, 5);
});

test('districts with bad ids or rings are dropped; numeric ids become strings', () => {
  const n = normaliseVotingDistricts(
    payload([
      district(99999001),
      district('', {}),
      district(null),
      district('99999003', { rings: [] }),
      district('99999004', {
        rings: [
          [
            [
              [28, -26],
              [28.1, -26],
            ],
          ],
        ],
      }),
      district('99999005', {
        rings: [
          [
            [
              [28, -26],
              [NaN, -26],
              [28, -25],
            ],
          ],
        ],
      }),
      district('99999006', {
        rings: [
          [
            [
              [200, -26],
              [28, -26],
              [28, -25],
            ],
          ],
        ],
      }),
      district('99999007', { rings: 'x' }),
      null,
      'x',
    ]),
  );
  assert.deepEqual(
    n.districts.map((d) => d.vd),
    ['99999001'],
  );
});

test('a repeated district is kept once', () => {
  const n = normaliseVotingDistricts(
    payload([district('99999001'), district('99999001')]),
  );
  assert.equal(n.districts.length, 1);
});

test('text fields that are not strings become empty, and are trimmed', () => {
  const n = normaliseVotingDistricts(
    payload([
      district('99999001', { muniName: 7, sType: null, wardId: undefined }),
      district('99999002', { muniName: '  Example Town  ' }),
    ]),
  );
  assert.equal(n.districts[0].muniName, '');
  assert.equal(n.districts[0].sType, '');
  assert.equal(n.districts[0].wardId, '');
  assert.equal(n.districts[1].muniName, 'Example Town');
});

test('results: a winner, a tie, none, and a malformed winner', () => {
  const n = normaliseVotingDistricts(
    payload([
      district('99999001'),
      district('99999002', {
        result: won(null, 0, { winner: null, runnerUp: null, tie: true }),
      }),
      district('99999003', { result: null }),
      district('99999004', { result: won('X', 'lots') }),
      district('99999005', { result: 'x' }),
    ]),
  );
  const [a, b, c, d, e] = n.districts;
  assert.deepEqual(a.result.winner, {
    party: 'EXAMPLE PARTY',
    votes: 60,
    share: 0.6,
  });
  assert.equal(a.result.runnerUp.party, 'SAMPLE FRONT');
  assert.equal(a.result.turnout, 0.5);
  assert.equal(a.result.registered, 200);
  assert.equal(b.result.tie, true);
  assert.equal(b.result.winner, null);
  assert.equal(c.result, null);
  assert.equal(d.result.winner, null, 'a share that is no number is no winner');
  assert.equal(e.result, null);
});

test('turnout and registered that are not numbers are null', () => {
  const n = normaliseVotingDistricts(
    payload([
      district('99999001', {
        result: won('EXAMPLE PARTY', 0.6, {
          turnout: 'high',
          registered: null,
          margin: undefined,
        }),
      }),
    ]),
  );
  const { result } = n.districts[0];
  assert.equal(result.turnout, null);
  assert.equal(result.registered, null);
  assert.equal(result.margin, null);
});

test('stations: bad coordinates dropped, text kept as text, keys unique', () => {
  const n = normaliseVotingDistricts(
    payload(
      [],
      [
        station('99999001'),
        station('99999001'),
        station('99999002', { lat: NaN }),
        station('99999003', { lon: 'x' }),
        station('99999004', { lat: 95 }),
        station(99999005, { name: 9, venueType: null, address: undefined }),
        null,
      ],
    ),
  );
  assert.deepEqual(
    n.stations.map((s) => s.vd),
    ['99999001', '99999001', '99999005'],
  );
  const keys = n.stations.map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(n.stations[2], {
    key: n.stations[2].key,
    vd: '99999005',
    name: '',
    venueType: '',
    address: '',
    lat: -26.005,
    lon: 28.005,
  });
});

test('no-data and too-large normalise to empty lists; an unknown state or shape is malformed', () => {
  for (const state of ['no-data', 'too-large']) {
    const n = normaliseVotingDistricts(
      payload([district('99999001')], [station('99999001')], { state }),
    );
    assert.equal(n.state, state);
    assert.deepEqual(n.districts, []);
    assert.deepEqual(n.stations, []);
  }
  assert.equal(normaliseVotingDistricts(payload([], [], { state: 'x' })), null);
  assert.equal(normaliseVotingDistricts({ state: 'ok' }), null);
  assert.equal(normaliseVotingDistricts(null), null);
});

test('truncated is true only when the route says so', () => {
  assert.equal(
    normaliseVotingDistricts(payload([], [], { truncated: true })).truncated,
    true,
  );
  assert.equal(
    normaliseVotingDistricts(payload([], [], { truncated: 'yes' })).truncated,
    false,
  );
});

test('districts are capped only when the route cut them: 3,000 came and it says truncated', () => {
  assert.equal(DISTRICT_CAP, 3000);
  const many = (n) =>
    Array.from({ length: n }, (_, i) =>
      district(`99999${String(i).padStart(4, '0')}`, {
        rings: [
          [square(28 + (i % 100) / 100, -26 + Math.floor(i / 100) / 100)],
        ],
      }),
    );
  // The route cut the stations only: the districts are all there.
  const stationsOnly = normaliseVotingDistricts(
    payload(many(2), [], { truncated: true }),
  );
  assert.equal(stationsOnly.truncated, true);
  assert.equal(stationsOnly.districtsCapped, false);
  const capped = normaliseVotingDistricts(
    payload(many(DISTRICT_CAP), [], { truncated: true }),
  );
  assert.equal(capped.districtsCapped, true);
  // Exactly the cap, and nothing cut, is no cap.
  const full = normaliseVotingDistricts(payload(many(DISTRICT_CAP)));
  assert.equal(full.districtsCapped, false);
});

test('a winner fills in its party colour; the outline is the same colour', () => {
  const [known] = Object.keys(PARTY_STYLES);
  const knownColor = PARTY_STYLES[known].color;
  const n = normaliseVotingDistricts(
    payload([
      district('99999001', { result: won(known) }),
      district('99999002', { result: won('EXAMPLE PARTY') }),
    ]),
  );
  assert.deepEqual(districtColor(n.districts[0]), {
    kind: 'party',
    party: PARTY_STYLES[known].short,
    fill: knownColor,
    outline: knownColor,
  });
  assert.deepEqual(districtColor(n.districts[1]), {
    kind: 'party',
    party: partyStyle('EXAMPLE PARTY').short,
    fill: OTHER_COLOR,
    outline: OTHER_COLOR,
  });
  assert.equal(FILL_ALPHA, 0.35);
});

test('a tie and no result are both an outline only, in the neutral grey, as on the ward layer', () => {
  const n = normaliseVotingDistricts(
    payload([
      district('99999001', {
        result: won(null, 0, { winner: null, runnerUp: null, tie: true }),
      }),
      district('99999002', { result: null }),
      district('99999003', {
        result: won(null, 0, { winner: null, runnerUp: null, tie: false }),
      }),
    ]),
  );
  assert.equal(NEUTRAL, '#9aa4ad');
  assert.deepEqual(districtColor(n.districts[0]), {
    kind: 'tie',
    party: null,
    fill: null,
    outline: NEUTRAL,
  });
  const none = { kind: 'none', party: null, fill: null, outline: NEUTRAL };
  assert.deepEqual(districtColor(n.districts[1]), none);
  assert.deepEqual(districtColor(n.districts[2]), none, 'no winner, no tie');
});

test('the ward number is the last three digits of an eight-digit ward id', () => {
  assert.equal(wardNumber('99999012'), '12');
  assert.equal(wardNumber('99999100'), '100');
  assert.equal(wardNumber('W1'), 'W1', 'anything else shows as given');
  assert.equal(wardNumber(''), '');
});

test('the tally counts parties by short name (most first), ties and districts without a result', () => {
  const n = normaliseVotingDistricts(
    payload([
      district('99999001', { result: won('EXAMPLE PARTY') }),
      district('99999002', { result: won('SAMPLE FRONT') }),
      district('99999003', { result: won('SAMPLE FRONT') }),
      district('99999004', {
        result: won(null, 0, { winner: null, runnerUp: null, tie: true }),
      }),
      district('99999005', { result: null }),
      district('99999006', { result: null }),
    ]),
  );
  const tally = tallyDistricts(n.districts);
  assert.deepEqual(tally.parties, [
    {
      label: partyStyle('SAMPLE FRONT').short,
      color: OTHER_COLOR,
      count: 2,
    },
    {
      label: partyStyle('EXAMPLE PARTY').short,
      color: OTHER_COLOR,
      count: 1,
    },
  ]);
  assert.equal(tally.tie, 1);
  assert.equal(tally.none, 2);
});
