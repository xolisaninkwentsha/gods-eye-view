import assert from 'node:assert/strict';
import fsPromises, {
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSweeper } from './sweep.js';

// Everything below is invented: a stubbed OpenAQ with made-up stations.
const KEY = 'test-key-not-real-0000';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 25, 6, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

/** `count` stations, ids 9001.., each with a pm25 and a no2 sensor. */
function world({ count = 3, lastAges = {}, providerNames = null } = {}) {
  const w = {
    clock: { now: T0 },
    calls: [],
    readingAge: HOUR, // how old the latest values are
    latest: null, // (id) => a Response to send instead, or null
    locations: null, // () => a Response to send instead, or null
  };
  const ids = Array.from({ length: count }, (_, i) => 9001 + i);
  const results = ids.map((id, i) => ({
    id,
    name: `Example Ridge Monitor ${i}`,
    provider: {
      name: providerNames
        ? providerNames[i % providerNames.length]
        : i % 2
          ? 'Example Network'
          : 'Sample Agency',
    },
    isMonitor: i % 2 === 0,
    coordinates: { latitude: -26 - i / 10, longitude: 28 + i / 10 },
    datetimeLast: { utc: iso(T0 - (lastAges[id] ?? HOUR)) },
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
      { id: id * 10 + 2, parameter: { name: 'no2', units: 'ppb' } },
    ],
  }));
  w.fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    w.calls.push({
      url: String(url),
      at: w.clock.now,
      headers: init.headers,
      redirect: init.redirect,
      path: u.pathname,
    });
    if (u.pathname === '/v3/locations') {
      const custom = w.locations?.();
      if (custom) return custom;
      return new Response(
        JSON.stringify({
          meta: { found: results.length, page: 1, limit: 1000 },
          results,
        }),
      );
    }
    const id = Number(u.pathname.split('/')[3]);
    const custom = w.latest?.(id);
    if (custom) return custom;
    return new Response(
      JSON.stringify({
        meta: {},
        results: [
          {
            sensorsId: id * 10 + 1,
            value: 12.5,
            datetime: { utc: iso(w.clock.now - w.readingAge) },
          },
          {
            sensorsId: id * 10 + 2,
            value: 8,
            datetime: { utc: iso(w.clock.now - w.readingAge) },
          },
        ],
      }),
    );
  };
  w.latestIds = () =>
    w.calls
      .filter((c) => c.path.endsWith('/latest'))
      .map((c) => Number(c.path.split('/')[3]));
  return w;
}

async function harness(w, options = {}) {
  const dir =
    options.cacheDir ?? (await mkdtemp(path.join(tmpdir(), 'gev-sa-aq-')));
  const logs = [];
  const keyRef = { value: KEY };
  const sweeper = createSweeper({
    key: () => keyRef.value,
    fetchImpl: w.fetchImpl,
    now: () => w.clock.now,
    cacheDir: dir,
    log: { warn: (...args) => logs.push(args.join(' ')) },
    sleep: async (ms) => {
      w.clock.now += ms;
    },
    timeoutMs: 5000,
    ...options,
  });
  return { sweeper, dir, logs, keyRef, w };
}
const cleanup = (t, h) =>
  t.after(async () => {
    await h.sweeper.stop();
    if (h.dir) await rm(h.dir, { recursive: true, force: true });
  });

async function dirText(dir) {
  const names = await readdir(dir);
  const parts = [names.join('\n')];
  for (const name of names)
    parts.push(await readFile(path.join(dir, name), 'utf8'));
  return parts.join('\n');
}

test('the key is sent only as a header, and appears nowhere else', async (t) => {
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 4); // one locations page, three latest
  for (const call of w.calls) {
    assert.equal(call.headers['X-API-Key'], KEY);
    assert.ok(!call.url.includes(KEY));
    assert.ok(!call.url.includes('key'));
    assert.equal(call.redirect, 'error');
    assert.ok(call.url.startsWith('https://api.openaq.org/v3/'));
  }
  const view = JSON.stringify([
    h.sweeper.snapshot(),
    h.sweeper.counts(),
    h.logs,
  ]);
  assert.ok(!view.includes(KEY));
  await h.sweeper.stop();
  assert.ok(!(await dirText(h.dir)).includes(KEY));
});

