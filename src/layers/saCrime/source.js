import { readResponseJsonCapped } from '../../sources/httpBody.js';

// A portable export (package.json): no i18n here. Failures stay English data;
// the Layers panel shows them translated.
const msg = (text) => text;

// The whole country in one body: about 1,200 precincts with their outlines.
export const MAX_BYTES = 32 * 1024 * 1024;

/** Request every precinct with its crime counts through the same-origin route. */
export function createSaCrimeSource({
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  return {
    /**
     * The raw payload (`{state: 'ok', periods, categories, precincts,
     * stations, ...}` or `{state: 'no-data', reason}`); records.js
     * normalises it.
     */
    async getAll({ signal } = {}) {
      signal?.throwIfAborted();
      const response = await fetchImpl('/api/sa-crime', { signal });
      if (!response.ok) throw new Error(`SA crime HTTP ${response.status}`);
      const payload = await readResponseJsonCapped(response, MAX_BYTES, signal);
      signal?.throwIfAborted();
      if (payload?.state === 'no-data') return payload;
      if (
        !Array.isArray(payload?.precincts) ||
        !Array.isArray(payload?.stations)
      )
        throw new Error(msg('Malformed SA crime'));
      return payload;
    },
  };
}
