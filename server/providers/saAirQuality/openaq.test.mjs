import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OpenAqError,
  normaliseLatest,
  normaliseLocations,
  openaqGet,
} from './openaq.js';

// Everything below is invented: a made-up key, stations and values.
const KEY = 'test-key-not-real-0000';
const NOW = Date.UTC(2026, 10, 25, 6, 0, 0);
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

const location = (over = {}) => ({
  id: 9001,
  name: 'Example Ridge Monitor',
  provider: { name: 'Example Network' },
  isMonitor: true,
  coordinates: { latitude: -26.1, longitude: 28.1 },
  datetimeLast: { utc: iso(NOW - 3_600_000) },
  licenses: [
    {
      name: 'CC BY 4.0',
      attribution: { name: 'Example Agency', url: 'https://example.invalid/a' },
    },
  ],
  sensors: [
    { id: 11, parameter: { name: 'pm25', units: 'µg/m³' } },
    { id: 12, parameter: { name: 'co', units: 'ppm' } },
  ],
  ...over,
});

test('openaqGet sends the key only as a header, to the fixed host', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('{"results":[]}');
  };
  const { json, headers } = await openaqGet('locations', {
    query: { iso: 'ZA', limit: 1000, page: 2 },
    key: KEY,
    fetchImpl,
  });
  assert.deepEqual(json, { results: [] });
  assert.ok(headers);
  assert.equal(
    calls[0].url,
    'https://api.openaq.org/v3/locations?iso=ZA&limit=1000&page=2',
  );
  assert.ok(!calls[0].url.includes(KEY));
  assert.equal(calls[0].init.headers['X-API-Key'], KEY);
  assert.equal(
    calls[0].init.headers['User-Agent'],
    'GodsEyeView (sa-air-quality)',
  );
  assert.equal(calls[0].init.redirect, 'error');
});

test('a path that could leave the v3 tree is refused', async () => {
  for (const bad of ['../x', 'https://evil.invalid/', 'a?b=1', '']) {
    await assert.rejects(
      openaqGet(bad, { key: KEY, fetchImpl: async () => new Response('{}') }),
      { code: 'OPENAQ_BAD_PATH' },
    );
  }
});

test('401 and 403 are a rejected key; 429 carries the reset; others are coded by status', async () => {
  const answer =
    (status, headers = {}) =>
    async () =>
      new Response('upstream text with ' + KEY, { status, headers });
  for (const status of [401, 403])
    await assert.rejects(
      openaqGet('locations', { key: KEY, fetchImpl: answer(status) }),
      { code: 'OPENAQ_KEY_REJECTED' },
    );
  await assert.rejects(
    openaqGet('locations', {
      key: KEY,
      fetchImpl: answer(429, { 'x-ratelimit-reset': '30' }),
    }),
    (error) => {
      assert.equal(error.code, 'OPENAQ_RATE_LIMITED');
      assert.equal(error.resetSeconds, 30);
      return true;
    },
  );
  await assert.rejects(
    openaqGet('locations', { key: KEY, fetchImpl: answer(429) }),
    (error) => error.resetSeconds === 60,
  );
  await assert.rejects(
    openaqGet('locations', { key: KEY, fetchImpl: answer(500) }),
    (error) => {
      assert.equal(error.code, 'OPENAQ_HTTP_500');
      assert.ok(!error.message.includes(KEY));
      assert.ok(!JSON.stringify(error).includes(KEY));
      return true;
    },
  );
});

test('a refused redirect and a network failure are coded failures without the key', async () => {
  const redirect = async (url, init) => {
    assert.equal(init.redirect, 'error');
    throw Object.assign(new TypeError('fetch failed'), {
      cause: new Error(`unexpected redirect from ${url} for ${KEY}`),
    });
  };
  await assert.rejects(
    openaqGet('locations', { key: KEY, fetchImpl: redirect }),
    (error) => {
      assert.equal(error.code, 'OPENAQ_FETCH_FAILED');
      assert.ok(error instanceof OpenAqError);
      assert.ok(!error.message.includes(KEY));
      assert.equal(error.cause, undefined);
      return true;
    },
  );
  // A 3xx answer from a fetch that did not refuse it is not followed either.
  await assert.rejects(
    openaqGet('locations', {
      key: KEY,
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://x.invalid/' },
        }),
    }),
    { code: 'OPENAQ_HTTP_302' },
  );
});

test('an oversized body, bad JSON and a timeout are coded', async () => {
  await assert.rejects(
    openaqGet('locations/1/latest', {
      key: KEY,
      maxBytes: 10,
      fetchImpl: async () => new Response('{"results":[1,2,3,4,5,6]}'),
    }),
    { code: 'RESPONSE_TOO_LARGE' },
  );
  await assert.rejects(
    openaqGet('locations', {
      key: KEY,
      fetchImpl: async () => new Response('<html>'),
    }),
    { code: 'OPENAQ_BAD_JSON' },
  );
  await assert.rejects(
    openaqGet('locations', {
      key: KEY,
      timeoutMs: 10,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          ),
        ),
    }),
    { code: 'TIMEOUT' },
  );
  const controller = new AbortController();
  const pending = openaqGet('locations', {
    key: KEY,
    signal: controller.signal,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        ),
      ),
  });
  controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
});

test('normaliseLocations keeps fresh in-box locations with the four parameters', () => {
  const kept = normaliseLocations([{ results: [location()] }], NOW);
  assert.equal(kept.length, 1);
  const [loc] = kept;
  assert.equal(loc.id, 9001);
  assert.equal(loc.name, 'Example Ridge Monitor');
  assert.equal(loc.provider, 'Example Network');
  assert.equal(loc.isMonitor, true);
  assert.deepEqual(loc.licences, [
    {
      name: 'CC BY 4.0',
      attribution: 'Example Agency',
      url: 'https://example.invalid/a',
    },
  ]);
  // The `co` sensor is not one of the four.
  assert.deepEqual(
    [...loc.sensors],
    [[11, { parameter: 'pm25', units: 'µg/m³' }]],
  );
});

