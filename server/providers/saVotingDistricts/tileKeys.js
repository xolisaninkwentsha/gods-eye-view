// Tile keys for the prepared cache. Script-free on purpose: the server
// provider imports this, and Vite bundles the provider into its config, so
// nothing reachable from here may touch scripts/ (a `#!` line breaks the
// bundle).
export const TILE_DEG = 0.5;

/** The `version` the prepare script writes into index.json; the reader checks it. */
export const INDEX_VERSION = 1;

/** Tile key for a point: the south-west corner of its 0.5 degree tile. */
export function tileKey(lon, lat) {
  const south = Math.floor(lat / TILE_DEG) * TILE_DEG;
  const west = Math.floor(lon / TILE_DEG) * TILE_DEG;
  return `${south}_${west}`.replace(/(^|_)-0(?=$|_)/g, '$10');
}

/** Every tile key a `[west, south, east, north]` box touches. */
export function tilesFor(bbox) {
  const [west, south, east, north] = bbox;
  const keys = [];
  const lat1 = Math.floor(north / TILE_DEG);
  const lon1 = Math.floor(east / TILE_DEG);
  for (let la = Math.floor(south / TILE_DEG); la <= lat1; la++)
    for (let lo = Math.floor(west / TILE_DEG); lo <= lon1; lo++)
      keys.push(tileKey(lo * TILE_DEG, la * TILE_DEG));
  return keys;
}