test('a failed call logs a code only, with no url, body or key', async (t) => {
  const w = world();
  w.locations = () => {
    throw Object.assign(new TypeError('fetch failed'), {
      cause: new Error(`unexpected redirect for ${KEY} https://evil.invalid/`),
    });
  };
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.deepEqual(h.logs, ['[sa-air-quality] locations OPENAQ_FETCH_FAILED']);
  assert.equal(h.sweeper.snapshot().status.state, 'failed');
  assert.ok(!JSON.stringify([h.logs, h.sweeper.snapshot()]).includes(KEY));
  // Only the failed call was made; the failure backs off.
  assert.equal(w.calls.length, 1);
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 1);
});

test('401 is key-rejected and stops the sweep until the key changes', async (t) => {
  const w = world();
  w.latest = () => new Response('{"message":"Unauthorized"}', { status: 401 });
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.deepEqual(h.logs, ['[sa-air-quality] sweep KEY_REJECTED']);
  assert.equal(h.sweeper.snapshot().status.state, 'key-rejected');
  const made = w.calls.length;
  assert.equal(made, 2); // locations, then the first latest
  for (let i = 0; i < 3; i += 1) {
    w.clock.now += 2 * HOUR;
    await h.sweeper.cycle();
  }
  assert.equal(w.calls.length, made);
  assert.equal(h.sweeper.snapshot().status.state, 'key-rejected');
  // A new key is tried at the next cycle.
  w.latest = null;
  h.keyRef.value = 'test-key-not-real-0001';
  await h.sweeper.cycle();
  assert.ok(w.calls.length > made);
  assert.equal(w.calls.at(-1).headers['X-API-Key'], 'test-key-not-real-0001');
  assert.equal(h.sweeper.snapshot().status.state, 'ok');
  assert.equal(h.sweeper.snapshot().stations.length, 3);
});

test('a malformed key is refused without a call', async (t) => {
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  h.keyRef.value = 'bad key\r\nX-Evil: 1';
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 0);
  assert.equal(h.sweeper.snapshot().status.state, 'key-rejected');
});

test('429 with a reset of 30 pauses every call until 30 s have passed', async (t) => {
  const w = world();
  let limited = true;
  w.latest = () => {
    if (!limited) return null;
    limited = false;
    return new Response('slow down', {
      status: 429,
      headers: { 'x-ratelimit-reset': '30' },
    });
  };
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 2);
  assert.equal(h.sweeper.snapshot().status.state, 'rate-limited');
  assert.equal(h.sweeper.snapshot().status.stale, false);
  assert.deepEqual(h.logs, ['[sa-air-quality] sweep HTTP_429']);
  w.clock.now += 29_000;
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 2, 'no call 29 s after the 429');
  w.clock.now += 1000;
  await h.sweeper.cycle();
  assert.ok(w.calls.length > 2, 'calls resume at 30 s');
  assert.ok(w.calls.slice(2).every((c) => c.at >= T0 + 30_000));
  assert.equal(h.sweeper.snapshot().status.state, 'ok');
  assert.equal(h.sweeper.snapshot().stations.length, 3);
});

