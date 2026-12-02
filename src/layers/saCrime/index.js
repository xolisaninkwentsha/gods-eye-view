import { fromDegrees } from '../../geo/ellipsoid.js';
import { drawOf, findCamera } from '../../render/rendererOf.js';
import { hexColor } from '../../render/color.js';
import { inputFor as defaultInputFor } from '../../input/dispatcher.js';
import { formatNumber, msg, t, tn } from '../../i18n/index.js';
import { saAnchorDegrees } from '../saElections/cards.js';
import { HEADLINES } from './categories.js';
import { buildPrecinctCard, buildStationCard, formatPeriod } from './cards.js';
import { legendFor } from './legend.js';
import { FILL_ALPHA, NEUTRAL, classify, normaliseCrime } from './records.js';
export { createSaCrimeSource } from './source.js';
export * from './cards.js';
export * from './categories.js';
export * from './legend.js';
export * from './records.js';

const LAYER_ID = 'sa-crime';
/** At or below this camera height the police stations are drawn as icons. */
export const STATION_MAX_ALTITUDE_M = 80000;

const DEFAULT_CATEGORY = HEADLINES[0].code;
const DEFAULT_SHOW = 'count';
const SHOWS = ['count', 'change'];
const OUTLINE_WIDTH_PX = 1;
const STATION_SIZE = 8;
const PICK_PREFIX = 'sa-crime:';
const STATION_PREFIX = 'sa-crime-station:';
const CARD_HOST_OPTIONS = Object.freeze({
  cohortLimit: 1,
  collisionCapacity: 1,
  moving: false,
});
const NOT_PREPARED = msg(
  'Crime data not prepared: run node scripts/sa-crime-prepare.mjs',
);
const BLURB = msg('Counts, not rates: busy precincts show more crime.');

const ringDegrees = (ring) => ring.map(([lon, lat]) => ({ lon, lat }));

/** The station dot: SAPS blue with a white centre. Built once. */
let stationSprite = null;
function stationImage() {
  if (!stationSprite) {
    const px = STATION_SIZE * 2;
    const half = px / 2;
    stationSprite = {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${px} ${px}"><circle cx="${half}" cy="${half}" r="${half}" fill="#0b3d91"/><circle cx="${half}" cy="${half}" r="${half - 3}" fill="#ffffff"/></svg>`,
    };
  }
  return stationSprite;
}

let instances = 0;

/**
 * Own the SA crime display: every police precinct in the country, filled by
 * its crime class on the ground with a draped outline, and the police
 * stations as GPU icons when the camera is below 80 km. The whole country is
 * fetched once per enablement; the chips and the Show switch recolour the
 * held precincts in place. Neither set is claimed in the pick-ownership
 * registry, as with the ward layer.
 */
