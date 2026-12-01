# Website: verification report and build notes

Checked on Dec 1, 2026 for the public site at https://avajohnson.github.io/ORIE-4999-New-Orleans-Mapping/ (repo `avajohnson/ORIE-4999-New-Orleans-Mapping`; the team repo is not used).

## Milestone 0 checks

| Check | Result |
|---|---|
| 1. Full data, not the sample | ✅ Every raw table matches its source row count in `data/raw/metadata` (2.69M calls, 1.54M EPR rows, 1.05M 311 rows). `make site` refuses to export if any table falls below 99% of its source count (`site_export.guard_full_data`, tested). |
| 2. CORS from a browser | ✅ `data.nola.gov/resource/*.json` and `/api/views/*.json` return `Access-Control-Allow-Origin: *`. Verified from headless Chrome on another origin: the real **311 2026** pull (85,676 requests, 16 s) and the real **Calls for Service 2026** table `es9j-6y5d` (297,772 calls, 38 s) both loaded live. |
| 3. API version | ✅ SODA 2.x `/resource/` endpoints work without a token (headers `X-SODA2-*`). Anonymous requests are throttled per IP; a user can paste their own app token in **Add data**, stored only in their browser. Paging uses `$limit=50000`, with backoff on 429 and 5xx. |
| 4. Discovery of new tables | ✅ `api.us.socrata.com/api/catalog/v1` is CORS-enabled and lists every yearly CFS and EPR table. It already finds **Calls for Service 2026** (`es9j-6y5d`); no EPR 2026 table exists yet. Fallback: "Add dataset by ID". |
| 5. Boundaries | ✅ Official layers: **NOPD Zones** `q549-95xv` (126 zones) and **NOPD Reporting Districts** `4irm-jnd2` (493 subzones, named like beats, e.g. `1H01`). District outlines are the zones dissolved. No approximate outlines are needed. |
| 6. Repo visibility | ✅ `avajohnson/ORIE-4999-New-Orleans-Mapping` is public. Pages Source is already set to **GitHub Actions**. |
| 7. Size | 27.0 MB raw, **3.2 MB gzipped as served**, 32 files; largest 2.8 MB (budget is 5 MB per file). The 25 MB raw guideline is exceeded by 2 MB; the transfer size is what matters, and the limit is set in `params.yaml` → `site.max_total_mb`. |

## What's built (milestones 1–6)

- **Export** (`make site` → `site/data/`): per-year spatial cubes `(hex9, category, 6-hour block, initiator, day type)` with calls, confirmed, reports, observed-month denominators, GOA and unfounded. Hour × weekday cubes, 311 cubes, hex population and NOPD lookups, official boundaries, the event calendar, named-event lift, overlays, `config.json` (every rule, from `config/*.yaml`) and `manifest.json`. Only aggregates are exported, never records.
- **Map** with dataset, stage and initiator checkboxes, categories (All / None / Report-expected, search), measures (count, per 1,000 per year, three funnel rates, EB-smoothed or raw, difference from citywide), year range, day type, resolution 8/9, jump to district / zone / subzone, outlines, and overlays (Gi\* hot/cold spots, model residuals). It also has tooltips, a detail drawer, a sortable table view, a legend, and suppression of counts under 3.
- **Hour × weekday grid** linked both ways: clicking a hex or choosing a district or zone sets the grid's scope, and click/drag on the grid filters the map.
- **Live data:** registry, check for new data, add by ID, and a worker pull with progress, cancel and resume-on-error. Cleaning runs in the browser with the same rules as Python. The live CFS–EPR join reads the year's EPR table plus the next year's. Results are cached in IndexedDB by `rowsUpdatedAt`. Live years are added to the share link.
- **Upload:** CSV (streaming) or GeoJSON, processed only in the browser. Calls for Service and 311 exports are auto-detected, including CSV display names like `NOPD_Item`; anything else gets a column-mapping dialog and a validation summary. Uploads overlapping baked years are refused unless mapped as a generic point layer. Uploads never appear in shared links.
- **About page**, **Share** (state in the URL hash), **Export** (hex CSV, grid CSV, PNG of map + legend + grid, manifest), and the GitHub Pages workflow (`.github/workflows/pages.yml`).

## Tests

- `node --test site/tests/*.test.mjs` (15 tests):
  - **parity**: the JS pipeline reproduces every Python cube exactly on the fixture written by `tests/test_site_export.py`;
  - projection vs pyproj (< 1e-7°), item numbers, crosswalk order, 311 regexes, CSV edge cases, schema detection, calendar;
  - URL state round-trip;
  - the store reproducing the citywide funnel on the real baked data.
- **Real-data parity:** the JS pipeline run on the real raw 2024 tables reproduces the baked 2024 cube in all 82,753 cells, given the same EPR items. With only the 2024 EPR table it finds 0.9% fewer reports, because some reports sit in other years' tables. That's why live pulls add the next year's table and the exported after-window item list.
- `tests/test_site_browser.py` (headless Chrome, `make site-test`): baked load, dataset toggle changes map and grid, hex click sets grid scope, grid selection filters the map, share link restores the view, no console errors, upload auto-detects CFS, and a mocked live 2026 load with progress and cancel.

## Decisions that differ from the build prompt

- **Hosting:** Ava's repo, not `ic386/ORIE-4999`.
- **Suppression is applied when displaying and exporting, not inside the cubes.** Suppressing small cells in the cubes would make every sum the browser computes wrong. The underlying records are public on data.nola.gov.
- **Event filters:** the map filters by day type (event days, confounders, weekday/weekend) exactly. Individual named events are shown as a lift table, because a per-event map would need a date dimension the size budget can't carry.
- **Grid for a zone or hex** covers all years, categories and day types; the UI says which filters it can't apply. Grid → map filtering snaps to 6-hour blocks × weekday/weekend.
- **311 resolution time** is shown as a mean (sums aggregate exactly), not a median.
- **No proj4 or Papa Parse:** the State Plane conversion and the CSV parser are small, tested, in-house modules (fewer dependencies). deck.gl 9.0.38, MapLibre 4.7.1 and h3-js 4.1.0 are vendored at pinned versions in `site/assets/vendor/`, with licenses.
- **Under-reporting flags are not published** (`site.include_underreport_overlay: false`) until reviewed with NOPD.

## Open questions (defaults in use)

- License: not added yet. Suggested MIT for code + CC0 for derived aggregates; this needs Ava's decision.
- Suppression threshold: 3.
- Officer-initiated calls: off by default.
- DA's office: not named.
- NAT = confirmed and REF = other are marked **draft** on the About page, pending Ryan.
