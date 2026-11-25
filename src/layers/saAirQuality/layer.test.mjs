import assert from 'node:assert/strict';
import test from 'node:test';
import { createSaAirQualityLayer } from './index.js';
import { fakeInputUnderLabel } from '../../input/testDoubles.mjs';
import { createStubRenderer } from '../../render/stub/index.js';
import { bindRenderer } from '../../render/rendererOf.js';
import { fromDegrees, positionToEcef } from '../../geo/ellipsoid.js';
import { setMessageOverrides } from '../../i18n/index.js';
import { bindFakeDraw } from '../../testSupport/fakeDrawPort.mjs';
import { KEY_SETUP_KEYS } from '../../keySetupCore.mjs';
import { layerFeedState } from '../../data/feedState.js';

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const minutesAgo = (m) => new Date(NOW - m * 60000).toISOString();
const now = () => NOW;

const station = (id, pm25, extra = {}) => ({
  id,
  name: `Example Ridge Monitor ${id}`,
  lat: -29.5,
  lon: 25.5,
  provider: 'Sample Network',
  isMonitor: true,
  licences: [],
  readings:
    pm25 === null
      ? { o3: { value: 30, units: 'ppb', at: minutesAgo(5) } }
      : { pm25: { value: pm25, units: 'µg/m³', at: minutesAgo(20) } },
  ...extra,
});
const payload = (stations, status = { state: 'ok', stale: false }) => ({
  fetchedAt: minutesAgo(5),
  stations,
  status,
});

test.beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
});

const sourceOf = (value) => ({ getSnapshot: async () => value });
const liveSet = (draw, suffix) =>
  [...draw.sets.values()].find(
    (record) => !record.disposed && record.spec.id.endsWith(suffix),
  );
const ID = 'sa-air-quality';

function harness(source, { clickCard = () => null, openExternal = null } = {}) {
  const overlay = { entries: new Map(), visible: null };
  const viewer = { scene: { pick: () => null } };
  const { draw } = bindFakeDraw(viewer);
  const input = fakeInputUnderLabel(viewer);
  let pickResult = null;
  viewer.scene.pick = () => pickResult;
  const layer = createSaAirQualityLayer({
    source,
    now,
    openExternal,
    overlayHost: {
      setEntries: (id, entries) => overlay.entries.set(id, entries),
      setVisible: (id, visible) => {
        overlay.visible = visible;
      },
      clearSource: (id) => overlay.entries.delete(id),
      hitTest: () => null,
    },
    inputFor: () => input.input,
    picking: {
      resolvePickId: (picked) => picked?.id?.id ?? picked?.id ?? null,
      isOwnedByOtherLayer: () => false,
      clickCard: (event) => clickCard(event),
    },
  });
  layer.init(viewer);
  layer.enable();
  const dotsId = liveSet(draw, ':dots').spec.id;
  return {
    layer,
    overlay,
    click: (id, setId = dotsId) => {
      pickResult = id ? { id: { set: setId, id } } : null;
      input.click({ x: 10, y: 10 });
    },
    dots: () => liveSet(draw, ':dots'),
  };
}

// recede: {} puts the set on the GPU icon path (budgeted ground sampling),
// as the facility layers do for their thousands of dots.
test('draws one dot per station on the GPU icon path (recede) with the contract fields', async () => {
  const h = harness(sourceOf(payload([station('a', 12)])));
  assert.equal(await h.layer.update(), true);
  const dots = h.dots();
  assert.match(dots.spec.id, /^sa-air-quality:\d+:dots$/);
  assert.equal(dots.kind, 'icons');
  assert.equal(dots.spec.clampTo, 'both');
  assert.equal(dots.spec.horizonCull, true);
  assert.deepEqual(dots.spec.recede, {});
  assert.equal(dots.show, true);
  const dot = dots.items.get('sa-air-quality:a');
  assert.ok(dot, 'item id is <layer id>:<station id>');
  assert.equal(dot.height, 'clampGround');
  assert.equal(dot.disableDepthTest, Number.POSITIVE_INFINITY);
  assert.deepEqual(dot.size, [10, 10]);
  assert.ok(typeof dot.image.svg === 'string', 'a generated circle sprite');
  assert.equal(dot.pixelSize, undefined);
  assert.ok(dot.pos);
  assert.equal(h.layer.id, ID);
  assert.equal(h.layer.name, 'SA air quality (OpenAQ)');
  assert.equal(h.layer.icon, '🌫');
  assert.equal(h.layer.getStats().count, 1);
  assert.equal(h.layer.updateInterval, 120000);
});