export function createSaCrimeLayer({
  source,
  overlayHost = null,
  inputFor = defaultInputFor,
  picking = null,
} = {}) {
  if (typeof source?.getAll !== 'function')
    throw new TypeError('SA crime requires a source with getAll');

  let _viewer = null;
  let _fills = null;
  let _lines = null;
  let _stations = null;
  let _setIds = new Set();
  let _enabled = false;
  let _request = null;
  let _loading = null;
  let _removeMoveEnd = null;
  let _rowListener = null;
  let _clickSubscription = null;
  /** idle, ok, no-data or failed. */
  let _phase = 'idle';
  /**
   * Why a start failed: 'unavailable' (the load never arrived) or
   * 'not-prepared' (no cache), else null. Kept through disable(), since the
   * lifecycle asks for it only after disabling a failed start; reset by
   * enable().
   */
  let _failureReason = null;
  let _lastUpdate = null;
  let _lastError = null;
  let _category = DEFAULT_CATEGORY;
  let _show = DEFAULT_SHOW;
  /** The normalised payload, or null. */
  let _data = null;
  let _classified = null;
  let _stationsShown = false;
  /** `{kind: 'precinct', id}` or `{kind: 'station', id}`. */
  let _selected = null;
  /** @type {Map<string, object>} precinct id -> precinct */
  const _precinctById = new Map();
  /** @type {Map<string, object>} station item id -> station */
  const _stationByKey = new Map();
  /** @type {Map<string, {lon: number, lat: number}>} worked out when asked */
  const _anchors = new Map();
  /** The fill items as drawn, by precinct id, to recolour without rebuilding. */
  let _fillItems = new Map();

  const canSelect = () => overlayHost && inputFor && picking;
  const notifyRow = () => _rowListener?.();

  function anchorOf(precinct) {
    let anchor = _anchors.get(precinct.id);
    if (!anchor) {
      anchor = saAnchorDegrees(precinct.polygons);
      _anchors.set(precinct.id, anchor);
    }
    return anchor;
  }

  function publishSelectedCard() {
    if (!canSelect()) return;
    let card = null;
    if (_selected?.kind === 'precinct') {
      const precinct = _precinctById.get(_selected.id);
      if (precinct) {
        const { lon, lat } = anchorOf(precinct);
        card = {
          ...buildPrecinctCard(precinct, {
            category: _category,
            periods: _data.periods,
            categories: _data.categories,
          }),
          position: fromDegrees(lon, lat),
        };
      }
    } else if (_selected?.kind === 'station') {
      const station = _stationByKey.get(_selected.id);
      if (station)
        card = {
          ...buildStationCard(station),
          position: fromDegrees(station.lon, station.lat),
        };
    }
    if (!card) {
      _selected = null;
      overlayHost.clearSource(LAYER_ID);
      return;
    }
    overlayHost.setEntries(LAYER_ID, [card], CARD_HOST_OPTIONS);
  }

  /** What a click's draw hit is: a precinct or station of this layer's own sets; else null. */
  function pickedTarget(hit) {
    if (!hit || hit.surface || !_setIds.has(hit.set)) return null;
    if (typeof hit.id !== 'string') return null;
    if (hit.set === _stations?.id)
      return _stationByKey.has(hit.id) ? { kind: 'station', id: hit.id } : null;
    if (!hit.id.startsWith(PICK_PREFIX)) return null;
    const rest = hit.id.slice(PICK_PREFIX.length);
    const id = rest.slice(0, rest.lastIndexOf(':'));
    return _precinctById.has(id) ? { kind: 'precinct', id } : null;
  }

  function installClickHandler() {
    if (!canSelect() || _clickSubscription || !_viewer) return;
    // Deliberately NOT registered in the pick-ownership registry: claiming
    // over a thousand ground polygons would make sibling cards inert over them.
    _clickSubscription = inputFor(_viewer).onClick((event) => {
      // Any card or label painted on top takes the click and leaves the
      // selection alone.
      if (picking.clickCard?.(event)) return;
      const picked = event.topHit;
      const target = picked ? pickedTarget(event.drawHit) : null;
      if (target) {
        _selected = target;
        publishSelectedCard();
        return;
      }
      if (picked) {
        const pickId = picking.resolvePickId(picked);
        if (pickId && picking.isOwnedByOtherLayer(layer.id, pickId)) return;
      }
      if (_selected) {
        _selected = null;
        publishSelectedCard();
      }
    });
  }

  function removeClickHandler() {
    _clickSubscription?.();
    _clickSubscription = null;
  }

  function clearSelection() {
    _selected = null;
    if (overlayHost) {
      overlayHost.clearSource(LAYER_ID);
      overlayHost.setVisible?.(LAYER_ID, false);
    }
  }

  const fillOf = (drawn) => hexColor(drawn.color, FILL_ALPHA);

  function classifyHeld() {
    _classified = _data.precincts.length
      ? classify(_data.precincts, { category: _category, show: _show })
      : null;
  }

  /**
   * Draw every precinct once: a fill for each with statistics (a precinct
   * without is an outline only) and an outline for all. Outlines are one
   * neutral colour, so a recolour never touches them.
   */
  function drawPrecincts() {
    _precinctById.clear();
    _anchors.clear();
    _fillItems = new Map();
    const fills = [];
    const lines = [];
    const outline = hexColor(NEUTRAL, 1);
    for (const precinct of _data.precincts) {
      _precinctById.set(precinct.id, precinct);
      const drawn = _classified.byId.get(precinct.id);
      const own = [];
      precinct.polygons.forEach((polygon, index) => {
        const id = `${PICK_PREFIX}${precinct.id}:${index}`;
        if (drawn) {
          const item = {
            id,
            geometry: { kind: 'polygon', rings: polygon.map(ringDegrees) },
            fill: fillOf(drawn),
            height: 'clampGround',
          };
          fills.push(item);
          own.push(item);
        }
        lines.push({
          id,
          positions: polygon[0].map(([lon, lat]) => fromDegrees(lon, lat)),
          widthPx: OUTLINE_WIDTH_PX,
          mode: 'draped',
          style: { kind: 'solid', color: outline },
        });
      });
      if (own.length) _fillItems.set(precinct.id, { color: drawn.color, own });
    }
    _fills.set(fills);
    _lines.set(lines);
  }

  /**
   * Recolour the fills for the current params: only fills whose colour
   * changed are re-issued, as the same items with a new `fill`, which the
   * draw port takes in place (geometry is not rebuilt). Outlines are not
   * touched.
   */
  function recolour() {
    classifyHeld();
    const changed = [];
    for (const [id, held] of _fillItems) {
      const drawn = _classified.byId.get(id);
      if (!drawn || drawn.color === held.color) continue;
      held.color = drawn.color;
      held.own = held.own.map((item) => ({ ...item, fill: fillOf(drawn) }));
      changed.push(...held.own);
    }
    if (changed.length) _fills.upsert(changed);
  }

  function currentHeight() {
    return findCamera(_viewer)?.pose()?.height;
  }

  /** Draw the stations at or below 80 km; clear them above (or when the height is unknown). */
  function drawStations() {
    const wanted = Boolean(
      _data && _enabled && currentHeight() <= STATION_MAX_ALTITUDE_M,
    );
    if (wanted === _stationsShown) return;
    _stationsShown = wanted;
    _stationByKey.clear();
    if (!wanted) {
      _stations.clear();
      if (_selected?.kind === 'station') publishSelectedCard();
      return;
    }
    const image = stationImage();
    _stations.set(
      _data.stations.map((station) => {
        const id = `${STATION_PREFIX}${station.id}`;
        _stationByKey.set(id, station);
        return {
          id,
          pos: fromDegrees(station.lon, station.lat),
          height: 'clampGround',
          disableDepthTest: Number.POSITIVE_INFINITY,
          image,
          size: [STATION_SIZE, STATION_SIZE],
        };
      }),
    );
  }

  function clearDrawing() {
    _data = null;
    _classified = null;
    _stationsShown = false;
    _fillItems = new Map();
    _precinctById.clear();
    _stationByKey.clear();
    _anchors.clear();
    _fills?.clear();
    _lines?.clear();
    _stations?.clear();
    if (_selected) publishSelectedCard();
  }

  function abort() {
    _request?.abort();
    _request = null;
    _loading = null;
  }

  function stopCamera() {
    _removeMoveEnd?.();
    _removeMoveEnd = null;
  }

  /** Fetch the whole country once and draw it. False only when this load failed. */
  async function load() {
    const request = new AbortController();
    _request = request;
    notifyRow();
    try {
      const payload = await source.getAll({ signal: request.signal });
      if (request.signal.aborted || _request !== request || !_enabled)
        return _enabled;
      const data = normaliseCrime(payload);
      if (!data) throw new Error(msg('Malformed SA crime'));
      _data = data;
      _phase = data.state;
      _failureReason = data.state === 'no-data' ? 'not-prepared' : null;
      classifyHeld();
      if (_classified) drawPrecincts();
      drawStations();
      _lastUpdate = Date.now();
      _lastError = null;
      if (_selected) publishSelectedCard();
      console.log(
        `[Data:SaCrime] Updated: ${data.precincts.length} precincts, ${data.stations.length} stations`,
      );
      return true;
    } catch (e) {
      if (request.signal.aborted || _request !== request || !_enabled)
        return _enabled;
      console.warn('[Data:SaCrime] Fetch error:', e?.name || 'Error');
      _phase = 'failed';
      _lastError = e?.message || msg('SA crime data unavailable');
      _failureReason = 'unavailable';
      return false;
    } finally {
      if (_request === request) {
        _request = null;
        _loading = null;
      }
      notifyRow();
    }
  }

  function startLoad() {
    _loading = load();
    return _loading;
  }

  const layer = {
    id: LAYER_ID,
    name: 'SA crime by police precinct',
    icon: '🚔',
    source: 'SAPS',
    // Fetched once per enablement; the statistics are quarterly.
    updateInterval: 0,

    /** Connect the layer row's repaint listener. */
    setRowControlsListener(listener) {
      _rowListener = typeof listener === 'function' ? listener : null;
    },

    init(viewer) {
      if (_viewer) throw new Error('SA crime layer is already initialized');
      const draw = drawOf(viewer);
      const prefix = `${LAYER_ID}:${++instances}`;
      _fills = draw.shapes({
        id: `${prefix}:fills`,
        clampTo: 'both',
        // Over the ward, council and district sets (ground order 0 and 1),
        // whichever layer drew first, so a click opens a precinct.
        groundOrder: 2,
        show: false,
      });
      _lines = draw.lines({
        id: `${prefix}:lines`,
        clampTo: 'both',
        // Over this layer's own fills.
        groundOrder: 3,
        show: false,
      });
      _stations = draw.icons({
        id: `${prefix}:stations`,
        clampTo: 'both',
        horizonCull: true,
        // recede puts the set on the GPU icon path; its budgeted ground
        // sampling keeps over a thousand clamped stations off the frame budget.
        recede: {},
        show: false,
      });
      _setIds = new Set([_fills.id, _lines.id, _stations.id]);
      _viewer = viewer;
      _enabled = false;
      console.log('[Data:SaCrime] Initialized');
    },

    enable() {
      _enabled = true;
      // What the last enablement learned is not this start's reason.
      _failureReason = null;
      abort();
      _phase = 'idle';
      _lastError = null;
      clearDrawing();
      if (_fills) _fills.show = _lines.show = _stations.show = true;
      stopCamera();
      if (_viewer)
        _removeMoveEnd =
          findCamera(_viewer)?.on('moveEnd', () => drawStations()) ?? null;
      overlayHost?.setVisible?.(LAYER_ID, true);
      installClickHandler();
      // Loaded even when no update() follows (the lifecycle re-enables a
      // layer whose disable was cancelled without one); update() joins it.
      if (_fills) void startLoad();
    },

    disable() {
      _enabled = false;
      stopCamera();
      abort();
      _phase = 'idle';
      _lastError = null;
      clearDrawing();
      if (_fills) _fills.show = _lines.show = _stations.show = false;
      removeClickHandler();
      clearSelection();
    },

    /** The lifecycle's start: join the load enable began, or retry a failed one. */
    async update() {
      if (!_enabled || !_fills) return false;
      if (_loading) return _loading;
      if (_phase === 'failed' || _phase === 'idle') return startLoad();
      return true;
    },

    destroy() {
      _enabled = false;
      stopCamera();
      abort();
      removeClickHandler();
      clearSelection();
      _rowListener = null;
      _viewer = null;
      _fills?.dispose();
      _lines?.dispose();
      _stations?.dispose();
      _fills = _lines = _stations = null;
      _setIds = new Set();
      _data = null;
      _classified = null;
      _fillItems = new Map();
      _precinctById.clear();
      _stationByKey.clear();
      _anchors.clear();
      _stationsShown = false;
      _phase = 'idle';
      _failureReason = null;
      _lastUpdate = null;
      _lastError = null;
    },

    /**
     * Merge `{category?, show?}` and recolour from the held precincts at
     * once; no refetch. False, changing nothing, for a value that is not a
     * headline code present in the payload or not `count` or `change`.
     */
    setParams(params) {
      if (!params || typeof params !== 'object') return false;
      const { category, show } = params;
      if (category === undefined && show === undefined) return false;
      if (category !== undefined) {
        if (!HEADLINES.some((h) => h.code === category)) return false;
        if (_data && !_data.categories.has(category)) return false;
      }
      if (show !== undefined && !SHOWS.includes(show)) return false;
      const next = {
        category: category ?? _category,
        show: show ?? _show,
      };
      if (next.category === _category && next.show === _show) return true;
      _category = next.category;
      _show = next.show;
      if (_data && _classified && _fills) {
        recolour();
        if (_selected) publishSelectedCard();
      }
      notifyRow();
      return true;
    },

    getParams() {
      return { category: _category, show: _show };
    },

    /** The precincts with statistics for the selected category, most first. */
    getAnalystRecords(maxCount = 2000) {
      if (!_enabled || !_data) return [];
      const limit = Number.isFinite(maxCount)
        ? Math.max(1, Math.floor(maxCount))
        : 2000;
      const records = [];
      for (const precinct of _data.precincts) {
        const latest = precinct.counts?.[_category]?.at(-1);
        if (!Number.isFinite(latest)) continue;
        const [west, south, east, north] = precinct.bbox;
        records.push({
          id: precinct.id,
          name: precinct.name,
          lat: (south + north) / 2,
          lon: (west + east) / 2,
          count: latest,
        });
      }
      records.sort((a, b) => b.count - a.count);
      return records.slice(0, limit);
    },

    getRowControls() {
      const chips = HEADLINES.map((headline) => ({
        id: `cat-${headline.code}`,
        label: headline.label(),
        title: headline.title(),
        active: headline.code === _category,
        params: { category: headline.code },
      }));
      const option = (id, label) => ({
        id: `show-${id}`,
        label,
        active: _show === id,
        params: { show: id },
      });
      const legend =
        _data && _classified
          ? legendFor(_classified, {
              show: _show,
              precincts: _data.precincts,
              category: _category,
            })
          : [];
      if (legend.length) {
        const missing = _data.unmatched.workbookOnly;
        // Name the quarter and its base, so a drifted workbook shows at a glance.
        const latest = formatPeriod(_data.periods.at(-1));
        const previous = formatPeriod(_data.periods.at(-2));
        const note =
          latest && previous
            ? t('{latest} vs {previous}', {
                context: 'crime period',
                latest,
                previous,
              })
            : '';
        const blurb = note ? `${note} · ${t(BLURB)}` : t(BLURB);
        legend[0].blurb =
          missing > 0
            ? `${blurb} ${tn(
                missing,
                '{count} station has no boundary',
                '{count} stations have no boundary',
                { count: formatNumber(missing) },
              )}`
            : blurb;
      }
      let info = null;
      if (_phase === 'no-data') info = t(NOT_PREPARED);
      else if (_phase === 'failed') info = t('SA crime data unavailable');
      return {
        chips,
        segmented: {
          id: 'show',
          label: t('Show', { context: 'crime view' }),
          ariaLabel: t('Show crime as'),
          options: [
            option('count', t('Count', { context: 'crime view' })),
            option('change', t('Change', { context: 'crime view' })),
          ],
        },
        legend,
        // Visible on the row, not hover-only. A layer that is off says
        // nothing: its failure reason waits for enableFailureMessage().
        ...(info && _enabled ? { info } : {}),
      };
    },

    /**
     * Why a start failed, for the person, asked for after the lifecycle has
     * disabled the layer. The route answers 200 when the cache is missing,
     * so the first update succeeds and draws nothing; if the start still
     * fails, the missing cache is the reason to give. Otherwise only a load
     * that never arrived is "unavailable"; null when the data loaded (or
     * nothing was asked yet).
     * @returns {?string}
     */
    enableFailureMessage() {
      if (_failureReason === 'not-prepared') return t(NOT_PREPARED);
      if (_failureReason === 'unavailable')
        return t('SA crime data unavailable');
      return null;
    },

    getStats() {
      return {
        count: _precinctById.size,
        lastUpdate: _lastUpdate,
        error: _lastError,
        loading: Boolean(_request),
        partial: false,
      };
    },
  };
  return layer;
}
