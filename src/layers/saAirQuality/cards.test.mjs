import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSaAirQualityCard, httpsUrl } from './cards.js';
import { normaliseAirQuality } from './records.js';
import { setLocale, setMessageOverrides } from '../../i18n/index.js';

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const minutesAgo = (m) => new Date(NOW - m * 60000).toISOString();

const make = (extra = {}, readings) =>
  normaliseAirQuality(
    {
      stations: [
        {
          id: 'x1',
          name: 'Example Ridge Monitor',
          lat: -29.5,
          lon: 25.5,
          provider: 'Sample Network',
          isMonitor: true,
          licences: [],
          readings: readings ?? {
            pm25: { value: 12.3, units: 'µg/m³', at: minutesAgo(40) },
          },
          ...extra,
        },
      ],
    },
    NOW,
  ).stations[0];

test('a monitor card lists name, provider, kind, PM2.5 with category, time in SAST and the notes', () => {
  const card = buildSaAirQualityCard(make(), NOW);
  assert.equal(card.id, 'sa-air-quality-card:x1');
  assert.equal(card.title, 'Example Ridge Monitor');
  assert.equal(card.selected, true);
  assert.equal(card.interactive, false);
  assert.equal(card.accent, '#ffff00');
  assert.equal(card.link, null);
  assert.deepEqual(card.details, [
    'Provider: Sample Network',
    'Reference monitor',
    'PM2.5 12.3 µg/m³ · Moderate',
    // 11:20 UTC is 13:20 SAST.
    'Measured Wed 25 Nov 13:20 SAST',
    'Latest hourly reading; the categories are US EPA 24-hour breakpoints',
    'Data via OpenAQ',
  ]);
});

test('a low-cost sensor is named as one', () => {
  const card = buildSaAirQualityCard(make({ isMonitor: false }), NOW);
  assert.ok(card.details.includes('Low-cost sensor'));
  assert.ok(!card.details.includes('Reference monitor'));
});

test('PM10, NO₂ and O₃ show with their units exactly as reported, no conversion', () => {
  const s = make(
    {},
    {
      pm25: { value: 7, units: 'µg/m³', at: minutesAgo(10) },
      pm10: { value: 21.5, units: 'µg/m³', at: minutesAgo(10) },
      no2: { value: 0.012, units: 'ppm', at: minutesAgo(10) },
      o3: { value: 31, units: 'ppb', at: minutesAgo(10) },
    },
  );
  const { details } = buildSaAirQualityCard(s, NOW);
  assert.ok(details.includes('PM10 21.5 µg/m³'));
  assert.ok(details.includes('NO₂ 0.012 ppm'));
  assert.ok(details.includes('O₃ 31 ppb'));
  assert.ok(details.includes('PM2.5 7.0 µg/m³ · Good'));
});

test('a reading is shown without float noise', () => {
  const s = make(
    {},
    { pm25: { value: 12.300000000000001, units: 'µg/m³', at: minutesAgo(1) } },
  );
  assert.ok(
    buildSaAirQualityCard(s, NOW).details.includes(
      'PM2.5 12.3 µg/m³ · Moderate',
    ),
  );
});

test('a PM2.5 reading older than 3 h shows its value, grey, as no recent PM2.5', () => {
  const s = make(
    {},
    { pm25: { value: 12, units: 'µg/m³', at: minutesAgo(300) } },
  );
  const card = buildSaAirQualityCard(s, NOW);
  assert.equal(card.accent, '#9e9e9e');
  assert.ok(card.details.includes('PM2.5 12.0 µg/m³ · too old to colour'));
});

test('a station without PM2.5 says so and shows the time of its newest reading', () => {
  const s = make({}, { o3: { value: 31, units: 'ppb', at: minutesAgo(10) } });
  const card = buildSaAirQualityCard(s, NOW);
  assert.equal(card.accent, '#9e9e9e');
  assert.ok(card.details.includes('No recent PM2.5'));
  assert.ok(card.details.includes('O₃ 31 ppb'));
  assert.ok(card.details.includes('Measured Wed 25 Nov 13:50 SAST'));
});