test('normaliseLocations drops a location outside the box, without coordinates, stale or without sensors', () => {
  const results = [
    location({ id: 1 }),
    location({ id: 2, coordinates: { latitude: 51.5, longitude: -0.1 } }),
    location({ id: 3, coordinates: { latitude: -21.9, longitude: 28 } }),
    location({ id: 4, coordinates: { latitude: -35.6, longitude: 20 } }),
    location({ id: 5, coordinates: { latitude: -26, longitude: 33.6 } }),
    location({ id: 6, coordinates: { latitude: -26, longitude: 15.9 } }),
    location({ id: 7, coordinates: { latitude: null, longitude: 28 } }),
    location({ id: 8, coordinates: undefined }),
    location({ id: 9, datetimeLast: { utc: iso(NOW - 8 * DAY) } }),
    location({ id: 10, datetimeLast: undefined }),
    location({ id: 11, sensors: [] }),
    location({ id: 12, sensors: undefined }),
    location({ id: 13, datetimeLast: { utc: iso(NOW - 6 * DAY) } }),
    null,
    'x',
  ];
  assert.deepEqual(
    normaliseLocations([{ results }], NOW).map((l) => l.id),
    [1, 13],
  );
  assert.deepEqual(normaliseLocations(undefined, NOW), []);
  assert.deepEqual(normaliseLocations([{}, { results: 'x' }], NOW), []);
});

test('normaliseLocations caps strings, strips control characters and keeps only web links', () => {
  const [loc] = normaliseLocations(
    [
      {
        results: [
          location({
            name: `Example\u0000 ${'x'.repeat(300)}`,
            provider: { name: 'p'.repeat(500) },
            licenses: [
              { name: 'ok', attribution: { url: 'javascript:alert(1)' } },
              {
                name: 'two',
                attribution: {
                  name: `Example\u0001 ${'a'.repeat(300)}`,
                  url: 'https://example.invalid/b',
                },
              },
              {
                name: 'three',
                attribution: { url: 'http://example.invalid/c' },
              },
              {},
              { name: 'four' },
            ],
          }),
        ],
      },
    ],
    NOW,
  );
  assert.equal(loc.name.length, 120);
  assert.ok(!loc.name.includes('\u0000'));
  assert.equal(loc.provider.length, 120);
  assert.equal(loc.licences.length, 3);
  assert.equal(loc.licences[0].url, '');
  assert.equal(loc.licences[1].url, 'https://example.invalid/b');
  assert.equal(loc.licences[1].attribution.length, 120);
  assert.ok(!loc.licences[1].attribution.includes('\u0001'));
  assert.equal(loc.licences[0].attribution, '');
  // https only: a plain http link is not kept.
  assert.equal(loc.licences[2].url, '');
});

test('a licence link over 200 characters is dropped whole, never cut into a broken link', () => {
  const link = (length) => {
    const base = 'https://example.invalid/';
    return base + 'l'.repeat(length - base.length);
  };
  const urlOf = (url) =>
    normaliseLocations(
      [
        {
          results: [
            location({
              licenses: [
                { name: 'CC BY 4.0', attribution: { name: 'Example', url } },
              ],
            }),
          ],
        },
      ],
      NOW,
    )[0].licences[0].url;
  assert.equal(urlOf(link(200)), link(200));
  assert.equal(urlOf(link(201)), '');
  assert.equal(urlOf(link(5000)), '');
  // Checked as a whole: an https start does not save what follows.
  assert.equal(urlOf(`https://example.invalid/a b`), '');
});

test('normaliseLocations merges pages and keeps one entry per id', () => {
  const kept = normaliseLocations(
    [
      { results: [location({ id: 1 })] },
      { results: [location({ id: 1 }), location({ id: 2 })] },
    ],
    NOW,
  );
  assert.deepEqual(kept.map((l) => l.id).sort(), [1, 2]);
});

test('normaliseLatest maps sensors, skips unknown sensors and bad items, keeps the later reading', () => {
  const [loc] = normaliseLocations(
    [
      {
        results: [
          location({
            sensors: [
              { id: 11, parameter: { name: 'pm25', units: 'µg/m³' } },
              { id: 13, parameter: { name: 'pm25', units: 'µg/m³' } },
              { id: 14, parameter: { name: 'o3', units: 'ppm' } },
            ],
          }),
        ],
      },
    ],
    NOW,
  );
  const item = (sensorsId, value, utc) => ({
    sensorsId,
    value,
    datetime: utc === undefined ? undefined : { utc },
  });
  const readings = normaliseLatest(loc, {
    results: [
      item(11, 12.5, '2026-11-25T04:00:00Z'),
      item(13, 20, '2026-11-25T05:00:00Z'),
      item(99, 5, '2026-11-25T05:00:00Z'), // not this location's sensor
      item(14, Number.NaN, '2026-11-25T05:00:00Z'),
      item(14, null, '2026-11-25T05:00:00Z'),
      item(14, '3', '2026-11-25T05:00:00Z'),
      item(14, 0.04, undefined),
      item(14, 0.04, 'not a date'),
      null,
    ],
  });
  assert.deepEqual(readings, {
    pm25: { value: 20, units: 'µg/m³', at: '2026-11-25T05:00:00.000Z' },
  });
  assert.deepEqual(normaliseLatest(loc, undefined), {});
  assert.deepEqual(normaliseLatest(loc, { results: 'x' }), {});
});
