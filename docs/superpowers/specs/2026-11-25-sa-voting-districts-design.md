# SA voting districts: design (batch 6a of the SA layers, personal-only)

## Context

Approved by Xolisani in plan mode on 25 Nov 2026. Batch 5 is merged locally (595586308). Batch 6, as agreed with Xolisani, is the personal-only pair: SAPS crime by precinct and IEC voting districts. He chose "build both, local-only". The data comes from files he downloads, or that I download with his permission. It stays in a gitignored folder and is never committed or pushed; only the code goes into the fork.

Batch 6 is split:
- **6a (this plan):** voting districts. The files are already here.
- **6b:** SAPS crime. It gets its own plan once his SAPS downloads land in `local-data/sa/saps/`, because the workbook layout decides the reader.

### Checked on 25 Nov 2026 (about 20:00 SAST)

**Files** in the gitignored `local-data/sa/voting-districts/`. Xolisani approved the download from github.com/j-norwood-young/SA-Maps (no licence; its stated source is the IEC):
- `vd-2026.zip` (74 MB), whose `2026/Voting_Districts_2026.shp` is 119 MB.
  - It holds 23,696 polygons and 7.4 million vertices, in WGS84 (the `.prj` was read).
  - DBF fields: `Province`, `Municipali`, `MunicCode`, `WardId`, `VDNumber` (8 digits, unique) and `sType` (Urban 9,486 / Rural 14,210).
- `stations-2026/Voting_Stations_2026.*`: 23,696 stations.
  - DBF fields: `PROVINCE`, `DISTRICT`, `MUNIC_CODE`, `MUNICIPALI`, `WARD`, `VOTING_DIS`, `VOTING_STA`, `LATITUDE`, `LONGITUDE`, `VS_TYPE`, `VOTING_CEN`, `ADDRESS`, `NOOFSS`, `VENUE_DESC`, `OWNERSHIP`.
  - Some points sit at 0,0.
- `local-data/` is in `.git/info/exclude` on this PC only. The plan adds it to the committed `.gitignore`.

**Join with the IEC results:**
- **Wards:** all 4,485 shapefile `WardId`s match the 4,485 wards in `.gev-cache/sa-elections/results.json`.
- **Northern Cape, CSV streamed and counted only:** the 735 ward-ballot districts in the CSV equal the 735 in the shapes. All 735 are in both, and no district sits under more than one ward.
- **CSVs online:** all nine province results CSVs answer 200 to HEAD.

**Cost:**
- Parsing the shapefile takes 1.2 s and peaks at about 1 GB of memory.
- That is too heavy for the always-on dev server, so a one-off prepare script builds a small tiled cache, and the server reads only that.

**Reuse:**
- `unzip`, `readShp`, `readDbf`, `simplifyPolygons` and `unitTolerance` in `scripts/build-admin-packs.mjs`.
- `csvRecords` and the ward-winner rule (`aggregateProvince`, `wardOutcome`) in `server/providers/saElections/results.js`.
- Party colours from `normalizePartyName` and `partyStyle` in `src/layers/saElections/parties.js`.
- The view-bounded camera box and `maxAltitudeM` logic in `src/library/layers.js` (~837-967).
- Batch 4 and 5 layer patterns (`src/layers/saAirQuality/`).

## Design (my calls)

1. **Committed `.gitignore` gains `local-data/`.** A README stub in `docs/` says what goes where. No IEC or SA-Maps data is ever committed.
2. **Prepare script `scripts/sa-voting-districts-prepare.mjs`.** Xolisani or I run it by hand, after the files change. It prints counts only.
   - **Shapes:**
     - read the zip;
     - simplify each district (tolerance provisional at about 15 m, chosen so the whole cache stays under about 60 MB);
     - round coordinates to 5 decimals;
     - bucket into 0.5° tiles by bounding box;
     - write `.gev-cache/sa-voting-districts/tiles/<lat>_<lon>.json`.
   - **Stations:**
     - drop points at 0,0 or outside the SA box;
     - keep `{vd, name, venueType, address}`, without ownership;
     - write `stations/<tile>.json`.
   - **Results:**
     - stream the nine IEC province CSVs, from the same URLs as the elections provider, with at most 2 at a time, the User-Agent `GodsEyeView (sa-voting-districts)`, the 80 MiB cap and TLS on;
     - tally each `wardId|VotingDistrict` with the ward layer's rule: ward-ballot votes per normalised party, winner and runner-up shares, an exact tie having no winner, turnout as the larger of ward or PR cast over registered voters;
     - write `results.json` keyed by district number.

     It is a separate cache, so the shipped council and ward results are never touched.
   - **`index.json`:** version, the time it was made, counts, coverage per province (in both, CSV only, shape only), and the source note.
