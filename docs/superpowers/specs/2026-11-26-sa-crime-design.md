# SA crime by police precinct (batch 6b): design

Approved by Xolisani in plan mode on 26 Nov 2026. It is the second half of batch 6, the personal-only pair: 6a was voting districts, and this is 6b, SAPS crime. He chose "build both, local-only".

## Intent

Show South African Police Service crime statistics on the globe, per police precinct. Each precinct is coloured by a chosen headline crime group:
- either as a count for the latest quarter;
- or as the change against the same quarter a year earlier.

It is for Xolisani's own use. The SAPS boundary disclaimer forbids making the boundaries "available to any other person or entity", so nothing derived from SAPS files may leave this PC. Only code goes into the fork.

## Data (checked on 26 Nov 2026, counts only)

**Files** in the gitignored `local-data/sa/saps/`:
- `2026-2027_Q2_detailed_stats.xlsx`: the "Detailed Stats" workbook for July to September 2026, downloaded from saps.gov.za.
- `station_boundaries_points.zip`: Xolisani's download through the SAPS form. It is a zip holding `station_boundaries.zip` and `station_points.zip`.

**Workbook:**
- The per-station data is in the hidden sheet `RAW Data`, about 55,800 rows, in long format: one row per station and crime category.
- The heading row is row 3 in this release. Its relevant headings:
  - `Comp level`: Station, District, Province or National;
  - `Station`, `District`, `Province`;
  - `Crime_Category` and `Code`;
  - five quarter-total columns headed `<Month> <yyyy> to <Month> <yyyy>`, for July to September of 2022 through 2026;
  - monthly and "placement" columns, which are ignored.
- About 1,239 rows have a station but no category, and some carry numbers in the Station column.
- At station level there are 1,174 stations and 44 categories:
  - 36 individual offences with numeric codes;
  - 8 SAPS aggregates: `Full 17` (17 community-reported serious crimes), `Cat 01` to `Cat 05`, `A 01` (sexual offences) and `A 02` (TRIO crime).

  The aggregates overlap, so they are never summed across.
- The hidden `Lookup lists` sheet has no station codes and no aliases. Its population figures are per province only, so the workbook cannot give rates.
- The previous quarter's file was an `.xlsm`. The reader only reads the XML parts and never runs macros.

**Boundaries:**
- `Police_bounds` holds 1,172 polygons with 1.46 million vertices.
- `Police_points` holds 1,172 points.
- Both are WGS84, with names in DBF field `COMPNT_NM`. The two name sets are identical.

**Join** on a normalised name:
- 1,168 of 1,174 workbook stations match, which is 99.5%.
- 6 stations are only in the workbook, and 4 shapes are only in the boundaries.
- None of the 10 is a near spelling of another.

**Geometry**, using 6a's `simplifyDistrict`:

| Tolerance | Vertices | JSON | Gzipped |
|---|---|---|---|
| about 56 m (0.0005°) | 162k | 3.4 MB | 1.05 MB |
| about 111 m | 115k | 2.4 MB | 0.77 MB |

## Goals

- **A prepare script**, run by hand, that turns the two local files into one cache file.
- **A same-origin route** that serves that file to the layer. The route makes no network calls.
- **A layer, "SA crime by police precinct"**, with:
  - six headline categories to choose from;
  - a Count view and a Change view;
  - a precinct card and a station card;
  - police-station icons at close zoom.

## Non-goals

- Committing any data.
- Rates per person.
- Monthly figures.
- District, province or national totals.
- The TOP30 sheets.
- Any network fetch.
- Voice.
- An alias table for unmatched stations.

## Anti-goals

- A real station name, district or count in any committed file, test, doc, brief or commit message.
- A silently empty or wrong map when SAPS changes the workbook. Format drift must fail with a named code.

## Design

### Prepare script `scripts/sa-crime-prepare.mjs`

It is CLI-only and runs the modules in `server/providers/saCrime/prepare/`. It prints codes, counts and timings only.

