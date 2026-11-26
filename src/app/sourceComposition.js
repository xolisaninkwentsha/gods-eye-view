const contract = (layers, methods) =>
  Object.freeze({
    layers: Object.freeze(layers),
    methods: Object.freeze(methods),
  });

/** Acquisition contracts and their consumers; records remain family-specific. */
export const CATALOG_SOURCE_CONTRACTS = Object.freeze({
  directions: contract(['directions'], ['getRoute']),
  'recent-imagery': contract(
    ['recent-imagery'],
    ['searchHls', 'getThumbnail', 'getTileTemplate'],
  ),
  flights: contract(['flights'], ['getSnapshot']),
  military: contract(['military'], ['getSnapshot']),
  vessels: contract(['ais-live-vessels'], ['getSnapshot']),
  cctv: contract(
    ['cctv'],
    ['getCatalog', 'getHealth', 'getFrameUrl', 'getMediaUrl'],
  ),
  radio: contract(['radio'], ['getDirectory', 'recordClick']),
  traffic: contract(
    ['traffic'],
    [
      'requestRoads',
      'getStatus',
      'fetchFlowForBounds',
      'getFlowSessionStats',
      'resetFlowTileCache',
    ],
  ),
  bikeshare: contract(['bikeshare'], ['getStations']),
  installations: contract(
    ['military-installations'],
    ['getMappedSites', 'searchNearby'],
  ),
  satellites: contract(['satellites'], ['readGroup']),
  launches: contract(['rocket-launches'], ['getLaunches', 'getActiveTle']),
  alpr: contract(['alpr-cameras'], ['fetch']),
  firms: contract(['local-firms'], ['getSnapshot']),
  wind: contract(['wind'], ['getSnapshot']),
  weather: contract(
    ['weather-radar', 'weather-satellite', 'weather-lightning'],
    ['getSnapshot'],
  ),
  cyclones: contract(['weather-cyclones'], ['getSnapshot']),
  earthquakes: contract(['earthquakes'], ['getSnapshot']),
  'fire-perimeters': contract(['fire-perimeters'], ['getSnapshot']),
  'air-quality': contract(['air-quality'], ['getSnapshot']),
  'gnss-integrity': contract(['gnss-integrity'], ['getSnapshot']),
  's2-ghostmaps': contract(['s2-ghostmaps'], ['getCatalog', 'getFile']),
  shipwrecks: contract(['shipwrecks'], ['getSnapshot']),
  'drone-airspace': contract(['drone-airspace'], ['getSnapshot']),
  'sa-elections': contract(
    ['sa-councils-2026', 'sa-wards-2026'],
    ['getSnapshot'],
  ),
  // Governance enriches the councils layer, which still works without it
  // (Audit/Section 139 views say "unavailable"), so it is no consumer here.
  // The districts layer cannot draw without the district boundaries it serves.
  'sa-governance': contract(
    ['sa-districts-2026'],
    ['getSnapshot', 'getDistricts'],
  ),
  'sa-weather-warnings': contract(['sa-weather-warnings'], ['getSnapshot']),
  'sa-earthquakes': contract(['sa-earthquakes'], ['getSnapshot']),
  'sa-news': contract(['sa-news'], ['getSnapshot']),
  'sa-health-facilities': contract(['sa-health-facilities'], ['getSnapshot']),
  'sa-schools': contract(['sa-schools'], ['getSnapshot']),
  'sa-air-quality': contract(['sa-air-quality'], ['getSnapshot']),
  'sa-voting-districts': contract(['sa-voting-districts'], ['getView']),
  'sa-crime': contract(['sa-crime'], ['getAll']),
  news: contract(['news'], ['getHotspots', 'getFeed', 'getOutline']),
  'wildlife-sightings': contract(['wildlife-sightings'], ['getSnapshot']),
  cables: contract(['telegeography-submarine-cables'], ['fetch']),
  transit: contract(['transit'], ['requestSnapshot', 'getHistory']),
  rail: contract(['rail'], ['requestSnapshot', 'getFeeds']),
});

/** An omitted provider is unavailable, never an authoritative empty dataset. */
class SourceUnavailableError extends Error {
  constructor(name) {
    super(`Data source not configured: ${name}`);
    this.name = 'SourceUnavailableError';
    this.code = 'unavailable';
    this.unavailable = true;
    this.retryable = false;
  }
}

/** Validate supplied contracts and keep omitted sources inert during construction. */
export function resolveCatalogSources(supplied = {}) {
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied))
    throw new TypeError('Catalog sources must be an object');
  const sources = { ...supplied };
  const missing = new Set();
  for (const [name, { methods }] of Object.entries(CATALOG_SOURCE_CONTRACTS)) {
    const source = sources[name];
    if (source == null) {
      missing.add(name);
      const unavailable = () => {
        throw new SourceUnavailableError(name);
      };
      sources[name] = Object.freeze({
        label: name,
        ...Object.fromEntries(methods.map((method) => [method, unavailable])),
      });
    } else if (methods.some((method) => typeof source[method] !== 'function')) {
      throw new TypeError(`Invalid catalog source: ${name}`);
    }
  }
  return {
    sources,
    isConfigured: (name) => !missing.has(name),
    createAvailabilityLookup(layers) {
      const byId = new Map(layers.map((layer) => [layer.id, layer]));
      const availability = new Map();
      for (const [name, { layers: ids }] of Object.entries(
        CATALOG_SOURCE_CONTRACTS,
      )) {
        for (const id of ids) {
          const layer = byId.get(id);
          if (!layer) throw new Error(`Missing source consumer: ${id}`);
          availability.set(
            id,
            Object.freeze({
              available: !missing.has(name),
              source: name,
              reason: missing.has(name)
                ? `${layer.name || id}: data source not configured`
                : null,
            }),
          );
        }
      }
      return (id) =>
        availability.get(id) ?? byId.get(id)?.getSourceAvailability?.();
    },
  };
}