3. **Provider `server/providers/saVotingDistricts/`, route `/api/sa-voting-districts?bbox=w,s,e,n`.**
   - It reads tiles lazily, keeping an in-memory LRU of 48 tiles.
   - It returns the districts and stations whose boxes meet the view, capped at 3,000 of each with `truncated` set.
   - A box wider than 2° in either direction answers `too-large`.
   - `state` is `ok`, `no-data` or `too-large`:
     - `no-data` means the cache is missing, and the message names the prepare script;
     - `too-large` means the box is too big.
   - Same-site gate, rate limit, `no-store`.
   - Never any network: results come only from the prepared cache.
4. **Layer "SA voting districts 2026"** (`sa-voting-districts`): South Africa group, local-only, voice-off.
   - **View-bounded:** at or below 60 km camera height (provisional), it asks for the view's box on camera move-end, debounced. Above that, the row says "Zoom in to see voting districts".
   - **Fills:** each district is filled with its winner's party colour at alpha 0.35, with a thin outline. A district without a result is outline only.
   - **Stations:** GPU icons (`recede`) at or below 15 km (provisional).
   - **District card:**
     - "Voting district {vd}";
     - municipality and ward;
     - urban or rural;
     - winner and share;
     - runner-up;
     - turnout;
     - registered voters;
     - "IEC 2026 results · boundaries via SA-Maps".
   - **Station card:**
     - name;
     - venue type;
     - address (a public venue);
     - district number.
   - **Legend and status:** a blurb with the colouring rule. Status lines: zoom in, too many, cache missing (with the script name), and a visible `enableFailureMessage()`.
   - Draw order and click precedence with the existing ward layer are checked in Chrome.
5. **Wiring, translations (13 locales) and docs.** The docs are `docs/SOUTH_AFRICA_VOTING_DISTRICTS.md`: personal-only, the files and where they go, the prepare script, the source caveats and the non-goals. Plus a `DATA_SOURCES.md` row. Counts go from 51 to 52.

**Non-goals:**
- committing any data;
- 2021 or earlier districts;
- PR ballots for the colour;
- per-station results (stations get no results line);
- the IEC API;
- serving above 60 km;
- SAPS crime (6b).

## Tasks (subagent-driven; branch `sa-voting-districts` from main 595586308)

0. Commit the spec and plan.
1. **`.gitignore` and prepare-script geometry:** shapes and stations into tiles and an index. Tests use synthetic shapefile, DBF and zip bytes built in the test, with invented numbers.
2. **Prepare-script results:** the district tally that reuses the elections CSV reader and rule. Tests use synthetic CSV rows.
3. **CONTROLLER GATE:** I run the script.
   - Record the time, memory, cache size and coverage counts per province, as counts only.
   - Fix the tolerance as a ruling.
   - If coverage is below 95% in any province, stop and ask.
4. **Provider:** route, tiles, LRU, states, mount and previewServing.
5. **Layer and wiring.** Then my Chrome gate:
   - draw and fill colours against the ward layer;
   - cards;
   - stations at close zoom;
   - long tasks while panning (each under 500 ms);
   - the far side of the globe;
   - the zoom-in and missing-cache lines.
6. **Translations.**
7. **Docs and full checks** (format, boundaries, library, `npm test`, scratch-worktree build).

## Rulings (cost if wrong)

- **6a now, 6b when the SAPS files arrive.** Cost: crime comes later.
- **A prepare script and tiled cache, not runtime parsing.** Cost: a manual re-run when the files change.
- **District results in their own cache.** It means a one-time 245 MB re-read of the IEC CSVs, but the shipped results are never touched. Cost: download time.
- **Ward-ballot winner, as the ward layer uses.** Cost: none.
- **Station address shown; ownership left out.** Cost: a card line.
- **Provisional 60 km and 15 km heights and 15 m tolerance**, all fixed at the gates. Cost: constant tweaks.

## Verification

- Tests come first, with reviews after each task and a final whole-branch review.
- The controller gates at Task 3 (script) and Task 5 (Chrome).
- Full checks are quoted.
- `git check-ignore local-data/` passes, and `git log` and the tree show no IEC or SA-Maps data.
- **Finish:** report, rulings, then the merge choice. No push without Xolisani's word.