test('a reference monitor has a 2 px white ring; a low-cost sensor has none', async () => {
  const h = harness(
    sourceOf(
      payload([
        station('m', 12, { isMonitor: true }),
        station('s', 12, { isMonitor: false, lat: -30 }),
      ]),
    ),
  );
  await h.layer.update();
  const m = h.dots().items.get('sa-air-quality:m').image.svg;
  const s = h.dots().items.get('sa-air-quality:s').image.svg;
  assert.ok(m.includes('fill="#fff"'));
  assert.ok(!s.includes('fill="#fff"'));
  // 20 px drawn for 10 px shown: a 2 px ring leaves a coloured radius of 6.
  assert.ok(m.includes('width="20"'));
  assert.ok(m.includes('r="6" fill="#ffff00"'));
  assert.ok(s.includes('r="10" fill="#ffff00"'));
});

test('sprites take the EPA colour, and the edges fall in the right category', async () => {
  const edges = [
    [9.0, '#00e400'],
    [9.1, '#ffff00'],
    [35.4, '#ffff00'],
    [35.5, '#ff7e00'],
    [55.4, '#ff7e00'],
    [55.5, '#ff0000'],
    [125.4, '#ff0000'],
    [125.5, '#8f3f97'],
    [225.4, '#8f3f97'],
    [225.5, '#7e0023'],
  ];
  const h = harness(
    sourceOf(
      payload(
        edges.map(([v], i) => station(`e${i}`, v, { lat: -26 - i / 10 })),
      ),
    ),
  );
  await h.layer.update();
  edges.forEach(([value, hex], i) => {
    const { svg } = h.dots().items.get(`sa-air-quality:e${i}`).image;
    assert.ok(svg.includes(`fill="${hex}"`), `${value}: ${svg}`);
  });
});

test('a stale PM2.5 reading or none at all draws grey', async () => {
  const old = station('old', 5, {
    readings: { pm25: { value: 5, units: 'µg/m³', at: minutesAgo(200) } },
  });
  const h = harness(
    sourceOf(payload([old, station('none', null, { lat: -30 })])),
  );
  await h.layer.update();
  for (const id of ['old', 'none'])
    assert.ok(
      h
        .dots()
        .items.get(`sa-air-quality:${id}`)
        .image.svg.includes('fill="#9e9e9e"'),
      id,
    );
});

test('a station with nothing in the last 24 h is not drawn', async () => {
  const gone = station('gone', 5, {
    readings: { pm25: { value: 5, units: 'µg/m³', at: minutesAgo(25 * 60) } },
  });
  const h = harness(sourceOf(payload([gone, station('a', 5, { lat: -30 })])));
  await h.layer.update();
  assert.deepEqual([...h.dots().items.keys()], ['sa-air-quality:a']);
  assert.equal(h.layer.getStats().count, 1);
});

test('stations of one colour and kind share one sprite, built once', async () => {
  const h = harness(
    sourceOf(payload([station('a', 12), station('b', 14, { lat: -30 })])),
  );
  await h.layer.update();
  const [a, b] = [...h.dots().items.values()];
  assert.equal(a.image, b.image);
});

test('the real stub renderer places a dot', async () => {
  const renderer = createStubRenderer();
  const viewer = {};
  bindRenderer(viewer, renderer);
  const api = Object.values(renderer).find(
    (v) => v && typeof v.drawnPosition === 'function',
  );
  const layer = createSaAirQualityLayer({
    source: sourceOf(payload([station('a', 12)])),
    now,
  });
  layer.init(viewer);
  layer.enable();
  await layer.update();
  const setId = api.sets().find((id) => id.endsWith(':dots'));
  assert.ok(setId?.startsWith(`${ID}:`), 'a dots set is drawn');
  assert.equal(api.setRecord(setId).kind, 'icons');
  assert.ok(api.setRecord(setId).items.get('sa-air-quality:a'));
  const placed = api.drawnPosition({ set: setId, id: 'sa-air-quality:a' });
  assert.ok(placed, 'the dot is placed');
  const want = positionToEcef(fromDegrees(25.5, -29.5));
  const got = positionToEcef(placed);
  assert.ok(
    Math.hypot(got.x - want.x, got.y - want.y, got.z - want.z) < 5000,
    'within 5 km of the place',
  );
});

