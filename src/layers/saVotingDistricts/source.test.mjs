import test from 'node:test';
import assert from 'node:assert/strict';
import { createSaVotingDistrictsSource } from './source.js';

// Invented values only.
const payload = {
  state: 'ok',
  generatedAt: '2026-01-01T00:00:00.000Z',
  districts: [],
  stations: [],
  truncated: false,
};

test('the view box goes to the same-origin route with four decimals', async () => {
  const requested = [];
  const source = createSaVotingDistrictsSource({
    fetchImpl: async (url) => {
      requested.push(String(url));
      return Response.json(payload);
    },
  });
  const body = await source.getView({ bbox: [28.01, -26.25, 28.1234, -26.1] });
  assert.deepEqual(body, payload);
  assert.deepEqual(requested, [
    '/api/sa-voting-districts?bbox=28.0100,-26.2500,28.1234,-26.1000',
  ]);
});

test('no-data and too-large are good bodies (the route answers 200)', async () => {
  for (const state of ['no-data', 'too-large']) {
    const source = createSaVotingDistrictsSource({
      fetchImpl: async () => Response.json({ ...payload, state }),
    });
    assert.equal((await source.getView({ bbox: [1, 1, 2, 2] })).state, state);
  }
});

test('an HTTP 400 rejects with the status', async () => {
  const source = createSaVotingDistrictsSource({
    fetchImpl: async () =>
      Response.json({ error: 'bad_bbox' }, { status: 400 }),
  });
  await assert.rejects(
    source.getView({ bbox: [1, 1, 2, 2] }),
    /SA voting districts HTTP 400/,
  );
});

test('a body without district and station arrays is malformed', async () => {
  for (const body of [
    { ...payload, districts: 'x' },
    { ...payload, stations: null },
    null,
  ]) {
    const source = createSaVotingDistrictsSource({
      fetchImpl: async () => Response.json(body),
    });
    await assert.rejects(
      source.getView({ bbox: [1, 1, 2, 2] }),
      /Malformed SA voting districts/,
    );
  }
});

test('a bad box is refused without fetching', async () => {
  let called = false;
  const source = createSaVotingDistrictsSource({
    fetchImpl: async () => {
      called = true;
      return Response.json(payload);
    },
  });
  for (const bbox of [null, [1, 2, 3], [2, 1, 1, 2], [1, 1, 2, NaN]])
    await assert.rejects(source.getView({ bbox }), TypeError);
  assert.equal(called, false);
});

test('an aborted signal rejects before fetching', async () => {
  let called = false;
  const source = createSaVotingDistrictsSource({
    fetchImpl: async () => {
      called = true;
      return Response.json(payload);
    },
  });
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(
    source.getView({ bbox: [1, 1, 2, 2], signal: ctl.signal }),
  );
  assert.equal(called, false);
});

test('the signal reaches the fetch', async () => {
  let seen = null;
  const source = createSaVotingDistrictsSource({
    fetchImpl: async (url, init) => {
      seen = init.signal;
      return Response.json(payload);
    },
  });
  const ctl = new AbortController();
  await source.getView({ bbox: [1, 1, 2, 2], signal: ctl.signal });
  assert.equal(seen, ctl.signal);
});
