import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FILL_MAX_ALTITUDE_M,
  STATION_MAX_ALTITUDE_M,
  createSaVotingDistrictsLayer,
} from './index.js';
import { DISTRICT_CAP, NEUTRAL } from './records.js';
import { fakeInputUnderLabel } from '../../input/testDoubles.mjs';
import { createStubRenderer } from '../../render/stub/index.js';
import { bindRenderer } from '../../render/rendererOf.js';
import { fromDegrees, positionToEcef } from '../../geo/ellipsoid.js';
import { hexColor } from '../../render/color.js';
import { bindFakeDraw } from '../../testSupport/fakeDrawPort.mjs';
import { fakeCameraPort } from '../../testSupport/fakeCameraPort.mjs';
import { OTHER_COLOR, PARTY_STYLES } from '../saElections/parties.js';

// Everything here is invented: ids 99999xxx, made-up names and parties.
const ID = 'sa-voting-districts';
const DEBOUNCE_MS = 400;
const square = (lon, lat, d = 0.01) => [
  [lon, lat],
  [lon + d, lat],
  [lon + d, lat + d],
  [lon, lat + d],
];
const won = (party, share = 0.6) => ({
  winner: { party, votes: 60, share },
  runnerUp: { party: 'SAMPLE FRONT', votes: 40, share: 0.4 },
  tie: false,
  margin: 0.2,
  turnout: 0.5,
  registered: 200,
});
const TIE = {
  winner: null,
  runnerUp: null,
  tie: true,
  margin: 0,
  turnout: 0.4,
  registered: 100,
};
const district = (vd, extra = {}) => ({
  vd,
  wardId: '99999012',
  muniCode: 'XX001',
  muniName: 'Example Municipality',
  sType: 'Urban',
  rings: [[square(28.0, -26.1)]],
  result: won('EXAMPLE PARTY'),
  ...extra,
});
const station = (vd, extra = {}) => ({
  vd,
  name: `Example Hall ${vd}`,
  venueType: 'Hall',
  address: '1 Nowhere Road',
  lat: -26.095,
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

const ZOOM_IN = 'Zoom in to see voting districts';
const TOO_MANY = 'Too many voting districts here; zoom in further';
const NOT_PREPARED =
  'Voting district data not prepared: run node scripts/sa-voting-districts-prepare.mjs';
const UNAVAILABLE = 'SA voting districts unavailable';

test.beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
});

// enable() schedules a fetch: every layer a test makes is destroyed after it,
// so none outlives its test.
const made = [];
test.afterEach(() => {
  for (const layer of made.splice(0)) layer.destroy();
});