test('licence lines show the attribution, fall back to the name, and are never repeated', () => {
  const card = buildSaAirQualityCard(
    make({
      licences: [
        { name: 'CC BY 4.0', attribution: 'Example Air Trust', url: '' },
        { name: 'CC BY 4.0', attribution: 'Example Air Trust', url: '' },
        { name: 'Sample Open Licence', attribution: '', url: '' },
        { name: '', attribution: '', url: '' },
      ],
    }),
    NOW,
  );
  const i = card.details.indexOf('Example Air Trust');
  assert.ok(i > 0);
  assert.equal(card.details[i + 1], 'Sample Open Licence');
  assert.equal(card.details.filter((d) => d === 'Example Air Trust').length, 1);
  assert.equal(card.link, null);
});

test('at most three licence lines are shown', () => {
  const licences = ['a', 'b', 'c', 'd', 'e'].map((n) => ({
    name: `Licence ${n}`,
    attribution: '',
    url: '',
  }));
  const { details } = buildSaAirQualityCard(make({ licences }), NOW);
  assert.equal(details.filter((d) => d.startsWith('Licence ')).length, 3);
});

test('a link is made only from an https url, and only the linked line gets the arrow', () => {
  const card = buildSaAirQualityCard(
    make({
      licences: [
        { name: 'A', attribution: 'Plain Trust', url: 'http://example.org/l' },
        {
          name: 'B',
          attribution: 'Linked Trust',
          url: 'https://example.org/l',
        },
        { name: 'C', attribution: 'Script Trust', url: 'javascript:alert(1)' },
      ],
    }),
    NOW,
  );
  assert.equal(card.link, 'https://example.org/l');
  assert.ok(card.details.includes('Plain Trust'));
  assert.ok(card.details.includes('Linked Trust ↗'));
  assert.ok(card.details.includes('Script Trust'));
  for (const bad of [
    '',
    'x',
    'http://a.b',
    'javascript:alert(1)',
    'data:text/html,x',
    null,
    5,
  ])
    assert.equal(httpsUrl(bad), '');
});

test('a nameless station is titled Unnamed station; blank text is ignored', () => {
  assert.equal(
    buildSaAirQualityCard(make({ name: '' }), NOW).title,
    'Unnamed station',
  );
  assert.equal(
    buildSaAirQualityCard(make({ name: '   ' }), NOW).title,
    'Unnamed station',
  );
  const card = buildSaAirQualityCard(make({ provider: '  ' }), NOW);
  assert.equal(card.details[0], 'Reference monitor');
});

test('untrusted text is plain text: markup stays as characters and every line is cut at 90', () => {
  const long = 'x'.repeat(200);
  const card = buildSaAirQualityCard(
    make({
      name: `<img src=x onerror=alert(1)>${long}`,
      provider: `<b>${long}</b>`,
      licences: [
        { name: '', attribution: `<script>${long}</script>`, url: '' },
      ],
    }),
    NOW,
  );
  assert.ok(card.title.startsWith('<img src=x onerror=alert(1)>'));
  assert.equal(card.title.length, 90);
  assert.ok(card.title.endsWith('…'));
  for (const line of card.details) assert.ok(line.length <= 90, line);
  assert.ok(card.details[0].startsWith('Provider: <b>'));
  assert.ok(card.details.some((d) => d.startsWith('<script>')));
  assert.equal(card.link, null);
  // A string of exactly 90 characters is not cut.
  const exact = buildSaAirQualityCard(make({ name: 'y'.repeat(90) }), NOW);
  assert.equal(exact.title, 'y'.repeat(90));
});

test('card labels read their own translations', (t) => {
  t.after(() => setMessageOverrides({}));
  setMessageOverrides({
    en: {
      'Reference monitor': 'Verwysingsmonitor',
      'Data via OpenAQ': 'Data via OpenAQ (af)',
    },
  });
  const { details } = buildSaAirQualityCard(make(), NOW);
  assert.ok(details.includes('Verwysingsmonitor'));
  assert.ok(details.includes('Data via OpenAQ (af)'));
});

