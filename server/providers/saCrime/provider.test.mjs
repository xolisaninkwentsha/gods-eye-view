import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saCrimeProxy } from './index.js';

// Everything below is invented: made-up stations, districts and counts.
const GEN = '2026-01-01T00:00:00.000Z';
const cache = (extra = {}) => ({
  version: 1,
  generatedAt: GEN,
  periods: [{ start: '2024-04', end: '2025-03', extra: 'drop' }],
  categories: [{ code: 'Full 17', name: 'Serious 17 crimes', extra: 1 }],
  precincts: [
    {
      id: 'p1',
      name: 'Test North',
      district: 'Test District',
      province: 'Test Province',
      bbox: [28, -26, 28.1, -25.9],
      rings: [
        [
          [28, -26],
          [28.1, -26],
          [28.1, -25.9],
        ],
      ],
      counts: { 'Full 17': [5] },
      secret: 'drop',
    },
    {
      id: 'p2',
      name: 'Test Süd-West',
      district: null,
      province: null,
      bbox: [29, -27, 29.1, -26.9],
      rings: [],
      counts: null,
    },
  ],
  stations: [{ name: 'Test North', lon: 28.05, lat: -25.95, phone: 'drop' }],
  unmatched: { workbookOnly: 2, shapeOnly: 'x', extra: 9 },
  topLevelExtra: 'drop',
  ...extra,
});

async function harness(content, plugin = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gev-sa-crime-'));
  const file = path.join(dir, 'sa-crime.json');
  const put = (value) =>
    writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  if (content !== undefined) await put(content);
  const logs = [];
  const reads = { stat: 0, readFile: 0 };
  const fsImpl = {
    stat: (...a) => (reads.stat++, stat(...a)),
    readFile: async (...a) => {
      reads.readFile++;
      return readFile(...a);
    },
  };
  const clock = { now: 0 };
  const p = saCrimeProxy({
    cacheDir: dir,
    now: () => clock.now,
    fsImpl,
    log: { warn: (...a) => logs.push(a.join(' ')) },
    ...plugin,
  });
  let handler;
  p.configureServer({
    middlewares: {
      use(mount, h) {
        assert.equal(mount, '/api/sa-crime');
        handler = h;
      },
    },
  });
  let peers = 0;
  const request = async (
    url = '/',
    { method = 'GET', peer, headers = {} } = {},
  ) => {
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
        this.raw = body;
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
  return { dir, file, put, logs, reads, clock, plugin: p, request };
}
const cleanup = (t, h) =>
  t.after(() => rm(h.dir, { recursive: true, force: true }));

test('the plugin is named sa-crime and mounts on dev and preview', () => {
  const p = saCrimeProxy({ cacheDir: '/nonexistent' });
  assert.equal(p.name, 'sa-crime');
  const mounts = [];
  for (const hook of [p.configureServer, p.configurePreviewServer])
    hook({ middlewares: { use: (m) => mounts.push(m) } });
  assert.deepEqual(mounts, ['/api/sa-crime', '/api/sa-crime']);
});

test('ok passes exactly the whitelisted fields and drops the rest', async (t) => {
  const h = await harness(cache());
  cleanup(t, h);
  const res = await h.request('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(Object.keys(res.body).sort(), [
    'categories',
    'generatedAt',
    'periods',
    'precincts',
    'state',
    'stations',
    'unmatched',
  ]);
  assert.equal(res.body.state, 'ok');
  assert.equal(res.body.generatedAt, GEN);
  assert.deepEqual(res.body.periods, [{ start: '2024-04', end: '2025-03' }]);
  assert.deepEqual(res.body.categories, [
    { code: 'Full 17', name: 'Serious 17 crimes' },
  ]);
  assert.deepEqual(Object.keys(res.body.precincts[0]).sort(), [
    'bbox',
    'counts',
    'district',
    'id',
    'name',
    'province',
    'rings',
  ]);
  assert.deepEqual(res.body.precincts[0].counts, { 'Full 17': [5] });
  assert.equal(res.body.precincts[1].counts, null);
  assert.equal(res.body.precincts[1].district, null);
  assert.deepEqual(res.body.stations, [
    { name: 'Test North', lon: 28.05, lat: -25.95 },
  ]);
  assert.deepEqual(res.body.unmatched, { workbookOnly: 2, shapeOnly: 0 });
});

