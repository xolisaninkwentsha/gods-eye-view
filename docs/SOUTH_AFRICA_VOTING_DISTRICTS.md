# South African voting districts (fork-local, personal-only)

This fork adds one layer to the **South Africa** group: **SA voting districts 2026**. Upstream God’s Eye View has no such layer. Design: `docs/superpowers/specs/2026-11-25-sa-voting-districts-design.md`.

Everything is for personal display on this PC. **The data is never committed to git.** The layer cannot work until you put the source files on this PC and run the prepare script (see “Files and where they go” and “Preparing the cache”).

## Where the data lives

- `local-data/` holds the downloaded files. It is in the committed `.gitignore`.
- `.gev-cache/sa-voting-districts/` holds the prepared cache. It is gitignored too.
- Nothing from the IEC or SA-Maps is committed. Tests build synthetic bytes and rows with invented values.

## Files and where they go

Both come from https://github.com/j-norwood-young/SA-Maps. The big files are in Git LFS, so download them from their `media.githubusercontent.com` addresses (for `Voting Districts/2026.zip` and `Voting Stations/2026/…`), not from the plain repository view.

| File                                                                    | What it is                                           |
| ----------------------------------------------------------------------- | ---------------------------------------------------- |
| `local-data/sa/voting-districts/vd-2026.zip`                            | The 2026 voting-district shapefile zip (about 74 MB) |
| `local-data/sa/voting-districts/stations-2026/Voting_Stations_2026.shp` | The 2026 voting stations                             |
| `local-data/sa/voting-districts/stations-2026/Voting_Stations_2026.shx` | (same set)                                           |
| `local-data/sa/voting-districts/stations-2026/Voting_Stations_2026.dbf` | (same set)                                           |
| `local-data/sa/voting-districts/stations-2026/Voting_Stations_2026.prj` | (same set)                                           |
| `local-data/sa/voting-districts/stations-2026/Voting_Stations_2026.cpg` | (same set)                                           |

## The source caveat

SA-Maps carries no licence. It names the Electoral Commission of South Africa (IEC) as its source, so treat the files as IEC-derived and keep them to personal display on this PC. The IEC’s reuse terms for its results are unread; the layer uses the IEC results CSVs and not the IEC API. Do not share the files, the cache or screenshots of them as a dataset.

## Preparing the cache

Run, from the repository root:

```
node scripts/sa-voting-districts-prepare.mjs
```

An optional `--step geometry`, `--step results` or `--step all` (the default) runs part of the job. Run it again after you replace any of the files.

What it does:

- **Geometry:** reads the local zip, simplifies each district to about 15 m, rounds coordinates to 5 decimals and sorts the districts into 0.5° tiles.
- **Stations:** reads the local station files, drops stations at 0,0 or outside South Africa, and tiles the rest.
- **Results:** streams the nine IEC 2026 province results CSVs (about 245 MB in all), at most 2 at a time, through the elections provider’s fetch helpers with TLS on. These are the only downloads, and the only network use anywhere in this layer.
- **Tally:** each district is counted with the same rule as the ward layer: the winner is the ward-ballot winner, a tie has no winner, and turnout is the larger of the ward or PR votes cast over registered voters.

It prints counts and timings only, never names or values. It stops with a code instead of writing wrong data: for example `BAD_ZIP`, `BAD_SHAPEFILE`, `NO_GEOMETRY`, `NO_JOIN`, `LOW_COVERAGE` (a province joined under 95% of its shapes) or `TOO_MANY_DISTRICTS`.

**Run on 25 November 2026:** 23,696 districts and 23,676 stations kept. All 23,696 districts joined to results, with none only in the CSVs and none only in the shapes, in every province. It took about 39 seconds, peaked at about 1.2 GB of memory, and wrote a cache of about 64 MB. Run it by hand and not inside the always-on server for that reason.

## The cache

`.gev-cache/sa-voting-districts/` holds the tiles, the stations, `geometry.json` (a stamp the geometry step writes last), the results and `index.json` (an index of counts). The server reloads its held tiles when either stamp changes. It is rebuilt only by the script, and the shipped council and ward results are never touched. The server reads this cache only.

## The provider

`/api/sa-voting-districts?bbox=w,s,e,n` serves the layer.

- **No network:** it reads the cache only.
- **Box size:** a box wider or taller than 2° answers `too-large`.
- **Caps:** at most 3,000 districts and 3,000 stations per answer; a bigger answer says it is truncated.
- **Missing cache:** the answer is `no-data`, and the layer tells you to run the script.
- **Guards:** same-site gate, rate limit and `no-store`.

## The layer

### SA voting districts 2026 (`sa-voting-districts`)

- **When it draws:** at or below 60 km camera height. It loads the districts in view, debounced on camera move. Higher up, it says to zoom in.
- **Fill:** each district is filled with its winning party’s colour at 35%. A tie or a district with no result is an outline only.
- **Stations:** voting stations appear at or below 15 km.
- **District card:** district number, municipality, ward, urban or rural, the winner and its share, the runner-up, turnout, registered voters, and the credit.
- **Station card:** name, venue type, address and district.
- **Legend:** party counts for the districts in view.
- **Status lines:** zoom in; too many districts in view; data not prepared, run the script; unavailable.
- **Local-only:** the layer is in the South Africa group and in `VOICE_OFF_LAYERS`. Like the other South Africa layers it is not restored after a reload, cannot be shared by link and cannot be shown through MCP.

## For maintainers

Runtime server code, meaning anything reachable from a provider’s `index.js` or from `vite.config`, must never import from `scripts/`. Vite bundles the config’s imports, and the `#!` line of a script breaks it. The prepare modules under `server/providers/saVotingDistricts/prepare/` are CLI-only, so they may import from `scripts/`. `server/providers/saVotingDistricts/importGraph.test.mjs` enforces the runtime side, so code the server shares with them has to live outside `scripts/`.

## Not included, and why

- **Committing any data:** it is personal-only and stays out of git.
- **2021 or earlier districts:** only the 2026 districts are prepared.
- **PR ballots for the colour:** the colour follows the ward ballot, as in the ward layer.
- **Per-station results:** stations have no results line.
- **The IEC API:** only the results CSVs are read.
- **Showing above 60 km:** the layer asks for the view only when you are close.
- **SAPS crime:** that is batch 6b, a separate layer.
