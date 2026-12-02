import assert from 'node:assert/strict';
import test from 'node:test';
import { STATION_MAX_ALTITUDE_M, createSaCrimeLayer } from './index.js';
import { HEADLINES } from './categories.js';
import { COUNT_COLORS, FILL_ALPHA, NEUTRAL } from './records.js';
import { fakeInputUnderLabel } from '../../input/testDoubles.mjs';
import { createStubRenderer } from '../../render/stub/index.js';
import { bindRenderer } from '../../render/rendererOf.js';
import { fromDegrees, positionToEcef } from '../../geo/ellipsoid.js';
import { hexColor } from '../../render/color.js';
import { bindFakeDraw } from '../../testSupport/fakeDrawPort.mjs';
import { fakeCameraPort } from '../../testSupport/fakeCameraPort.mjs';

// Everything here is invented: made-up precincts, stations and counts.
const ID = 'sa-crime';
const square = (lon, lat, d = 0.01) => [
  [lon, lat],
  [lon + d, lat],
  [lon + d, lat + d],
  [lon, lat + d],
];
const box = (lon, lat, d = 0.01) => [lon, lat, lon + d, lat + d];
const precinct = (id, name, lon, counts, extra = {}) => ({
  id,
  name,
  district: 'Test District',
  province: 'Test Province',
  rings: [square(lon, -26.1)],
  bbox: box(lon, -26.1),
  counts,
  ...extra,
});
// [previous, latest] per code. With the Full 17 latest values 0, 10, 20, 30,
// 40, 50 the count breaks are 10, 20, 30, 40 and the classes 0 to 5.
const series = (full, cat) => ({ 'Full 17': full, 'Cat 01': cat });
const PRECINCTS = [
  precinct('t0', 'Test North', 28.0, series([0, 0], [1, 2])),
  precinct('t1', 'Test Süd-West', 28.02, series([20, 10], [3, 5])),
  precinct('t2', 'Test East', 28.04, series([20, 20], [5, 9])),
  precinct('t3', 'Test South', 28.06, series([25, 30], [9, 12])),
  precinct('t4', 'Test West', 28.08, series([40, 40], [12, 40])),
  precinct('t5', 'Test Centre', 28.1, series([10, 50], [40, 60])),
  precinct('t6', 'Test Outline Only', 28.12, null),
];
const stationRow = (name, lon, lat) => ({ name, lon, lat });
const payload = (extra = {}) => ({
  state: 'ok',
  generatedAt: '2026-01-01T00:00:00.000Z',
  periods: [
    { start: '2025-01', end: '2025-03' },
    { start: '2026-01', end: '2026-03' },
  ],
  categories: [
    { code: 'Full 17', name: 'Serious 17 test' },
    { code: 'Cat 01', name: 'Contact test' },
    { code: '1', name: 'Murder' },
  ],
  precincts: PRECINCTS,
  stations: [
    stationRow('Test North', 28.005, -26.095),
    stationRow('Test Süd-West', 28.025, -26.095),
  ],
  unmatched: { workbookOnly: 0, shapeOnly: 0 },
  ...extra,
});

const NOT_PREPARED =
  'Crime data not prepared: run node scripts/sa-crime-prepare.mjs';
const UNAVAILABLE = 'SA crime data unavailable';

test.beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
});

const made = [];
test.afterEach(() => {
  for (const layer of made.splice(0)) layer.destroy();
});

