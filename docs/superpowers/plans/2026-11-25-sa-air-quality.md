# SA Air Quality (OpenAQ) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a fork-local layer "SA air quality (OpenAQ)" (`sa-air-quality`). It shows South African stations from OpenAQ v3, each coloured by its latest PM2.5 using the US EPA AQI categories, and reads them through a keyed, same-origin server provider.

**Architecture:**
- **Key:** `OPENAQ_API_KEY`, registered like FIRMS (`src/keySetupCore.mjs`, `scripts/setup-doctor.mjs`, `.env.example`). It is held only on the server.
- **Provider:** `server/providers/saAirQuality/`.
  - It pages SA locations once a day and sweeps each location's latest values once an hour, throttled and capped under OpenAQ's limits.
  - It caches both in `.gev-cache/sa-air-quality/` and serves `/api/sa-air-quality` and `/api/sa-air-quality/status`, which returns counts only.
- **Client layer:** `src/layers/saAirQuality/` draws GPU icons, as batch 4's facility layers do.

**Tech Stack:** plain ES modules, `node:test`, the app's draw port. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-25-sa-air-quality-design.md`. Read it first: it holds the OpenAQ facts, the EPA breakpoints and colours, and the rulings.

## Global Constraints

- **Secrets:**
  - Never read, print or write `.env`. Never touch `compose.override.yaml`.
  - `OPENAQ_API_KEY` is read from `process.env` on the server only. It is sent only as the `X-API-Key` request header, never in a URL, a log, an error, a response or a test snapshot.
  - Tests use an invented key string.
- **Fixed host only:** `https://api.openaq.org/v3/…`. Every request uses `redirect: 'error'` (a followed redirect would forward the key), a capped read (`readResponseTextCapped` in `src/sources/httpBody.js`), a 30 s timeout, and the User-Agent `GodsEyeView (sa-air-quality)`. TLS stays on.
- **Logs:** a code or name only, e.g. `[sa-air-quality] sweep HTTP_429`. Never a URL, body, key or error message.
- **What is kept, and where:** memory plus the gitignored `.gev-cache/sa-air-quality/`. Nothing fetched is committed. Fixtures are invented: no station name, id, coordinate or value copied from a live payload.
- **Upstream code:** do not edit `src/layers/airQuality/` or any upstream provider.
- **Layer:** id `sa-air-quality`, name "SA air quality (OpenAQ)", icon `🌫`, credit key `za-air`.
  - Local-only (`LOCAL_ONLY_LAYER_METADATA`) and in `VOICE_OFF_LAYERS`.
  - Panel group "South Africa", after `sa-population`.
