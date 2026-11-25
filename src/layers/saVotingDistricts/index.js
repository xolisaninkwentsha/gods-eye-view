import { fromDegrees, toLonLatH } from '../../geo/ellipsoid.js';
import {
  canvasOf,
  drawOf,
  findCamera,
  findQuery,
} from '../../render/rendererOf.js';
import { hexColor } from '../../render/color.js';
import { inputFor as defaultInputFor } from '../../input/dispatcher.js';
import { msg, t } from '../../i18n/index.js';
import { saAnchorDegrees } from '../saElections/cards.js';
import { OTHER_COLOR } from '../saElections/parties.js';
import { buildVotingDistrictCard, buildVotingStationCard } from './cards.js';
import {
  FILL_ALPHA,
  NEUTRAL,
  districtColor,
  normaliseVotingDistricts,
  tallyDistricts,
} from './records.js';
export { createSaVotingDistrictsSource } from './source.js';
export * from './cards.js';
export * from './records.js';

const LAYER_ID = 'sa-voting-districts';
/** At or below this camera height the view's districts are fetched and drawn. */
export const FILL_MAX_ALTITUDE_M = 60000;
/** At or below this camera height the voting stations are drawn too. */
export const STATION_MAX_ALTITUDE_M = 15000;
/** A camera move is fetched for once it has rested this long. */
export const VIEW_DEBOUNCE_MS = 400;

// The query window, adapted from the Data Library's view-bounded layers
// (`src/library/layers.js`, `viewBox`): the camera height each way around the
// point in the middle of the view, which covers a straight-down view at
// 60 km, clipped to what is in view. Never more than 0.95° each way, so the
// box stays under the route's 2° limit once rounded outward.
const VIEW_HALF_PER_METRE = 1;
const VIEW_MIN_HALF_DEG = 0.01;
const VIEW_MAX_HALF_DEG = 0.95;
const METRES_PER_DEGREE = 111_320;

const OUTLINE_WIDTH_PX = 1;
const STATION_SIZE = 8;
const LEGEND_PARTIES = 11;
const PICK_PREFIX = 'sa-vd:';
const STATION_PREFIX = 'sa-vd-station:';
const CARD_HOST_OPTIONS = Object.freeze({
  cohortLimit: 1,
  collisionCapacity: 1,
  moving: false,
});
const EMPTY_TALLY = Object.freeze({ parties: [], tie: 0, none: 0 });

const BLURB = msg(
  "Each voting district takes its ward-ballot winner's party colour; a grey outline alone marks a tie or no result.",
);

const ringDegrees = (ring) => ring.map(([lon, lat]) => ({ lon, lat }));
const outward = (value, round) => round(value * 1e4) / 1e4;

/** The station dot: white with a dark ring, so it reads on any party fill. Built once. */
let stationSprite = null;
function stationImage() {
  if (!stationSprite) {
    const px = STATION_SIZE * 2;
    const half = px / 2;
    stationSprite = {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${px} ${px}"><circle cx="${half}" cy="${half}" r="${half}" fill="#1b1f24"/><circle cx="${half}" cy="${half}" r="${half - 3}" fill="#ffffff"/></svg>`,
    };
  }
  return stationSprite;
}

let instances = 0;

/**
 * Own the SA voting districts display: the districts in view, filled with
 * their ward-ballot winner's colour on the ground with a draped outline, and
 * the voting stations as GPU icons when close; the camera-driven fetch, the
 * status lines and click selection. Neither set is claimed in the
 * pick-ownership registry, as with the ward layer.
 */
