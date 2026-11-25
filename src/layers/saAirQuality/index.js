import { fromDegrees } from '../../geo/ellipsoid.js';
import { drawOf } from '../../render/rendererOf.js';
import { inputFor as defaultInputFor } from '../../input/dispatcher.js';
import { msg, t } from '../../i18n/index.js';
import { buildSaAirQualityCard } from './cards.js';
import {
  AIR_QUALITY_CLASSES,
  classifyStation,
  normaliseAirQuality,
} from './records.js';
export { createSaAirQualitySource } from './source.js';
export * from './cards.js';
export * from './records.js';

const LAYER_ID = 'sa-air-quality';
const SPRITE_SIZE = 10;
const MONITOR_RING = 2;
const CARD_HOST_OPTIONS = Object.freeze({
  cohortLimit: 1,
  collisionCapacity: 1,
  moving: false,
});

const BLURB = msg(
  'Latest PM2.5 from OpenAQ stations, coloured by the US EPA categories (not a South African index). A white ring marks a reference monitor.',
);

/**
 * A circle sprite for a colour: SPRITE_SIZE CSS pixels, drawn at twice that
 * for sharpness, with a white ring `ring` pixels wide when it is above 0.
 * Built once per colour and reused.
 */
const sprites = new Map();
function circleSprite(color, ring) {
  const key = `${color}|${ring}`;
  let sprite = sprites.get(key);
  if (!sprite) {
    const px = SPRITE_SIZE * 2;
    const half = px / 2;
    const inner = half - ring * 2;
    const white = ring
      ? `<circle cx="${half}" cy="${half}" r="${half}" fill="#fff"/>`
      : '';
    sprite = {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${px} ${px}">${white}<circle cx="${half}" cy="${half}" r="${inner}" fill="${color}"/></svg>`,
    };
    sprites.set(key, sprite);
  }
  return sprite;
}

let instances = 0;

/**
 * Own the SA air quality display: one ground-clamped dot per OpenAQ station
 * in a renderer draw set (`drawOf(viewer)`), coloured by its latest PM2.5,
 * its refresh lifecycle, status lines and click selection.
 */
