# South African crime by police precinct (fork-local, personal-only)

This fork adds one layer to the **South Africa** group: **SA crime by police precinct**. Upstream God’s Eye View has no such layer. Design: `docs/superpowers/specs/2026-11-26-sa-crime-design.md`.

Everything is for personal display on this PC. **The data is never committed to git.** The layer cannot work until you put the two SAPS files on this PC and run the prepare script (see “Files and where they go” and “Preparing the cache”).

## Where the data lives

- `local-data/` holds the downloaded files. It is in the committed `.gitignore`.
- `.gev-cache/sa-crime/` holds the prepared cache. It is gitignored too.
- Nothing from the SAPS is committed. Tests build synthetic bytes and rows with invented values.

## The source caveat

The SAPS boundary disclaimer says the data “shall not be made available to any other person or entity” without the express permission of the SAPS. So this is personal display only on this PC. Do not share the boundary file, the cache or screenshots of them as a dataset. The statistics workbook is kept to the same rule.

## Files and where they go

Both go in `local-data/sa/saps/`, kept exactly as downloaded.

| File                                               | What it is                                                                                   |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `local-data/sa/saps/<workbook>.xlsx` (or `.xlsm`)  | The “Detailed Stats” workbook for one quarter                                                |
| `local-data/sa/saps/station_boundaries_points.zip` | The station boundaries and points. It is a zip that holds two more zips, and is not unpacked |

How to get them:

- **Workbook:** the “Detailed Stats” link on https://www.saps.gov.za/services/crimestats.php.
- **Boundaries:** the form on https://www.saps.gov.za/services/boundary.php. It asks for a name and email and a disclaimer tick. Choose “All SAPS Station Boundaries / Points”.

### TLS note

www.saps.gov.za leaves out its intermediate certificate (Sectigo Public Server Authentication CA OV R36), so command-line tools fail verification. Do not turn verification off.

- **Browser:** download in a browser, which fetches the missing certificate itself.
- **curl:** build a bundle of the system CAs plus that intermediate, fetch the intermediate from its AIA address `http://crt.sectigo.com/SectigoPublicServerAuthenticationCAOVR36.crt`, check it with `openssl verify`, and pass the bundle with `--cacert`.

## Preparing the cache

Run, from the repository root:

```
node scripts/sa-crime-prepare.mjs
```

Optional flags: `--workbook <file>`, `--boundaries <zip>` and `--out <cache dir>` (the directory that receives `sa-crime.json`, default `.gev-cache/sa-crime`). Without flags it reads the newest `.xlsx` or `.xlsm` in `local-data/sa/saps/` and `local-data/sa/saps/station_boundaries_points.zip`, so removing the old workbook is optional. Run it again after you replace either file.

What it does:

- **No network.** It reads the two local files only.
- **Workbook:** reads the hidden `RAW Data` sheet with a small built-in XLSX reader (no new dependency, no macros run), finds the heading row and the quarter columns by text, and keeps the station-level rows.
- **Boundaries:** opens the zip as downloaded, including the nested zips, and tells the polygons from the points by shapefile type. Polygons are simplified and rounded to 5 decimals. The simplification tolerance is 0.0005° (about 56 m).
- **Join:** station names are matched after normalising case, accents and punctuation. Below 95% matched it stops and writes nothing.

It prints periods, counts and timings only, never names. It stops with a named code instead of writing wrong data: `NO_WORKBOOK`, `NO_RAW_SHEET`, `NO_HEADINGS`, `NO_PERIODS` (fewer than two period columns, not oldest to newest, not all the same length, or the last two not 12 months apart), `MISSING_HEADLINE`, `NO_COUNTS` (no station has a numeric latest-period count for a headline code), `NO_BOUNDARIES`, `NO_SHAPEFILE`, `COUNT_MISMATCH`, `LOW_COVERAGE` or `BAD_ARGUMENT` (a flag is missing its value or is not recognised).

**Run on 26 November 2026:** it took about 4 seconds, peaked at about 410 MB of memory and wrote a cache of about 4.6 MB. It matched 1,168 of 1,174 stations. 6 stations had statistics but no boundary, and 4 boundaries had no statistics.

## The cache

`.gev-cache/sa-crime/sa-crime.json` is one file, written atomically: the periods, the categories, the precincts, the police stations and the unmatched counts. A precinct with no statistics has no counts. The server reads this cache only.

## The route

`/api/sa-crime` serves the cache.

- **No network:** it reads the one file and sends the whole country in one answer.
- **Reload:** it reloads when the file changes, so a re-run of the script is picked up without a restart.
- **Missing cache:** the answer is `no-data`. That covers a missing file, an unreadable file or an unknown version, and the layer tells you to run the script.
- **Guards:** same-site gate, rate limit and `no-store`.

## The layer

### SA crime by police precinct (`sa-crime`)

- **Where:** in the South Africa group, local-only and voice-off. Like the other South Africa layers it is not restored after a reload, cannot be shared by link and cannot be shown through MCP.
- **Chips:** one at a time. Serious 17 (the default), Contact, Property, Murder, Sexual offences and TRIO.
- **Show:** a Count / Change switch. Changing the chip or the switch recolours in place.
- **Count:** zero gets its own class, plus 5 quantile classes in reds.
- **Change:** the latest quarter against the same quarter a year earlier, in five classes with breaks at ±5% and ±20%. When both counts are under 10 the precinct is “Too few to compare”. Murder is mostly grey in Change for that reason.
- **No statistics:** a precinct with no statistics is an outline only.
- **Police-station icons:** shown at or below 80 km camera height.
- **Row note:** the first legend entry names the quarter and its comparison base, for example “Jul–Sep 2026 vs Jul–Sep 2025”, so a changed workbook layout shows at a glance.
- **Station card:** the station name.
- **Precinct card:** the 6 headline groups with their change, the 5-year series for the chosen chip, the top 8 offences this quarter (offence names in English, straight from the workbook) and the source line.
- **Counts, not rates:** the workbook has no usable population, so busy urban precincts dominate. The legend says so.

## Refreshing

SAPS publishes quarterly. SAPS’s calendar gives 19 February 2027 for the next release. Download the new workbook, put it in `local-data/sa/saps/` (the newest one is used, so removing the old one is optional), and re-run `node scripts/sa-crime-prepare.mjs`. The route picks the new cache up without a restart.

## For maintainers

Runtime server code, meaning anything reachable from a provider’s `index.js` or from `vite.config`, must never import from `scripts/`. The prepare modules under `server/providers/saCrime/prepare/` are CLI-only. An import-graph test enforces the runtime side.

## Not included, and why

- **Committing any data:** it is personal-only and stays out of git.
- **Rates per person:** the workbook has no usable population.
- **Monthly figures:** only quarter totals are read.
- **District or province totals:** only station-level rows are used.
- **The TOP30 sheets:** not read.
- **Voice:** the layer is voice-off.
- **An alias table for unmatched stations:** the few unmatched stations stay off the map.