export function createSaVotingDistrictsLayer({
  source,
  overlayHost = null,
  inputFor = defaultInputFor,
  picking = null,
  debounceMs = VIEW_DEBOUNCE_MS,
} = {}) {
  if (typeof source?.getView !== 'function')
    throw new TypeError('SA voting districts require a view source');

  let _viewer = null;
  let _fills = null;
  let _lines = null;
  let _stations = null;
  let _setIds = new Set();
  let _enabled = false;
  let _request = null;
  let _timer = null;
  let _removeMoveEnd = null;
  let _rowListener = null;
  let _clickSubscription = null;
  /** idle, zoom-in, ok, no-data, too-large or failed. */
  let _phase = 'idle';
  /** The route cut districts or stations (partial data). */
  let _truncated = false;
  /** The route cut districts: the row asks to zoom in further. */
  let _districtsCapped = false;
  let _loaded = false;
  /**
   * Why a start failed: 'unavailable' (the first load never arrived) or
   * 'not-prepared' (no cache), else null. Kept through disable(), since the
   * lifecycle asks for it only after disabling a failed start; reset by
   * enable().
   */
  let _failureReason = null;
  let _lastUpdate = null;
  let _lastError = null;
  /** The box drawn from an `ok` answer; the same box again is not fetched. */
  let _loadedKey = null;
  let _districtSignature = '';
  let _stationSignature = '';
  let _heldStations = [];
  let _generatedAt = null;
  let _tally = EMPTY_TALLY;
  /** `{kind: 'district', vd}` or `{kind: 'station', id}`. */
  let _selected = null;
  /** @type {Map<string, object>} district number -> district */
  const _districtByVd = new Map();
  /** @type {Map<string, object>} station item id -> station */
  const _stationByKey = new Map();
  /** @type {Map<string, {lon: number, lat: number}>} worked out when asked */
  const _anchors = new Map();

  const canSelect = () => overlayHost && inputFor && picking;
  const notifyRow = () => _rowListener?.();

  function anchorOf(district) {
    let anchor = _anchors.get(district.vd);
    if (!anchor) {
      anchor = saAnchorDegrees(district.polygons);
      _anchors.set(district.vd, anchor);
    }
    return anchor;
  }

  function publishSelectedCard() {
    if (!canSelect()) return;
    let card = null;
    if (_selected?.kind === 'district') {
      const district = _districtByVd.get(_selected.vd);
      if (district) {
        const { lon, lat } = anchorOf(district);
        card = {
          ...buildVotingDistrictCard(district),
          position: fromDegrees(lon, lat),
        };
      }
    } else if (_selected?.kind === 'station') {
      const station = _stationByKey.get(_selected.id);
      if (station)
        card = {
          ...buildVotingStationCard(station),
          position: fromDegrees(station.lon, station.lat),
        };
    }
    if (!card) {
      // Gone from the view: only its card goes, the source stays shown.
      _selected = null;
      overlayHost.clearSource(LAYER_ID);
      return;
    }
    overlayHost.setEntries(LAYER_ID, [card], CARD_HOST_OPTIONS);
  }

  /** What a click's draw hit is: a district or station of this layer's own sets; else null. */
  function pickedTarget(hit) {
    if (!hit || hit.surface || !_setIds.has(hit.set)) return null;
    if (typeof hit.id !== 'string') return null;
    if (hit.set === _stations?.id)
      return _stationByKey.has(hit.id) ? { kind: 'station', id: hit.id } : null;
    if (!hit.id.startsWith(PICK_PREFIX)) return null;
    const rest = hit.id.slice(PICK_PREFIX.length);
    const vd = rest.slice(0, rest.lastIndexOf(':'));
    return _districtByVd.has(vd) ? { kind: 'district', vd } : null;
  }

  function installClickHandler() {
    if (!canSelect() || _clickSubscription || !_viewer) return;
    // Deliberately NOT registered in the pick-ownership registry: claiming
    // thousands of ground polygons would make sibling cards inert over them.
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

  /**
   * Draw the view's districts into the one fill set and the one outline set,
   * replacing what they held. The cache is static between prepares, so the
   * same districts are not drawn again.
   */
  function drawDistricts(districts) {
    const signature = districts.length
      ? `${_generatedAt}|${districts.map((d) => d.vd).join(',')}`
      : '';
    if (signature === _districtSignature) return;
    _districtByVd.clear();
    _anchors.clear();
    const fills = [];
    const lines = [];
    for (const district of districts) {
      _districtByVd.set(district.vd, district);
      const { fill, outline } = districtColor(district);
      district.polygons.forEach((polygon, index) => {
        const id = `${PICK_PREFIX}${district.vd}:${index}`;
        if (fill)
          fills.push({
            id,
            geometry: { kind: 'polygon', rings: polygon.map(ringDegrees) },
            fill: hexColor(fill, FILL_ALPHA),
            height: 'clampGround',
          });
        lines.push({
          id,
          positions: polygon[0].map(([lon, lat]) => fromDegrees(lon, lat)),
          widthPx: OUTLINE_WIDTH_PX,
          mode: 'draped',
          style: { kind: 'solid', color: hexColor(outline, 1) },
        });
      });
    }
    _fills.set(fills);
    _lines.set(lines);
    // Legend counts, once per view.
    _tally = districts.length ? tallyDistricts(districts) : EMPTY_TALLY;
    _districtSignature = signature;
  }

  /** Draw the held stations when the camera is at or below 15 km; else none. */
  function drawStations(height) {
    const wanted = height <= STATION_MAX_ALTITUDE_M ? _heldStations : [];
    const signature = wanted.length
      ? `${_generatedAt}|${wanted.map((s) => s.key).join('|')}`
      : '';
    if (signature === _stationSignature) return;
    _stationByKey.clear();
    const image = stationImage();
    const items = wanted.map((station) => {
      const id = `${STATION_PREFIX}${station.key}`;
      _stationByKey.set(id, station);
      return {
        id,
        pos: fromDegrees(station.lon, station.lat),
        height: 'clampGround',
        disableDepthTest: Number.POSITIVE_INFINITY,
        image,
        size: [STATION_SIZE, STATION_SIZE],
      };
    });
    _stations.set(items);
    _stationSignature = signature;
  }

  function clearDrawing() {
    _heldStations = [];
    _truncated = false;
    _districtsCapped = false;
    _loadedKey = null;
    if (_fills) {
      drawDistricts([]);
      drawStations(Number.POSITIVE_INFINITY);
    }
    if (_selected) publishSelectedCard();
  }

  function abort() {
    _request?.abort();
    _request = null;
  }

  function stopCamera() {
    clearTimeout(_timer);
    _timer = null;
    _removeMoveEnd?.();
    _removeMoveEnd = null;
  }

  /**
   * The box to fetch, [west, south, east, north] rounded outward to four
   * decimals, or null for a view across the antimeridian or off the globe.
   */
  function viewBox(camera, pose) {
    const canvas = canvasOf(_viewer);
    const target =
      canvas &&
      findQuery(_viewer)?.pickEllipsoid?.(
        canvas.clientWidth / 2,
        canvas.clientHeight / 2,
      );
    let centre = null;
    if (target) centre = toLonLatH(target);
    else if (Number.isFinite(pose.lon) && Number.isFinite(pose.lat))
      centre = { lon: pose.lon, lat: pose.lat };
    if (!centre) return null;
    const { lon, lat } = centre;
    const halfLat = Math.min(
      VIEW_MAX_HALF_DEG,
      Math.max(
        VIEW_MIN_HALF_DEG,
        (pose.height * VIEW_HALF_PER_METRE) / METRES_PER_DEGREE,
      ),
    );
    const halfLon = Math.min(
      VIEW_MAX_HALF_DEG,
      halfLat / Math.max(0.2, Math.cos((lat * Math.PI) / 180)),
    );
    let box = [lon - halfLon, lat - halfLat, lon + halfLon, lat + halfLat];
    const visible = camera.viewRectangle?.();
    if (visible && visible.west < visible.east)
      box = [
        Math.max(box[0], visible.west),
        Math.max(box[1], visible.south),
        Math.min(box[2], visible.east),
        Math.min(box[3], visible.north),
      ];
    box = [
      outward(box[0], Math.floor),
      outward(box[1], Math.floor),
      outward(box[2], Math.ceil),
      outward(box[3], Math.ceil),
    ];
    return box[0] < box[2] &&
      box[1] < box[3] &&
      box[0] >= -180 &&
      box[2] <= 180 &&
      box[1] >= -90 &&
      box[3] <= 90
      ? box
      : null;
  }

  /**
   * Bring the drawing to the camera: above 60 km clear it and ask to zoom
   * in; below, fetch the view's box unless it is the one drawn. A newer
   * refresh aborts this one's request, and a late answer is ignored. False
   * only when this refresh's own fetch failed.
   */
  async function refresh() {
    clearTimeout(_timer);
    _timer = null;
    if (!_enabled || !_viewer) return false;
    const camera = findCamera(_viewer);
    const pose = camera?.pose();
    const height = pose?.height;
    if (!(Number.isFinite(height) && height <= FILL_MAX_ALTITUDE_M)) {
      abort();
      clearDrawing();
      _phase = 'zoom-in';
      notifyRow();
      return true;
    }
    const box = viewBox(camera, pose);
    if (!box) {
      if (_phase === 'zoom-in') _phase = 'idle';
      notifyRow();
      return true;
    }
    const key = box.join(',');
    if (key === _loadedKey) {
      // Back on the view drawn: a request for a view in between is obsolete.
      abort();
      _phase = 'ok';
      drawStations(height);
      notifyRow();
      return true;
    }
    abort();
    const request = new AbortController();
    _request = request;
    notifyRow();
    try {
      const payload = await source.getView({
        bbox: box,
        signal: request.signal,
      });
      if (request.signal.aborted || _request !== request || !_enabled)
        return _enabled;
      const view = normaliseVotingDistricts(payload);
      if (!view) throw new Error(msg('Malformed SA voting districts'));
      _phase = view.state;
      _truncated = view.truncated;
      _districtsCapped = view.districtsCapped;
      _failureReason = view.state === 'no-data' ? 'not-prepared' : null;
      _generatedAt = view.generatedAt;
      _heldStations = view.stations;
      drawDistricts(view.districts);
      drawStations(height);
      _loadedKey = view.state === 'ok' ? key : null;
      _loaded = true;
      _lastUpdate = Date.now();
      _lastError = null;
      if (_selected) publishSelectedCard();
      console.log(
        `[Data:SaVotingDistricts] Updated: ${view.districts.length} districts, ${_stationByKey.size} stations`,
      );
      return true;
    } catch (e) {
      if (request.signal.aborted || _request !== request || !_enabled)
        return _enabled;
      console.warn('[Data:SaVotingDistricts] Fetch error:', e?.name || 'Error');
      _phase = 'failed';
      _loadedKey = null;
      _lastError = e?.message || msg('SA voting districts unavailable');
      if (!_loaded) _failureReason = 'unavailable';
      return false;
    } finally {
      if (_request === request) _request = null;
      notifyRow();
    }
  }

  function schedule() {
    clearTimeout(_timer);
    _timer = setTimeout(() => {
      _timer = null;
      void refresh();
    }, debounceMs);
  }

  /** Forget the view (drawing, request, phase); the failure reason stays. */
  function resetView() {
    abort();
    _phase = 'idle';
    _loaded = false;
    _lastError = null;
    clearDrawing();
  }

  const layer = {
    id: LAYER_ID,
    name: 'SA voting districts 2026',
    icon: '🗳',
    source: 'IEC · SA-Maps',
    // Camera-driven: each rested move fetches its own view.
    updateInterval: 0,

    /** Connect the layer row's repaint listener. */
    setRowControlsListener(listener) {
      _rowListener = typeof listener === 'function' ? listener : null;
    },

    init(viewer) {
      if (_viewer)
        throw new Error('SA voting districts layer is already initialized');
      const draw = drawOf(viewer);
      const prefix = `${LAYER_ID}:${++instances}`;
      _fills = draw.shapes({
        id: `${prefix}:fills`,
        clampTo: 'both',
        // Over the ward, council and district sets (ground order 0 and 1),
        // whichever layer drew first, so a click opens a voting district.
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
        // sampling keeps thousands of clamped stations off the frame budget.
        recede: {},
        show: false,
      });
      _setIds = new Set([_fills.id, _lines.id, _stations.id]);
      _viewer = viewer;
      _enabled = false;
      console.log('[Data:SaVotingDistricts] Initialized');
    },

    enable() {
      _enabled = true;
      // What the last enablement learned is not this start's reason.
      _failureReason = null;
      resetView();
      if (_fills) _fills.show = _lines.show = _stations.show = true;
      stopCamera();
      if (_viewer)
        _removeMoveEnd = findCamera(_viewer)?.on('moveEnd', schedule) ?? null;
      overlayHost?.setVisible?.(LAYER_ID, true);
      installClickHandler();
      // The view is fetched even when no update() follows (the lifecycle
      // re-enables a layer whose disable was cancelled without one); an
      // update() straight after clears this and fetches at once.
      if (_fills && _viewer) schedule();
    },

    disable() {
      _enabled = false;
      stopCamera();
      resetView();
      if (_fills) _fills.show = _lines.show = _stations.show = false;
      removeClickHandler();
      clearSelection();
    },

    /** Fetch the current view at once (the lifecycle's start). */
    async update() {
      if (!_enabled || !_fills) return false;
      return refresh();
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
      _districtByVd.clear();
      _stationByKey.clear();
      _anchors.clear();
      _heldStations = [];
      _districtSignature = '';
      _stationSignature = '';
      _tally = EMPTY_TALLY;
      _phase = 'idle';
      _loadedKey = null;
      _loaded = false;
      _failureReason = null;
      _lastUpdate = null;
      _lastError = null;
    },

    /** The districts in view, at their centres. */
    getAnalystRecords(maxCount = 2000) {
      if (!_enabled || !_fills) return [];
      const limit = Number.isFinite(maxCount)
        ? Math.max(1, Math.floor(maxCount))
        : 2000;
      const records = [];
      for (const district of _districtByVd.values()) {
        if (records.length >= limit) break;
        const { lon, lat } = anchorOf(district);
        const { kind, party } = districtColor(district);
        records.push({
          id: district.vd,
          name: t('Voting district {vd}', { vd: district.vd }),
          ward: district.wardId || null,
          municipality: district.muniName || null,
          winner: party,
          tie: kind === 'tie',
          turnout: district.result?.turnout ?? null,
          registered: district.result?.registered ?? null,
          lat,
          lon,
        });
      }
      return records;
    },

    getRowControls() {
      const { parties, tie, none } = _tally;
      const legend = parties.slice(0, LEGEND_PARTIES).map((party) => ({
        label: party.label,
        color: party.color,
        count: party.count,
      }));
      const others = parties
        .slice(LEGEND_PARTIES)
        .reduce((sum, party) => sum + party.count, 0);
      if (others)
        legend.push({ label: t('Other'), color: OTHER_COLOR, count: others });
      if (tie) legend.push({ label: t('Tie'), color: NEUTRAL, count: tie });
      if (none)
        legend.push({ label: t('No result'), color: NEUTRAL, count: none });
      if (legend.length) legend[0].blurb = t(BLURB);
      let info = null;
      if (_phase === 'zoom-in') info = t('Zoom in to see voting districts');
      else if (_phase === 'no-data')
        info = t(
          'Voting district data not prepared: run node scripts/sa-voting-districts-prepare.mjs',
        );
      else if (_phase === 'too-large' || (_phase === 'ok' && _districtsCapped))
        info = t('Too many voting districts here; zoom in further');
      else if (_phase === 'failed') info = t('SA voting districts unavailable');
      return {
        chips: [],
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
     * fails, the missing cache is the reason to give. Otherwise only a first
     * load that never arrived is "unavailable"; null when the data loaded
     * (or nothing was asked yet).
     * @returns {?string}
     */
    enableFailureMessage() {
      if (_failureReason === 'not-prepared')
        return t(
          'Voting district data not prepared: run node scripts/sa-voting-districts-prepare.mjs',
        );
      if (_failureReason === 'unavailable')
        return t('SA voting districts unavailable');
      return null;
    },

    getStats() {
      return {
        count: _districtByVd.size,
        lastUpdate: _lastUpdate,
        error: _lastError,
        loading: Boolean(_request),
        partial: _phase === 'ok' && _truncated,
        ...(_phase === 'zoom-in' ? { status: 'zoom-in' } : {}),
      };
    },
  };
  return layer;
}