test('a missing file answers 200 no-data missing', async (t) => {
  const h = await harness();
  cleanup(t, h);
  const res = await h.request('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(res.body, { state: 'no-data', reason: 'missing' });
  assert.deepEqual(h.logs, []);
});

test('bad JSON, a non-object and a read error answer unreadable without contents in the log', async (t) => {
  const h = await harness('{"precincts": SECRET-NAME');
  cleanup(t, h);
  let res = await h.request('/');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { state: 'no-data', reason: 'unreadable' });
  await h.put('null');
  res = await h.request('/');
  assert.deepEqual(res.body, { state: 'no-data', reason: 'unreadable' });
  assert.ok(h.logs.length >= 1);
  for (const line of h.logs) assert.ok(!line.includes('SECRET-NAME'), line);

  const broken = await harness(cache(), {
    fsImpl: {
      stat: stat,
      readFile: async () => {
        throw Object.assign(new Error('boom SECRET-NAME'), { code: 'EACCES' });
      },
    },
  });
  cleanup(t, broken);
  res = await broken.request('/');
  assert.deepEqual(res.body, { state: 'no-data', reason: 'unreadable' });
  assert.match(broken.logs.join('\n'), /EACCES/);
  assert.ok(!broken.logs.join('\n').includes('SECRET-NAME'));
});

test('an unknown version answers no-data version', async (t) => {
  const h = await harness(cache({ version: 2 }));
  cleanup(t, h);
  assert.deepEqual((await h.request('/')).body, {
    state: 'no-data',
    reason: 'version',
  });
});

test('a rewritten file is served on the next request with the same plugin', async (t) => {
  const h = await harness(cache());
  cleanup(t, h);
  const first = await h.request('/');
  assert.equal(first.body.generatedAt, GEN);
  await h.put(cache({ generatedAt: '2026-02-02T00:00:00.000Z' }));
  const future = new Date(Date.now() + 60_000);
  await utimes(h.file, future, future);
  assert.equal(
    (await h.request('/')).body.generatedAt,
    '2026-02-02T00:00:00.000Z',
  );
});

test('no-data is not cached: the file appearing later is served without a restart', async (t) => {
  const h = await harness();
  cleanup(t, h);
  assert.equal((await h.request('/')).body.reason, 'missing');
  await h.put('{bad');
  assert.equal((await h.request('/')).body.reason, 'unreadable');
  await h.put(cache({ version: 9 }));
  assert.equal((await h.request('/')).body.reason, 'version');
  await h.put(cache());
  assert.equal((await h.request('/')).body.state, 'ok');
});

test('an unchanged file is read once and the same body is sent each time', async (t) => {
  const h = await harness(cache());
  cleanup(t, h);
  const a = await h.request('/');
  const b = await h.request('/');
  assert.equal(h.reads.readFile, 1);
  assert.equal(h.reads.stat, 2);
  assert.equal(a.raw, b.raw);
});

test('two concurrent requests read the file once', async (t) => {
  const h = await harness(cache());
  cleanup(t, h);
  const [a, b] = await Promise.all([h.request('/'), h.request('/')]);
  assert.equal(h.reads.readFile, 1);
  assert.equal(a.body.state, 'ok');
  assert.equal(b.body.state, 'ok');
});

test('an unknown subpath is 404 and a wrong method 405', async (t) => {
  const h = await harness(cache());
  cleanup(t, h);
  const res = await h.request('/unknown');
  assert.equal(res.status, 404);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal((await h.request('/', { method: 'POST' })).status, 405);
  assert.equal(h.reads.readFile, 0);
});

test('cross-site requests are refused before anything is read', async (t) => {
  const h = await harness(cache());
  cleanup(t, h);
  for (const headers of [
    { 'sec-fetch-site': 'cross-site' },
    { origin: 'https://evil.invalid', host: '127.0.0.1:4173' },
  ]) {
    const res = await h.request('/', { headers });
    assert.equal(res.status, 403);
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  assert.equal(h.reads.stat, 0);
  const ok = await h.request('/', {
    headers: {
      'sec-fetch-site': 'same-origin',
      origin: 'http://127.0.0.1:4173',
      host: '127.0.0.1:4173',
    },
  });
  assert.equal(ok.status, 200);
});

test('the 121st request in a minute from one client is rate limited', async (t) => {
  const h = await harness(cache());
  cleanup(t, h);
  for (let i = 0; i < 120; i++)
    assert.equal((await h.request('/', { peer: '10.1.1.1' })).status, 200);
  const limited = await h.request('/', { peer: '10.1.1.1' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '60');
  assert.equal((await h.request('/', { peer: '10.1.1.2' })).status, 200);
  h.clock.now += 61_000;
  assert.equal((await h.request('/', { peer: '10.1.1.1' })).status, 200);
});
