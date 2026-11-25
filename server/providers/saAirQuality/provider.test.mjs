import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saAirQualityProxy } from './index.js';

// Everything below is invented: a stubbed OpenAQ with made-up stations.
const KEY = 'test-key-not-real-0000';
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 25, 6, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

function upstream() {
  const state = {
    clock: { now: T0 },
    calls: [],
    readingAge: HOUR,
    status: 200,
    hang: false, // a fetch that waits to be aborted
    signals: [],
  };
  state.fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    state.calls.push({
      url: String(url),
      headers: init.headers,
      redirect: init.redirect,
    });
    state.signals.push(init.signal);
    if (state.hang)
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        ),
      );
    if (state.status !== 200)
      return new Response('no', { status: state.status });
    if (u.pathname === '/v3/locations')
      return new Response(
        JSON.stringify({
          meta: { found: 2 },
          results: [9001, 9002].map((id) => ({
            id,
            name: `Example Ridge Monitor ${id}`,
            provider: { name: 'Sample Agency' },
            isMonitor: true,
            coordinates: {
              latitude: -26.2,
              longitude: 28.0 + (id - 9001) / 10,
            },
            datetimeLast: { utc: iso(T0 - HOUR) },
            licenses: [
              {
                name: 'CC BY 4.0',
                attribution: {
                  name: 'Example Agency',
                  url: 'https://example.invalid/l',
                },
              },
            ],
            sensors: [
              { id: id * 10 + 1, parameter: { name: 'pm25', units: 'µg/m³' } },
            ],
          })),
        }),
      );
    const id = Number(u.pathname.split('/')[3]);
    return new Response(
      JSON.stringify({
        results: [
          {
            sensorsId: id * 10 + 1,
            value: 14,
            datetime: { utc: iso(state.clock.now - state.readingAge) },
          },
        ],
      }),
    );
  };
  return state;
}

async function harness({
  up = upstream(),
  key = KEY,
  httpServer,
  limits,
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gev-sa-aq-route-'));
  const logs = [];
  const keyRef = { value: key };
  const plugin = saAirQualityProxy({
    fetchImpl: up.fetchImpl,
    cacheDir: dir,
    now: () => up.clock.now,
    key: () => keyRef.value,
    ...(limits ? { limits } : {}),
    log: { warn: (...args) => logs.push(args.join(' ')) },
  });
  assert.equal(plugin.name, 'sa-air-quality');
  const handlers = {};
  for (const hook of ['configureServer', 'configurePreviewServer']) {
    plugin[hook]({
      middlewares: {
        use(mount, handler) {
          assert.equal(mount, '/api/sa-air-quality');
          handlers[hook] = handler;
        },
      },
      ...(httpServer ? { httpServer } : {}),
    });
  }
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
    const remoteAddress = peer ?? `10.9.${(peers >> 8) & 255}.${peers & 255}`;
    await handlers.configureServer(
      { url, method, headers, socket: { remoteAddress } },
      res,
    );
    return res;
  };
  return {
    request,
    up,
    logs,
    plugin,
    dir,
    keyRef,
    close: () => plugin.closeBundle(),
  };
}

const settle = async (until) => {
  const end = Date.now() + 5000;
  while (Date.now() < end && !(await until()))
    await new Promise((r) => setTimeout(r, 5));
  assert.ok(await until(), 'settled');
};
const cleanup = (t, h) =>
  t.after(async () => {
    h.close();
    await new Promise((r) => setTimeout(r, 20));
    await rm(h.dir, { recursive: true, force: true });
  });

test('with no key the route answers 200 key-required and makes no call', async (t) => {
  const h = await harness({ key: '' });
  cleanup(t, h);
  const res = await h.request();
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(res.body.stations, []);
  assert.deepEqual(res.body.status, {
    state: 'key-required',
    sweptAt: null,
    stale: false,
  });
  assert.equal(res.body.fetchedAt, iso(T0));
  const status = await h.request('/status');
  assert.equal(status.status, 200);
  assert.equal(h.up.calls.length, 0);
});

test('the first request starts the sweep; stations follow once it is done', async (t) => {
  const h = await harness();
  cleanup(t, h);
  assert.equal(h.up.calls.length, 0, 'nothing runs before the first request');
  const first = await h.request();
  assert.equal(first.status, 200);
  assert.ok(['loading', 'ok'].includes(first.body.status.state));
  await settle(async () => (await h.request()).body.status.state === 'ok');
  const res = await h.request();
  assert.equal(res.body.status.stale, false);
  assert.equal(res.body.status.sweptAt, iso(T0));
  assert.equal(res.body.stations.length, 2);
  assert.deepEqual(res.body.stations[0], {
    id: 9001,
    name: 'Example Ridge Monitor 9001',
    lat: -26.2,
    lon: 28,
    provider: 'Sample Agency',
    isMonitor: true,
    licences: [
      {
        name: 'CC BY 4.0',
        attribution: 'Example Agency',
        url: 'https://example.invalid/l',
      },
    ],
    readings: { pm25: { value: 14, units: 'µg/m³', at: iso(T0 - HOUR) } },
  });
  for (const call of h.up.calls) {
    assert.equal(call.headers['X-API-Key'], KEY);
    assert.equal(call.redirect, 'error');
    assert.ok(!call.url.includes(KEY));
  }
  assert.ok(!res.raw.includes(KEY));
  assert.deepEqual(h.logs, []);
  const files = await readdir(h.dir);
  for (const name of files.filter((n) => !n.endsWith('.tmp')))
    assert.ok(!(await readFile(path.join(h.dir, name), 'utf8')).includes(KEY));
});

