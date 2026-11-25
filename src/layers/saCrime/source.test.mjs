import test from 'node:test';
import assert from 'node:assert/strict';
import { createSaCrimeSource, MAX_BYTES } from './source.js';

// Invented values only.
const payload = {
  state: 'ok',
  generatedAt: '2026-01-01T00:00:00.000Z',
  periods: [],
  categories: [],
  precincts: [],
  stations: [],
  unmatched: { workbookOnly: 0, shapeOnly: 0 },
};

test('getAll requests the same-origin route and returns the payload', async () => {
  const requested = [];
  const source = createSaCrimeSource({
    fetchImpl: async (url) => {
      requested.push(String(url));
      return Response.json(payload);
    },
  });
  assert.deepEqual(await source.getAll(), payload);
  assert.deepEqual(requested, ['/api/sa-crime']);
});

test('a no-data body is returned as it is', async () => {
  const body = { state: 'no-data', reason: 'missing' };
  const source = createSaCrimeSource({
    fetchImpl: async () => Response.json(body),
  });
  assert.deepEqual(await source.getAll(), body);
});

test('a non-OK status rejects with the status', async () => {
  const source = createSaCrimeSource({
    fetchImpl: async () => Response.json({}, { status: 503 }),
  });
  await assert.rejects(source.getAll(), /SA crime HTTP 503/);
});

test('an ok body without precinct and station arrays is malformed', async () => {
  for (const body of [
    { ...payload, precincts: 'x' },
    { ...payload, stations: null },
    { state: 'ok' },
    null,
  ]) {
    const source = createSaCrimeSource({
      fetchImpl: async () => Response.json(body),
    });
    await assert.rejects(source.getAll(), /Malformed SA crime/);
  }
});

test('the body is capped at 32 MiB', async () => {
  assert.equal(MAX_BYTES, 32 * 1024 * 1024);
  const source = createSaCrimeSource({
    fetchImpl: async () =>
      new Response('{}', {
        headers: { 'content-length': String(MAX_BYTES + 1) },
      }),
  });
  await assert.rejects(source.getAll());
});

test('an aborted signal rejects before fetching', async () => {
  let fetched = false;
  const source = createSaCrimeSource({
    fetchImpl: async () => {
      fetched = true;
      return Response.json(payload);
    },
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(source.getAll({ signal: controller.signal }));
  assert.equal(fetched, false);
});