test('the per-minute and per-hour budgets hold over a long run', async (t) => {
  const w = world({ count: 12 });
  const h = await harness(w, {
    perMinute: 5,
    perHour: 20,
    sweepEveryMs: 10 * MINUTE,
    locationsEveryMs: 3 * HOUR,
  });
  cleanup(t, h);
  for (let i = 0; i < 6 * 120; i += 1) {
    await h.sweeper.cycle();
    w.clock.now += 30_000;
  }
  const times = w.calls.map((c) => c.at);
  assert.ok(times.length >= 60, `made progress (${times.length} calls)`);
  for (const at of times) {
    assert.ok(
      times.filter((x) => x > at - MINUTE && x <= at).length <= 5,
      'minute',
    );
    assert.ok(
      times.filter((x) => x > at - HOUR && x <= at).length <= 20,
      'hour',
    );
  }
  // Both kinds of call were made and counted.
  assert.ok(w.calls.some((c) => c.path === '/v3/locations'));
  assert.ok(w.calls.some((c) => c.path.endsWith('/latest')));
});

test('a sweep that hits the hour cap resumes where it left off', async (t) => {
  const w = world({ count: 6 });
  const h = await harness(w, { perHour: 5 });
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.deepEqual(w.latestIds(), [9001, 9002, 9003, 9004]);
  assert.equal(h.sweeper.snapshot().status.state, 'loading');
  assert.equal(h.sweeper.snapshot().status.stale, false);
  w.clock.now += HOUR - 1;
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 5, 'still capped one ms before the hour is up');
  w.clock.now += 2;
  await h.sweeper.cycle();
  assert.deepEqual(w.latestIds(), [9001, 9002, 9003, 9004, 9005, 9006]);
  assert.equal(w.calls.filter((c) => c.path === '/v3/locations').length, 1);
  const { status, stations } = h.sweeper.snapshot();
  assert.equal(status.state, 'ok');
  assert.equal(stations.length, 6);
});

test('a restart with the same cacheDir inherits the hour request log and the cursor', async (t) => {
  const w = world({ count: 6 });
  const first = await harness(w, { perHour: 6 });
  cleanup(t, first);
  await first.sweeper.cycle();
  assert.deepEqual(w.latestIds(), [9001, 9002, 9003, 9004, 9005]);
  await first.sweeper.stop();
  const saved = JSON.parse(
    await readFile(path.join(first.dir, 'sweep.json'), 'utf8'),
  );
  assert.equal(saved.requestLog.length, 6);
  assert.ok(!JSON.stringify(saved).includes(KEY));

  w.clock.now += 10 * MINUTE;
  const second = await harness(w, { perHour: 6, cacheDir: first.dir });
  cleanup(t, { sweeper: second.sweeper });
  await second.sweeper.cycle();
  assert.equal(w.calls.length, 6, 'the restart makes no call inside the hour');
  // The held readings are served at once.
  assert.equal(second.sweeper.snapshot().stations.length, 5);

  w.clock.now += HOUR;
  await second.sweeper.cycle();
  assert.deepEqual(w.latestIds().slice(5), [9006]);
  assert.equal(second.sweeper.snapshot().status.state, 'ok');
  await second.sweeper.stop();
});

test('a restart inside the sweep interval neither re-sweeps nor refetches locations', async (t) => {
  const w = world();
  const first = await harness(w);
  cleanup(t, first);
  await first.sweeper.cycle();
  await first.sweeper.stop();
  const made = w.calls.length;
  w.clock.now += 20 * MINUTE;
  const second = await harness(w, { cacheDir: first.dir });
  cleanup(t, { sweeper: second.sweeper });
  await second.sweeper.cycle();
  assert.equal(w.calls.length, made);
  const { status, stations } = second.sweeper.snapshot();
  assert.equal(status.state, 'ok');
  assert.equal(status.sweptAt, iso(T0));
  assert.equal(stations.length, 3);
  await second.sweeper.stop();
});

test('no key: key-required, no stations, no fetch', async (t) => {
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  h.keyRef.value = '';
  await h.sweeper.cycle();
  h.keyRef.value = '   ';
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 0);
  assert.deepEqual(h.sweeper.snapshot(), {
    stations: [],
    status: {
      state: 'key-required',
      sweptAt: null,
      locations: 0,
      reporting24h: 0,
      stale: false,
    },
  });
  // The key is read afresh each cycle, and trimmed.
  h.keyRef.value = `  ${KEY}\n`;
  await h.sweeper.cycle();
  assert.equal(w.calls[0].headers['X-API-Key'], KEY);
});