/** A source answering with `value` (or a function of the call count), recording calls. */
function sourceOf(value = payload()) {
  const calls = [];
  return {
    calls,
    async getAll({ signal } = {}) {
      calls.push({ signal });
      const answer = typeof value === 'function' ? value(calls.length) : value;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

function deferredSource() {
  const calls = [];
  return {
    calls,
    getAll({ signal } = {}) {
      return new Promise((resolve, reject) => {
        calls.push({ signal, resolve, reject });
      });
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const liveSet = (draw, suffix) =>
  [...draw.sets.values()].find(
    (record) => !record.disposed && record.spec.id.endsWith(suffix),
  );

function harness(
  source,
  { height = 30_000, clickCard = () => null, enable = true } = {},
) {
  const overlay = { entries: new Map(), visible: null };
  const viewer = {
    scene: { pick: () => null },
    canvas: { clientWidth: 800, clientHeight: 600 },
  };
  const cam = fakeCameraPort();
  cam.setPose({ lon: 28.05, lat: -26.05, height });
  const { draw } = bindFakeDraw(viewer, { camera: cam.port });
  const input = fakeInputUnderLabel(viewer);
  let pickResult = null;
  viewer.scene.pick = () => pickResult;
  const layer = createSaCrimeLayer({
    source,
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
  made.push(layer);
  layer.init(viewer);
  if (enable) layer.enable(viewer);
  return {
    layer,
    overlay,
    cam,
    draw,
    fills: () => liveSet(draw, ':fills'),
    lines: () => liveSet(draw, ':lines'),
    stations: () => liveSet(draw, ':stations'),
    move(h) {
      cam.setPose({ height: h });
      cam.emit('moveEnd');
    },
    click(id, setId = liveSet(draw, ':fills').spec.id) {
      pickResult = id ? { id: { set: setId, id } } : null;
      input.click({ x: 10, y: 10 });
    },
  };
}

const fillColor = (h, id) => h.fills().items.get(`sa-crime:${id}:0`).fill;

test('the layer: id, name, icon, source line, the station height, no timed refresh', () => {
  const h = harness(sourceOf());
  assert.equal(h.layer.id, ID);
  assert.equal(h.layer.name, 'SA crime by police precinct');
  assert.equal(h.layer.icon, '🚔');
  assert.equal(h.layer.source, 'SAPS');
  assert.equal(h.layer.updateInterval, 0);
  assert.equal(STATION_MAX_ALTITUDE_M, 80000);
});

test('one ground fill set, one draped outline set over it, one GPU station icon set', () => {
  const h = harness(sourceOf(), { enable: false });
  const [fills, lines, stations] = [h.fills(), h.lines(), h.stations()];
  assert.equal(fills.kind, 'shapes');
  assert.equal(lines.kind, 'lines');
  assert.equal(stations.kind, 'icons');
  for (const set of [fills, lines, stations]) {
    assert.match(set.spec.id, /^sa-crime:\d+:/);
    assert.equal(set.spec.clampTo, 'both');
    assert.equal(set.show, false, 'hidden until enabled');
  }
  assert.equal(fills.spec.groundOrder, 2);
  assert.equal(lines.spec.groundOrder, 3);
  assert.deepEqual(stations.spec.recede, {});
  assert.equal(stations.spec.horizonCull, true);
  h.layer.enable();
  assert.equal(h.fills().show, true);
  assert.equal(h.lines().show, true);
  assert.equal(h.stations().show, true);
});

test('enable fetches once; the whole country is drawn with the class colours', async () => {
  const source = sourceOf();
  const h = harness(source);
  assert.equal(await h.layer.update(), true);
  assert.equal(source.calls.length, 1, 'enable and update share one fetch');
  await h.layer.update();
  assert.equal(source.calls.length, 1, 'a loaded layer is not fetched again');
  assert.equal(h.fills().items.size, 6, 'one fill per precinct with counts');
  assert.equal(h.lines().items.size, 7, 'one outline per precinct');
  assert.deepEqual(
    ['t0', 't1', 't2', 't3', 't4', 't5'].map((id) => fillColor(h, id)),
    COUNT_COLORS.map((c) => hexColor(c, FILL_ALPHA)),
  );
  const fill = h.fills().items.get('sa-crime:t1:0');
  assert.equal(fill.geometry.kind, 'polygon');
  assert.equal(fill.height, 'clampGround');
  assert.deepEqual(fill.geometry.rings[0][0], { lon: 28.02, lat: -26.1 });
  const line = h.lines().items.get('sa-crime:t1:0');
  assert.equal(line.mode, 'draped');
  assert.equal(line.widthPx, 1);
  assert.equal(line.positions.length, 5, 'the ring is closed');
  assert.equal(h.layer.getStats().count, 7);
  assert.equal(h.layer.getStats().error, null);
});

test('a precinct with no statistics is an outline only, in the neutral grey', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  assert.equal(h.fills().items.has('sa-crime:t6:0'), false);
  assert.deepEqual(
    h.lines().items.get('sa-crime:t6:0').style.color,
    hexColor(NEUTRAL, 1),
  );
  h.layer.setParams({ show: 'change' });
  assert.equal(h.fills().items.has('sa-crime:t6:0'), false, 'still none');
});

test('setParams recolours in place with no refetch and keeps the outlines', async () => {
  const source = sourceOf();
  const h = harness(source);
  await h.layer.update();
  const linesBefore = h.lines().writes;
  const fillsBefore = h.fills().writes;
  assert.equal(h.layer.setParams({ show: 'change' }), true);
  assert.equal(source.calls.length, 1);
  assert.equal(h.lines().writes, linesBefore, 'outlines untouched');
  assert.equal(h.fills().writes, fillsBefore + 1, 'one in-place upsert');
  assert.deepEqual(h.layer.getParams(), {
    category: 'Full 17',
    show: 'change',
  });
  assert.deepEqual(fillColor(h, 't1'), hexColor('#1a9641', FILL_ALPHA));
  assert.deepEqual(fillColor(h, 't2'), hexColor('#ffffbf', FILL_ALPHA));
  assert.deepEqual(fillColor(h, 't3'), hexColor('#d7191c', FILL_ALPHA));
  assert.deepEqual(fillColor(h, 't0'), hexColor(NEUTRAL, FILL_ALPHA));
  assert.equal(h.fills().items.size, 6, 'the same fills, not rebuilt');
  // A partial params object merges: the show stays.
  assert.equal(h.layer.setParams({ category: 'Cat 01' }), true);
  assert.deepEqual(h.layer.getParams(), { category: 'Cat 01', show: 'change' });
});

test('setParams with what is already shown writes nothing; a change writes only the fills that changed colour', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  const before = h.fills().writes;
  assert.equal(h.layer.setParams({ show: 'count', category: 'Full 17' }), true);
  assert.equal(h.fills().writes, before, 'nothing changed, nothing drawn');
  const seen = [];
  const record = h.fills();
  const set = record.items.set.bind(record.items);
  record.items.set = (key, value) => {
    seen.push(key);
    return set(key, value);
  };
  // Cat 01 latest 2, 5, 9, 12, 40, 60: only t0 changes class (0 to 1).
  h.layer.setParams({ category: 'Cat 01' });
  assert.deepEqual(seen, ['sa-crime:t0:0']);
});

test('setParams rejects a bad category, a bad show and a non-object, changing nothing', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  const before = h.layer.getParams();
  for (const bad of [
    { category: 'Bogus' },
    { category: 'A 02' },
    { category: '5' },
    { category: 7 },
    { show: 'rate' },
    { show: 3 },
    { show: 'change', category: 'Bogus' },
    {},
    null,
    undefined,
    'count',
  ])
    assert.equal(h.layer.setParams(bad), false, JSON.stringify(bad));
  assert.deepEqual(h.layer.getParams(), before);
  assert.equal(
    h.layer.setParams({ category: '1' }),
    true,
    'a code in the payload',
  );
});

test('stations: drawn at 79 km, cleared at 81 km, as clamped GPU icons', async () => {
  const h = harness(sourceOf(), { height: 79_000 });
  await h.layer.update();
  const items = [...h.stations().items.values()];
  assert.equal(items.length, 2);
  assert.match(items[0].id, /^sa-crime-station:/);
  assert.equal(items[0].height, 'clampGround');
  assert.equal(items[0].disableDepthTest, Number.POSITIVE_INFINITY);
  assert.ok(items[0].image.svg.includes('#0b3d91'), 'SAPS blue');
  assert.equal(items[0].image, items[1].image, 'one shared sprite');
  h.move(81_000);
  assert.equal(h.stations().items.size, 0);
  h.move(79_000);
  assert.equal(h.stations().items.size, 2);
  h.move(STATION_MAX_ALTITUDE_M);
  assert.equal(h.stations().items.size, 2, 'at the limit is still shown');
  assert.equal(h.fills().items.size, 6, 'the fills stay at any height');
});

test('a layer enabled above 80 km draws no stations until the camera comes down', async () => {
  const h = harness(sourceOf(), { height: 81_000 });
  await h.layer.update();
  assert.equal(h.stations().items.size, 0);
  assert.equal(h.fills().items.size, 6);
  h.move(10_000);
  assert.equal(h.stations().items.size, 2);
});

test('row controls: six chips with the active one, the Show switch', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  const { chips, segmented } = h.layer.getRowControls();
  assert.deepEqual(
    chips.map((c) => c.id),
    HEADLINES.map((c) => `cat-${c.code}`),
  );
  assert.deepEqual(chips[0], {
    id: 'cat-Full 17',
    label: 'Serious 17',
    title: '17 community-reported serious crimes',
    active: true,
    params: { category: 'Full 17' },
  });
  assert.deepEqual(
    chips.map((c) => c.active),
    [true, false, false, false, false, false],
  );
  assert.equal(segmented.id, 'show');
  assert.equal(segmented.label, 'Show');
  assert.equal(segmented.ariaLabel, 'Show crime as');
  assert.deepEqual(
    segmented.options.map((o) => [o.label, o.active, o.params]),
    [
      ['Count', true, { show: 'count' }],
      ['Change', false, { show: 'change' }],
    ],
  );
  h.layer.setParams({ category: 'Cat 01', show: 'change' });
  const next = h.layer.getRowControls();
  assert.equal(next.chips.find((c) => c.active).params.category, 'Cat 01');
  assert.equal(next.segmented.options[1].active, true);
});

test('row controls: the legend with the counts-not-rates blurb, and the stations without a boundary', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  const { legend } = h.layer.getRowControls();
  assert.deepEqual(
    legend.map((row) => row.count),
    [1, 1, 1, 1, 1, 1, 1],
    'one per class, then no statistics',
  );
  assert.equal(legend.at(-1).label, 'No statistics');
  assert.equal(
    legend[0].blurb,
    'Jan–Mar 2026 vs Jan–Mar 2025 · Counts, not rates: busy precincts show more crime.',
    'the quarter and its comparison base lead the blurb',
  );
  assert.equal(legend[1].blurb, undefined, 'only the first entry');
  assert.equal(h.layer.getRowControls().info, undefined);

  const one = harness(
    sourceOf(payload({ unmatched: { workbookOnly: 1, shapeOnly: 0 } })),
  );
  await one.layer.update();
  assert.equal(
    one.layer.getRowControls().legend[0].blurb,
    'Jan–Mar 2026 vs Jan–Mar 2025 · Counts, not rates: busy precincts show more crime. 1 station has no boundary',
  );
  const many = harness(
    sourceOf(payload({ unmatched: { workbookOnly: 3, shapeOnly: 0 } })),
  );
  await many.layer.update();
  assert.match(
    many.layer.getRowControls().legend[0].blurb,
    /3 stations have no boundary$/,
  );
  many.layer.setParams({ show: 'change' });
  const change = many.layer.getRowControls().legend;
  assert.ok(change.every((row) => typeof row.count === 'number'));
  assert.equal(change[0].label, 'Down 20%+');
});

test('row info while enabled: not prepared, unavailable; nothing while off', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const none = harness(sourceOf({ state: 'no-data', reason: 'missing' }));
  assert.equal(await none.layer.update(), true, 'the start still succeeds');
  assert.equal(none.fills().items.size, 0);
  assert.equal(none.layer.getRowControls().info, NOT_PREPARED);
  assert.deepEqual(none.layer.getRowControls().legend, []);
  none.layer.disable();
  assert.equal(none.layer.getRowControls().info, undefined);

  const failed = harness(sourceOf(new Error('SA crime HTTP 500 secret-body')));
  assert.equal(await failed.layer.update(), false);
  assert.equal(failed.layer.getRowControls().info, UNAVAILABLE);
  assert.equal(
    failed.layer.getStats().error,
    'SA crime HTTP 500 secret-body',
    'the raw error stays in the stats',
  );
});

test('enableFailureMessage: the prepare script, or unavailable; kept through disable; reset by enable', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const none = harness(sourceOf({ state: 'no-data', reason: 'missing' }));
  await none.layer.update();
  none.layer.disable();
  assert.equal(none.layer.enableFailureMessage(), NOT_PREPARED);
  none.layer.enable();
  assert.equal(none.layer.enableFailureMessage(), null);

  const failed = harness(sourceOf(new Error('boom')));
  assert.equal(await failed.layer.update(), false);
  failed.layer.disable();
  assert.equal(failed.layer.enableFailureMessage(), UNAVAILABLE);

  const ok = harness(sourceOf());
  await ok.layer.update();
  assert.equal(ok.layer.enableFailureMessage(), null);

  const odd = harness(sourceOf({ state: 'odd' }));
  assert.equal(await odd.layer.update(), false, 'a malformed answer fails');
  assert.equal(odd.layer.enableFailureMessage(), UNAVAILABLE);
});

test('a failed load is fetched again by the next update', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let next = new Error('boom');
  const source = sourceOf(() => next);
  const h = harness(source);
  assert.equal(await h.layer.update(), false);
  next = payload();
  assert.equal(await h.layer.update(), true);
  assert.equal(source.calls.length, 2);
  assert.equal(h.fills().items.size, 6);
  assert.equal(h.layer.getRowControls().info, undefined);
});