**Workbook reader.** A small XLSX reader with no new dependency. It reads `xl/workbook.xml`, its relationships, the shared strings, and the sheet named `RAW Data`.
- It finds the heading row by text, within the first 10 rows.
- It finds the period columns by the `<Month> <yyyy> to <Month> <yyyy>` pattern. At least two are needed.
- It keeps station-level rows that have a category.
- Error codes:
  - `NO_WORKBOOK`
  - `NO_RAW_SHEET`
  - `NO_HEADINGS`
  - `NO_PERIODS`
  - `MISSING_HEADLINE`, when one of the six headline codes is absent.

**Boundaries reader.**
- It opens the zip as downloaded, including nested zips.
- It tells the polygon file from the point file by shapefile type: 5 for polygons, 1 for points.
- Polygons are simplified at 0.0005°, provisional and fixed at the controller gate, with coordinates to 5 decimals.
- Error codes:
  - `NO_BOUNDARIES`
  - `NO_SHAPEFILE`
  - `COUNT_MISMATCH`

**Join and write.**
- Names are normalised: NFKD, combining marks removed, upper case, each run of characters other than A–Z and 0–9 turned into one space, then trimmed.
- If fewer than 95% of workbook stations match, it stops with `LOW_COVERAGE` and writes nothing.
- Otherwise it writes `.gev-cache/sa-crime/sa-crime.json` atomically: `{version: 1, generatedAt, periods, categories, precincts, stations, unmatched}`. A precinct with no statistics has `counts: null`.

### Provider `/api/sa-crime`

- It sends the whole country in one response, with no bounding box.
- It serves the cache file and reloads it when its mtime or size changes. A single file cannot be half old and half new.
- `state` is `ok` or `no-data`. `no-data` covers a missing file, an unreadable file, or an unknown version.
- Same-site gate, 120 requests a minute, `no-store`.
- No module reachable from it imports `scripts/`, which the import-graph test enforces.

### Layer `sa-crime`

- **Row:** South Africa group, local-only, voice off, icon 🚔, source line "SAPS".
- **Category chips**, one choice at a time:
  - Serious 17 (`Full 17`, the default);
  - Contact (`Cat 01`);
  - Property (`Cat 03`);
  - Murder (`1`);
  - Sexual offences (`A 01`);
  - TRIO (`A 02`).
- **Segmented "Show":** Count | Change.
- **Count view:**
  - zero is its own class;
  - five quantile classes are taken over the non-zero values across the country;
  - the palette is sequential reds.
- **Change view:** the latest period against the one before it, which is the same quarter a year earlier.
  - It has five diverging classes, at ±5% and ±20%.
  - "Too few to compare" applies when both counts are under 10.
- **Recolouring:** changing the chip or the view recolours in place, with no refetch.
- **Fills** at alpha 0.4, with thin outlines, at every height. Precincts with no statistics are outline only.
- **Station icons** at or below 80 km camera height, provisional.
- **Precinct card:**
  - the name, district and province;
  - the six headline groups, each with its count and change;
  - the five-year series for the selected category;
  - the top 8 individual offences this quarter;
  - the source line "SAPS crime statistics, {period} · counts, not rates".
- **Station card:** the station name.
- **Legend and status:**
  - class swatches with counts;
  - a blurb saying these are counts, not rates, and how many stations have no boundary;
  - a missing-cache line naming the script;
  - a failure line.

## Rulings (cost if wrong)

- **One national payload, no tiles.** Cost: a few hundred ms each time the layer is turned on.
- **Tolerance of about 56 m**, fixed at the gate. Precincts are simplified one by one, so slivers can open between them; Chrome checks for this. Cost: re-running the script.
- **Counts, not rates.** Cost: busy urban precincts dominate; the blurb says so.
- **No alias table.** Cost: 6 stations are off the map.
- **Labels.** Only our six headline labels and our own copy are committed and translated. The individual offence names come from the workbook at runtime and stay in English. Cost: mixed language on non-English cards.
- **Change thresholds:** ±5% and ±20%, with a floor of 10. Cost: tweaking a constant.
- **Police-station icons included.** No other layer has them. Cost: one draw set.
- **No new dependency.** The XLSX reader is about 150 lines, guarded by error codes. Cost: upkeep when SAPS changes the format.
- **Quarterly refresh by hand.** The next release is due 19 Feb 2027.