test('values show three significant figures, so small gas readings are not zero', () => {
  const show = (value) =>
    buildSaAirQualityCard(
      make({}, { no2: { value, units: 'ppm', at: minutesAgo(5) } }),
      NOW,
    ).details.find((d) => d.startsWith('NO₂'));
  assert.equal(show(0.0004), 'NO₂ 0.0004 ppm');
  assert.equal(show(0.0314), 'NO₂ 0.0314 ppm');
  assert.equal(show(31), 'NO₂ 31 ppm');
  assert.equal(show(812.5), 'NO₂ 813 ppm');
  assert.equal(show(0.00241), 'NO₂ 0.00241 ppm');
  assert.equal(show(1234.5), 'NO₂ 1,230 ppm');
  assert.equal(show(0.0000012), 'NO₂ 0.0000012 ppm', 'never 1.2e-6');
});

test('PM2.5 shows one decimal, truncated as its category is, so the two agree', () => {
  const show = (value) =>
    buildSaAirQualityCard(
      make({}, { pm25: { value, units: 'µg/m³', at: minutesAgo(5) } }),
      NOW,
    ).details.find((d) => d.startsWith('PM2.5'));
  assert.equal(show(35.46), 'PM2.5 35.4 µg/m³ · Moderate');
  assert.equal(
    show(55.47),
    'PM2.5 55.4 µg/m³ · Unhealthy for Sensitive Groups',
  );
  assert.equal(show(125.46), 'PM2.5 125.4 µg/m³ · Unhealthy');
  assert.equal(show(9), 'PM2.5 9.0 µg/m³ · Good');
  assert.equal(show(-0.5), 'PM2.5 -0.5 µg/m³ · Good');
});

test('numbers follow the viewer’s locale: a decimal comma in German', (t) => {
  t.after(() => setLocale('en'));
  setLocale('de');
  const { details } = buildSaAirQualityCard(
    make(
      {},
      {
        pm25: { value: 35.46, units: 'µg/m³', at: minutesAgo(5) },
        no2: { value: 1234.5, units: 'µg/m³', at: minutesAgo(5) },
        o3: { value: 0.0314, units: 'ppm', at: minutesAgo(5) },
      },
    ),
    NOW,
  );
  assert.ok(
    details.some((d) => d.startsWith('PM2.5 35,4 µg/m³')),
    details.join('|'),
  );
  assert.ok(details.includes('NO₂ 1.230 µg/m³'), details.join('|'));
  assert.ok(details.includes('O₃ 0,0314 ppm'), details.join('|'));
});

test('a PM2.5 value below −5 is no usable reading: grey, with no value or category', () => {
  const card = buildSaAirQualityCard(
    make(
      {},
      {
        pm25: { value: -999, units: 'µg/m³', at: minutesAgo(5) },
        o3: { value: 31, units: 'ppb', at: minutesAgo(10) },
      },
    ),
    NOW,
  );
  assert.equal(card.accent, '#9e9e9e');
  assert.ok(card.details.includes('No recent PM2.5'));
  assert.ok(!card.details.some((d) => d.includes('-999')));
  assert.ok(!card.details.some((d) => d.includes('too old')));
});

test('with no PM2.5 the time is that of the newest reading, whatever the parameter order', () => {
  const s = make(
    {},
    {
      pm10: { value: 23, units: 'µg/m³', at: minutesAgo(23 * 60) },
      o3: { value: 31, units: 'ppb', at: minutesAgo(12) },
    },
  );
  const { details } = buildSaAirQualityCard(s, NOW);
  // 11:48 UTC is 13:48 SAST.
  assert.ok(
    details.includes('Measured Wed 25 Nov 13:48 SAST'),
    details.join('|'),
  );
});

test('with a PM2.5 reading the headline time is its own, even when another reading is newer', () => {
  const s = make(
    {},
    {
      pm25: { value: 12, units: 'µg/m³', at: minutesAgo(120) },
      o3: { value: 31, units: 'ppb', at: minutesAgo(5) },
    },
  );
  // 10:00 UTC is 12:00 SAST.
  assert.ok(
    buildSaAirQualityCard(s, NOW).details.includes(
      'Measured Wed 25 Nov 12:00 SAST',
    ),
  );
});

test('numeric station ids give a card id and an empty licence list is fine', () => {
  const s = make({ id: 4101, licences: [] });
  assert.equal(s.id, '4101');
  const card = buildSaAirQualityCard(s, NOW);
  assert.equal(card.id, 'sa-air-quality-card:4101');
  assert.equal(card.link, null);
});
