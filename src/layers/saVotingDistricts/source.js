import { readResponseJsonCapped } from '../../sources/httpBody.js';

// A portable export (package.json): no i18n here. Failures stay English data;
// the Layers panel shows them translated.
const msg = (text) => text;

// About 0.9 KB a district at the cap of 3,000, plus the stations; rural
// districts carry more points, so the cap leaves wide headroom.
const MAX_BYTES = 48 * 1024 * 1024;

const validBox = (bbox) =>
  Array.isArray(bbox) &&
  bbox.length === 4 &&
  bbox.every(Number.isFinite) &&
  bbox[0] < bbox[2] &&
  bbox[1] < bbox[3];

/** Request the voting districts and stations in a box through the same-origin route. */
export function createSaVotingDistrictsSource({
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  return {
    /**
     * The raw payload `{state, generatedAt, districts, stations, truncated}`
     * for `bbox` = [west, south, east, north] in degrees; records.js
     * normalises it.
     */
    async getView({ bbox, signal } = {}) {
      if (!validBox(bbox))
        throw new TypeError(
          'SA voting districts need a west,south,east,north box',
        );
      signal?.throwIfAborted();
      const box = bbox.map((value) => value.toFixed(4)).join(',');
      const response = await fetchImpl(`/api/sa-voting-districts?bbox=${box}`, {
        signal,
      });
      if (!response.ok)
        throw new Error(`SA voting districts HTTP ${response.status}`);
      const payload = await readResponseJsonCapped(response, MAX_BYTES, signal);
      signal?.throwIfAborted();
      if (
        !Array.isArray(payload?.districts) ||
        !Array.isArray(payload?.stations)
      )
        throw new Error(msg('Malformed SA voting districts'));
      return payload;
    },
  };
}