test('a location last seen 8 days ago is not swept', async (t) => {
  const w = world({ count: 3, lastAges: { 9002: 8 * DAY, 9003: 6 * DAY } });
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.deepEqual(w.latestIds(), [9001, 9003]);
  assert.equal(h.sweeper.counts().locations, 2);
});

test('a cached location that has aged past 7 days is dropped from the sweep', async (t) => {
  const w = world({ count: 2, lastAges: { 9002: 6 * DAY + 12 * HOUR } });
  const h = await harness(w, { locationsEveryMs: 30 * DAY });
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.deepEqual(w.latestIds(), [9001, 9002]);
  w.clock.now += 13 * HOUR; // 9002 is now 7 days and 1 hour old
  w.readingAge = HOUR;
  await h.sweeper.cycle();
  assert.deepEqual(w.latestIds().slice(2), [9001]);
});

test('a reading 25 h old is excluded; one 23 h old is kept', async (t) => {
  for (const [age, expected] of [
    [25 * HOUR, 0],
    [23 * HOUR, 3],
  ]) {
    const w = world();
    w.readingAge = age;
    const h = await harness(w);
    cleanup(t, h);
    await h.sweeper.cycle();
    const { stations, status } = h.sweeper.snapshot();
    assert.equal(stations.length, expected, `age ${age / HOUR} h`);
    assert.equal(status.reporting24h, expected);
  }
});

test('a reading ages out of the route as time passes, without a refresh', async (t) => {
  const w = world();
  w.readingAge = 20 * HOUR;
  const h = await harness(w, { sweepEveryMs: 100 * HOUR });
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.equal(h.sweeper.snapshot().stations.length, 3);
  w.clock.now += 5 * HOUR;
  const { stations, status } = h.sweeper.snapshot();
  assert.equal(stations.length, 0);
  assert.equal(status.stale, false, 'time alone is not staleness');
});

test('stale is false after only time passing, true after a failed sweep that follows a good one', async (t) => {
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.equal(h.sweeper.snapshot().status.stale, false);
  w.clock.now += 3 * HOUR;
  assert.equal(h.sweeper.snapshot().status.stale, false);

  let failing = true;
  w.latest = () => (failing ? new Response('x', { status: 500 }) : null);
  await h.sweeper.cycle();
  let { status, stations } = h.sweeper.snapshot();
  assert.equal(status.stale, true);
  assert.equal(status.state, 'ok');
  assert.equal(stations.length, 3, 'the last good readings are still served');
  assert.ok(
    h.logs.every((line) => /^\[sa-air-quality\] sweep [A-Z0-9_]+$/.test(line)),
  );

  failing = false;
  w.clock.now += 6 * MINUTE;
  await h.sweeper.cycle();
  ({ status } = h.sweeper.snapshot());
  assert.equal(status.stale, false);
  assert.equal(status.sweptAt, iso(T0 + 3 * HOUR + 6 * MINUTE));
});

test('one location failing does not fail the sweep', async (t) => {
  const w = world({ count: 4 });
  w.latest = (id) => (id === 9002 ? new Response('x', { status: 404 }) : null);
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  const { status, stations } = h.sweeper.snapshot();
  assert.equal(status.state, 'ok');
  assert.equal(status.stale, false);
  assert.deepEqual(
    stations.map((s) => s.id),
    [9001, 9003, 9004],
  );
});

