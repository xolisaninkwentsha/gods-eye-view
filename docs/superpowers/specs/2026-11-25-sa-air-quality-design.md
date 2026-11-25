# SA air quality from OpenAQ: design (batch 5 of the SA layers)

## Context

Approved by Xolisani in plan mode on 25 Nov 2026. Batch 4 is merged and pushed (4834b5892). Batch 5 in the agreed order is OpenAQ air quality for South Africa. The app's air-quality layer is upstream code for Canada only (ECCC AQHI, fetched by the browser), and has no OpenAQ key slot. Xolisani gets a free key; I build the rest. The fork is public: no fetched data is committed, and the key stays on the server.

### Checked on 25 Nov 2026 (about 16:10 SAST)

**OpenAQ v3** (docs.openaq.org):
- Every request needs the `X-API-Key` header; without it the API answers 401 (probed).
- A free key is issued at explore.openaq.org/register. Limits are 60 requests a minute and 2,000 an hour; going over returns 429 with `x-ratelimit-reset`.
- South Africa is country id 37 (`iso=ZA`).
- `GET /v3/locations?iso=ZA&limit=1000` lists stations with:
  - `sensors[]` (parameter name and units);
  - `coordinates`;
  - `isMonitor` (reference monitor or low-cost sensor);
  - `provider`;
  - `licenses[].attribution`;
  - `datetimeLast`.
- `GET /v3/locations/{id}/latest` gives the latest value of every sensor at a location. `/v3/parameters/{id}/latest` has no country filter.
- "Latest" is the last value ever recorded, so it can be very old.
- **Terms:** attribute OpenAQ and each provider; no bulk downloading outside the API; don't build a competing service; one key per person. Nothing restricts short-term caching.
- **Not known until the key exists:** how many SA locations there are, who provides them, which units they report, and whether the per-location latest call shapes are as documented.

**Thresholds** (primary source, read 25 Nov): the US EPA Technical Assistance Document for the AQI (EPA-403/B-26-003, May 2026).
- Table 6, PM2.5 24-hour breakpoints:

  | Category | PM2.5 (µg/m³) |
  | --- | --- |
  | Good | 0.0–9.0 |
  | Moderate | 9.1–35.4 |
  | Unhealthy for Sensitive Groups | 35.5–55.4 |
  | Unhealthy | 55.5–125.4 |
  | Very Unhealthy | 125.5–225.4 |
  | Hazardous | 225.5 and above |

- Table 2 colours: `#00e400`, `#ffff00`, `#ff7e00`, `#ff0000`, `#8f3f97`, `#7e0023`.
- WHO 2021, South Africa's NAAQS and any SA index (SAAQIS) could NOT be read from a primary source: WHO's IRIS returned 403, SAAQIS is login-only, and dffe.gov.za has a broken TLS chain. So no SA-specific scale is used.

**App patterns:**
- The key registry is `src/keySetupCore.mjs` (`KEY_SETUP_KEYS`; FIRMS is the model of a free key kept on the server), plus the doctor (`scripts/setup-doctor.mjs`) and `.env.example`.
- Batch 4 lessons:
  - draw thousands of points with `draw.icons` and `recede: {}`;
  - mark data stale only after a failed refresh;
  - add `enableFailureMessage()`;
  - give reused labels message contexts;
  - use invented fixtures only.

## Design (my calls)

1. **A new fork-local layer "SA air quality (OpenAQ)"** (`sa-air-quality`) in the South Africa group, local-only and voice-off. The upstream Canada layer is untouched, because extending it means editing upstream files, against the fork's rule.
2. **Key** `OPENAQ_API_KEY`, server-side only.
   - Registry entry `openaq` (tier free, getUrl explore.openaq.org/register, unlocks "South African air quality from OpenAQ"), plus the doctor line and a `.env.example` section.
   - Xolisani adds the key to `.env`. Pasting it in Provider Settings may also work; I'll verify that, and the `.env` line is the stated path.