test('a click on a precinct fill or outline shows its card at the precinct', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  h.click('sa-crime:t1:0');
  const [card] = h.overlay.entries.get(ID);
  assert.equal(card.id, 'sa-crime-precinct-card:t1');
  assert.equal(card.title, 'Test Süd-West police precinct');
  const anchor = positionToEcef(fromDegrees(28.025, -26.095));
  const at = positionToEcef(card.position);
  assert.ok(Math.hypot(at.x - anchor.x, at.y - anchor.y, at.z - anchor.z) < 50);
  h.click(null);
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  h.click('sa-crime:t6:0', h.lines().spec.id);
  assert.equal(h.overlay.entries.get(ID)[0].id, 'sa-crime-precinct-card:t6');
});

test('a station click shows the station card at the station, over the precinct beneath', async () => {
  const h = harness(sourceOf(), { height: 5000 });
  await h.layer.update();
  const [id] = h.stations().items.keys();
  h.click(id, h.stations().spec.id);
  const [card] = h.overlay.entries.get(ID);
  assert.match(card.id, /^sa-crime-station-card:/);
  assert.equal(card.title, 'Test North police station');
  assert.equal(card.position.x, h.stations().items.get(id).pos.x);
  h.click('sa-crime:t0:0');
  assert.equal(h.overlay.entries.get(ID)[0].id, 'sa-crime-precinct-card:t0');
});

