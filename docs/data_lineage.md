# Data lineage and cleaning decisions

Every number below comes from the full pull of Dec 1, 2026 (`make fetch`). Re-running the pipeline regenerates `outputs/tables/cleaning_log.csv`, the row-by-row record of what each cleaning rule dropped.

## Flow

```
data.nola.gov (Socrata)                      data/raw/                 data/interim/          data/processed/
────────────────────────                     ─────────                 ─────────────          ───────────────
Calls for Service 2019–2025 (7 tables)  ──▶  calls_for_service_*.parquet ─ clean ─▶ cfs.parquet ─┐
Electronic Police Reports 2019–2025     ──▶  epr_*.parquet ─────────── clean ─▶ epr_rows ─▶ epr_items ─┤ join on item number
311 OPCD Calls 2012–present             ──▶  service_311_all.parquet ─ clean ─▶ s311.parquet          │
                                                                                                      ▼
                                                     cfs_epr.parquet (+ crosswalk, funnel stages, EPR coverage)
                                                          │ h3 (res 8, 9)
                                                          ▼
                                     cfs_epr_h3.parquet, s311_h3.parquet
                                                          │
          ┌──────────────┬──────────────┬─────────────────┼────────────────┬─────────────┬──────────────┐
       tables       population     conditions          funnel          spatial      underreport     models/panel
  hex×category    ACS BG → hex   311 per hex       hex funnels,       Moran's I,    shootings vs   NB / binomial,
  funnel tables   (land only)    per km², per 1k   funnel plots       Gi*           gunfire calls  lead–lag panel
                                                          │
                                         dedup · scorecards · map (v1, v2)
```

External inputs (downloaded once into `data/external/`, git-ignored):
- `ACS_2022_5YR_BG_22.gdb.zip`: Census TIGER/Line with Selected Demographic Data, ACS 2022 5-year block groups for Louisiana (geometry plus B01003 total population). This is used because the Census API now requires a key. Set `CENSUS_API_KEY` in `.env` to use the API with the `population.acs_year` vintage instead.
- `tl_2022_22071_areawater.zip`: TIGER area water for Orleans Parish. Block groups are clipped to land before areal weighting so that population isn't spread over Lake Pontchartrain and the river.

## Calls for Service (CFS)

| Step | Rows | Decision |
|---|---:|---|
| Raw, 7 yearly tables | 2,685,333 | |
| Duplicate item numbers | −5,724 | Same item in more than one row or table. Keep the row with the latest close time. |
| Test calls (disposition `TST`) | −298 | |
| **Clean** | **2,679,311** | Invalid item numbers, missing create times and out-of-window create times: 0 each. |

Field-level decisions:
- **Coordinates:** the Socrata point is used first, falling back to State Plane `mapx/mapy` (EPSG:3452, Louisiana South ftUS). 95.3% of calls are geocoded. The 127K calls with neither (0,0 or outside the parish box) keep their district/beat but have no hex.
- **Police-facility geocodes:** 14 blocks carry 107K calls (4%) that are mostly "return for additional info", "investigation" and warrant "attachment" items. These are the eight district stations, NOPD HQ (007XX S Broad), and jail intake (028XX Perdido). Such calls describe the building, not the block. One station block made a French Quarter hex the busiest in the city. They are found by a data rule (`params.cfs.facility`: ≥1,500 calls and ≥30% administrative types; the next block down scores 0.21), flagged `at_police_facility`, and given **no hex**. They still count in district totals.
- **Timestamps:** dispatch/arrive/close times that run backwards or more than 7 days after creation are set to NaT. Intervals over 24 hours are set to NaN.
- **District:** `policedistrict` outside 1–8 is set to NA, then filled from the beat (`7L03` → 7).
- **ShotSpotter:** the 868 `SHOTSPOTTER- REPORTED GUNSHOTS` items (2025 only) arrive with `selfinitiated = N`. They are sensor alerts, so `initiated_by = sensor` and they are excluded from every "resident" measure.
- **Call types:** two CAD vocabularies coexist. Most of 2023, plus parts of 2022 and 2024, use "(PD)"-style codes (`SHOOTING (PD)`, `ASSAULT W/WEAPON - SHOOTING (PD)`, `RECLASS: MURDER BY SHOOOTING` [sic], `MISCELLANEOUS COMPLAINT`, `DISORDERLY CONDUCT`). The crosswalk in `config/funnel.yaml` and `config/call_type_crosswalk.csv` maps both vocabularies. Unmapped `other` fell from 225K to 18.6K calls (0.7%, mostly fire/flood/silent-911).
- **Funnel stages** (`config/funnel.yaml`):
  - Call: every item except `VOI`, `DUP`, `TST` and CAD test types (2,491,065).
  - Confirmed: `RTF` or `NAT`.
  - Reported: the item number appears in EPR at all (`report.definition: any_epr`). See the EPR section for why not "Incident Report" only.