- **Draw:** `draw.icons` with set-level `recede: {}` (the GPU icon path; keep a why-comment), `horizonCull: true` and `clampTo: 'both'`. Items use `pos`, `height: 'clampGround'`, `disableDepthTest: Number.POSITIVE_INFINITY` and a circle sprite built once per colour. No Cesium imports in `src/layers`.
- **Cards:** every line is cut to 90 characters, ending in `…`. Times are shown in SAST (`formatSastTime` in `src/layers/saWeather/cards.js`). On selection loss, clear without hiding.
- **Stale** is true only after a failed sweep or refresh, never merely because time passed.
- **Failure messages:** the layer exposes `enableFailureMessage()` returning a translated reason (key required or rejected, unavailable), or null.
- **Message contexts:** reused English labels (e.g. "Moderate", "Unhealthy", "Good", "Unknown") use `t(text, {context: 'air quality'})`, as batch 4 did.
- **Format scope:** add every new file to `scripts/format-scope.json`.
- **Git:** commit only on branch `sa-air-quality`. Stage your own files only, never `.superpowers/`. End every message with exactly:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_014bF2NXE9haRvYkDKrwetUs
  ```
- **Tests:**
  - Run a file with `node --test <file>`. Wiring tests need `--import=./build/registerVue.js`.
  - Run the suite with `npm test`, on Node 24 via `source ~/.nvm/nvm.sh >/dev/null; nvm use 24.22.3 >/dev/null`.
  - Never run `npm run build` in the main checkout.
- **Locale tests:** new `t()`/`msg()` strings fail the 13 per-locale catalog tests until Task 5. That is expected; list them.

## Review Focus

1. **Key exposure:** the key never appears in a URL, log line, error code, response body or cache file (Task 2 tests).
2. **A redirect from OpenAQ** is refused, never followed (Task 2 test).
3. **Rate limits:** 429 and `x-ratelimit-reset` pause the sweep. The hourly cap is never exceeded across a Vite restart, because the sweep state is cached (Task 2 tests).
4. **Old "latest" values:** a location whose `datetimeLast` is over 7 days old is not swept. A reading over 24 h old is not drawn (Tasks 2 and 4).
5. **No key:** the route answers 200 with `status: {state: 'key-required'}` and no stations, never 500. The layer says so (Tasks 2 and 4).

---

### Task 1: Key registration

**Files:**
- Modify `src/keySetupCore.mjs`: add an entry after `firms`:
  ```js
  Object.freeze({
    id: 'openaq',
    title: 'OPENAQ', // i18n-ignore: provider product name
    unlocks: msg('South African air quality from OpenAQ'),
    getUrl: 'https://explore.openaq.org/register',
    envVars: Object.freeze(['OPENAQ_API_KEY']),
    tier: 'free',
  }),
  ```
- Modify `scripts/setup-doctor.mjs`: add `{ name: 'OPENAQ_API_KEY', label: 'OpenAQ air quality', keychain: [] }` after the FIRMS line.
- Modify `.env.example`: after the FIRMS block, add a block in the same style:
  ```
  # Optional: OpenAQ air quality for the fork's South African layer.
  # SERVER-SIDE ONLY (never reaches the browser; the client polls
  # /api/sa-air-quality). Free key: https://explore.openaq.org/register
  # Without a key the SA air quality layer says "OpenAQ key required".
  # OPENAQ_API_KEY=
  ```
- Tests: extend the existing key-setup and doctor tests where entries are listed or counted. Find them with `grep -rln "FIRMS_MAP_KEY" src scripts --include=*.test.mjs`, then assert the `openaq` entry and its env var.

- [ ] **Step 1:** Write the failing assertions.
- [ ] **Step 2:** Run them; they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the key-setup and doctor tests, plus any test that checks `.env.example` against the registry (look for one). `npm run doctor` must still run, and its output must show the new line without any value. The locale tests fail for the new `unlocks` string until Task 5.
- [ ] **Step 5: Commit:** `Register the OpenAQ key`.

### Task 2: Provider `/api/sa-air-quality`

**Files:**
- Create in `server/providers/saAirQuality/`: `openaq.js` (client), `sweep.js` (locations, sweep, throttle, cap, cache) and `index.js` (Vite plugin and routes), with `openaq.test.mjs`, `sweep.test.mjs` and `provider.test.mjs`.
- Modify `server/providers/local.js` (mount after `saFacilitiesProxy()`) and `src/tooling/previewServing.test.mjs`.

**Interfaces:**
- `openaqGet(path, {query, key, fetchImpl, signal})` → `{json, headers}` or throws a coded error:
  - `OPENAQ_KEY_REJECTED` for 401 or 403;
  - `OPENAQ_RATE_LIMITED` for 429, carrying `resetSeconds` from `x-ratelimit-reset`;
  - `OPENAQ_HTTP_<n>`;
  - `RESPONSE_TOO_LARGE`;
  - `TIMEOUT`.

  The request is `https://api.openaq.org/v3/<path>?<query>` with headers `X-API-Key: key`, `Accept: application/json` and the User-Agent, plus `redirect: 'error'`. Caps: 4 MiB for a locations page, 256 KiB for a latest call.
- `normaliseLocations(pages, now)` → `[{id, name, lat, lon, provider, isMonitor, licences: [{name, url}], sensors: Map<sensorId, {parameter, units}>}]`. It keeps only locations with finite coordinates inside the SA box (lon 16–33.5, lat −35.5 to −22) and with `datetimeLast.utc` within `LOCATION_MAX_AGE_MS` (7 days). Strings are capped at 120 characters.
- `normaliseLatest(location, json)` → `readings: {pm25?, pm10?, no2?, o3?: {value, units, at}}`, mapping each item's `sensorsId` through the location's sensors. Items with a non-finite value or a missing `datetime.utc` are skipped.
- `createSweeper({key, fetchImpl, now, cacheDir, perMinute = 40, perHour = 1500, sweepEveryMs = 3600000, locationsEveryMs = 86400000})`:
  - `start()` and `stop()`;
  - `snapshot()` → `{stations, status: {state, sweptAt, locations, reporting24h, stale}}`;
  - `counts()` → `{locations, reporting24h, byProvider, byParameterUnit, monitors, sensors}`, with numbers and provider names only.
  - The sweeper runs lazily on the first route request, uses unref'd timers, and stops on `httpServer` 'close' and on `closeBundle`, as `server/providers/saNews/index.js` does.
  - A token bucket enforces the per-minute and per-hour budgets across both locations paging and latest calls.
  - 429 pauses all calls until the reset.
  - `OPENAQ_KEY_REJECTED` stops the sweep and sets the state to `key-rejected` until the key changes (re-read `process.env` each cycle).
- **Cache** (copy `server/providers/saGovernance/index.js`: `readJsonFile`, atomic temp-and-rename, `removeOrphanTemps`):
  - `locations.json` holds `{fetchedAt, locations}`;
  - `sweep.json` holds `{sweptAt, readingsById, requestLog: [timestamps of the last hour]}`, so a restart neither re-sweeps nor exceeds the hour cap;
  - a corrupt file is ignored.
- `saAirQualityProxy({fetchImpl, cacheDir, now})`, a Vite middleware plugin:
  - `GET /api/sa-air-quality` → 200 `{fetchedAt, stations: [{id, name, lat, lon, provider, isMonitor, licences, readings}], status: {state: 'ok'|'loading'|'key-required'|'key-rejected'|'rate-limited'|'failed', sweptAt, stale}}`;
  - `GET /api/sa-air-quality/status` → 200 counts;
  - same-site gate and 60 requests a minute (copy saFacilities), `Cache-Control: no-store`.
  - With no key: `state: 'key-required'`, empty stations, no OpenAQ call.
  - Only stations with a reading in the last 24 h are returned.