test('a click shows the card; after a miss the next click still does', async () => {
  const h = harness(
    sourceOf(payload([station('a', 12), station('b', 12, { lat: -30 })])),
  );
  await h.layer.update();
  h.click('sa-air-quality:a');
  const entries = h.overlay.entries.get(ID);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'sa-air-quality-card:a');
  assert.equal(entries[0].title, 'Example Ridge Monitor a');
  assert.equal(entries[0].interactive, false);
  assert.equal(entries[0].link, undefined, 'the link is not an overlay field');
  assert.equal(
    entries[0].position.x,
    h.dots().items.get('sa-air-quality:a').pos.x,
  );
  h.click('other:1', 'other:set');
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  assert.notEqual(h.overlay.visible, false, 'the source is not hidden');
  h.click('sa-air-quality:b');
  assert.equal(h.overlay.entries.get(ID)[0].id, 'sa-air-quality-card:b');
  h.click(null);
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  assert.notEqual(h.overlay.visible, false);
});

test('a card painted on top takes the click and keeps the selection', async () => {
  let cardHit = null;
  const h = harness(sourceOf(payload([station('a', 12)])), {
    clickCard: () => cardHit,
  });
  await h.layer.update();
  h.click('sa-air-quality:a');
  cardHit = { sourceId: 'sa-weather-warnings', entryId: 'x' };
  h.click(null);
  assert.equal(h.overlay.entries.get(ID).length, 1);
});

test('a pick from another set is not this layer’s dot', async () => {
  const h = harness(sourceOf(payload([station('a', 12)])));
  await h.layer.update();
  h.click('sa-air-quality:a', 'sa-news:9:dots');
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
});

test('a card with no https licence link is read-only and a click on it opens nothing', async () => {
  const opened = [];
  let cardHit = null;
  const h = harness(sourceOf(payload([station('a', 12)])), {
    openExternal: (url) => opened.push(url),
    clickCard: () => cardHit,
  });
  await h.layer.update();
  h.click('sa-air-quality:a');
  const [card] = h.overlay.entries.get(ID);
  assert.equal(card.interactive, false);
  assert.equal(card.activate, undefined);
  cardHit = { sourceId: ID, entryId: card.id };
  h.click(null);
  assert.deepEqual(opened, []);
});

test('an https licence url makes the card open it; an http one does not', async () => {
  const opened = [];
  let cardHit = null;
  const linked = station('a', 12, {
    licences: [
      { name: 'L', attribution: 'Linked Trust', url: 'https://example.org/l' },
    ],
  });
  const plain = station('b', 12, {
    lat: -30,
    licences: [
      { name: 'L', attribution: 'Plain Trust', url: 'http://example.org/l' },
    ],
  });
  const h = harness(sourceOf(payload([linked, plain])), {
    openExternal: (url) => opened.push(url),
    clickCard: () => cardHit,
  });
  await h.layer.update();
  h.click('sa-air-quality:a');
  const [card] = h.overlay.entries.get(ID);
  assert.equal(card.interactive, true);
  assert.equal(card.activate(), true);
  assert.deepEqual(opened, ['https://example.org/l']);
  cardHit = { sourceId: ID, entryId: card.id };
  h.click(null);
  assert.equal(opened.length, 2);
  assert.equal(h.overlay.entries.get(ID).length, 1, 'the selection stays');
  cardHit = null;
  h.click('sa-air-quality:b');
  assert.equal(h.overlay.entries.get(ID)[0].interactive, false);
});

test('a refresh that drops the selected station clears only its card', async () => {
  let next = payload([station('a', 12), station('b', 12, { lat: -30 })]);
  const h = harness({ getSnapshot: async () => next });
  await h.layer.update();
  h.click('sa-air-quality:a');
  next = payload([station('b', 12, { lat: -30 })]);
  await h.layer.update();
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  assert.notEqual(h.overlay.visible, false);
});

test('disable hides the set and clears the card', async () => {
  const h = harness(sourceOf(payload([station('a', 12)])));
  await h.layer.update();
  h.click('sa-air-quality:a');
  h.layer.disable();
  assert.equal(h.dots().show, false);
  assert.equal(h.overlay.entries.get(ID), undefined);
});