/** A source answering every view with `value` (a function of the call, or a value), recording calls. */
function sourceOf(value) {
  const calls = [];
  return {
    calls,
    async getView({ bbox, signal }) {
      calls.push({ bbox, signal });
      const answer = typeof value === 'function' ? value(calls.length) : value;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

/**
 * A source whose answers the test releases, one per call. One that ignores
 * aborts answers anyway, late, as a response already on its way does.
 */
function deferredSource({ honoursAbort = true } = {}) {
  const calls = [];
  return {
    calls,
    getView({ bbox, signal }) {
      return new Promise((resolve, reject) => {
        if (honoursAbort)
          signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        calls.push({ bbox, signal, resolve, reject });
      });
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const liveSet = (draw, suffix) =>
  [...draw.sets.values()].find(
    (record) => !record.disposed && record.spec.id.endsWith(suffix),
  );
const liveSets = (draw, suffix) =>
  [...draw.sets.values()].filter(
    (record) => !record.disposed && record.spec.id.endsWith(suffix),
  );

function harness(
  source,
  {
    height = 30_000,
    lon = 28.05,
    lat = -26.05,
    clickCard = () => null,
    enable = true,
  } = {},
) {
  const overlay = { entries: new Map(), visible: null };
  const viewer = {
    scene: { pick: () => null },
    canvas: { clientWidth: 800, clientHeight: 600 },
  };
  const cam = fakeCameraPort();
  let centre = null;
  const place = (pose = {}) => {
    const x = pose.lon ?? lon;
    const y = pose.lat ?? lat;
    const h = pose.height ?? height;
    centre = fromDegrees(x, y, 0);
    cam.setPose({ lon: x, lat: y, height: h, position: fromDegrees(x, y, h) });
    cam.setViewRectangle({
      west: x - 1,
      south: y - 1,
      east: x + 1,
      north: y + 1,
    });
  };
  place();
  const { draw } = bindFakeDraw(viewer, {
    camera: cam.port,
    query: { pickEllipsoid: () => centre },
  });
  const input = fakeInputUnderLabel(viewer);
  let pickResult = null;
  viewer.scene.pick = () => pickResult;
  const layer = createSaVotingDistrictsLayer({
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
  const fills = () => liveSet(draw, ':fills');
  const lines = () => liveSet(draw, ':lines');
  const stations = () => liveSet(draw, ':stations');
  return {
    layer,
    overlay,
    cam,
    draw,
    place,
    fills,
    lines,
    stations,
    /** Move the camera and end the move; the refresh waits for the debounce. */
    move(pose) {
      place(pose);
      cam.emit('moveEnd');
    },
    click(id, setId = fills().spec.id) {
      pickResult = id ? { id: { set: setId, id } } : null;
      input.click({ x: 10, y: 10 });
    },
  };
}

test('the layer: id, name, icon, the two heights, and no timed refresh', () => {
  const h = harness(sourceOf(payload([])));
  assert.equal(h.layer.id, ID);
  assert.equal(h.layer.name, 'SA voting districts 2026');
  assert.equal(h.layer.icon, '🗳');
  assert.equal(h.layer.updateInterval, 0);
  assert.equal(FILL_MAX_ALTITUDE_M, 60000);
  assert.equal(STATION_MAX_ALTITUDE_M, 15000);
});

test('one ground fill set, one draped outline set over it, and one GPU station icon set', () => {
  const h = harness(sourceOf(payload([])), { enable: false });
  const fills = h.fills();
  const lines = h.lines();
  const stations = h.stations();
  assert.equal(fills.kind, 'shapes');
  assert.equal(lines.kind, 'lines');
  assert.equal(stations.kind, 'icons');
  for (const set of [fills, lines, stations]) {
    assert.match(set.spec.id, /^sa-voting-districts:\d+:/);
    assert.equal(set.spec.clampTo, 'both');
    assert.equal(set.show, false, 'hidden until enabled');
  }
  // Over the ward and council sets (ground order 0) and the SA district
  // outlines (1), whichever layer drew first, and the outlines over their
  // own fills.
  assert.equal(fills.spec.groundOrder, 2, 'fills draw over the wards');
  assert.equal(lines.spec.groundOrder, 3, 'outlines over the fills');
  // recede puts the set on the GPU icon path (budgeted ground sampling).
  assert.deepEqual(stations.spec.recede, {});
  assert.equal(stations.spec.horizonCull, true);
  h.layer.enable();
  assert.equal(h.fills().show, true);
  assert.equal(h.lines().show, true);
  assert.equal(h.stations().show, true);
});

test('above 60 km nothing is fetched and the row asks to zoom in', async () => {
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source, { height: FILL_MAX_ALTITUDE_M + 1000 });
  assert.equal(await h.layer.update(), true, 'the start still succeeds');
  assert.equal(source.calls.length, 0);
  assert.equal(h.fills().items.size, 0);
  assert.equal(h.layer.getRowControls().info, ZOOM_IN);
  assert.equal(h.layer.getStats().status, 'zoom-in');
  assert.equal(h.layer.enableFailureMessage(), null);
});

test('at 60 km the box around the view centre is fetched, sized by height and under 2°', async () => {
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source, { height: FILL_MAX_ALTITUDE_M });
  assert.equal(await h.layer.update(), true);
  assert.equal(source.calls.length, 1);
  const [west, south, east, north] = source.calls[0].bbox;
  assert.ok(west < 28.05 && east > 28.05 && south < -26.05 && north > -26.05);
  assert.ok(east - west < 2 && north - south < 2, 'within the route limit');
  // About the camera height each way: 60 km is about 0.54° of latitude.
  assert.ok(north - south > 0.9, String(source.calls[0].bbox));
  // Rounded outward to four decimals, as the request names it.
  for (const value of source.calls[0].bbox)
    assert.equal(Number(value.toFixed(4)), value);
  assert.equal(h.fills().items.size, 1);
  assert.equal(h.layer.getRowControls().info, undefined);
});

test('a low camera asks for a small box; a tilted view is clipped to what is in view', async () => {
  const source = sourceOf(payload([]));
  const h = harness(source, { height: 2000 });
  await h.layer.update();
  const [west, south, east, north] = source.calls[0].bbox;
  assert.ok(north - south < 0.1, String(source.calls[0].bbox));
  assert.ok(west < 28.05 && east > 28.05);
  const tilted = sourceOf(payload([]));
  const t2 = harness(tilted, { height: 50_000 });
  t2.cam.setViewRectangle({
    west: 28.0,
    south: -26.1,
    east: 28.2,
    north: -25.9,
  });
  await t2.layer.update();
  const box = tilted.calls[0].bbox;
  assert.ok(box[0] >= 28.0 && box[2] <= 28.2, String(box));
  assert.ok(box[1] >= -26.1 && box[3] <= -25.9, String(box));
});

test('between 15 and 60 km districts are drawn but stations are not', async () => {
  const h = harness(
    sourceOf(payload([district('99999001')], [station('99999001')])),
    { height: STATION_MAX_ALTITUDE_M + 1000 },
  );
  await h.layer.update();
  assert.equal(h.fills().items.size, 1);
  assert.equal(h.lines().items.size, 1);
  assert.equal(h.stations().items.size, 0);
});

test('at 15 km and below the stations are drawn as clamped GPU icons', async () => {
  const h = harness(
    sourceOf(payload([district('99999001')], [station('99999001')])),
    { height: STATION_MAX_ALTITUDE_M },
  );
  await h.layer.update();
  const items = [...h.stations().items.values()];
  assert.equal(items.length, 1);
  assert.match(items[0].id, /^sa-vd-station:/);
  assert.equal(items[0].height, 'clampGround');
  assert.equal(items[0].disableDepthTest, Number.POSITIVE_INFINITY);
  assert.ok(typeof items[0].image.svg === 'string', 'a generated sprite');
  assert.equal(items[0].pixelSize, undefined);
});

test('stations of one payload share one sprite', async () => {
  const h = harness(
    sourceOf(
      payload(
        [district('99999001')],
        [station('99999001'), station('99999002', { lat: -26.09 })],
      ),
    ),
    { height: 5000 },
  );
  await h.layer.update();
  const [a, b] = [...h.stations().items.values()];
  assert.equal(a.image, b.image);
});

test('fills: the winner’s colour at alpha 0.35 on the ground; the outline the same colour, draped and closed', async () => {
  const [known] = Object.keys(PARTY_STYLES);
  const color = PARTY_STYLES[known].color;
  const h = harness(
    sourceOf(payload([district('99999001', { result: won(known) })])),
  );
  await h.layer.update();
  const fill = h.fills().items.get('sa-vd:99999001:0');
  assert.ok(fill, 'item id is sa-vd:<district>:<polygon>');
  assert.equal(fill.geometry.kind, 'polygon');
  assert.equal(fill.height, 'clampGround');
  assert.deepEqual(fill.fill, hexColor(color, 0.35));
  assert.deepEqual(fill.geometry.rings[0][0], { lon: 28.0, lat: -26.1 });
  assert.deepEqual(fill.geometry.rings[0].at(-1), { lon: 28.0, lat: -26.1 });
  const line = h.lines().items.get('sa-vd:99999001:0');
  assert.equal(line.mode, 'draped');
  assert.equal(line.widthPx, 1);
  assert.deepEqual(line.style, { kind: 'solid', color: hexColor(color, 1) });
  assert.equal(line.positions.length, 5, 'the open ring is closed');
  assert.deepEqual(line.positions[0], line.positions.at(-1));
});

test('a party with no table entry fills in the other colour', async () => {
  const h = harness(sourceOf(payload([district('99999001')])));
  await h.layer.update();
  assert.deepEqual(
    h.fills().items.get('sa-vd:99999001:0').fill,
    hexColor(OTHER_COLOR, 0.35),
  );
});

test('a tie and a district without a result are both outlines only, in the neutral grey, as on the ward layer', async () => {
  const h = harness(
    sourceOf(
      payload([
        district('99999001', { result: TIE }),
        district('99999002', {
          result: null,
          rings: [[square(28.02, -26.1)]],
        }),
      ]),
    ),
  );
  await h.layer.update();
  assert.equal(
    h.fills().items.has('sa-vd:99999001:0'),
    false,
    'a tie: no fill',
  );
  assert.equal(h.fills().items.has('sa-vd:99999002:0'), false, 'no fill');
  assert.deepEqual(
    h.lines().items.get('sa-vd:99999002:0').style.color,
    hexColor(NEUTRAL, 1),
  );
  assert.deepEqual(
    h.lines().items.get('sa-vd:99999001:0').style.color,
    hexColor(NEUTRAL, 1),
  );
});

test('a district of several polygons draws a fill and an outline for each, holes in the fill', async () => {
  const hole = square(28.002, -26.098, 0.002);
  const h = harness(
    sourceOf(
      payload([
        district('99999001', {
          rings: [[square(28.0, -26.1), hole], [square(28.05, -26.1)]],
        }),
      ]),
    ),
  );
  await h.layer.update();
  assert.deepEqual(
    [...h.fills().items.keys()],
    ['sa-vd:99999001:0', 'sa-vd:99999001:1'],
  );
  assert.equal(
    h.fills().items.get('sa-vd:99999001:0').geometry.rings.length,
    2,
  );
  assert.deepEqual(
    [...h.lines().items.keys()],
    ['sa-vd:99999001:0', 'sa-vd:99999001:1'],
  );
});

test('move-end refreshes are debounced: one fetch 400 ms after the last move', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source);
  await h.layer.update();
  assert.equal(source.calls.length, 1);
  h.move({ lon: 28.1 });
  t.mock.timers.tick(DEBOUNCE_MS - 100);
  h.move({ lon: 28.15 });
  t.mock.timers.tick(DEBOUNCE_MS - 1);
  await flush();
  assert.equal(source.calls.length, 1, 'still waiting');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(source.calls.length, 2);
  const [west, , east] = source.calls[1].bbox;
  assert.ok(west < 28.15 && east > 28.15, 'the box of the last view');
});

test('the same view again is not fetched again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source);
  await h.layer.update();
  h.move({});
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(source.calls.length, 1);
});

test('a newer view aborts the request in flight, and its late answer is ignored', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = deferredSource({ honoursAbort: false });
  const h = harness(source);
  const first = h.layer.update();
  assert.equal(source.calls.length, 1);
  h.move({ lon: 28.2 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(source.calls.length, 2);
  assert.equal(source.calls[0].signal.aborted, true);
  assert.equal(source.calls[1].signal.aborted, false);
  // The first answers anyway, late: it must not draw.
  source.calls[0].resolve(payload([district('99999001')]));
  assert.equal(await first, true, 'superseded is no failure');
  assert.equal(h.fills().items.size, 0);
  source.calls[1].resolve(
    payload([district('99999002', { rings: [[square(28.2, -26.1)]] })]),
  );
  await flush();
  assert.deepEqual([...h.fills().items.keys()], ['sa-vd:99999002:0']);
  assert.equal(h.layer.getRowControls().info, undefined);
});

test('going above 60 km clears everything, aborts the request in flight and asks to zoom in; coming back refetches', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let next = payload([district('99999001')], [station('99999001')]);
  const source = sourceOf(() => next);
  const h = harness(source, { height: 10_000 });
  await h.layer.update();
  assert.equal(h.fills().items.size, 1);
  assert.equal(h.stations().items.size, 1);
  h.click('sa-vd:99999001:0');
  assert.equal(h.overlay.entries.get(ID).length, 1);

  // A request in flight when the camera climbs is dropped.
  const slow = deferredSource({ honoursAbort: false });
  source.getView = slow.getView;
  h.move({ lon: 28.3 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(slow.calls.length, 1);
  h.move({ height: 80_000 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(slow.calls[0].signal.aborted, true);
  assert.equal(h.fills().items.size, 0);
  assert.equal(h.lines().items.size, 0);
  assert.equal(h.stations().items.size, 0);
  assert.equal(h.layer.getRowControls().info, ZOOM_IN);
  assert.deepEqual(h.layer.getRowControls().legend, []);
  assert.equal(h.layer.getStats().count, 0);
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0, 'its card goes');
  assert.notEqual(h.overlay.visible, false, 'the card source is not hidden');
  // Still one live set of each kind: cleared, not leaked or replaced.
  assert.equal(liveSets(h.draw, ':fills').length, 1);

  // A late answer for the dropped request draws nothing.
  slow.calls[0].resolve(next);
  await flush();
  assert.equal(h.fills().items.size, 0);

  // Back down over the first view: it is fetched again.
  const again = sourceOf(() => next);
  source.getView = again.getView;
  h.move({ height: 10_000, lon: 28.05 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(again.calls.length, 1);
  assert.equal(h.fills().items.size, 1);
  assert.equal(h.layer.getRowControls().info, undefined);
});

test('descending below 15 km draws the stations; climbing above clears them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(
    sourceOf(payload([district('99999001')], [station('99999001')])),
    { height: 20_000 },
  );
  await h.layer.update();
  assert.equal(h.stations().items.size, 0);
  h.move({ height: 12_000 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(h.stations().items.size, 1);
  h.move({ height: 20_000 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(h.stations().items.size, 0);
  assert.equal(h.fills().items.size, 1);
});

test('each new view replaces the items of the same sets', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let n = 0;
  const h = harness(
    sourceOf(() => {
      n += 1;
      return payload([
        district(`9999900${n}`, { rings: [[square(28 + n / 100, -26.1)]] }),
      ]);
    }),
  );
  await h.layer.update();
  for (const lon of [28.1, 28.2, 28.3]) {
    h.move({ lon });
    t.mock.timers.tick(DEBOUNCE_MS);
    await flush();
  }
  assert.deepEqual([...h.fills().items.keys()], ['sa-vd:99999004:0']);
  assert.deepEqual([...h.lines().items.keys()], ['sa-vd:99999004:0']);
  for (const suffix of [':fills', ':lines', ':stations'])
    assert.equal(liveSets(h.draw, suffix).length, 1, suffix);
});

test('the real stub renderer: fills on the ground where the district is, and a station placed', async () => {
  const renderer = createStubRenderer();
  const viewer = {};
  bindRenderer(viewer, renderer);
  const api = renderer.testing;
  renderer.camera.setView({
    destination: { lon: 28.005, lat: -26.095, height: 10_000 },
  });
  const source = sourceOf(
    payload([district('99999001')], [station('99999001')]),
  );
  const layer = createSaVotingDistrictsLayer({ source });
  layer.init(viewer);
  layer.enable(viewer);
  assert.equal(await layer.update(), true);
  assert.equal(source.calls.length, 1);
  const [west, south, east, north] = source.calls[0].bbox;
  assert.ok(
    west < 28.005 && east > 28.005 && south < -26.095 && north > -26.095,
  );
  const fillsId = api.sets().find((id) => id.endsWith(':fills'));
  assert.ok(fillsId?.startsWith(`${ID}:`), 'a fills set is drawn');
  const fills = api.setRecord(fillsId);
  assert.equal(fills.kind, 'shapes');
  const fill = fills.items.get('sa-vd:99999001:0');
  assert.equal(fill.height, 'clampGround');
  assert.deepEqual(
    fill.geometry.rings[0].slice(0, 4),
    square(28.0, -26.1).map(([lon, lat]) => ({ lon, lat })),
  );
  const linesId = api.sets().find((id) => id.endsWith(':lines'));
  const outline = api.setRecord(linesId).items.get('sa-vd:99999001:0');
  const corner = positionToEcef(fromDegrees(28.0, -26.1));
  const start = positionToEcef(outline.positions[0]);
  assert.ok(
    Math.hypot(start.x - corner.x, start.y - corner.y, start.z - corner.z) < 1,
    'the outline starts at the district’s corner',
  );
  const stationsId = api.sets().find((id) => id.endsWith(':stations'));
  assert.equal(api.setRecord(stationsId).kind, 'icons');
  const [stationId] = api.setRecord(stationsId).items.keys();
  const placed = api.drawnPosition({ set: stationsId, id: stationId });
  assert.ok(placed, 'the station is placed');
  const want = positionToEcef(fromDegrees(28.005, -26.095));
  const got = positionToEcef(placed);
  assert.ok(
    Math.hypot(got.x - want.x, got.y - want.y, got.z - want.z) < 5000,
    'within 5 km of the station',
  );
  layer.destroy();
});

test('a click on a fill or an outline shows the district card at the district', async () => {
  const h = harness(sourceOf(payload([district('99999001')])));
  await h.layer.update();
  h.click('sa-vd:99999001:0');
  const [card] = h.overlay.entries.get(ID);
  assert.equal(card.id, 'sa-voting-district-card:99999001');
  assert.equal(card.title, 'Voting district 99999001');
  const anchor = positionToEcef(fromDegrees(28.005, -26.095));
  const at = positionToEcef(card.position);
  assert.ok(
    Math.hypot(at.x - anchor.x, at.y - anchor.y, at.z - anchor.z) < 50,
    'at the district’s centre',
  );
  h.click(null);
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  h.click('sa-vd:99999001:0', h.lines().spec.id);
  assert.equal(
    h.overlay.entries.get(ID)[0].id,
    'sa-voting-district-card:99999001',
  );
});

test('a click on a station shows the station card at the station', async () => {
  const h = harness(
    sourceOf(payload([district('99999001')], [station('99999001')])),
    { height: 5000 },
  );
  await h.layer.update();
  const [id] = h.stations().items.keys();
  h.click(id, h.stations().spec.id);
  const [card] = h.overlay.entries.get(ID);
  assert.match(card.id, /^sa-voting-station-card:/);
  assert.equal(card.title, 'Example Hall 99999001');
  assert.ok(card.details.includes('Voting district 99999001'));
  assert.equal(
    card.position.x,
    h.stations().items.get(id).pos.x,
    'at the station',
  );
});

test('a card painted on top takes the click and keeps the selection', async () => {
  let cardHit = null;
  const h = harness(sourceOf(payload([district('99999001')])), {
    clickCard: () => cardHit,
  });
  await h.layer.update();
  h.click('sa-vd:99999001:0');
  cardHit = { sourceId: 'sa-wards-2026', entryId: 'x' };
  h.click('sa-vd:99999001:0');
  h.click(null);
  assert.equal(h.overlay.entries.get(ID).length, 1);
  assert.equal(
    h.overlay.entries.get(ID)[0].id,
    'sa-voting-district-card:99999001',
  );
});

test('a pick of another layer’s set clears the card without hiding the source', async () => {
  const h = harness(sourceOf(payload([district('99999001')])));
  await h.layer.update();
  h.click('sa-vd:99999001:0');
  h.click('sa-wards:w1:0', 'sa-wards:1:fills');
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  assert.notEqual(h.overlay.visible, false);
  h.click('sa-vd:99999001:0');
  assert.equal(h.overlay.entries.get(ID).length, 1, 'the next click works');
});

test('an id of this layer’s shape in another set is not this layer’s', async () => {
  const h = harness(sourceOf(payload([district('99999001')])));
  await h.layer.update();
  h.click('sa-vd:99999001:0', 'sa-news:9:dots');
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
});

test('a new view that keeps the selected district keeps its card; one that drops it clears only the card', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let next = payload([
    district('99999001'),
    district('99999002', { rings: [[square(28.02, -26.1)]] }),
  ]);
  const h = harness(sourceOf(() => next));
  await h.layer.update();
  h.click('sa-vd:99999001:0');
  h.move({ lon: 28.06 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(
    h.overlay.entries.get(ID)[0].id,
    'sa-voting-district-card:99999001',
  );
  next = payload([district('99999002', { rings: [[square(28.02, -26.1)]] })]);
  h.move({ lon: 28.07 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(h.overlay.entries.get(ID)?.length ?? 0, 0);
  assert.notEqual(h.overlay.visible, false);
});

test('no-data draws nothing and names the prepare script, on the row and as the start failure', async () => {
  const h = harness(sourceOf(payload([], [], { state: 'no-data' })));
  assert.equal(await h.layer.update(), true, 'the start still succeeds');
  assert.equal(h.fills().items.size, 0);
  assert.equal(h.layer.getRowControls().info, NOT_PREPARED);
  assert.equal(h.layer.enableFailureMessage(), NOT_PREPARED);
  assert.equal(h.layer.getStats().error, null);
});

test('too-large draws nothing and asks to zoom in further', async () => {
  const h = harness(
    sourceOf(payload([district('99999001')], [], { state: 'too-large' })),
  );
  assert.equal(await h.layer.update(), true);
  assert.equal(h.fills().items.size, 0);
  assert.equal(h.layer.getRowControls().info, TOO_MANY);
  assert.equal(h.layer.enableFailureMessage(), null);
});

test('districts cut at the route’s cap draw what came and ask to zoom in further', async () => {
  const many = Array.from({ length: DISTRICT_CAP }, (_, i) =>
    district(`99999${String(i).padStart(4, '0')}`, {
      rings: [
        [square(28 + (i % 100) / 100, -26.3 + Math.floor(i / 100) / 100)],
      ],
    }),
  );
  const h = harness(sourceOf(payload(many, [], { truncated: true })));
  await h.layer.update();
  assert.equal(h.fills().items.size, DISTRICT_CAP);
  assert.equal(h.layer.getRowControls().info, TOO_MANY);
  assert.equal(h.layer.getStats().partial, true);
});

test('stations cut alone (the districts are all there) are no reason to zoom in', async () => {
  const h = harness(
    sourceOf(payload([district('99999001')], [], { truncated: true })),
  );
  await h.layer.update();
  assert.equal(h.fills().items.size, 1);
  assert.equal(h.layer.getRowControls().info, undefined);
  assert.equal(h.layer.getStats().partial, true, 'still partial data');
});

test('a first load that fails is the start failure, never the raw error text', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let next = new Error('SA voting districts HTTP 500 secret-body');
  const h = harness(sourceOf(() => next));
  assert.equal(await h.layer.update(), false);
  assert.equal(h.layer.enableFailureMessage(), UNAVAILABLE);
  assert.equal(h.layer.getRowControls().info, UNAVAILABLE);
  assert.equal(
    h.layer.getStats().error,
    'SA voting districts HTTP 500 secret-body',
  );
  next = payload([district('99999001')]);
  assert.equal(await h.layer.update(), true);
  assert.equal(h.layer.enableFailureMessage(), null);
  assert.equal(h.layer.getRowControls().info, undefined);
  assert.equal(h.layer.getStats().error, null);
});

test('a failed start keeps its reason through disable, as the lifecycle asks for it after disabling', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const h = harness(sourceOf(new Error('SA voting districts HTTP 500')));
  assert.equal(await h.layer.update(), false);
  // finishFailedEnable awaits disable() before visibility-failed asks.
  h.layer.disable();
  assert.equal(h.layer.enableFailureMessage(), UNAVAILABLE);
  assert.equal(
    h.layer.getRowControls().info,
    undefined,
    'no row line while off',
  );
  // The next start is a fresh start.
  h.layer.enable();
  assert.equal(h.layer.enableFailureMessage(), null);
});

test('a missing cache keeps the prepare-script reason through disable', async () => {
  const h = harness(sourceOf(payload([], [], { state: 'no-data' })));
  assert.equal(await h.layer.update(), true);
  h.layer.disable();
  assert.equal(h.layer.enableFailureMessage(), NOT_PREPARED);
  h.layer.enable();
  assert.equal(h.layer.enableFailureMessage(), null);
});

test('a later failure keeps what is drawn and says the data is unavailable on the row only', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let next = payload([district('99999001')]);
  const h = harness(sourceOf(() => next));
  await h.layer.update();
  next = new Error('SA voting districts HTTP 502');
  h.move({ lon: 28.2 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(h.fills().items.size, 1);
  assert.equal(h.layer.getRowControls().info, UNAVAILABLE);
  assert.equal(h.layer.enableFailureMessage(), null);
  // The same view is asked for again after a failure.
  next = payload([district('99999001')]);
  h.move({ lon: 28.2 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(h.layer.getRowControls().info, undefined);
});

test('a malformed answer is a failure', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const h = harness(sourceOf({ state: 'odd', districts: [], stations: [] }));
  assert.equal(await h.layer.update(), false);
  assert.equal(h.layer.enableFailureMessage(), UNAVAILABLE);
});

test('a camera move refresh tells the row at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(sourceOf(payload([district('99999001')])));
  let told = 0;
  h.layer.setRowControlsListener(() => {
    told += 1;
  });
  await h.layer.update();
  const before = told;
  h.move({ height: 90_000 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.ok(told > before);
  assert.equal(h.layer.getRowControls().info, ZOOM_IN);
});

test('the legend: parties by count, then tie and no result, with the colouring rule; counted once per view', async () => {
  const [known] = Object.keys(PARTY_STYLES);
  const h = harness(
    sourceOf(
      payload([
        district('99999001', { result: won(known) }),
        district('99999002', { result: won(known) }),
        district('99999003'),
        district('99999004', { result: TIE }),
        district('99999005', { result: null }),
      ]),
    ),
  );
  await h.layer.update();
  let walks = 0;
  const original = {};
  for (const key of ['values', 'entries', 'keys', 'forEach', Symbol.iterator]) {
    original[key] = Map.prototype[key];
    Map.prototype[key] = function walked(...args) {
      walks += 1;
      return original[key].apply(this, args);
    };
  }
  let legend;
  try {
    legend = h.layer.getRowControls().legend;
  } finally {
    for (const key of Reflect.ownKeys(original))
      Map.prototype[key] = original[key];
  }
  assert.equal(walks, 0, 'getRowControls does not walk the districts');
  assert.deepEqual(
    legend.map((row) => [row.label, row.count, row.color]),
    [
      [PARTY_STYLES[known].short, 2, PARTY_STYLES[known].color],
      ['Example Party', 1, OTHER_COLOR],
      ['Tie', 1, NEUTRAL],
      ['No result', 1, NEUTRAL],
    ],
  );
  assert.match(legend[0].blurb, /winner/);
});

test('analyst records list the districts in view at their centres', async () => {
  const h = harness(
    sourceOf(
      payload([
        district('99999001'),
        district('99999002', { result: TIE, rings: [[square(28.02, -26.1)]] }),
      ]),
    ),
  );
  await h.layer.update();
  const records = h.layer.getAnalystRecords();
  assert.equal(records.length, 2);
  assert.equal(records[0].id, '99999001');
  assert.equal(records[0].name, 'Voting district 99999001');
  assert.equal(records[0].winner, 'Example Party');
  assert.equal(records[1].winner, null);
  assert.equal(records[1].tie, true);
  assert.ok(Math.abs(records[0].lat - -26.095) < 1e-9);
  assert.ok(Math.abs(records[0].lon - 28.005) < 1e-9);
  assert.equal(h.layer.getAnalystRecords(1).length, 1);
  h.layer.disable();
  assert.deepEqual(h.layer.getAnalystRecords(), []);
});

test('disable stops listening, cancels a pending refresh, clears the sets and the card', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source);
  await h.layer.update();
  assert.equal(h.cam.listenerCount('moveEnd'), 1);
  h.click('sa-vd:99999001:0');
  h.move({ lon: 28.3 });
  h.layer.disable();
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(source.calls.length, 1, 'the pending refresh never runs');
  assert.equal(h.cam.listenerCount('moveEnd'), 0);
  assert.equal(h.fills().show, false);
  assert.equal(h.lines().show, false);
  assert.equal(h.stations().show, false);
  assert.equal(h.fills().items.size, 0);
  assert.equal(h.lines().items.size, 0);
  assert.equal(h.overlay.entries.get(ID), undefined);
  assert.equal(h.overlay.visible, false);
  assert.equal(h.layer.getRowControls().info, undefined);
});

test('enable after disable fetches the view again and listens to the camera again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source);
  await h.layer.update();
  h.layer.disable();
  h.layer.enable();
  assert.equal(h.cam.listenerCount('moveEnd'), 1);
  assert.equal(await h.layer.update(), true);
  assert.equal(source.calls.length, 2);
  assert.equal(h.fills().items.size, 1);
  h.move({ lon: 28.2 });
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(source.calls.length, 3, 'one more fetch for the move');
});

test('enable alone (after a cancelled disable) fetches the view once the debounce passes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source);
  assert.equal(source.calls.length, 0);
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(source.calls.length, 1);
  assert.equal(h.fills().items.size, 1);
});

test('the lifecycle’s update straight after enable wins over the fetch enable scheduled', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source);
  await h.layer.update();
  t.mock.timers.tick(DEBOUNCE_MS);
  await flush();
  assert.equal(source.calls.length, 1);
});

test('disable during a request aborts it, and its answer draws nothing', async () => {
  const source = deferredSource({ honoursAbort: false });
  const h = harness(source);
  const pending = h.layer.update();
  h.layer.disable();
  assert.equal(source.calls[0].signal.aborted, true);
  source.calls[0].resolve(payload([district('99999001')]));
  await pending;
  assert.equal(h.fills().items.size, 0);
});

test('update before enable does nothing; destroy disposes every set', async () => {
  const source = sourceOf(payload([district('99999001')]));
  const h = harness(source, { enable: false });
  assert.equal(await h.layer.update(), false);
  assert.equal(source.calls.length, 0);
  h.layer.destroy();
  for (const suffix of [':fills', ':lines', ':stations'])
    assert.equal(liveSet(h.draw, suffix), undefined, suffix);
});

test('a source without getView is refused', () => {
  assert.throws(() => createSaVotingDistrictsLayer({}), /view source/);
  assert.throws(
    () => createSaVotingDistrictsLayer({ source: { getSnapshot() {} } }),
    /view source/,
  );
});