test('counts are numbers and provider names only', async (t) => {
  const w = world({ count: 4 });
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  const counts = h.sweeper.counts();
  assert.deepEqual(JSON.parse(JSON.stringify(counts)), {
    locations: 4,
    reporting24h: 4,
    byProvider: { 'Sample Agency': 2, 'Example Network': 2 },
    byParameterUnit: { 'pm25 µg/m³': 4, 'no2 ppb': 4 },
    monitors: 2,
    sensors: 8,
  });
  const keys = [];
  const walk = (value, depth = 0) => {
    if (value && typeof value === 'object')
      for (const [k, v] of Object.entries(value)) {
        if (depth !== 1) keys.push(k); // depth 1 holds the provider and unit labels
        walk(v, depth + 1);
      }
  };
  walk(counts);
  for (const banned of ['name', 'lat', 'lon', 'value', 'id'])
    assert.ok(!keys.includes(banned), banned);
});

test('the snapshot carries the station fields and the 24 h readings', async (t) => {
  const w = world({ count: 1 });
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  const { stations } = h.sweeper.snapshot();
  assert.deepEqual(stations, [
    {
      id: 9001,
      name: 'Example Ridge Monitor 0',
      lat: -26,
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
      readings: {
        pm25: { value: 12.5, units: 'µg/m³', at: iso(T0 - HOUR) },
        no2: { value: 8, units: 'ppb', at: iso(T0 - HOUR) },
      },
    },
  ]);
});

test('unknown sensors and non-finite values are skipped', async (t) => {
  const w = world({ count: 1 });
  w.latest = (id) =>
    new Response(
      JSON.stringify({
        results: [
          { sensorsId: 424242, value: 5, datetime: { utc: iso(T0 - HOUR) } },
          {
            sensorsId: id * 10 + 1,
            value: null,
            datetime: { utc: iso(T0 - HOUR) },
          },
          {
            sensorsId: id * 10 + 2,
            value: 7,
            datetime: { utc: iso(T0 - HOUR) },
          },
        ],
      }),
    );
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  const [station] = h.sweeper.snapshot().stations;
  assert.deepEqual(Object.keys(station.readings), ['no2']);
});

test('a corrupt cache is ignored', async (t) => {
  const w = world();
  const dir = await mkdtemp(path.join(tmpdir(), 'gev-sa-aq-'));
  await writeFile(path.join(dir, 'locations.json'), '{not json');
  await writeFile(
    path.join(dir, 'sweep.json'),
    JSON.stringify({
      version: 1,
      sweptAt: 'x',
      readingsById: 7,
      requestLog: 'x',
    }),
  );
  const h = await harness(w, { cacheDir: dir });
  cleanup(t, h);
  await h.sweeper.cycle();
  assert.equal(w.calls.length, 4);
  assert.equal(h.sweeper.snapshot().stations.length, 3);

  // Bad entries inside otherwise valid files are dropped, not trusted.
  await h.sweeper.stop();
  await writeFile(
    path.join(dir, 'sweep.json'),
    JSON.stringify({
      version: 1,
      sweptAt: T0,
      cursor: null,
      readingsById: {
        9001: {
          pm25: { value: 'x', units: 'µg/m³', at: iso(T0) },
          no2: { value: 3, units: 'ppb', at: iso(T0 - HOUR) },
        },
        '../evil': { pm25: { value: 1, units: 'u', at: iso(T0) } },
      },
      requestLog: [Number.NaN, 'x', T0 + 99 * HOUR, null],
    }),
  );
  const again = await harness(w, { cacheDir: dir });
  cleanup(t, { sweeper: again.sweeper });
  await again.sweeper.cycle();
  const [station] = again.sweeper.snapshot().stations;
  assert.deepEqual(Object.keys(station.readings), ['no2']);
  await again.sweeper.stop();
});

test('stop is idempotent, makes no further calls and leaves no temp files', async (t) => {
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  await h.sweeper.stop();
  await h.sweeper.stop();
  const made = w.calls.length;
  w.clock.now += 2 * HOUR;
  await h.sweeper.cycle();
  assert.equal(w.calls.length, made);
  assert.deepEqual((await readdir(h.dir)).sort(), [
    'locations.json',
    'sweep.json',
  ]);
});

