import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseBbox, saVotingDistrictsProxy } from './index.js';
import { createCacheReader, Lru } from './tiles.js';

// Everything below is invented: synthetic tiles, ids 99999xxx, made-up names.
const GEN = '2026-01-01T00:00:00.000Z';
const district = (vd, bbox, extra = {}) => ({
  vd,
  wardId: `W${vd}`,
  muniCode: 'XX001',
  muniName: 'Example Municipality',
  sType: 'A',
  bbox,
  rings: [
    [
      [bbox[0], bbox[1]],
      [bbox[2], bbox[1]],
      [bbox[2], bbox[3]],
    ],
  ],
  ...extra,
});
const station = (vd, lat, lon) => ({
  vd,
  name: `Example Hall ${vd}`,
  venueType: 'hall',
  address: 'Nowhere Road',
  lat,
  lon,
});

async function makeCache({
  index = true,
  stamp = true,
  tiles = {},
  stations = {},
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gev-sa-vd-'));
  await mkdir(path.join(dir, 'tiles'));
  await mkdir(path.join(dir, 'stations'));
  const put = (rel, value) =>
    writeFile(
      path.join(dir, rel),
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  if (index)
    await put('index.json', { version: 1, generatedAt: GEN, counts: {} });
  if (stamp) await put('geometry.json', { generatedAt: GEN });
  await put('results.json', {
    version: 1,
    generatedAt: GEN,
    byVd: {
      99999001: {
        winner: 'EXA',
        runnerUp: 'EXB',
        tie: false,
        margin: 0.1,
        turnout: 0.5,
        registered: 100,
      },
    },
  });
  for (const [key, districts] of Object.entries(tiles))
    await put(`tiles/${key}.json`, { districts });
  for (const [key, list] of Object.entries(stations))
    await put(`stations/${key}.json`, { stations: list });
  return dir;
}

async function harness(options = {}, plugin = {}) {
  const dir = await makeCache(options);
  const logs = [];
  const clock = { now: 0 };
  const p = saVotingDistrictsProxy({
    cacheDir: dir,
    now: () => clock.now,
    log: { warn: (...a) => logs.push(a.join(' ')) },
    ...plugin,
  });
  let handler;
  p.configureServer({
    middlewares: {
      use(mount, h) {
        assert.equal(mount, '/api/sa-voting-districts');
        handler = h;
      },
    },
  });
  let peers = 0;
  const request = async (url, { method = 'GET', peer, headers = {} } = {}) => {
    peers += 1;
    const res = {
      headers: {},
      writeHead(status, h) {
        this.status = status;
        this.headers = h;
      },
      setHeader(name, value) {
        this.headers[name] = value;
      },
      end(body) {
        this.status ??= this.statusCode;
        this.body = JSON.parse(body);
      },
    };
    await handler(
      {
        url,
        method,
        headers,
        socket: { remoteAddress: peer ?? `10.8.0.${peers & 255}` },
      },
      res,
    );
    return res;
  };
  return { dir, logs, clock, plugin: p, request };
}
const cleanup = (t, h) =>
  t.after(() => rm(h.dir, { recursive: true, force: true }));

test('parseBbox accepts four ordered finite numbers and nothing else', () => {
  assert.deepEqual(parseBbox('28,-26.5,28.5,-26'), [28, -26.5, 28.5, -26]);
  for (const bad of [
    undefined,
    '',
    '1,2,3',
    '1,2,3,4,5',
    'a,b,c,d',
    '1,2,,4',
    '1,2,3,Infinity',
    '28.5,-26.5,28,-26', // west > east
    '28,-26,28.5,-26.5', // south > north
    '28,-26,28,-25', // zero width
    '-181,0,0,1',
    '0,0,181,1',
    '0,-91,1,0',
    '0,0,1,91',
  ])
    assert.equal(parseBbox(bad), null, String(bad));
});

test('a bad or missing box answers 400 and a wrong method 405', async (t) => {
  const h = await harness();
  cleanup(t, h);
  for (const url of ['/', '/?bbox=1,2,3', '/?bbox=28.5,-26,28,-25.5']) {
    const res = await h.request(url);
    assert.equal(res.status, 400, url);
    assert.deepEqual(res.body, { error: 'bad_bbox' });
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  assert.equal(
    (await h.request('/?bbox=1,2,3,4', { method: 'POST' })).status,
    405,
  );
  assert.equal((await h.request('/other?bbox=1,2,3,4')).status, 404);
});

test('a box over 2 degrees is too-large with empty lists', async (t) => {
  const h = await harness();
  cleanup(t, h);
  for (const bbox of ['27,-27,29.5,-26', '27,-28.5,28,-26']) {
    const res = await h.request(`/?bbox=${bbox}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      state: 'too-large',
      generatedAt: GEN,
      districts: [],
      stations: [],
      truncated: false,
    });
  }
  // Exactly 2 degrees is allowed.
  assert.equal((await h.request('/?bbox=27,-28,29,-26')).body.state, 'ok');
});

test('a missing index.json answers 200 no-data, never 500', async (t) => {
  const h = await harness({ index: false });
  cleanup(t, h);
  const res = await h.request('/?bbox=28,-26.5,28.5,-26');
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'no-data');
  assert.deepEqual(res.body.districts, []);
  assert.deepEqual(res.body.stations, []);
  assert.deepEqual(h.logs, []);
});

test('districts and stations in the box come back with the result joined', async (t) => {
  const h = await harness({
    tiles: {
      '-26_28': [
        district(99999001, [28.1, -26.4, 28.2, -26.3]),
        district(99999002, [28.3, -26.2, 28.4, -26.1]), // no result
        district(99999003, [29, -26.4, 29.1, -26.3]), // outside the box
      ],
    },
    stations: {
      '-26_28': [
        station(99999001, -26.35, 28.15),
        station(99999003, -26.35, 29.05), // outside
      ],
    },
  });
  cleanup(t, h);
  const res = await h.request('/?bbox=28,-26.5,28.5,-26');
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'ok');
  assert.equal(res.body.generatedAt, GEN);
  assert.equal(res.body.truncated, false);
  assert.deepEqual(
    res.body.districts.map((d) => d.vd),
    [99999001, 99999002],
  );
  assert.deepEqual(Object.keys(res.body.districts[0]).sort(), [
    'muniCode',
    'muniName',
    'result',
    'rings',
    'sType',
    'vd',
    'wardId',
  ]);
  assert.equal(res.body.districts[0].result.winner, 'EXA');
  assert.equal(res.body.districts[1].result, null);
  assert.deepEqual(res.body.districts[0].rings[0][0], [28.1, -26.4]);
  assert.deepEqual(res.body.stations, [station(99999001, -26.35, 28.15)]);
});

test('a district spanning two tiles is returned once', async (t) => {
  const shared = district(99999001, [27.9, -26.4, 28.1, -26.3]);
  const h = await harness({
    tiles: { '-26.5_27.5': [shared], '-26.5_28': [shared] },
    stations: {
      '-26.5_27.5': [station(99999001, -26.35, 27.95)],
      '-26.5_28': [station(99999001, -26.35, 27.95)],
    },
  });
  cleanup(t, h);
  const res = await h.request('/?bbox=27.6,-26.5,28.4,-26.2');
  assert.equal(res.body.districts.length, 1);
  assert.equal(res.body.stations.length, 1);
});

test('more than the caps truncates', async (t) => {
  const many = (n) =>
    Array.from({ length: n }, (_, i) =>
      district(99999100 + i, [28.1, -26.4, 28.2, -26.3]),
    );
  const h = await harness(
    {
      tiles: { '-26.5_28': many(5) },
      stations: {
        '-26.5_28': Array.from({ length: 5 }, (_, i) =>
          station(99999100 + i, -26.35, 28.15),
        ),
      },
    },
    { caps: { districts: 3, stations: 4 } },
  );
  cleanup(t, h);
  const res = await h.request('/?bbox=28,-26.5,28.5,-26');
  assert.equal(res.body.districts.length, 3);
  assert.equal(res.body.stations.length, 4);
  assert.equal(res.body.truncated, true);
});

test('a corrupt tile is skipped and logged as a code only', async (t) => {
  const h = await harness({
    tiles: { '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])] },
  });
  cleanup(t, h);
  await writeFile(path.join(h.dir, 'tiles', '-26.5_28.5.json'), '{not json');
  await writeFile(
    path.join(h.dir, 'tiles', '-26_28.json'),
    JSON.stringify({ districts: 'nope' }),
  );
  const res = await h.request('/?bbox=28,-26.5,28.6,-25.9');
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'ok');
  assert.equal(res.body.districts.length, 1);
  assert.deepEqual(h.logs.sort(), [
    '[sa-voting-districts] tiles tile skipped BAD_JSON',
    '[sa-voting-districts] tiles tile skipped BAD_SHAPE',
  ]);
});

test('the tile LRU evicts the least recently used tile', () => {
  const lru = new Lru(2);
  lru.set('a', 1);
  lru.set('b', 2);
  lru.get('a'); // b is now the oldest
  lru.set('c', 3);
  assert.equal(lru.has('b'), false);
  assert.equal(lru.has('a'), true);
  assert.equal(lru.has('c'), true);
  assert.equal(lru.size, 2);
});

test('an evicted tile is read again from disk', async (t) => {
  const h = await harness(
    {
      tiles: {
        '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])],
        '-26.5_28.5': [district(99999002, [28.6, -26.4, 28.7, -26.3])],
      },
    },
    { tileCapacity: 1 },
  );
  cleanup(t, h);
  const first = await h.request('/?bbox=28,-26.5,28.4,-26.2');
  assert.equal(first.body.districts.length, 1);
  await h.request('/?bbox=28.5,-26.5,28.9,-26.2'); // evicts the first tile
  await rm(path.join(h.dir, 'tiles', '-26.5_28.json'));
  const again = await h.request('/?bbox=28,-26.5,28.4,-26.2');
  assert.equal(again.body.districts.length, 0, 'it was evicted, not held');
});

test('a changed generatedAt reloads results and tiles', async (t) => {
  const h = await harness({
    tiles: { '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])] },
  });
  cleanup(t, h);
  const url = '/?bbox=28,-26.5,28.5,-26';
  assert.equal((await h.request(url)).body.districts[0].result.winner, 'EXA');
  await writeFile(
    path.join(h.dir, 'results.json'),
    JSON.stringify({ byVd: { 99999001: { winner: 'EXC' } } }),
  );
  assert.equal((await h.request(url)).body.districts[0].result.winner, 'EXA');
  await writeFile(
    path.join(h.dir, 'index.json'),
    JSON.stringify({ version: 1, generatedAt: '2026-02-02T00:00:00.000Z' }),
  );
  const res = await h.request(url);
  assert.equal(res.body.districts[0].result.winner, 'EXC');
  assert.equal(res.body.generatedAt, '2026-02-02T00:00:00.000Z');
});

test('cross-site requests are refused before anything is read', async (t) => {
  const h = await harness();
  cleanup(t, h);
  const url = '/?bbox=28,-26.5,28.5,-26';
  for (const headers of [
    { 'sec-fetch-site': 'cross-site' },
    { origin: 'https://evil.invalid', host: '127.0.0.1:4173' },
  ]) {
    const res = await h.request(url, { headers });
    assert.equal(res.status, 403);
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  const ok = await h.request(url, {
    headers: {
      'sec-fetch-site': 'same-origin',
      origin: 'http://127.0.0.1:4173',
      host: '127.0.0.1:4173',
    },
  });
  assert.equal(ok.status, 200);
});

test('the 121st request in a minute from one client is rate limited', async (t) => {
  const h = await harness();
  cleanup(t, h);
  const url = '/?bbox=28,-26.5,28.5,-26';
  for (let i = 0; i < 120; i++)
    assert.equal((await h.request(url, { peer: '10.1.1.1' })).status, 200);
  const limited = await h.request(url, { peer: '10.1.1.1' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '60');
  assert.equal((await h.request(url, { peer: '10.1.1.2' })).status, 200);
  h.clock.now += 61_000;
  assert.equal((await h.request(url, { peer: '10.1.1.1' })).status, 200);
});

test('close drops the held cache', async (t) => {
  const h = await harness();
  cleanup(t, h);
  let close;
  h.plugin.configurePreviewServer({
    middlewares: { use() {} },
    httpServer: { once: (_event, fn) => (close = fn) },
  });
  assert.equal(typeof close, 'function');
  close();
});

test('a changed geometry stamp reloads the tiles', async (t) => {
  const h = await harness({
    tiles: { '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])] },
  });
  cleanup(t, h);
  const url = '/?bbox=28,-26.5,28.5,-26';
  const first = await h.request(url);
  assert.deepEqual(first.body.districts[0].rings[0][0], [28.1, -26.4]);
  const moved = [28.15, -26.35, 28.25, -26.25];
  await writeFile(
    path.join(h.dir, 'tiles', '-26.5_28.json'),
    JSON.stringify({ districts: [district(99999001, moved)] }),
  );
  const stale = await h.request(url);
  assert.deepEqual(stale.body.districts[0].rings[0][0], [28.1, -26.4]);
  await writeFile(
    path.join(h.dir, 'geometry.json'),
    JSON.stringify({ generatedAt: '2026-03-03T00:00:00.000Z' }),
  );
  const fresh = await h.request(url);
  assert.deepEqual(fresh.body.districts[0].rings[0][0], [28.15, -26.35]);
});

test('a cache with no geometry stamp still serves', async (t) => {
  const h = await harness({
    stamp: false,
    tiles: { '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])] },
  });
  cleanup(t, h);
  const res = await h.request('/?bbox=28,-26.5,28.5,-26');
  assert.equal(res.body.state, 'ok');
  assert.equal(res.body.districts.length, 1);
});

test('clear drops the held tiles, stations and results', async (t) => {
  const h = await harness({
    tiles: { '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])] },
    stations: { '-26.5_28': [station(99999001, -26.35, 28.15)] },
  });
  cleanup(t, h);
  const reader = createCacheReader({ cacheDir: h.dir, log: { warn() {} } });
  await reader.load();
  await reader.districtTile('-26.5_28');
  await reader.stationTile('-26.5_28');
  assert.deepEqual(reader.held(), { tiles: 1, stations: 1 });
  reader.clear();
  assert.deepEqual(reader.held(), { tiles: 0, stations: 0 });
});

/** A readFile whose answers are released by hand, to race a reset. */
function gatedFs(files) {
  const waiting = [];
  let reads = 0;
  return {
    get reads() {
      return reads;
    },
    release: () => waiting.splice(0).forEach((go) => go()),
    releaseNext: () => waiting.shift()?.(),
    fsImpl: {
      readFile: (file) =>
        new Promise((resolve, reject) => {
          reads += 1;
          waiting.push(() => {
            const name = path.basename(file);
            if (name in files) resolve(JSON.stringify(files[name]));
            else reject(Object.assign(new Error('x'), { code: 'ENOENT' }));
          });
        }),
    },
  };
}

test('a tile read that started before a reset is not cached afterwards', async () => {
  const gate = gatedFs({
    'k.json': { districts: [district(99999001, [1, 1, 2, 2])] },
  });
  const reader = createCacheReader({ fsImpl: gate.fsImpl, cacheDir: '/x' });
  const pending = reader.districtTile('k');
  reader.clear();
  gate.release();
  const list = await pending;
  assert.equal(list.length, 1, 'the caller still gets what it read');
  assert.deepEqual(reader.held(), { tiles: 0, stations: 0 });
});

test('a failed results read from before a reset does not unset the new one', async () => {
  const files = {};
  const gate = gatedFs(files);
  const reader = createCacheReader({
    fsImpl: gate.fsImpl,
    cacheDir: '/x',
    log: { warn() {} },
  });
  const old = reader.loadResults();
  reader.clear();
  const current = reader.loadResults();
  gate.releaseNext(); // the old read fails: no results.json yet
  await old;
  assert.equal(reader.loadResults(), current, 'the new read is still held');
  files['results.json'] = { byVd: { 99999001: { a: 1 } } };
  gate.release();
  assert.deepEqual(await current, { 99999001: { a: 1 } });
  assert.equal(gate.reads, 2);
});

test('a station in the cache is returned with its whitelisted fields only', async (t) => {
  const h = await harness({
    tiles: { '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])] },
    stations: {
      '-26.5_28': [
        { ...station(99999001, -26.35, 28.15), ownership: 'Example Owner' },
      ],
    },
  });
  cleanup(t, h);
  const res = await h.request('/?bbox=28,-26.5,28.5,-26');
  assert.deepEqual(res.body.stations, [station(99999001, -26.35, 28.15)]);
});

test('an index of an unknown version answers no-data', async (t) => {
  const h = await harness({
    tiles: { '-26.5_28': [district(99999001, [28.1, -26.4, 28.2, -26.3])] },
  });
  cleanup(t, h);
  await writeFile(
    path.join(h.dir, 'index.json'),
    JSON.stringify({ version: 2, generatedAt: GEN, counts: {} }),
  );
  const res = await h.request('/?bbox=28,-26.5,28.5,-26');
  assert.equal(res.body.state, 'no-data');
  assert.deepEqual(res.body.districts, []);
  assert.deepEqual(h.logs, ['[sa-voting-districts] index BAD_VERSION']);
});
