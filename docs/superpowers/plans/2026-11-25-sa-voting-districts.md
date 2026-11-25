# SA Voting Districts Implementation Plan (batch 6a, personal-only)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a personal-only layer "SA voting districts 2026" (`sa-voting-districts`). It shows each voting district coloured by its ward-ballot winner, plus voting stations at close zoom.
- The data comes from local files, never committed, and a one-off prepare script.
- A same-origin provider serves only what is in view.

**Architecture:**
- **Prepare script** `scripts/sa-voting-districts-prepare.mjs`:
  - reads `local-data/sa/voting-districts/` (SA-Maps shapefile zip and station DBF);
  - streams the nine IEC province results CSVs, reusing `server/providers/saElections/iec.js` and `results.js`;
  - writes a tiled cache to the gitignored `.gev-cache/sa-voting-districts/`.
- **Provider** `server/providers/saVotingDistricts/` serves `/api/sa-voting-districts?bbox=…` from that cache only.
- **Layer** `src/layers/saVotingDistricts/` loads by view below a camera height.

**Tech Stack:** plain ES modules, `node:test`, the app's draw port; reuses the upstream shapefile, DBF and zip readers and the elections CSV reader. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-25-sa-voting-districts-design.md`. Read it first.

## Global Constraints

- **Data never committed:**
  - nothing from `local-data/`, the IEC or SA-Maps enters git;
  - the committed `.gitignore` gains `local-data/`;
  - fixtures are synthetic bytes and rows built inside tests, with invented district, ward and party values. Never copy a real district number, station name or result into code, tests, docs or commit messages.
- **Secrets:** never read, print or write `.env`. Never touch `compose.override.yaml`.
- **Network:** only the prepare script fetches, and only the nine IEC CSVs through the existing `streamProvince` / `provinceCsvUrl` helpers, with their caps, at most 2 at a time. TLS stays on. The provider makes no network calls.
- **Logs** carry codes and counts only. The script prints counts and timings only, never names or values.
- **Results rule:** identical to the ward layer, via `results.js`:
  - ward-ballot votes per normalised party;
  - winner and runner-up shares;
  - an exact tie has no winner;
  - turnout is the larger of ward or PR cast over registered voters, with registered counted once per `wardId|VotingDistrict`.
- **Layer:** id `sa-voting-districts`, name "SA voting districts 2026", icon `🗳`, credit key `za-voting-districts`.
  - Local-only and in `VOICE_OFF_LAYERS`.
  - South Africa group, after `sa-air-quality`.
  - Party colours come from `src/layers/saElections/parties.js`.
- **Draw:**
  - Fills: `draw.shapes({clampTo: 'both'})`, polygon items with `height: 'clampGround'`, fill at alpha 0.35, a thin outline drawn as draped lines.
  - Stations: GPU icons (`draw.icons` with set-level `recede: {}`, with a why-comment), `horizonCull`, `clampTo: 'both'`.
  - No Cesium imports in `src/layers`.