3. **Provider `server/providers/saAirQuality/`, route `/api/sa-air-quality`.**
   - **Requests:** fixed host `https://api.openaq.org/v3/…`; the key in the header only; `redirect: 'error'` on every call; capped reads; 30 s timeouts; User-Agent `GodsEyeView (sa-air-quality)`.
   - **Logs:** codes only, never the key or a URL with a query.
   - **Locations:** fetched once a day by paging `/v3/locations?iso=ZA&limit=1000`. Locations whose `datetimeLast` is over 7 days old are dropped.
   - **Sweep:** once an hour, `/v3/locations/{id}/latest` for each kept location.
     - It is throttled to 40 requests a minute and capped at 1,500 an hour.
     - It honours 429 and `x-ratelimit-reset`, starts lazily and stops on server close.
   - **Cache:** locations and the last sweep in `.gev-cache/sa-air-quality/`, so in-process Vite restarts don't re-sweep.
   - **States:** `key-required` (no key), `key-rejected` (401/403), `rate-limited` (429), `failed`, and `stale` only after a failed sweep.
   - **Payload:** stations as `{id, name, lat, lon, provider, isMonitor, licences[], readings: {pm25, pm10, no2, o3: {value, units, at}}}`, plus status.
   - **Status:** `/api/sa-air-quality/status` returns counts only: locations, reporting in the last 24 h, per provider, per parameter and unit, and monitors against sensors. That is for the live gate.
4. **Layer:**
   - `draw.icons` with `recede: {}`, `clampGround`, `horizonCull` and a circle sprite.
   - Reference monitors get a white ring; low-cost sensors have none.
   - Colour comes from the latest PM2.5 when it is no more than 3 h old, using the EPA categories above. A PM2.5 reading 3–24 h old, or none at all, is grey "No recent PM2.5". A station with nothing in 24 h is not drawn.
   - **Card:**
     - name;
     - provider;
     - monitor or sensor;
     - "PM2.5 {value} µg/m³ · {category}", with the reading time in SAST;
     - PM10, NO₂ and O₃ with the units as reported (no conversion);
     - the licence attribution lines;
     - "Latest hourly reading; the categories are US EPA 24-hour breakpoints";
     - "Data via OpenAQ".
   - **Legend:** 6 categories plus "No recent PM2.5" with counts, a blurb naming the EPA source and saying it is not a South African index, and visible status lines (key required, key rejected, rate limited, unavailable, stale).
   - `enableFailureMessage()` gives the reason, such as "add an OpenAQ key".
   - Credit `za-air`: "Air quality data from OpenAQ and its providers".
5. **Wiring, translations (13 locales) and docs** (`docs/SOUTH_AFRICA_AIR_QUALITY.md`, `DATA_SOURCES.md`), as in batches 3 and 4. Layer counts go from 50 to 51.

**Provisional until the live gate:** the 7-day location cut-off, the 3 h and 24 h reading ages, 40 a minute, 1,500 an hour, and per-location latest calls rather than per-parameter.

**Non-goals:**
- the upstream Canada layer;
- forecasts;
- converting gas units;
- an AQI number (categories only);
- the NowCast formula;
- SAAQIS directly (login-only).

## Tasks (subagent-driven, one implementer at a time; branch `sa-air-quality` from main 4834b5892)

0. Commit the spec and plan.
1. **Key registration:** the registry entry, doctor line and `.env.example` section, with tests. The new `unlocks` string is added to the catalogs in Task 5.
2. **Provider:** OpenAQ client, throttle and cap, cache, states, route and status route, mount, and previewServing.
   - Tests use stubbed fetch and fake timers, with invented fixtures.
   - They cover: the key only in the header; a redirect refused; 401, 403 and 429 states; the hourly cap; a restart served from cache; stale only after a failure; old `datetimeLast` dropped.
3. **LIVE GATE (me, after Xolisani adds the key):**
   - Restart and read `/status` counts. Nothing from a real payload goes into code or docs.
   - Fix the provisional numbers as a ruling.
   - If fewer than 10 SA locations report PM2.5 in 24 h, I stop and ask before building the layer.
4. **Layer and wiring:** classes, sprites, cards, legend, `enableFailureMessage`, wiring and credit; counts 50 → 51. Then my Chrome gate: draw, card, far side and long tasks.
5. **Translations.**
6. **Docs and full checks:** format, boundaries, library, `npm test` and the scratch-worktree build.

## Rulings (cost if wrong)

- **Fork-local layer, not the upstream Canada one.** Cost: two air-quality rows in the panel.
- **EPA categories on hourly PM2.5, stated on the card.** No SA index could be read from a primary source. Cost: a scale South Africans may not use day to day.
- **Key from `.env` first, Provider Settings second.** Cost: one `.env` line for Xolisani.
- **Units shown as reported, not converted.** Cost: ppm and µg/m³ side by side.
- **PM2.5 only for colour.** Cost: a station with only NO₂ or O₃ shows grey.

## Verification

- Tests come first in every task, with a review after each and a final whole-branch review.
- **Live gate as in Task 3.** After the layer:
  - Chrome: draw, cards, legend status lines, far side, no long task over 500 ms;
  - `/api/sa-air-quality` with the key missing gives `key-required`, not an error.
- **Full checks**, quoting the last line of each.
- **Finish:** report, rulings list, then the merge/push choice.