test('a reading 25 h old is not returned', async (t) => {
  const up = upstream();
  up.readingAge = 25 * HOUR;
  const h = await harness({ up });
  cleanup(t, h);
  await h.request();
  await settle(async () => (await h.request()).body.status.state === 'ok');
  assert.deepEqual((await h.request()).body.stations, []);
});

test('a rejected key answers 200 key-rejected', async (t) => {
  const up = upstream();
  up.status = 401;
  const h = await harness({ up });
  cleanup(t, h);
  await h.request();
  await settle(
    async () => (await h.request()).body.status.state === 'key-rejected',
  );
  const res = await h.request();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.stations, []);
  assert.ok(!res.raw.includes(KEY));
  assert.ok(h.logs.every((l) => !l.includes(KEY)));
});

test('/status returns counts only', async (t) => {
  const h = await harness();
  cleanup(t, h);
  await h.request();
  await settle(async () => (await h.request()).body.status.state === 'ok');
  const res = await h.request('/status');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    locations: 2,
    reporting24h: 2,
    byProvider: { 'Sample Agency': 2 },
    byParameterUnit: { 'pm25 µg/m³': 2 },
    monitors: 2,
    sensors: 2,
  });
  for (const banned of ['"name"', '"lat"', '"lon"', '"value"', '"stations"'])
    assert.ok(!res.raw.includes(banned), banned);
});

test('methods, routes, the same-site gate and the rate limit', async (t) => {
  const h = await harness();
  cleanup(t, h);
  const post = await h.request('/', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.Allow, 'GET');
  assert.equal((await h.request('/unknown')).status, 404);
  assert.equal((await h.request('/status/x')).status, 404);
  const cross = await h.request('/', {
    headers: {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
      host: 'localhost:5173',
    },
  });
  assert.equal(cross.status, 403);
  let last;
  for (let i = 0; i < 61; i += 1)
    last = await h.request('/status', { peer: '10.1.1.1' });
  assert.equal(last.status, 429);
  assert.equal(last.headers['Retry-After'], '60');
  assert.equal((await h.request('/', { peer: '10.1.1.1' })).status, 429);
  // No request for the stations got through, so nothing was fetched: a
  // refused request never starts or resumes the sweep, and /status only
  // reads the counts.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(h.up.calls.length, 0);
});

const savedLog = async (dir) => {
  try {
    return JSON.parse(await readFile(path.join(dir, 'sweep.json'), 'utf8'));
  } catch {
    return null;
  }
};
/** Waits on real I/O, for tests whose timers are mocked. */
const turns = async (n = 50) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};
async function untilSwept(h, at) {
  for (let i = 0; i < 5000; i += 1) {
    if ((await savedLog(h.dir))?.sweptAt === at) return turns();
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`no sweep at ${iso(at)}`);
}

test('closing the server cancels the next sweep; the stop hooks are idempotent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const httpServer = new EventEmitter();
    const h = await harness({ httpServer });
    cleanup(t, h);
    assert.ok(httpServer.listenerCount('close') > 0, 'the hook is there');
    await h.request();
    await untilSwept(h, T0);
    // While the server is up, the next sweep comes an hour on (inside the
    // 6 h idle window, so the quiet below is the close, not the pause).
    h.up.clock.now += HOUR;
    t.mock.timers.tick(HOUR);
    await untilSwept(h, T0 + HOUR);
    const made = h.up.calls.length;
    httpServer.emit('close');
    h.up.clock.now += HOUR;
    t.mock.timers.tick(HOUR);
    await turns();
    assert.equal(h.up.calls.length, made, 'no sweep after the close');
    assert.equal(httpServer.listenerCount('close'), 0);
    const stopped = h.plugin.closeBundle();
    assert.equal(h.plugin.closeBundle(), stopped, 'one stop, however asked');
    await stopped;
  } finally {
    t.mock.timers.reset();
  }
});

for (const how of ['close', 'closeBundle']) {
  test(`${how} aborts a request in flight and keeps it in the saved request log`, async (t) => {
    const up = upstream();
    up.hang = true;
    const httpServer = new EventEmitter();
    const h = await harness({ up, httpServer });
    cleanup(t, h);
    await h.request();
    await settle(() => up.signals.length === 1);
    assert.equal(up.signals[0].aborted, false);
    if (how === 'close') httpServer.emit('close');
    else await h.plugin.closeBundle();
    await settle(() => up.signals[0].aborted);
    // The request was made, so the restart must count it against the cap.
    await settle(async () => (await savedLog(h.dir))?.requestLog?.length === 1);
    const saved = await savedLog(h.dir);
    assert.ok(!JSON.stringify(saved).includes(KEY));
    assert.equal(up.signals.length, 1, 'no request after the close');
  });
}

test('close interrupts the wait for the per-minute budget', async (t) => {
  const httpServer = new EventEmitter();
  // One request a minute, and the clock never moves: the second request
  // sleeps on the real timer, as in production.
  const h = await harness({ httpServer, limits: { perMinute: 1 } });
  cleanup(t, h);
  await h.request();
  await settle(() => h.up.calls.length === 1);
  await settle(async () => (await savedLog(h.dir))?.requestLog?.length === 1);
  const stopped = h.plugin.closeBundle();
  const outcome = await Promise.race([
    stopped.then(() => 'stopped'),
    new Promise((r) => setTimeout(() => r('still waiting'), 3000)),
  ]);
  assert.equal(outcome, 'stopped');
  assert.equal(h.up.calls.length, 1);
});
