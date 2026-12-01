# Build prompt: NOLA Calls Mapped public website

> How to use: open Claude Code in `~/Desktop/nola-calls-mapped` and say
> "Read docs/website_build_prompt.md and follow it. Start with Milestone 0."

---

## 1. Role and goal

You are building a public, static website for the **NOLA Calls Mapped** project (Cornell ORIE 4999). It shows how New Orleans calls for service move through the reporting funnel (call → confirmed incident → filed police report) and how that lines up with 311 neighborhood conditions, on an interactive H3 hex map and a linked hour × weekday heatmap.

The site must:

1. Ship with the current datasets (2019–2025) **pre-aggregated and baked in**, so it loads instantly with no server.
2. **Pull future datasets live** from the City's open-data API (data.nola.gov, Socrata) in the browser. Example: a new "Calls for Service 2026" table.
3. Let a user **upload a file** (CSV/GeoJSON) and map it the same way.
4. Run as static files on **GitHub Pages** from the repo `ic386/ORIE-4999`, updating on every push to `main`.

**Audience: Ryan (geospatial analyst, ORIE alum) and City of New Orleans staff** (Comms department, NOPD district commanders, possibly the DA's office). Write for analysts who know the data but are busy. Use clear labels, show methods and caveats, use NOPD units (district, zone, subzone) alongside hexes, and make every view exportable and linkable.

---

## 2. Context: read these first

Read these before writing any code. Reuse them; do not rewrite logic that already exists.

| File | Why it matters |
|---|---|
| `README.md`, `docs/research_question.md`, `docs/TODO.md` | Research question, caveats, team roles |
| `config/datasets.yaml` | Socrata dataset IDs for every year (CFS + EPR 2019–2025, 311 `2jgv-pqrq`) and computed-region column names |
| `config/params.yaml` | H3 resolutions (8 public, 9 analysis), Orleans bbox, State Plane CRS `EPSG:3452`, 311 rules, time-of-day buckets |
| `config/funnel.yaml`, `config/call_type_crosswalk.csv` | Disposition → funnel stage groups and call-type categories (regex, ordered) |
| `config/events.yaml`, `src/nola/events.py` | Event and holiday calendar (Mardi Gras = Easter − 47, parade offsets, confounders) |
| `src/nola/clean.py`, `join.py`, `funnel.py`, `h3utils.py` | Cleaning rules, item-number normalization, the CFS–EPR join, stages, empirical-Bayes smoothing |
| `src/nola/models.py`, `spatial.py`, `underreport.py`, `scorecards.py` | 311-condition models, Moran's I / Gi* hotspots, the under-reporting test, district scorecards. Surface their outputs as optional layers and links. |
| `src/nola/maps.py`, `templates/map_v1.html`, `templates/map_v2.html` | Existing map prototypes. Reuse the payload ideas and filter UX. |
| `src/nola/pipeline.py` | The CLI. You will add an `export_site` step. |

### Data facts the code already handles (keep the JS consistent with them)

- **Calls for Service (CFS):** one table per year, incident-level, location masked to the block.
  - `nopd_item` is formatted like `A0000124`.
  - `location` is a Socrata point, and some are 0,0. Fall back to `mapx`/`mapy` in Louisiana South State Plane (ftUS, EPSG:3452).
  - Other fields: `typetext`, `initialtypetext`, `priority`, `disposition` (NAT, RTF, GOA, UNF, CBC, VOI, DUP, TST, REF, …), `selfinitiated` (Y/N), `timecreate`/`timedispatch`/`timearrive`/`timeclosed`, `beat`, `policedistrict`.
  - Timestamp types changed across years (calendar_date vs text in 2025).
- **EPR (Electronic Police Reports):** one table per year.
  - `item_number` is formatted like `A-00001-24`. Normalize it by uppercasing and stripping non-alphanumerics to get `A0000124` so it joins to CFS.
  - One row per charge/offender/victim; collapse to one row per item.
  - `report_type` distinguishes incident reports from supplemental reports.
  - **No coordinates.** EPR gets its location only by joining to CFS.
  - Some field names changed in 2025 (e.g. `person_type` → `persontype`).
- **311:** single table, ~1.04M rows.
  - `status` = "Duplicate Request" marks labeled duplicates (~37K).
  - `date_created` is unreliable before 2019-01-03 (migration artifact).
  - ~41K rows sit at 0,0 and must be dropped.
  - Neighborhood conditions are matched by regex on type + reason (streetlight, illegal dumping, blight) per `params.yaml`.

---

## 3. Decisions already made (don't re-ask)

- **Hosting:** GitHub Pages from `ic386/ORIE-4999`, deployed by a GitHub Actions workflow on push to `main`. The expected URL is `https://ic386.github.io/ORIE-4999/`. This is a *project* site, so all asset and data paths must be **relative**, with no leading `/`.
- **New data:** live from the Socrata API in the browser (primary), **plus** a file-upload option.
- **Datasets:** all three (Calls for Service, EPR, 311).
- **Views:** both a hex map and an hour × weekday heatmap, linked, with a **sidebar of checkboxes** to turn datasets, categories and overlays on and off.
- **Audience:** Ryan and City staff.

---

## 4. Milestone 0: verify before building (report back, then wait)

Do these checks and write findings to `docs/website_verification.md`. Then stop and show Ava before Milestone 1.

1. **Full data, not the sample.**
   - The files in `data/raw/` currently look like the 20k-row dev sample (each CFS year is ~1.5 MB; 311 is ~1.3 MB).
   - Compare each raw file's row count to the source row count in `data/raw/metadata/<id>.json` (`cachedContents.non_null` of a key column, or a `count(*)` query).
   - If they don't match, run `make fetch && make all` (add `make population` if Census access works) and re-check.
   - Never bake sample data into the site.
2. **CORS from a browser.**
   - Confirm that `https://data.nola.gov/resource/<id>.json?$limit=1` and `https://data.nola.gov/api/views/<id>.json` can be fetched from a page served on another origin. Use a local `python -m http.server` and a headless browser.
   - Record the `Access-Control-Allow-Origin` header.
   - If CORS fails, stop and propose alternatives; do not add a server or proxy without asking.
3. **API version.**
   - Check whether data.nola.gov still serves SODA 2.x `/resource/` endpoints without a token, or requires the newer SODA3 query endpoint and/or an app token for anonymous browser use.
   - Note the rate limits for anonymous vs token use.
4. **Discovery of new yearly tables.**
   - Test whether the Socrata Discovery API (`https://api.us.socrata.com/api/catalog/v1?domains=data.nola.gov&q=Calls for Service`) is CORS-enabled and returns the yearly tables.
   - If not, the fallback is "add dataset by ID".
5. **Boundaries.**
   - Look on data.nola.gov for official NOPD district / zone (and subzone, if published) boundary layers, and record their IDs.
   - If none exist, plan to draw district/zone outlines from the hex → NOPD lookup (`outputs/tables/hex_r*_to_nopd_district_zone.csv`) and label them as approximate.
6. **Repo visibility.**
   - Check whether `ic386/ORIE-4999` is public. GitHub Pages on a free plan needs a public repo.
   - **Do not change visibility or enable Pages yourself.** Tell Ava what's needed.
7. **Size estimate.**
   - Estimate the baked aggregate size under the schema in §5.2 and report it.

---

## 5. Architecture

### 5.1 Layout

```
site/                         # everything GitHub Pages serves
  index.html                  # the app
  about.html                  # methods, definitions, caveats, sources
  assets/                     # css, js (ES modules), icons
  js/
    app.js                    # bootstraps UI + state
    state.js                  # single source of UI state, synced to the URL hash
    data/registry.js          # dataset registry: baked, live, uploaded
    data/adapters/{cfs,epr,s311,generic}.js   # raw rows -> canonical events
    data/aggregate.worker.js  # parsing, H3 assignment, joins, aggregation off the main thread
    data/cache.js             # IndexedDB cache for live pulls
    views/map.js              # deck.gl + MapLibre
    views/grid.js             # hour x weekday heatmap
    views/sidebar.js, views/detail.js, views/legend.js, views/table.js
  data/                       # baked aggregates + manifest (committed)
    manifest.json
    config.json               # exported from config/*.yaml (single source of truth)
    ...
  scorecards/                 # copied from scorecards.py output, if present
.github/workflows/pages.yml
```

- **No build step required.** Use plain ES modules with **pinned exact versions** from a CDN (deck.gl 9.x, MapLibre GL 4.x, h3-js 4.x, proj4js, Papa Parse), each with a Subresource Integrity hash.
- Vendor them into `site/assets/vendor/` instead if CDN/SRI is awkward. Either way, no unpinned `^` ranges.
- **Basemap:** a free, no-key style (CARTO Positron or OpenFreeMap). Show its attribution.
- **Shared config:** the JS must not hard-code cleaning rules. `export_site` writes `site/data/config.json` from `config/*.yaml`: dataset IDs, bbox, CRS, 311 rules and condition regexes, crosswalk categories and patterns, disposition groups, time-of-day buckets, H3 resolutions, `min_pop_per_hex`, and event-calendar rules. Python and JS then read the same definitions.

### 5.2 Baked data (from the Python pipeline)

Add a `site` step to `src/nola/pipeline.py` (`make site`). It reads `data/processed/*.parquet` and writes compact files to `site/data/`.

- **Guard:** refuse to export if the raw data looks like a sample (row counts below the metadata counts). Print why.
- **Never export individual records.** Only aggregated counts.
- **Suppression:** any aggregate cell with fewer than `min_cell_count` events (config, default 3) is reported as "<3", and rates are not shown for it. Make this configurable, and list it on the About page.
- **Two cubes per dataset, sized to a budget** (total baked ≤ ~25 MB uncompressed, each file ≤ 5 MB, lazy-loaded per dataset/year):
  1. **Spatial cube:** `(h3_r9, year, category, time_of_day, self_initiated) → n_calls, n_confirmed, n_reported, n_rtf, n_goa, n_unfounded`.
     - The browser derives res 8 with `cellToParent`.
     - For 311: `(h3_r9, year, condition, time_of_day) → n_requests, n_duplicates, median_resolution_days`.
  2. **Temporal cube:** `(scope, year, category, self_initiated, dow, hour) → counts`.
     - `scope` is citywide, each police district, each zone, and each res-8 hex with ≥ N events.
     - This is what lets the hour × weekday grid respond to clicks on a district, zone or hex.
- **Measure, then choose dimensions.** If a cube busts the budget, drop or coarsen a dimension (e.g. year → 2-year bins for the per-hex temporal cube).
  - Document which cross-filters are exact and which are approximate.
  - In the UI, **disable** any filter combination the baked data can't answer exactly, with a tooltip saying why. Never show a silently wrong number.
- **Format:** compact columnar JSON (dictionary-encoded categories, integer arrays) or Parquet read with a small pure-JS reader (e.g. hyparquet). Pick the smaller and faster after measuring both on the real data. GitHub Pages gzips JSON automatically.
- **Also export:**
  - hex population (`hex_r{8,9}_population`) for per-capita measures
  - the hex → district/zone/subzone lookup
  - the event calendar
  - EB-smoothed citywide rates per category
  - if present, analysis overlays: under-reporting flags (`underreport.py`), Gi* hotspots (`spatial.py`) and model residuals (`models.py`), each with a one-line definition
- **`manifest.json`:** every dataset with its source ID, year, row count, source `rowsUpdatedAt`, export date, pipeline git commit, suppression threshold and files.

### 5.3 Live data (future datasets from the API)

- **Dataset registry:** the 15 known IDs (from config) plus:
  - "Check for new data": a Discovery API search, if CORS allows, for new yearly CFS/EPR tables not yet in the manifest
  - "Add dataset by ID": paste a Socrata 4x4 ID or URL
- **Schema detection:** fetch `/api/views/<id>.json` and match field names to an adapter. For example, `nopd_item` + `typetext` → CFS; `item_number` + `report_type` → EPR; `request_type` + `date_created` → 311. Unknown → generic adapter with column mapping (§5.4).
- **Loading:**
  - Request only the needed columns (`$select`), page with `$limit`/`$offset`/`$order=:id`, filter by date where possible (`$where`).
  - Run it in the **Web Worker** with a progress bar, row counter and **Cancel**.
  - Aggregate on the fly into the **same cube schema** as the baked data, then discard raw rows. Everything downstream must not care whether data is baked, live or uploaded.
- **Adapters mirror `clean.py` exactly:**
  - item-number normalization
  - point first, then State Plane fallback via proj4js EPSG:3452 → WGS84
  - bbox filter, beat → zone/subzone
  - 311 reliable-date and duplicate rules, condition regexes
  - crosswalk and disposition groups from `config.json`
- **Live CFS + EPR join:** in the worker, on normalized item ID, collapsing EPR to one row per item (incident report wins). EPR-only layers need the matching CFS year loaded; prompt the user to load it.
- **Cache:** cache aggregates in IndexedDB, keyed by dataset ID + query + the source `rowsUpdatedAt`. Show "cached, from <date>" and a refresh button.
- **App token:** optional. A user can paste their own Socrata app token, stored only in `localStorage`. Never commit a token to the repo.
- **Errors:** handle HTTP 429 (back off, then resume), network loss (resume from the last page), schema drift (warn, show unmapped fields) and empty results.
- **Freshness:** show a badge on every live layer, e.g. "Live · data.nola.gov · updated <date>".

### 5.4 Upload

- Accept CSV and GeoJSON. Parquet is a stretch goal. Parse in the worker (Papa Parse, streaming) so 100–200 MB files don't freeze the page.
- **Everything stays in the browser.** Say so in the upload dialog: "Your file is processed on this computer and is not uploaded anywhere."
- **Auto-detect** known schemas (same field-name matching as §5.3, including the display names Socrata uses in CSV exports, e.g. `NOPD_Item`, `TypeText`, `TimeCreate`). Otherwise open a **column-mapping dialog** asking for:
  - latitude/longitude, *or* x/y plus CRS (presets: WGS84, EPSG:3452)
  - timestamp (with format preview)
  - category (optional)
  - ID (optional)
  - an optional "stage" column for funnel data
- Show a validation summary before mapping: rows read, rows dropped (bad coordinates, outside Orleans, bad dates) and date range.
- Uploaded layers get an "Uploaded · not verified" badge and a remove button. They're excluded from shared URLs, and the share dialog says so.

---

## 6. UI specification

### 6.1 Layout (desktop first, ≥1280 px; usable on a tablet)

- **Top bar:**
  - project title
  - "Independent analysis · not an official City of New Orleans or NOPD product"
  - data-freshness summary
  - Share, Export and About buttons
- **Left sidebar (collapsible), the main control surface:**
  1. **Datasets** (each a checkbox with a count and a source badge: Baked / Live / Uploaded)
     - **Police: Calls for Service**, with sub-checkboxes for resident-initiated and self-initiated
     - **Confirmed incidents** (disposition group = confirmed)
     - **Filed police reports (EPR)**
     - **311 conditions**: streetlight outages, blight/property maintenance, illegal dumping, all other 311, labeled duplicates
     - **Uploaded** layers
     - **+ Add data**: opens Live (registry / by ID / check for new) or Upload
  2. **Call categories:** checkboxes for every crosswalk category (shots fired, shooting, violent, property, domestic, disturbance, traffic, alarm, proactive, medical/mental, admin, other), with All/None and a search box. The 311 conditions get their own group.
  3. **Measure (radio, drives the hex fill):**
     - count
     - per 1,000 residents (hexes under `min_pop_per_hex` are greyed out and explained)
     - call → confirmed rate
     - confirmed → report rate
     - call → report rate
     - difference from citywide rate (diverging)
     - Rates are EB-smoothed by default, with a toggle for raw.
  4. **Filters:**
     - year range (dual slider; includes live years once loaded)
     - day type: all / weekdays / weekends / event days only / exclude event days / exclude confounders (hurricanes, COVID stay-home, Jan 1 2025)
     - specific events (Mardi Gras parade days, Jazz Fest, Sugar Bowl, July 4, Halloween, NYE, …) from the calendar
     - hour/weekday selection, set from the grid
  5. **Geography:**
     - resolution (res 8 neighborhood / res 9 few-block)
     - jump to an NOPD district / zone / subzone
     - outline toggles for district and zone boundaries
  6. **Analysis overlays** (only those that exist in the data): under-reporting flags, Gi* hotspots, model residuals. Each has an ⓘ with a one-sentence definition and a link to the About page.
- **Main area, split vertically (draggable):**
  - **Map** (top, ~65%): deck.gl `H3HexagonLayer` fill for the chosen measure.
    - Overlays are drawn so they don't fight the fill: 311 conditions as hex-centroid dots sized by count, hotspots/flags as thick outlines, boundaries as thin lines.
    - Hover shows a tooltip with the value, n and suppression state.
    - Click selects a hex; Shift-click adds to the selection; Esc clears.
  - **Hour × weekday heatmap** (bottom, ~35%): 7 × 24 cells for the current filters and the **current scope**.
    - Scope is citywide, or the selected hexes, district or zone. The header always names the scope.
    - Toggles: counts vs share-of-week, and "compare to citywide" (diverging difference).
    - Click or drag cells to filter the map by those hours and days; a chip in the sidebar shows the active selection with an ×.
- **Detail drawer** (right, opens on selection):
  - hex/zone ID, district/zone/subzone, population
  - funnel bars (calls → confirmed → reports) with rates vs citywide
  - top call types
  - 311 condition counts
  - analysis flags
  - a link to the district scorecard (`site/scorecards/`)
  - "Copy link to this view"

### 6.2 Cross-filtering rules

- The map and grid always reflect the same sidebar state.
- Selecting on the map sets the grid's scope. Selecting cells in the grid filters the map.
- Changing the dataset or category checkboxes updates both within ~200 ms for baked data. Aggregation runs in the worker, so the main thread never blocks.
- If a combination isn't supported exactly by the baked cubes (§5.2), the control is disabled with a tooltip. Live and uploaded data are aggregated from raw rows, so they support every combination.

### 6.3 Sharing, export, accessibility

- **State in the URL hash:** datasets, categories, measure, filters, resolution, selection, map view. Share copies the link. Uploaded layers are excluded, and the share dialog says so.
- **Export:**
  - CSV of the current hex aggregates and of the current grid
  - PNG of the map + legend + grid (with title, filters and source line baked in)
  - the `manifest.json` link
- **Legend** always visible, with quantile breaks, the units, and the suppression note.
- **Table view** of the top hexes for the current measure (sortable), an accessible alternative to the map.
- **Colour:** single-hue sequential ramp for counts and rates; two-hue diverging ramp with a neutral grey midpoint for "difference from citywide". Validate both for colour-vision deficiency. Never use colour alone; values always appear in tooltips and tables.
- **Accessibility and performance targets:**
  - keyboard reachable
  - visible focus
  - WCAG AA contrast
  - `prefers-reduced-motion` respected
  - first meaningful render < 3 s on a typical laptop on baked data

### 6.4 About page

- Research question, in plain language.
- Data sources with dataset IDs and links, last-updated dates (from the manifest), and the 2019–2025 window.
- Definitions:
  - funnel stages
  - disposition groups (**marked as draft**: NAT = confirmed and REF = other are pending Ryan's confirmation)
  - call-type categories
  - EB smoothing in one paragraph
  - per-capita method (ACS block groups → hexes)
  - suppression threshold
- Caveats:
  - absence of calls is inferred, not observed
  - CFS is incident-level, so multiple 911 callers are often folded into one item; true call-level dedup needs OPCD call logs
  - locations are masked to the block
  - codes change across years
  - staffing and policy shifts
  - 311 dates before 2019 are unreliable
  - event dates from rules are approximate
- Credits (Cornell ORIE 4999 team, Ryan as partner), the disclaimer, and how to report an issue (GitHub Issues link).
- **No City or NOPD logos, seals or branding anywhere.** Don't style the site to look like an official City page.

---

## 7. Deployment

- Add `.github/workflows/pages.yml`: on push to `main` (and manual dispatch), upload `site/` with `actions/upload-pages-artifact` and deploy with `actions/deploy-pages`. Use the minimal permissions needed (`pages: write`, `id-token: write`).
- Data handling:
  - The workflow does **not** fetch or rebuild data. Baked data is regenerated locally with `make site` and committed.
  - Update `.gitignore` so `site/data/**` is committed even though `*.csv`/`*.parquet` are ignored elsewhere (add negation rules), and confirm with `git check-ignore`.
  - Keep `data/` and `outputs/` ignored.
- Add Make targets:
  - `make site`: export the baked data
  - `make serve`: `python -m http.server -d site 8000`
  - `make site-test`: run the JS + browser tests
- **Ask Ava before** pushing, making the repo public, or enabling Pages. Tell her the exact settings: Settings → Pages → Source: GitHub Actions.

---

## 8. Testing and acceptance criteria

- **Parity test (most important):** run the Python cleaning/aggregation and the JS adapters + worker aggregation on the same fixture (use `tests/conftest.py` generators, exported to `tests/fixtures/`). Assert identical cube counts for CFS, EPR (joined) and 311. Run the JS side under Node (`node --test`) with the worker logic in importable modules.
- **Unit tests (JS):**
  - item-number normalization
  - State Plane conversion lands in New Orleans
  - crosswalk ordering (e.g. "AGGRAVATED BATTERY BY SHOOTING" → shooting; "TRAFFIC STOP" → proactive)
  - 311 condition regexes
  - suppression
  - URL-state round-trip
- **Python tests:** `export_site` output matches its schema, respects suppression and the size budget, and refuses sample data.
- **Browser smoke test** (Playwright, against `make serve`):
  1. the page loads baked data
  2. toggling a dataset changes both the map and the grid
  3. clicking a hex changes the grid scope
  4. selecting grid cells filters the map
  5. uploading `tests/fixtures/sample_cfs.csv` auto-detects as CFS
  6. a mocked live Socrata response loads as a new year, with the progress bar and Cancel working
  7. Share produces a URL that restores the same view
  8. no console errors
- **Manual check:** open the deployed page and screenshot the map + grid for two different filter states. Look for label collisions, legend overflow and empty states.

---

## 9. Milestones (stop and show Ava after each)

0. **Verification report** (§4).
1. **Export + baked map:** `make site`, the manifest, the cubes, and a map with dataset/category checkboxes and the count/per-capita measures. Report file sizes.
2. **Linked heatmap:** the grid, cross-filtering, the detail drawer, NOPD-unit navigation and boundaries.
3. **Funnel measures + overlays:** rate measures (EB/raw), diverging vs citywide, analysis overlays, event filters.
4. **Live data:** registry, add-by-ID, discovery, worker loading with cache/cancel/resume, live CFS–EPR join.
5. **Upload:** detection, column mapping, validation summary.
6. **Polish + deploy:** About page, share/export, accessibility pass, the Pages workflow. Hand Ava the exact steps to publish.

---

## 10. Guardrails

- Don't add a backend, proxy, database or paid service. If something seems to require one, stop and explain the options.
- Don't commit raw or record-level data, `.env`, tokens, or the `.venv`.
- Don't change funnel definitions, crosswalk categories or suppression defaults on your own. They're Ryan's calls; propose changes in `docs/website_verification.md`.
- Keep the Python pipeline the single source of truth for rules. If you find a cleaning bug while mirroring it in JS, fix it in Python first, then mirror it, and add a test.
- Keep dependencies few and pinned. No frameworks unless Ava agrees (vanilla ES modules are the default).
- Name things clearly for a city analyst: "Calls for service", "Confirmed incidents", "Filed police reports", not internal column names.

## 11. Open questions to raise with Ava (don't block on them)

- License: MIT for code + CC0 for derived aggregates, or something else?
- Suppression threshold: is 3 right for the City, or should it be higher for the public site?
- Should self-initiated calls be off by default (the funnel question is about resident calls)?
- Does Ryan want the DA's office named as an audience on the About page?