test('analyst records carry id, name, kind, lat and lon', async () => {
  const h = harness(
    sourceOf(
      payload([
        station('a', 12),
        station('s', 12, { isMonitor: false, name: '' }),
      ]),
    ),
  );
  await h.layer.update();
  const records = h.layer.getAnalystRecords();
  assert.equal(records.length, 2);
  assert.deepEqual(Object.keys(records[0]).sort(), [
    'id',
    'kind',
    'lat',
    'lon',
    'name',
  ]);
  assert.deepEqual(
    records.map((r) => r.kind),
    ['monitor', 'sensor'],
  );
  assert.equal(records[1].name, null);
  assert.equal(h.layer.getAnalystRecords(0).length, 1);
});

test('legend counts the six categories and no-recent in order, zero included, with the blurb', async () => {
  const h = harness(
    sourceOf(
      payload([
        station('a', 5),
        station('b', 20, { lat: -30 }),
        station('c', 30, { lat: -31 }),
        station('d', 300, { lat: -32 }),
        station('e', null, { lat: -33 }),
      ]),
    ),
  );
  await h.layer.update();
  const { legend, info } = h.layer.getRowControls();
  assert.deepEqual(
    legend.map((r) => [r.label, r.count, r.color]),
    [
      ['Good', 1, '#00e400'],
      ['Moderate', 2, '#ffff00'],
      ['Unhealthy for Sensitive Groups', 0, '#ff7e00'],
      ['Unhealthy', 0, '#ff0000'],
      ['Very Unhealthy', 0, '#8f3f97'],
      ['Hazardous', 1, '#7e0023'],
      ['No recent PM2.5', 1, '#9e9e9e'],
    ],
  );
  assert.match(
    legend[0].blurb,
    /US EPA categories \(not a South African index\)/,
  );
  assert.equal(info, undefined);
});

test('legend counts are computed once per update, not per call', async () => {
  const h = harness(sourceOf(payload([station('a', 12), station('b', 12)])));
  await h.layer.update();
  // A per-call recount would walk the held stations, which sit in a Map.
  let walks = 0;
  const original = {};
  for (const key of ['values', 'entries', 'keys', 'forEach', Symbol.iterator]) {
    original[key] = Map.prototype[key];
    Map.prototype[key] = function walked(...args) {
      walks += 1;
      return original[key].apply(this, args);
    };
  }
  let first;
  let second;
  try {
    first = h.layer.getRowControls().legend;
    second = h.layer.getRowControls().legend;
  } finally {
    for (const key of Reflect.ownKeys(original))
      Map.prototype[key] = original[key];
  }
  assert.equal(walks, 0, 'getRowControls does not walk the held stations');
  assert.equal(first[1].count, 2);
  assert.deepEqual(second, first);
});

test('legend class names read the air quality context', async (t) => {
  t.after(() => setMessageOverrides({}));
  setMessageOverrides({
    en: {
      Good: 'WRONG',
      'air quality|Good': 'Goed',
      'air quality|Hazardous': 'Gevaarlik',
    },
  });
  const h = harness(sourceOf(payload([station('a', 5)])));
  await h.layer.update();
  const { legend } = h.layer.getRowControls();
  assert.equal(legend[0].label, 'Goed');
  assert.equal(legend[5].label, 'Gevaarlik');
});

const STATUS_LINES = [
  ['key-required', 'OpenAQ key required: add OPENAQ_API_KEY'],
  ['key-rejected', 'OpenAQ key rejected'],
  ['rate-limited', 'OpenAQ rate limit reached; trying again shortly'],
  ['loading', 'Loading stations from OpenAQ…'],
];
for (const [state, line] of STATUS_LINES) {
  test(`status ${state} draws nothing and shows its line on the row`, async () => {
    const h = harness(sourceOf(payload([], { state, stale: false })));
    assert.equal(
      await h.layer.update(),
      true,
      'the first update still succeeds',
    );
    assert.equal(h.dots().items.size, 0);
    assert.equal(h.layer.getRowControls().info, line);
    assert.equal(h.layer.getStats().error, null);
  });
}

test('status failed with nothing held says unavailable; with stations held it says the readings are old', async () => {
  const empty = harness(
    sourceOf(payload([], { state: 'failed', stale: false })),
  );
  assert.equal(await empty.layer.update(), true);
  assert.equal(empty.layer.getRowControls().info, 'SA air quality unavailable');
  const held = harness(
    sourceOf(payload([station('a', 12)], { state: 'failed', stale: true })),
  );
  await held.layer.update();
  assert.equal(held.dots().items.size, 1, 'the held stations stay drawn');
  assert.equal(
    held.layer.getRowControls().info,
    'Showing the last readings; the latest refresh failed',
  );
});