test('a card painted on top takes the click and keeps the selection', async () => {
  let cardHit = null;
  const h = harness(sourceOf(), { clickCard: () => cardHit });
  await h.layer.update();
  h.click('sa-crime:t1:0');
  cardHit = { sourceId: 'sa-wards-2026', entryId: 'x' };
  h.click('sa-crime:t2:0');
  h.click(null);
  assert.equal(h.overlay.entries.get(ID)[0].id, 'sa-crime-precinct-card:t1');
});

test('another layer’s pick clears the card without hiding the source; a foreign set with our id is ignored', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  h.click('sa-crime:t1:0');
  h.click('sa-wards:w1:0', 'sa-wards:1:fills');
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  assert.notEqual(h.overlay.visible, false);
  h.click('sa-crime:t1:0', 'sa-news:9:dots');
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
});

test('setParams refreshes an open precinct card', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  h.click('sa-crime:t2:0');
  const before = h.overlay.entries.get(ID)[0];
  h.layer.setParams({ category: 'Cat 01' });
  const after = h.overlay.entries.get(ID)[0];
  assert.equal(after.id, before.id);
  assert.notDeepEqual(after.details, before.details, 'the card follows');
});

test('analyst records: precincts with statistics for the category, biggest first, at the box centre', async () => {
  const h = harness(sourceOf());
  await h.layer.update();
  const records = h.layer.getAnalystRecords();
  assert.deepEqual(
    records.map((r) => [r.id, r.count]),
    [
      ['t5', 50],
      ['t4', 40],
      ['t3', 30],
      ['t2', 20],
      ['t1', 10],
      ['t0', 0],
    ],
  );
  assert.equal(records[0].name, 'Test Centre');
  assert.ok(Math.abs(records[0].lon - 28.105) < 1e-9);
  assert.ok(Math.abs(records[0].lat - -26.095) < 1e-9);
  assert.equal(h.layer.getAnalystRecords(2).length, 2);
  h.layer.setParams({ category: 'Cat 01' });
  assert.equal(h.layer.getAnalystRecords()[0].count, 60);
  h.layer.disable();
  assert.deepEqual(h.layer.getAnalystRecords(), []);
});