## Electronic Police Reports (EPR)

| Step | Rows | Decision |
|---|---:|---|
| Raw, 7 yearly tables | 1,543,399 | |
| Item year outside 2019–2025 | −702 | Suffixes like `-62`/`-91` are typos; pre-2019 items are old cases. |
| Exact duplicate raw rows | −810,006 | A publisher artifact. The 2024 table is 86% exact duplicates (593K of 690K) and 2023 is 52%. |
| Rows identical on kept fields | −158,433 | Differ only in person-level detail (race, age, offender id) that the funnel doesn't use. |
| **Collapsed to one row per item** | **396,159 items** | Incident-report fields win over supplementals. |

- **2019 has no `report_type` column**, and in 2020–2025 about 19% of matched items carry only "Supplemental Report" rows. A supplemental report still means a report exists. Requiring an "Incident Report" row made the 2019 call→report rate look about 20 points higher than every later year (0.74 vs 0.45–0.62), purely as a definitional artifact. The funnel therefore counts any EPR record as "reported". `has_incident_report` is kept on each item (2019 items default to True) for anyone who wants the stricter definition (`report.definition: incident_report`).
- **EPR 2025 is incomplete.** It covers roughly late April to early November 2025. In uncovered months almost no "report to follow" call matches a report, which would look like a reporting collapse. `join.epr_coverage()` marks a month as `report_observed` only if its RTF→EPR match rate is at least half the median month. Jan–Apr and Nov–Dec 2025 are excluded from every report-stage numerator **and** denominator (`stage_call_obs`, `stage_confirmed_obs`). See `qa_epr_coverage_by_month.csv`.
- **Join quality:** 95–98% of EPR items match a call each year (`match_epr_in_cfs_by_year.csv`), and 71% of `RTF` calls have an EPR (`match_disposition_vs_epr.csv`). The join is the backbone and it holds.

## 311

| Step | Rows | Decision |
|---|---:|---|
| Raw | 1,050,778 | No duplicate or missing `service_request` ids. |
| 0,0 / out-of-parish coordinates | −40,959 | Matches the plan's estimate of about 41K. |
| **Clean** | **1,009,819** | |

- **Date Created reliability:** 288,777 rows are stamped before 2019-01-03 (migration artifact, with tens of thousands sharing Jan 1–2, 2019 stamps). They are flagged `created_reliable = False` and kept out of every timing analysis and out of dedup scoring.
- **Study window:** analyses use `in_study_window` (reliable and created in 2019–2025): 629,843 requests. 2026 requests (91K) are reliable but outside the window.
- **Labels:** `Duplicate Request` and `Duplicate Case` give `is_duplicate` (35,756 in window). `Invalid Request`/`Case` give `is_invalid` (19,937). Condition counts exclude both, so one outage reported five times counts once.
- **Conditions** are matched on `request_reason` only:

  | Condition | Pattern | Non-duplicate requests, 2019–2025 |
  |---|---|---:|
  | Streetlight | `^street ?light (?:outage\|knocked)` | 28,719 |
  | Illegal dumping | `^illegal dumping` | 22,031 |
  | Blight | `^property maintenance$\|blight\|overgrown\|grass cutting\|abandoned (?:house\|…)` | 49,767 |

  An earlier draft matched on `request_type` too. That swept in traffic signals and signs (via "Traffic Signals/Signs/Striping/Streetlights") and 52K abandoned *vehicles* (via "junk").

## Population

The ACS 2022 5-year block-group population (B01003) is clipped to land with TIGER area water, then interpolated to H3 res-8 and res-9 hexes by areal weighting. Hexes under 50 residents (`population.min_pop_per_hex`) get NaN per-capita rates. This covers the CBD core, port, airport, parks and City Park.

## Things to re-check when the data refreshes

- `qa_epr_coverage_by_month.csv`: whether EPR 2025 has been back-filled.
- `qa_cfs_type_text_jaccard.csv`: whether the 2023-style vocabulary has come back.
- `qa_call_type_crosswalk_review.csv`: new types that land in `other`.
- `cleaning_log.csv`: whether the EPR duplicate share has changed.