test('stale readings show the stale line; a rate limit with held stations shows both', async () => {
  const stale = harness(
    sourceOf(payload([station('a', 12)], { state: 'ok', stale: true })),
  );
  await stale.layer.update();
  assert.equal(
    stale.layer.getRowControls().info,
    'Showing the last readings; the latest refresh failed',
  );
  const both = harness(
    sourceOf(
      payload([station('a', 12)], { state: 'rate-limited', stale: true }),
    ),
  );
  await both.layer.update();
  assert.equal(
    both.layer.getRowControls().info,
    'OpenAQ rate limit reached; trying again shortly · Showing the last readings; the latest refresh failed',
  );
  const fresh = harness(sourceOf(payload([station('a', 12)])));
  await fresh.layer.update();
  assert.equal(fresh.layer.getRowControls().info, undefined);
});

test('the status line clears when the next refresh is healthy', async () => {
  let next = payload([], { state: 'key-required', stale: false });
  const h = harness({ getSnapshot: async () => next });
  await h.layer.update();
  assert.ok(h.layer.getRowControls().info);
  next = payload([station('a', 12)]);
  await h.layer.update();
  assert.equal(h.layer.getRowControls().info, undefined);
  assert.equal(h.dots().items.size, 1);
});

test('enableFailureMessage: null before and after a good load, the key reasons while the key is missing or refused', async () => {
  let next = payload([station('a', 12)]);
  const h = harness({ getSnapshot: async () => next });
  assert.equal(h.layer.enableFailureMessage(), null, 'nothing failed yet');
  await h.layer.update();
  assert.equal(h.layer.enableFailureMessage(), null);
  next = payload([], { state: 'key-required', stale: false });
  assert.equal(await h.layer.update(), true);
  assert.equal(
    h.layer.enableFailureMessage(),
    'OpenAQ key required: add OPENAQ_API_KEY',
  );
  next = payload([], { state: 'key-rejected', stale: false });
  await h.layer.update();
  assert.equal(h.layer.enableFailureMessage(), 'OpenAQ key rejected');
  next = payload([station('a', 12)]);
  await h.layer.update();
  assert.equal(h.layer.enableFailureMessage(), null);
  next = payload([], { state: 'rate-limited', stale: false });
  await h.layer.update();
  assert.equal(
    h.layer.enableFailureMessage(),
    null,
    'a rate limit is no start failure',
  );
});

test('a key added while the layer was off, then a start the server cannot answer, reads as unavailable', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let next = payload([], { state: 'key-required', stale: false });
  const h = harness({
    getSnapshot: async () => {
      if (next instanceof Error) throw next;
      return next;
    },
  });
  assert.equal(await h.layer.update(), true);
  assert.equal(
    h.layer.enableFailureMessage(),
    'OpenAQ key required: add OPENAQ_API_KEY',
  );
  h.layer.disable();
  // The key is added; the server restarts, so the next start cannot reach it.
  next = new TypeError('fetch failed');
  h.layer.enable();
  assert.equal(await h.layer.update(), false);
  assert.equal(h.layer.enableFailureMessage(), 'SA air quality unavailable');
  assert.equal(h.layer.getRowControls().info, 'SA air quality unavailable');
  assert.equal(h.layer.getStats().keyRequired, false);
});

test('the layer names the OpenAQ key; a missing or refused key is keyRequired, never a degraded feed', async () => {
  let next = payload([station('a', 12)]);
  const h = harness({ getSnapshot: async () => next });
  assert.equal(h.layer.requiresKeyId, 'openaq');
  assert.ok(
    KEY_SETUP_KEYS.some((entry) => entry.id === 'openaq'),
    'the declared id is in the key registry',
  );
  await h.layer.update();
  assert.equal(h.layer.getStats().keyRequired, false);
  for (const state of ['key-required', 'key-rejected']) {
    next = payload([], { state, stale: false });
    assert.equal(await h.layer.update(), true);
    const stats = h.layer.getStats();
    assert.equal(stats.keyRequired, true, state);
    assert.equal(stats.error, null, state);
    assert.equal(layerFeedState(stats), 'nominal', state);
  }
  next = payload([station('a', 12)]);
  await h.layer.update();
  assert.equal(h.layer.getStats().keyRequired, false);
});

