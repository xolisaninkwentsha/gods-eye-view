import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVotingDistrictCard,
  buildVotingStationCard,
  settlementLabel,
} from './cards.js';
import { NEUTRAL, normaliseVotingDistricts } from './records.js';
import { OTHER_COLOR, partyStyle } from '../saElections/parties.js';
import { setLocale, setMessageOverrides } from '../../i18n/index.js';

// Everything here is invented: ids 99999xxx, made-up names and parties.
const square = [
  [28, -26],
  [28.01, -26],
  [28.01, -25.99],
  [28, -25.99],
];
const won = (extra = {}) => ({
  winner: { party: 'EXAMPLE PARTY', votes: 612, share: 0.612 },
  runnerUp: { party: 'SAMPLE FRONT', votes: 300, share: 0.3 },
  tie: false,
  margin: 0.312,
  turnout: 0.4567,
  registered: 2345,
  ...extra,
});
const make = (extra = {}) =>
  normaliseVotingDistricts({
    state: 'ok',
    generatedAt: null,
    truncated: false,
    stations: [],
    districts: [
      {
        vd: '99999001',
        wardId: '99999012',
        muniCode: 'XX001',
        muniName: 'Example Municipality',
        sType: 'Urban',
        rings: [[square]],
        result: won(),
        ...extra,
      },
    ],
  }).districts[0];
const makeStation = (extra = {}) =>
  normaliseVotingDistricts({
    state: 'ok',
    generatedAt: null,
    truncated: false,
    districts: [],
    stations: [
      {
        vd: '99999001',
        name: 'Example Community Hall',
        venueType: 'Test Venue Hall',
        address: '1 Nowhere Road, Example Town',
        lat: -26.005,
        lon: 28.005,
        ...extra,
      },
    ],
  }).stations[0];

test('a district card: title, place, settlement, winner, runner-up, turnout, voters, source', () => {
  const card = buildVotingDistrictCard(make());
  assert.equal(card.id, 'sa-voting-district-card:99999001');
  assert.equal(card.title, 'Voting district 99999001');
  assert.deepEqual(card.details, [
    'Example Municipality · Ward 12',
    'Urban',
    `${partyStyle('EXAMPLE PARTY').short} 61.2%`,
    `Runner-up ${partyStyle('SAMPLE FRONT').short} 30.0%`,
    'Turnout 45.7%',
    '2,345 registered voters',
    'IEC 2026 results · boundaries via SA-Maps',
  ]);
  assert.equal(card.accent, OTHER_COLOR);
  assert.equal(card.selected, true);
  assert.equal(card.interactive, false);
  assert.equal(card.placement, 'above');
  assert.equal(card.verticalOnly, true);
  assert.equal(card.priority, Number.MAX_SAFE_INTEGER);
});

test('a tie says so, in the neutral grey, and keeps turnout and voters', () => {
  const card = buildVotingDistrictCard(
    make({ result: won({ winner: null, runnerUp: null, tie: true }) }),
  );
  assert.equal(card.accent, NEUTRAL);
  assert.deepEqual(card.details.slice(2), [
    'Tie',
    'Turnout 45.7%',
    '2,345 registered voters',
    'IEC 2026 results · boundaries via SA-Maps',
  ]);
});

test('a district without a result says so, with no numbers', () => {
  const card = buildVotingDistrictCard(make({ result: null }));
  assert.equal(card.accent, NEUTRAL);
  assert.deepEqual(card.details, [
    'Example Municipality · Ward 12',
    'Urban',
    'No result for this voting district',
    'IEC 2026 results · boundaries via SA-Maps',
  ]);
});