- `stale` is true only when the latest sweep failed after an earlier good one.

- [ ] **Step 1: Write the failing tests** with stubbed fetch, fake time and a temp `cacheDir`:
  - the key appears only in the `X-API-Key` header of the requests made, never in a URL;
  - no log line, error code, response or cache file contains the key string;
  - `redirect: 'error'` on every call, and a stubbed redirect error gives a coded failure;
  - 401 → `key-rejected`; 429 with a reset of 30 → no call until 30 s have passed;
  - the per-minute and per-hour budgets hold over a long fake-time run, and a restart with the same `cacheDir` inherits the hour's request log;
  - no key → `key-required`, zero fetches, 200;
  - a location with `datetimeLast` 8 days old is not swept;
  - a reading 25 h old is excluded from the route;
  - `stale` is false after only time passing and true after a failed sweep following a good one;
  - `/status` returns counts only (assert no `name`, `lat` or `value` keys appear);
  - unknown sensors and non-finite values are skipped; strings are capped.
- [ ] **Step 2:** Run the tests; they fail.
- [ ] **Step 3:** Implement and mount.
- [ ] **Step 4:** The tests and `previewServing` pass; run `npm run check:boundaries`.
- [ ] **Step 5: Commit:** `Add the SA air quality provider (OpenAQ)`.

### Task 3: Live gate (controller only, after Xolisani adds `OPENAQ_API_KEY`)

- [ ] Confirm the key with `npm run doctor`, which shows status without the value. Restart, request `/api/sa-air-quality`, wait for one sweep, then read `/api/sa-air-quality/status`.
- [ ] Record only counts in the ledger, as rulings: the provisional numbers (7-day cut-off, 3 h and 24 h ages, 40 a minute, 1,500 an hour, per-location calls). If fewer than 10 locations report PM2.5 in 24 h, stop and ask Xolisani.

### Task 4: Layer and wiring

**Files:**
- Create in `src/layers/saAirQuality/`: `source.js`, `records.js`, `cards.js` and `index.js`, plus tests.
- Create `src/app/layers/saAirQuality.js`.
- Wiring as in batch 4 (`git show d37b2e98a --stat`). Counts go from 50 to 51.

**Interfaces:**
- `EPA_PM25_CATEGORIES`, frozen, from the spec: Good ≤9.0 `#00e400`; Moderate ≤35.4 `#ffff00`; Unhealthy for Sensitive Groups ≤55.4 `#ff7e00`; Unhealthy ≤125.4 `#ff0000`; Very Unhealthy ≤225.4 `#8f3f97`; Hazardous above that `#7e0023`. "No recent PM2.5" is `#9e9e9e`.
- `pm25Category(value)` truncates to one decimal before comparing, as the EPA document does.
- Reading ages come from the live-gate rulings: by default, colour when PM2.5 is no more than 3 h old.
- Sprite: 10 px; reference monitors get a 2 px white ring, low-cost sensors none.
- Card lines and legend exactly as the spec's Design 4.
- `enableFailureMessage()` returns:
  - `t('OpenAQ key required: add OPENAQ_API_KEY')` for key-required;
  - `t('OpenAQ key rejected')` for key-rejected;
  - `t('SA air quality unavailable')` otherwise, after a failed first load;
  - null when the load succeeded.
- Credit `za-air`: "Air quality data from OpenAQ and its providers", linking to https://openaq.org/.

- [ ] Tests, implementation and wiring follow the batch 4 pattern (`bindFakeDraw` plus a real stub placement for icons, click card, legend counts and status lines, the failure message). Commit: `Add the SA air quality layer`.
- [ ] Then the controller runs the Chrome gate: draw, card, far side, long tasks under 500 ms.

### Task 5: Translations

- [ ] Translate every new string into the 12 hand-written locales per `docs/translations/<locale>.md`; regenerate zh-Hant. Keep OpenAQ, PM2.5, PM10, NO₂, O₃, µg/m³, US EPA and AQI unchanged. Run `npm run i18n` (complete) and `npm test` (0 failures). Commit: `Translate the SA air quality layer`.

### Task 6: Docs and verification

- [ ] Write `docs/SOUTH_AFRICA_AIR_QUALITY.md`, covering:
  - the key steps;
  - what the layer shows;
  - the EPA source (document number and table), and that it is not a South African index;
  - the reading ages and request budget;
  - the cache;
  - the terms (attribution, one key per person, no bulk download);
  - the non-goals.

  Add a `DATA_SOURCES.md` row. Add everything to format-scope.
- [ ] Run format, boundaries, `library:check -- --base-ref origin/main`, `npm test` and the scratch-worktree build (remove the symlink with plain `rm`). Quote the last line of each. Commit: `Document the SA air quality layer`.