test('disable clears the sets, the card and the camera listener; enable fetches again', async () => {
  const source = sourceOf();
  const h = harness(source, { height: 5000 });
  await h.layer.update();
  assert.equal(h.cam.listenerCount('moveEnd'), 1);
  h.click('sa-crime:t1:0');
  h.layer.disable();
  assert.equal(h.cam.listenerCount('moveEnd'), 0);
  for (const set of [h.fills(), h.lines(), h.stations()]) {
    assert.equal(set.show, false);
    assert.equal(set.items.size, 0);
  }
  assert.equal(h.overlay.entries.get(ID), undefined);
  assert.equal(h.overlay.visible, false);
  assert.equal(h.layer.getRowControls().info, undefined);
  h.layer.enable();
  assert.equal(await h.layer.update(), true);
  assert.equal(source.calls.length, 2);
  assert.equal(h.fills().items.size, 6);
  assert.equal(h.cam.listenerCount('moveEnd'), 1);
});

test('disable during the fetch aborts it, and a late answer draws nothing', async () => {
  const source = deferredSource();
  const h = harness(source);
  const pending = h.layer.update();
  h.layer.disable();
  assert.equal(source.calls[0].signal.aborted, true);
  source.calls[0].resolve(payload());
  await pending;
  await flush();
  assert.equal(h.fills().items.size, 0);
});