test('missing parts leave their line out: no runner-up, turnout, voters, settlement or place', () => {
  const card = buildVotingDistrictCard(
    make({
      muniName: '',
      wardId: '',
      sType: 'Unknown',
      result: won({ runnerUp: null, turnout: null, registered: null }),
    }),
  );
  assert.deepEqual(card.details, [
    `${partyStyle('EXAMPLE PARTY').short} 61.2%`,
    'IEC 2026 results · boundaries via SA-Maps',
  ]);
  assert.deepEqual(
    buildVotingDistrictCard(make({ muniName: '' })).details[0],
    'Ward 12',
  );
  assert.deepEqual(
    buildVotingDistrictCard(make({ wardId: '' })).details[0],
    'Example Municipality',
  );
});

test('urban and rural read the voting district context; other values show nothing', (t) => {
  t.after(() => setMessageOverrides({}));
  assert.equal(settlementLabel('Urban'), 'Urban');
  assert.equal(settlementLabel('rural'), 'Rural');
  assert.equal(settlementLabel('Farm'), null);
  assert.equal(settlementLabel(''), null);
  setMessageOverrides({
    en: {
      Urban: 'WRONG',
      Rural: 'WRONG',
      'voting district|Urban': 'Stedelik',
      'voting district|Rural': 'Landelik',
    },
  });
  assert.equal(settlementLabel('URBAN'), 'Stedelik');
  assert.equal(settlementLabel('Rural'), 'Landelik');
});

test('turnout reads the ward layer’s own message, so it is translated once', (t) => {
  t.after(() => setMessageOverrides({}));
  setMessageOverrides({ en: { 'Turnout {share}': 'Opkoms {share}' } });
  assert.ok(buildVotingDistrictCard(make()).details.includes('Opkoms 45.7%'));
});

test('numbers follow the viewer’s locale', (t) => {
  t.after(() => setLocale('en'));
  setLocale('de');
  const { details } = buildVotingDistrictCard(make());
  // German puts a no-break space before the percent sign.
  assert.ok(
    details.some((d) => /\s61,2\s%$/.test(d)),
    details.join('|'),
  );
  assert.ok(
    details.some((d) => d.startsWith('2.345 ')),
    details.join('|'),
  );
});

test('long lines and titles are cut at 90 characters', () => {
  const long = 'Example '.repeat(20);
  const card = buildVotingDistrictCard(make({ muniName: long }));
  assert.equal(card.details[0].length, 90);
  assert.ok(card.details[0].endsWith('…'));
  const station = buildVotingStationCard(makeStation({ name: long }));
  assert.equal(station.title.length, 90);
});

test('a station card: name, venue type, address and its district', () => {
  const s = makeStation();
  const card = buildVotingStationCard(s);
  assert.equal(card.id, `sa-voting-station-card:${s.key}`);
  assert.equal(card.title, 'Example Community Hall');
  assert.deepEqual(card.details, [
    'Test Venue Hall',
    '1 Nowhere Road, Example Town',
    'Voting district 99999001',
  ]);
  assert.equal(card.interactive, false);
});

test('a station without a name or venue keeps the rest', () => {
  const card = buildVotingStationCard(
    makeStation({ name: '', venueType: '', address: '' }),
  );
  assert.equal(card.title, 'Unnamed station');
  assert.deepEqual(card.details, ['Voting district 99999001']);
});

test('a station without a district number has no bare district line', () => {
  const card = buildVotingStationCard(makeStation({ vd: '' }));
  assert.deepEqual(card.details, [
    'Test Venue Hall',
    '1 Nowhere Road, Example Town',
  ]);
  assert.ok(!card.details.some((d) => d.startsWith('Voting district')));
  const bare = buildVotingStationCard(
    makeStation({ vd: null, venueType: '', address: '' }),
  );
  assert.deepEqual(bare.details, []);
});

test('cache text stays plain text: markup is shown, never interpreted', () => {
  const markup = '<img src=x onerror=alert(1)>';
  const card = buildVotingStationCard(
    makeStation({ name: markup, venueType: markup, address: markup }),
  );
  assert.equal(card.title, markup);
  assert.equal(card.details[0], markup);
  assert.equal(card.html, undefined);
  const district = buildVotingDistrictCard(make({ muniName: markup }));
  assert.equal(district.details[0], `${markup} · Ward 12`);
});