test('while the hour cap holds, a cycle makes no call and writes no file', async (t) => {
  const w = world({ count: 6 });
  const renames = { n: 0 };
  const fsImpl = {
    ...fsPromises,
    rename: async (...args) => {
      renames.n += 1;
      return fsPromises.rename(...args);
    },
  };
  const h = await harness(w, { perHour: 5, fsImpl });
  cleanup(t, h);
  await h.sweeper.cycle();
  const calls = w.calls.length;
  const written = renames.n;
  for (let i = 0; i < 20; i += 1) {
    w.clock.now += MINUTE;
    await h.sweeper.cycle();
  }
  assert.equal(w.calls.length, calls);
  assert.equal(renames.n, written);
});

test('the default key is OPENAQ_API_KEY, read afresh each cycle', async (t) => {
  const w = world();
  const previous = process.env.OPENAQ_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAQ_API_KEY;
    else process.env.OPENAQ_API_KEY = previous;
  });
  delete process.env.OPENAQ_API_KEY;
  const dir = await mkdtemp(path.join(tmpdir(), 'gev-sa-aq-'));
  const sweeper = createSweeper({
    fetchImpl: w.fetchImpl,
    now: () => w.clock.now,
    cacheDir: dir,
    log: { warn() {} },
    sleep: async () => {},
  });
  cleanup(t, { sweeper, dir });
  await sweeper.cycle();
  assert.equal(w.calls.length, 0);
  assert.equal(sweeper.snapshot().status.state, 'key-required');
  process.env.OPENAQ_API_KEY = ` ${KEY}\n`;
  await sweeper.cycle();
  assert.equal(w.calls[0].headers['X-API-Key'], KEY);
  assert.equal(sweeper.snapshot().status.state, 'ok');
});

test('provider names that are object keys are counted as names', async (t) => {
  const names = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
  const w = world({ count: 8, providerNames: names });
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.cycle();
  const { byProvider } = h.sweeper.counts();
  const copy = JSON.parse(JSON.stringify(byProvider));
  assert.deepEqual(Object.keys(copy).sort(), [...names].sort());
  for (const name of names) assert.equal(byProvider[name], 2, name);
  assert.equal(Object.getPrototypeOf(byProvider), null);
  assert.equal(JSON.stringify(h.sweeper.counts()).includes('NaN'), false);
});

test('every ten requests the request log is flushed, before the pass ends', async (t) => {
  const w = world({ count: 15 });
  const h = await harness(w);
  cleanup(t, h);
  let seen = null;
  const inner = w.fetchImpl;
  w.fetchImpl = async (url, init) => {
    // The call after the tenth latest request: the pass is still going.
    if (w.calls.length === 12)
      seen = JSON.parse(await readFile(path.join(h.dir, 'sweep.json'), 'utf8'));
    return inner(url, init);
  };
  const sweeper = createSweeper({
    key: () => KEY,
    fetchImpl: (...args) => w.fetchImpl(...args),
    now: () => w.clock.now,
    cacheDir: h.dir,
    log: { warn() {} },
    sleep: async () => {},
  });
  cleanup(t, { sweeper });
  await sweeper.cycle();
  assert.ok(seen, 'the file existed mid-pass');
  // One locations call, then ten latest calls: eleven requests flushed.
  assert.equal(seen.requestLog.length, 11);
  assert.equal(seen.sweptAt, null);
  assert.equal(seen.cursor, 9010);
});