test('stats are stale only while stations from before a failed sweep are held', async () => {
  const held = harness(
    sourceOf(payload([station('a', 12)], { state: 'failed', stale: true })),
  );
  await held.layer.update();
  assert.equal(held.layer.getStats().stale, true);
  assert.equal(layerFeedState(held.layer.getStats()), 'stale');
  const empty = harness(
    sourceOf(payload([], { state: 'rate-limited', stale: true })),
  );
  await empty.layer.update();
  assert.equal(empty.layer.getStats().stale, false);
  const fresh = harness(sourceOf(payload([station('a', 12)])));
  await fresh.layer.update();
  assert.equal(fresh.layer.getStats().stale, false);
});

test('a first load that fails names the layer for the start-failure toast', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let next = new Error('SA air quality HTTP 503 secret-body');
  const h = harness({
    getSnapshot: async () => {
      if (next instanceof Error) throw next;
      return next;
    },
  });
  assert.equal(await h.layer.update(), false);
  // Never the raw error text; the translated, fixed line.
  assert.equal(h.layer.enableFailureMessage(), 'SA air quality unavailable');
  assert.equal(h.layer.getRowControls().info, 'SA air quality unavailable');
  assert.equal(h.layer.getStats().error, 'SA air quality HTTP 503 secret-body');
  next = payload([station('a', 12)]);
  assert.equal(await h.layer.update(), true);
  assert.equal(h.layer.enableFailureMessage(), null);
  assert.equal(h.layer.getRowControls().info, undefined);
  assert.equal(h.layer.getStats().error, null);
});

test('a status failed with nothing held is an unavailable start', async () => {
  const h = harness(sourceOf(payload([], { state: 'failed', stale: false })));
  await h.layer.update();
  assert.equal(h.layer.enableFailureMessage(), 'SA air quality unavailable');
});

test('a failed refresh keeps the dots and does not claim the data is unavailable', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let next = payload([station('a', 12)]);
  const h = harness({
    getSnapshot: async () => {
      if (next instanceof Error) throw next;
      return next;
    },
  });
  await h.layer.update();
  next = new Error('SA air quality HTTP 502');
  assert.equal(await h.layer.update(), false);
  assert.equal(h.dots().items.size, 1);
  assert.equal(h.layer.getRowControls().info, undefined);
  assert.equal(h.layer.enableFailureMessage(), null);
  next = { stations: 'x' };
  assert.equal(await h.layer.update(), false);
  assert.equal(h.dots().items.size, 1);
});

test('the normaliser drops bad stations before they are drawn', async () => {
  const h = harness(
    sourceOf(
      payload([
        station('a', 12),
        station('b', 12, { lat: NaN }),
        station('', 12),
      ]),
    ),
  );
  await h.layer.update();
  assert.equal(h.dots().items.size, 1);
  assert.equal(h.layer.getStats().count, 1);
});

test('an unknown source is refused', () => {
  assert.throws(() => createSaAirQualityLayer({}), /snapshot source/);
  assert.throws(
    () => createSaAirQualityLayer({ source: {} }),
    /snapshot source/,
  );
});

test('update before enable does nothing; destroy disposes the set', async () => {
  const viewer = { scene: { pick: () => null } };
  const { draw } = bindFakeDraw(viewer);
  const layer = createSaAirQualityLayer({ source: sourceOf(payload([])), now });
  layer.init(viewer);
  assert.equal(await layer.update(), false);
  layer.destroy();
  assert.ok(liveSet(draw, ':dots') === undefined);
});

test('numeric station ids (as the server sends them) draw, count, pick, show a card and list', async () => {
  const h = harness(
    sourceOf(
      payload([
        station(4101, 12, { licences: [] }),
        station(4102, 80, { lat: -30, isMonitor: false }),
      ]),
    ),
  );
  assert.equal(await h.layer.update(), true);
  assert.deepEqual(
    [...h.dots().items.keys()],
    ['sa-air-quality:4101', 'sa-air-quality:4102'],
  );
  const counts = h.layer.getRowControls().legend.map((r) => r.count);
  assert.deepEqual(counts, [0, 1, 0, 1, 0, 0, 0]);
  h.click('sa-air-quality:4101');
  assert.equal(h.overlay.entries.get(ID)[0].id, 'sa-air-quality-card:4101');
  const records = h.layer.getAnalystRecords();
  assert.deepEqual(
    records.map((r) => r.id),
    ['4101', '4102'],
  );
});