- **Cards:** lines cut at 90 characters, clear without hiding, card-on-top precedence (copy `src/layers/saAirQuality/index.js`).
- **Failure:** the layer exposes `enableFailureMessage()` (string or null) and shows its status lines on the visible row `info`.
- **Format scope:** new docs go into `scripts/format-scope.json`; runtime files are covered by the format-runtime roots.
- **Git:** commit only on branch `sa-voting-districts`, staging only your own files. End every message with exactly:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_014bF2NXE9haRvYkDKrwetUs
  ```
- **Tests:** run with `node --test <file>`, on Node 24 via `source ~/.nvm/nvm.sh >/dev/null; nvm use 24.22.3 >/dev/null`. Wiring tests need `--import=./build/registerVue.js`. Never run `npm run build` in the main checkout. New strings fail the 13 locale catalog tests until Task 6.

## Review Focus

1. **Data leakage:** no real record value appears in any committed file. `local-data/` is ignored by the committed `.gitignore`.
2. **Results parity:** a district's winner, tie, turnout and registered count follow exactly the ward rule (Task 2 tests with ties and multi-ballot rows).
3. **Bad input:** a zip without the shapefile, mismatched shp and dbf counts, points at 0,0 or outside SA, or an empty or partial CSV each fail with a code or are skipped, never written as wrong data (Tasks 1 and 2).
4. **View limits:** a box over 2° answers `too-large`. More than 3,000 features gives `truncated`. Above 60 km the layer asks to zoom in (Tasks 4 and 5).
5. **No cache:** the route answers `no-data` with the script name, and the layer says so, rather than an empty map (Tasks 4 and 5).

---

### Task 1: `.gitignore` and prepare-script geometry

**Files:**
- Modify `.gitignore`: add `local-data/` with a comment.
- Create `server/providers/saVotingDistricts/prepare/geometry.js` (pure) with `geometry.test.mjs`. Only `src/` and `server/` tests are discovered, so the pure module lives there.
- Create `scripts/sa-voting-districts-prepare.mjs`, the CLI. It imports the pure module, calls the geometry step now and adds results in Task 2.
- Check `npm run check:boundaries`.

**Interfaces:**
- `readDistricts(zipBuffer)` → `[{vd: string(8), wardId: string(8), muniCode, muniName, province, sType, rings}]`.
  - It uses `unzip`, `readShp`, `readDbf` and `shpPolygons` from `scripts/build-admin-packs.mjs`. If the server-side import breaks boundaries, copy the minimal readers with a header comment naming their source.
  - Errors: `NO_SHAPEFILE`, `COUNT_MISMATCH`, `BAD_VD`.
- `readStations(dbfBuffer)` → `[{vd, name, venueType, address, lat, lon}]`. It drops points at 0,0, outside lon 16–33.5 / lat −35.5 to −22, or with non-finite coordinates, and leaves out `OWNERSHIP`.
- `simplifyDistrict(rings, toleranceDeg)`: rings with 5-decimal coordinates. It uses `simplifyPolygons`, and keeps at least a triangle per outer ring.
- `tileKey(lon, lat)` gives `"<floor(lat/0.5)*0.5>_<floor(lon/0.5)*0.5>"`.
- `tilesFor(bbox)` lists every tile key a bounding box touches. A district goes into every tile its box touches, and is listed by id so readers dedupe.
- `writeGeometryCache(dir, districts, stations, {toleranceDeg})` writes:
  - `tiles/<key>.json` as `{districts: [{vd, wardId, muniCode, muniName, sType, bbox, rings}]}`;
  - `stations/<key>.json` as `{stations: [...]}`.
  - Writes are atomic: temp file, then rename.
- The CLI prints counts, timings and the cache size in bytes. It never prints names or numbers of individual districts.

- [ ] **Tests:**
  - synthetic zip, shp, shx and dbf bytes built in the test, with 3 invented districts (one spanning two tiles) and 4 invented stations (one at 0,0 and one outside SA);
  - error codes;
  - simplification keeps a valid ring;
  - tile keys at negative edges;
  - atomic write.
- [ ] Commit: `Ignore local data and add the voting-district geometry prepare step`.

### Task 2: Prepare-script results

**Files:**
- Create `server/providers/saVotingDistricts/prepare/results.js` and its test.
- Extend the CLI.

**Interfaces:**
- `tallyDistricts(records)` (an async iterable of CSV records from `csvRecords`) → a `Map<vd, {wardId, votes: Map<party, n>, registered, wardCast, prCast}>`.
  - It uses the same column names, `normalizePartyName`, the same registered and spoilt dedupe keys as `aggregateProvince`, and ward and PR ballots only.
  - It caps each province at 6,000 districts and throws `TOO_MANY_DISTRICTS`.
- `districtOutcome(tally)` → `{winner, runnerUp, tie, margin, turnout, registered}`, with exactly `wardOutcome`'s rule. Reuse `wardOutcome` by shaping the tally, or factor out a shared helper without changing ward behaviour; ward tests must still pass.
- **CLI:**
  - stream each `IEC_PROVINCES` code with the existing `streamProvince` (at most 2 at a time);
  - write `results.json` as `{version: 1, generatedAt, byVd: {vd: outcome}}`;
  - write `index.json` as `{version, generatedAt, counts, coverage: {province: {both, csvOnly, shapeOnly}}, source}`;
  - print counts and coverage only.

- [ ] **Tests** with synthetic CSV rows (invented parties and numbers):
  - Ward plus PR rows, so registered is counted once;
  - spoilt votes deduplicated;
  - an exact tie gives no winner;
  - DC 40% rows ignored;
  - turnout is the larger of ward or PR cast;
  - parity: the same rows through `aggregateProvince`/`wardOutcome` for a one-district ward give identical winner, tie and turnout;
  - the cap.
- [ ] Commit: `Tally IEC results per voting district for the prepare step`.

### Task 3: Controller gate

I run `node scripts/sa-voting-districts-prepare.mjs`, then:
- record the time, peak memory, cache size, counts and coverage per province, as counts only;
- fix the tolerance as a ruling;
- stop and ask Xolisani if coverage is below 95% in any province.

### Task 4: Provider `/api/sa-voting-districts`

**Files:**
- Create `server/providers/saVotingDistricts/index.js` and `tiles.js`, with tests.
- Mount after `saAirQualityProxy()` in `server/providers/local.js`; update `src/tooling/previewServing.test.mjs`.

**Interfaces:**
- `GET /api/sa-voting-districts?bbox=w,s,e,n` → 200 `{state: 'ok'|'no-data'|'too-large', generatedAt, districts: [{vd, wardId, muniCode, muniName, sType, rings, result}], stations: [...], truncated}`.
  - The box is validated, and a span over 2° gives `too-large` with empty lists.
  - Tiles are read lazily (`tiles.js`, LRU of 48) and features are deduplicated by id.
  - Districts whose box meets the request box are returned with their `result` joined from `results.json`, or null.
  - Caps: 3,000 districts and 3,000 stations, with `truncated: true`.
  - A missing `index.json` gives `no-data`.
  - Same-site gate, 120 requests a minute, `no-store`.
- Copy the plugin shape from `server/providers/saFacilities/index.js`.

- [ ] **Tests:**
  - a temp cache with synthetic tiles;
  - box parsing (bad, inverted, too large);
  - dedupe across tiles;
  - truncation;
  - result join;
  - no-data;
  - LRU eviction;
  - the gate.
- [ ] Commit: `Add the SA voting districts provider`.

### Task 5: Layer and wiring

**Files:**
- Create in `src/layers/saVotingDistricts/`: `source.js`, `records.js`, `cards.js` and `index.js`, with tests.
- Create `src/app/layers/saVotingDistricts.js`, then wire as batch 5 did. Counts go from 51 to 52.

**Interfaces:**
- **View-bounded:** reuse the camera-box and height logic of `src/library/layers.js` (~837-967): `viewBox` and the camera `moveEnd` subscription with a debounce.
  - At or below `FILL_MAX_ALTITUDE_M = 60000`, fetch the view box and draw fills and outlines.
  - At or below `STATION_MAX_ALTITUDE_M = 15000`, also draw station icons.
  - Above 60 km, clear and show `t('Zoom in to see voting districts')`.
- **Colours:** fill is the winner's `partyStyle(name).color` at alpha 0.35. A district without a result is outline only. Ties use the elections layer's neutral colour.
- **District card:**
  - `t('Voting district {vd}')`;
  - `{muniName} · ` + `t('Ward {ward}')`;
  - urban or rural (`t()`, with context 'voting district');
  - winner `{party} {share}`;
  - runner-up;
  - `t('Turnout {pct}')`;
  - `t('{n} registered voters')`;
  - `t('IEC 2026 results · boundaries via SA-Maps')`.

  Numbers use the locale formatter.
- **Station card:** name, venue type, address, `t('Voting district {vd}')`.
- **Status lines** (visible info):
  - zoom in;
  - `t('Too many voting districts here; zoom in further')`;
  - `t('Voting district data not prepared: run node scripts/sa-voting-districts-prepare.mjs')`.
- `enableFailureMessage()` and `getAnalystRecords()` (districts in view).
- Credit `za-voting-districts`: "Voting districts from SA-Maps (sourced from the IEC); results from the IEC. Personal use only."

- [ ] **Tests:**
  - stub camera heights (above and below each threshold);
  - debounced box fetch;
  - fill colours and the no-result outline;
  - stub-renderer placement for shapes and icons;
  - click card precedence;
  - status lines;
  - the failure message;
  - wiring counts.
- [ ] Commit: `Add the SA voting districts layer`.
- [ ] The controller runs the Chrome gate: draw, colours against wards, cards, stations, panning long tasks, far side, status lines.

### Task 6: Translations

- [ ] All new strings in 12 locales per `docs/translations/<locale>.md`, plus zh-Hant regenerated. Keep placeholders, IEC and SA-Maps. Run `npm run i18n` (complete) and `npm test` (0 failures). Commit: `Translate the SA voting districts layer`.

### Task 7: Docs and verification

- [ ] Write `docs/SOUTH_AFRICA_VOTING_DISTRICTS.md`, covering:
  - personal-only;
  - which files go where in `local-data/sa/voting-districts/`;
  - the source caveat (SA-Maps, no licence; IEC terms);
  - running the prepare script and what it downloads;
  - the cache;
  - the layer behaviour;
  - the non-goals.

  Add a `DATA_SOURCES.md` row and a format-scope entry.
- [ ] Run format, boundaries, `library:check -- --base-ref origin/main`, `npm test` and the scratch-worktree build (remove the symlink with plain `rm`). Quote the last lines. Run `git check-ignore local-data/sa/voting-districts/vd-2026.zip`. Commit: `Document the SA voting districts layer`.
