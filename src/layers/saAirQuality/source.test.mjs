import test from 'node:test';
import assert from 'node:assert/strict';
import { createSaAirQualitySource } from './source.js';

const payload = {
  fetchedAt: '2026-11-25T08:00:00.000Z',
  stations: [],
  status: { state: 'ok', sweptAt: null, stale: false },
};

test('a good body is returned from the same-origin route', async () => {
  const requested = [];
  const source = createSaAirQualitySource({
    fetchImpl: async (url) => {
      requested.push(String(url));
      return Response.json(payload);
    },
  });
  assert.deepEqual(await source.getSnapshot({}), payload);
  assert.deepEqual(requested, ['/api/sa-air-quality']);
});

test('a key-required body is still a good body (the route answers 200)', async () => {
  const body = { ...payload, status: { state: 'key-required', stale: false } };
  const source = createSaAirQualitySource({
    fetchImpl: async () => Response.json(body),
  });
  assert.equal((await source.getSnapshot({})).status.state, 'key-required');
});

test('an HTTP 503 rejects with the status', async () => {
  const source = createSaAirQualitySource({
    fetchImpl: async () => Response.json({ error: 'x' }, { status: 503 }),
  });
  await assert.rejects(source.getSnapshot({}), /SA air quality HTTP 503/);
});

test('a body without a stations array is malformed', async () => {
  const source = createSaAirQualitySource({
    fetchImpl: async () => Response.json({ stations: 'x' }),
  });
  await assert.rejects(source.getSnapshot({}), /Malformed SA air quality/);
});

test('an aborted signal rejects before fetching', async () => {
  let called = false;
  const source = createSaAirQualitySource({
    fetchImpl: async () => {
      called = true;
      return Response.json(payload);
    },
  });
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(source.getSnapshot({ signal: ctl.signal }));
  assert.equal(called, false);
});