test('update before enable does nothing; destroy disposes every set', async () => {
  const source = sourceOf();
  const h = harness(source, { enable: false });
  assert.equal(await h.layer.update(), false);
  assert.equal(source.calls.length, 0);
  h.layer.destroy();
  for (const suffix of [':fills', ':lines', ':stations'])
    assert.equal(liveSet(h.draw, suffix), undefined, suffix);
});

test('the row is told when a load settles', async () => {
  const h = harness(sourceOf());
  let told = 0;
  h.layer.setRowControlsListener(() => {
    told += 1;
  });
  await h.layer.update();
  assert.ok(told > 0);
});

test('the real stub renderer: fills on the ground where the precinct is, and a station placed', async () => {
  const renderer = createStubRenderer();
  const viewer = {};
  bindRenderer(viewer, renderer);
  const api = renderer.testing;
  renderer.camera.setView({
    destination: { lon: 28.005, lat: -26.095, height: 10_000 },
  });
  const layer = createSaCrimeLayer({ source: sourceOf() });
  layer.init(viewer);
  layer.enable(viewer);
  assert.equal(await layer.update(), true);
  const fillsId = api.sets().find((id) => id.endsWith(':fills'));
  assert.ok(fillsId?.startsWith(`${ID}:`));
  const fills = api.setRecord(fillsId);
  assert.equal(fills.kind, 'shapes');
  assert.equal(fills.items.get('sa-crime:t1:0').height, 'clampGround');
  const stationsId = api.sets().find((id) => id.endsWith(':stations'));
  const [stationId] = api.setRecord(stationsId).items.keys();
  const placed = api.drawnPosition({ set: stationsId, id: stationId });
  assert.ok(placed, 'the station is placed');
  const want = positionToEcef(fromDegrees(28.005, -26.095));
  const got = positionToEcef(placed);
  assert.ok(Math.hypot(got.x - want.x, got.y - want.y, got.z - want.z) < 5000);
  layer.destroy();
});

test('a source without getAll is refused', () => {
  assert.throws(() => createSaCrimeLayer({}), /source/);
  assert.throws(
    () => createSaCrimeLayer({ source: { getView() {} } }),
    /source/,
  );
});