test('a stop mid-pass, under the cap, keeps the request log for the next start', async (t) => {
  const w = world({ count: 6 });
  const inner = w.fetchImpl;
  let hung = false;
  w.fetchImpl = (url, init) => {
    if (w.calls.length === 3 && !hung) {
      hung = true;
      w.calls.push({
        url: String(url),
        at: w.clock.now,
        headers: init.headers,
        redirect: init.redirect,
        path: new URL(String(url)).pathname,
      });
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        ),
      );
    }
    return inner(url, init);
  };
  const h = await harness(w, { perHour: 100 });
  cleanup(t, h);
  const running = h.sweeper.cycle();
  while (w.calls.length < 4) await new Promise((r) => setImmediate(r));
  await h.sweeper.stop();
  await running;
  assert.equal(w.calls.length, 4);
  const saved = JSON.parse(
    await readFile(path.join(h.dir, 'sweep.json'), 'utf8'),
  );
  assert.equal(saved.requestLog.length, 4);

  // The restart holds the four requests: a cap of four leaves it none.
  const second = await harness(w, { perHour: 4, cacheDir: h.dir });
  cleanup(t, { sweeper: second.sweeper });
  await second.sweeper.cycle();
  assert.equal(
    w.calls.length,
    4,
    'inherited log keeps the restart inside the cap',
  );
  await second.sweeper.stop();
});

// ---- the idle pause, on fake time: the injected clock and the mocked timers
// move together; file writes and promise chains still settle on real I/O.

/** Waits for `check()` on real I/O; never on a timer, which may be mocked. */
async function until(check, what) {
  for (let i = 0; i < 5000; i += 1) {
    if (await check()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const turns = async (n = 50) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};
/** A sweep at the current time has been saved (its last step) and its next turn scheduled. */
async function swept(h) {
  await until(
    async () => {
      try {
        const saved = await readFile(path.join(h.dir, 'sweep.json'), 'utf8');
        return JSON.parse(saved).sweptAt === h.w.clock.now;
      } catch {
        return false;
      }
    },
    `a sweep at ${iso(h.w.clock.now)}`,
  );
  await turns();
}
const advance = (t, w, ms) => {
  w.clock.now += ms;
  t.mock.timers.tick(ms);
};

test('with no request for the stations in 6 h the schedule parks; the next request resumes it at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  h.sweeper.requested();
  await h.sweeper.start();
  await swept(h);
  // Hourly sweeps while the last request is under 6 h old: 1 h … 5 h.
  for (let hour = 1; hour <= 5; hour += 1) {
    advance(t, w, HOUR);
    await swept(h);
  }
  assert.equal(w.latestIds().length, 6 * 3);
  const made = w.calls.length;
  // At 6 h the turn parks, and nothing more is scheduled.
  advance(t, w, HOUR);
  await turns();
  advance(t, w, 5 * HOUR);
  await turns();
  assert.equal(w.calls.length, made, 'no call while nobody asks');
  // Parking is no failure: what is held is still served, and not stale.
  const held = h.sweeper.snapshot();
  assert.equal(held.status.state, 'ok');
  assert.equal(held.status.stale, false);
  assert.equal(held.stations.length, 3);
  // A request resumes the sweep; what is held is there before it lands.
  h.sweeper.requested();
  assert.equal(h.sweeper.snapshot().stations.length, 3);
  await swept(h);
  assert.equal(w.calls.length, made + 3);
  // And the hourly schedule is back.
  advance(t, w, HOUR);
  await swept(h);
  assert.equal(w.calls.length, made + 6);
});

test('a request within every 6 h keeps the hourly sweep going', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  h.sweeper.requested();
  await h.sweeper.start();
  await swept(h);
  for (let hour = 1; hour <= 12; hour += 1) {
    advance(t, w, HOUR);
    await swept(h);
    if (hour % 4 === 0) h.sweeper.requested();
  }
  assert.equal(w.latestIds().length, 13 * 3);
});

test('started with no request for the stations, the sweeper parks without a call', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = world();
  const h = await harness(w);
  cleanup(t, h);
  await h.sweeper.start();
  await turns();
  advance(t, w, 2 * HOUR);
  await turns();
  assert.equal(w.calls.length, 0);
  h.sweeper.requested();
  await swept(h);
  assert.equal(w.calls.length, 1 + 3, 'the locations, then each latest');
});
