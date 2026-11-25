# South African air quality (fork-local)

This fork adds one layer to the **South Africa** group: **SA air quality (OpenAQ)**. Upstream God’s Eye View has no such layer. The upstream Canada air-quality layer is untouched. Design: `docs/superpowers/specs/2026-11-25-sa-air-quality-design.md`.

Everything is for personal display on this PC. The readings are whatever each provider last reported to OpenAQ, shown as reported. The layer is not an official air-quality service, and it is not a South African index (see “The colours”).

## Getting a key

The layer needs a free OpenAQ API key.

1. Register at https://explore.openaq.org/register. The key is shown on your account page, https://explore.openaq.org/account.
2. Either add this line to `.env` and restart:

   ```
   OPENAQ_API_KEY=your-key-here
   ```

   or paste the key into **Provider Settings**. The registry entry `openaq` makes the panel write it to `.env` for you.

3. Run `npm run doctor`. It lists “OpenAQ air quality” as set or missing, and never prints the value.

Without a key the layer says “OpenAQ key required: add OPENAQ_API_KEY”.

## The layer

### SA air quality (OpenAQ) (`sa-air-quality`)

- **What it shows:** one dot per monitoring station in South Africa. A **ringed** dot is a reference monitor; a **plain** dot is a low-cost sensor.
- **On 25 November 2026:** 125 locations, 112 of them reporting within 24 hours. The providers were “South Africa” (97 reference monitors) and AirGradient (28 low-cost sensors). PM2.5 was reported at 96 stations, nearly all less than 2 hours old. Gases were mostly in ppm, with some in ppb or µg/m³.
- **Not drawn:** stations with nothing reported in the last 24 hours.
- **Refresh:** the browser re-reads the local server every 2 minutes. The server itself sweeps OpenAQ once an hour while the layer is in use (see “The provider”).
- **Local-only:** the layer is in the South Africa group and in `VOICE_OFF_LAYERS`. See “Local-only behaviour”.

### The colours

The colour comes from the station’s latest PM2.5 value, when that reading is no more than 3 hours old. The categories are the US EPA Air Quality Index categories, with the 24-hour PM2.5 breakpoints in µg/m³:

| Category                       | PM2.5 (µg/m³) |
| ------------------------------ | ------------- |
| Good                           | 0.0–9.0       |
| Moderate                       | 9.1–35.4      |
| Unhealthy for Sensitive Groups | 35.5–55.4     |
| Unhealthy                      | 55.5–125.4    |
| Very Unhealthy                 | 125.5–225.4   |
| Hazardous                      | 225.5 and up  |

A station whose latest PM2.5 is older than 3 hours, or that reports no PM2.5, is grey: “No recent PM2.5”. So is a PM2.5 value below −5 µg/m³, which is no usable reading; a small negative calibration offset, from −5 to 0, counts as Good.

- **Source:** US EPA, _Technical Assistance Document for the Reporting of Daily Air Quality_ (EPA-403/B-26-003, May 2026): Table 6, the PM2.5 24-hour breakpoints, and Table 2, the category colours.
- **This is not a South African index.** The WHO 2021 guideline values, the South African national ambient air quality standards (NAAQS) and any SAAQIS index could not be read from a primary source: WHO IRIS returned 403, SAAQIS is login-only, and the dffe.gov.za TLS certificate chain is broken. So the layer uses the EPA categories and says so.
- **A 24-hour scale on an hourly reading:** the EPA breakpoints are 24-hour averages, but the layer applies them to the latest hourly reading. The card says this. It is an indication, not a regulatory result.
- **Categories only:** the layer shows no AQI number and no NowCast.

### The card

The card gives the station name, the provider (“Provider: South Africa”, so a bare provider name does not read as the country), “Reference monitor” or “Low-cost sensor”, the PM2.5 value with its category, then PM10, NO₂ and O₃ when the station reports them, and the time of the reading. Each value is shown in the unit it was reported in, with no conversion. PM2.5 is shown to one decimal, truncated as the EPA does before choosing the category, so the value and the category always agree: 35.46 shows as 35.4, Moderate. PM10, NO₂ and O₃ are shown to 3 significant figures. Numbers use the interface language’s decimal separator. Times are in SAST. The card carries the provider’s licence lines (up to three, each cut to 90 characters) and “Data via OpenAQ”.

Station names and provider names are data and are not translated; every other new string is in all locales.

## The provider

`/api/sa-air-quality` serves the layer, and `/api/sa-air-quality/status` reports counts only.

- **Locations:** listed once a day from `/v3/locations?iso=ZA`. A location silent for 7 days is dropped.
- **Sweep:** once an hour, the latest values of each location are read. That is about 126 requests per sweep. When nobody has asked for the stations for 6 hours (`/status` does not count), the sweep and the daily locations refresh pause. The next request is answered at once from what is held, and the sweep resumes.
- **Request budget:** at most 40 requests a minute and 1,500 an hour. OpenAQ’s free tier allows 60 a minute and 2,000 an hour, so there is headroom. On a 429 the provider pauses until the limit resets.
- **Key:** sent only in the `X-API-Key` header, and never logged.
- **Stale data:** the data is marked stale only after a failed sweep, not merely because it is old.

## The cache

The locations and the last sweep are kept in the gitignored `.gev-cache/sa-air-quality/` folder. The last sweep includes the request times of the last hour, so the hourly budget survives a restart. A restart therefore does not trigger a new sweep. Nothing from OpenAQ is committed to git.

## Terms

OpenAQ’s terms are at https://docs.openaq.org/about/terms. This layer keeps to them:

- **Attribution:** OpenAQ and the original providers are credited on the card and in the data credits.
- **No bulk downloading** outside the API: the provider uses the API only, within the budget above.
- **No competing service:** the data is shown on this PC only.
- **One key per person:** use your own key; do not share it.

## Local-only behaviour

Like the other South Africa layers, it gets no permanent share-link token, so it is **not restored after a reload, cannot be shared by link, and cannot be shown through MCP**. It does not register in the pick-ownership registry.

## Not included, and why

- **The Canada air-quality layer:** it is upstream’s and is untouched.
- **Forecasts:** only the latest readings are shown.
- **Unit conversion:** values stay in the unit the provider reported.
- **An AQI number:** categories only.
- **NowCast:** the layer does not compute an averaged index.
- **SAAQIS directly:** the South African Air Quality Information System is login-only.
- **A South African index:** WHO 2021, the NAAQS and the SAAQIS index could not be read from a primary source.