export function createSaAirQualityLayer({
  source,
  overlayHost = null,
  inputFor = defaultInputFor,
  picking = null,
  openExternal = null,
  now = () => Date.now(),
} = {}) {
  if (typeof source?.getSnapshot !== 'function')
    throw new TypeError('SA air quality requires a snapshot source');

  let _viewer = null;
  let _request = null;
  let _dots = null;
  let _setIds = new Set();
  let _count = 0;
  let _counts = new Map();
  let _state = 'ok';
  let _stale = false;
  let _loaded = false;
  let _unavailable = false;
  let _lastUpdate = null;
  let _lastError = null;
  let _enabled = false;
  let _clickSubscription = null;
  let _selectedId = null;
  let _selectedCardId = null;
  let _selectedLink = null;
  /** @type {Map<string, object>} item id -> station */
  const _stationById = new Map();

  const canSelect = () => overlayHost && inputFor && picking;

  function publishSelectedCard() {
    if (!canSelect()) return;
    const station = _selectedId ? _stationById.get(_selectedId) : null;
    if (!station) {
      _selectedId = null;
      _selectedCardId = null;
      _selectedLink = null;
      overlayHost.clearSource(LAYER_ID);
      return;
    }
    const { link, ...card } = buildSaAirQualityCard(station, now());
    card.position = fromDegrees(station.lon, station.lat);
    _selectedCardId = card.id;
    _selectedLink = openExternal ? link : null;
    if (_selectedLink) {
      card.interactive = true;
      card.accessibilityLabel = t('Open the licence: {title}', {
        title: card.title,
      });
      // Keyboard/assistive activation mirrors the pointer click-through.
      card.activate = () => {
        openExternal(link);
        return true;
      };
    }
    overlayHost.setEntries(LAYER_ID, [card], CARD_HOST_OPTIONS);
  }

  /** The item a click's draw hit belongs to: a dot of this layer's own set; else null. */
  function pickedItemId(hit) {
    if (!hit || hit.surface || !_setIds.has(hit.set)) return null;
    return typeof hit.id === 'string' && _stationById.has(hit.id)
      ? hit.id
      : null;
  }

  function installClickHandler() {
    if (!canSelect() || _clickSubscription || !_viewer) return;
    // Deliberately NOT registered in the pick-ownership registry: unowned,
    // our picks read as "empty space" to sibling layers.
    _clickSubscription = inputFor(_viewer).onClick((event) => {
      // Any card or label painted on top takes the click and leaves the
      // selection alone; this layer's own card opens a licence link only
      // when it has one.
      const cardHit = picking.clickCard?.(event) ?? null;
      if (cardHit) {
        if (
          _selectedLink &&
          cardHit.sourceId === LAYER_ID &&
          cardHit.entryId === _selectedCardId
        )
          openExternal(_selectedLink);
        return;
      }
      const picked = event.topHit;
      const itemId = picked ? pickedItemId(event.drawHit) : null;
      if (itemId) {
        _selectedId = itemId;
        publishSelectedCard();
        return;
      }
      if (picked) {
        const pickId = picking.resolvePickId(picked);
        if (pickId && picking.isOwnedByOtherLayer(layer.id, pickId)) return;
      }
      if (_selectedId) {
        _selectedId = null;
        publishSelectedCard();
      }
    });
  }

  function removeClickHandler() {
    _clickSubscription?.();
    _clickSubscription = null;
  }

  function clearSelection() {
    _selectedId = null;
    _selectedCardId = null;
    _selectedLink = null;
    if (overlayHost) {
      overlayHost.clearSource(LAYER_ID);
      overlayHost.setVisible?.(LAYER_ID, false);
    }
  }

  function resetData() {
    _stationById.clear();
    _count = 0;
    _counts = new Map();
    _state = 'ok';
    _stale = false;
    _loaded = false;
    _unavailable = false;
    _lastUpdate = null;
    _lastError = null;
  }

  const layer = {
    id: LAYER_ID,
    name: 'SA air quality (OpenAQ)',
    icon: '🌫',
    source: 'OpenAQ',
    // The key registry id: the panel names OPENAQ_API_KEY while getStats()
    // reports keyRequired.
    requiresKeyId: 'openaq',
    // The server sweeps hourly, but answers `loading` while its first sweep
    // runs; two minutes picks that up promptly and re-ages the colours (a
    // PM2.5 reading stops colouring its dot after 3 h).
    updateInterval: 120000,

    init(viewer) {
      if (_viewer)
        throw new Error('SA air quality layer is already initialized');
      const draw = drawOf(viewer);
      _dots = draw.icons({
        id: `${LAYER_ID}:${++instances}:dots`,
        clampTo: 'both',
        horizonCull: true,
        // recede puts the set on the GPU icon path; its budgeted ground
        // sampling keeps hundreds of clamped dots off the per-frame budget.
        recede: {},
        show: false,
      });
      _setIds = new Set([_dots.id]);
      _viewer = viewer;
      resetData();
      _enabled = false;
      console.log('[Data:SaAirQuality] Initialized');
    },

    enable() {
      _enabled = true;
      // What the last enablement learned (a missing key, a first load) is not
      // this start's reason: a key added while the layer was off, then a
      // failed first update, must read as unavailable, not "key required".
      _state = 'ok';
      _loaded = false;
      _unavailable = false;
      _lastError = null;
      if (_dots) _dots.show = true;
      overlayHost?.setVisible?.(LAYER_ID, true);
      installClickHandler();
    },

    disable() {
      _request?.abort();
      _request = null;
      _enabled = false;
      if (_dots) _dots.show = false;
      removeClickHandler();
      clearSelection();
    },

    async update() {
      if (!_enabled || !_dots) return false;
      _request?.abort();
      const request = new AbortController();
      _request = request;
      try {
        const payload = await source.getSnapshot({ signal: request.signal });
        if (request.signal.aborted || _request !== request || !_enabled)
          return false;
        const nowMs = now();
        const normalised = normaliseAirQuality(payload, nowMs);
        if (!normalised) throw new Error(msg('Malformed SA air quality'));

        _stationById.clear();
        _counts = new Map(AIR_QUALITY_CLASSES.map((c) => [c.key, 0]));
        const sprite = new Map();
        const items = normalised.stations.map((station) => {
          const id = `${LAYER_ID}:${station.id}`;
          _stationById.set(id, station);
          const cls = classifyStation(station, nowMs);
          _counts.set(cls.key, _counts.get(cls.key) + 1);
          const ring = station.isMonitor ? MONITOR_RING : 0;
          const spriteKey = `${cls.color}|${ring}`;
          if (!sprite.has(spriteKey))
            sprite.set(spriteKey, circleSprite(cls.color, ring));
          return {
            id,
            pos: fromDegrees(station.lon, station.lat),
            height: 'clampGround',
            disableDepthTest: Number.POSITIVE_INFINITY,
            image: sprite.get(spriteKey),
            size: [SPRITE_SIZE, SPRITE_SIZE],
          };
        });
        _dots.set(items);
        _count = items.length;
        _state = normalised.state;
        _stale = normalised.stale;
        _loaded = true;
        _unavailable = false;
        _lastUpdate = Date.now();
        _lastError = null;
        // The selected station has left the data: only its card goes.
        if (_selectedId) publishSelectedCard();
        console.log(`[Data:SaAirQuality] Updated: ${_count} stations`);
        return true;
      } catch (e) {
        if (request.signal.aborted || _request !== request || !_enabled)
          return false;
        console.warn('[Data:SaAirQuality] Fetch error:', e?.name || 'Error');
        _lastError = e?.message || msg('SA air quality unavailable');
        if (!_loaded) _unavailable = true;
        return false;
      } finally {
        if (_request === request) _request = null;
      }
    },

    destroy() {
      _request?.abort();
      _request = null;
      removeClickHandler();
      clearSelection();
      _viewer = null;
      _enabled = false;
      _dots?.dispose();
      _dots = null;
      _setIds = new Set();
      resetData();
    },

    getAnalystRecords(maxCount = 2000) {
      if (!_dots || !_dots.show) return [];
      const limit = Number.isFinite(maxCount)
        ? Math.max(1, Math.floor(maxCount))
        : 2000;
      const result = [];
      for (const s of _stationById.values()) {
        if (result.length >= limit) break;
        result.push({
          id: s.id,
          name: s.name || null,
          kind: s.isMonitor ? 'monitor' : 'sensor',
          lat: s.lat,
          lon: s.lon,
        });
      }
      return result;
    },

    getRowControls() {
      const counts = _counts;
      const legend = AIR_QUALITY_CLASSES.map((cls, index) => ({
        label: cls.label(),
        color: cls.color,
        count: counts.get(cls.key) ?? 0,
        ...(index === 0 ? { blurb: t(BLURB) } : {}),
      }));
      const lines = [];
      const held = _count > 0;
      const staleLine = t(
        'Showing the last readings; the latest refresh failed',
      );
      if (_unavailable) lines.push(t('SA air quality unavailable'));
      else if (_state === 'key-required')
        lines.push(t('OpenAQ key required: add OPENAQ_API_KEY'));
      else if (_state === 'key-rejected') lines.push(t('OpenAQ key rejected'));
      else if (_state === 'loading')
        lines.push(t('Loading stations from OpenAQ…'));
      else if (_state === 'rate-limited') {
        lines.push(t('OpenAQ rate limit reached; trying again shortly'));
        if (_stale && held) lines.push(staleLine);
      } else if (_state === 'failed') {
        lines.push(held ? staleLine : t('SA air quality unavailable'));
      } else if (_stale && held) lines.push(staleLine);
      return {
        chips: [],
        legend,
        // Visible on the row, not hover-only.
        ...(lines.length ? { info: lines.join(' · ') } : {}),
      };
    },

    /**
     * Why a start failed, for the person. The route answers 200 when the key
     * is missing or refused, so the first update succeeds and draws nothing;
     * if the lifecycle still disables the layer, the key is the reason to
     * give. Otherwise only a first load that never arrived (or a failed sweep
     * with nothing held) is "unavailable"; null when the data loaded.
     * @returns {?string}
     */
    enableFailureMessage() {
      if (_state === 'key-required')
        return t('OpenAQ key required: add OPENAQ_API_KEY');
      if (_state === 'key-rejected') return t('OpenAQ key rejected');
      if (_unavailable || (_state === 'failed' && _count === 0))
        return t('SA air quality unavailable');
      return null;
    },

    /**
     * A missing or refused key is `keyRequired` with `error` null: the panel
     * then shows key guidance, not a degraded feed. `stale` only while
     * stations from before the failure are held.
     */
    getStats() {
      return {
        count: _count,
        lastUpdate: _lastUpdate,
        error: _lastError,
        keyRequired: _state === 'key-required' || _state === 'key-rejected',
        stale: _stale && _count > 0,
      };
    },
  };
  return layer;
}
