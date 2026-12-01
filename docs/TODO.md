# TODO tracker

Roles from the project plan: **A** data (Ivy) · **B** geospatial/H3 · **C** statistics (Eric) · **D** visualization.
Every analysis item runs from one command, `python -m nola.pipeline <step>` (or `make <step>`), and writes to `outputs/`.
Run everything: `make fetch && make all`, which takes about 20 minutes on the full pull.

✅ done in code and run on the full 2019–2025 data · ⬜ needs a person (meetings, review, presenting)

## Week 1: setup and feasibility
- ✅ A: shared repo; pull all three datasets through the API (`fetch`, full pull Dec 1 2026)
- ✅ B: H3 tooling installed; coordinate systems confirmed (State Plane EPSG:3452 → WGS84); indexing tested (`h3`)
- ✅ C: data dictionaries reviewed (`dictionary` → `data_dictionary.csv`, `schema_drift_*.csv`); CFS–EPR match rate and disposition checks (`join`, `qa` → `match_*.csv`)
- ✅ D: map tools compared; map and scorecard layouts sketched ([design_notes.md](design_notes.md))
- ⬜ All: confirm the research question and scope with Ryan

## Week 2: cleaning and joins
- ✅ A: clean 311 and CFS; build the CFS–EPR join (`clean`, `join` → `cleaning_log.csv`; see [data_lineage.md](data_lineage.md))
- ✅ B: H3 cells at res 8 and 9 for all records; ACS population interpolation (`h3`, `population`: ACS 2022 block groups clipped to land → hexes)
- ✅ C: code stability by year (`qa_*_by_year.csv`, `qa_*_jaccard.csv`); funnel stages and call-type crosswalk finalized for both CAD vocabularies (`config/funnel.yaml`, `config/call_type_crosswalk.csv`)
- ✅ D: holiday and event calendar (`calendar`); map prototype on synthetic hex data (`map --sample` → `outputs/maps/map_v1_sample.html`)
- ⬜ C: confirm NAT = confirmed and REF = other with Ryan

## Week 3: descriptive analysis
- ✅ A: analysis tables hex × call type × funnel stage (`tables`); reproducible pipeline plus tests (`make test`, 33 tests)
- ✅ B: per-capita hex counts (`population` → `hex_r*_per_capita.csv`); resolution sensitivity (`h3_resolution_sensitivity.csv`)
- ✅ C: hour × weekday heatmaps, holiday-lift regression, seasonality decomposition (`temporal`)
- ✅ D: Map v1, call density plus filters (`map` → `outputs/maps/map_v1.html`)

## Week 4: funnel metrics
- ✅ A: QA the join; document lineage and cleaning decisions ([data_lineage.md](data_lineage.md), `qa_epr_coverage_by_month.csv`)
- ✅ B: Moran's I and Gi* hotspots (`spatial` → `spatial_moran_global.csv`, `hex_r*_hotspots.csv`)
- ✅ C: conversion rates, empirical-Bayes smoothing, funnel-plot outliers (`funnel` → `funnel_outliers_*.csv`, `figures/funnel_plot_*.png`)
- ✅ D: funnel layers and tooltips (Map v2)
- ⬜ D: midpoint slides (the midpoint has passed; the final deck replaces them)

## Week 5: under-reporting and 311
- ✅ A: 311 condition densities per hex (`conditions` → `hex_r*_311_conditions.csv`)
- ✅ B: neighbor and time windows linking shots-fired calls to shootings (`underreport` → `underreport_window_grid.csv`)
- ✅ C: under-reporting test with placebo (`underreport_placebo.csv`, `underreport_shootings_hex_r*.csv`, `underreport_burglary_hex_r8.csv`); first negative binomial models (`models` → `models_coefficients.csv`)
- ✅ D: district scorecard template (`src/nola/scorecards.py`)

## Week 6: models and dedup
- ✅ A: tune the dedup rule on 311, with precision and recall (`dedup` → `dedup_311_rule_grid.csv`, `dedup_311_by_reason.csv`)
- ✅ B: spatial checks on model residuals; spatial lag model (`models_diagnostics.csv`, `models_spatial_lag.csv`)
- ✅ C: lead–lag panel, streetlight outages → nighttime calls (`panel` → `models_lead_lag_panel.csv`)
- ✅ D: Map v2 with the 311 overlay; draft scorecards (`map` → `map_v2.html`; `scorecards` → `outputs/scorecards/`)

## Week 7: integration and validation
- ✅ A: apply dedup to CFS (`dedup_cfs_rule_grid.csv`); sample 100 clusters with auto-checks (`dedup_cfs_hand_check_sample.csv`)
- ⬜ A: **hand-check** the 100 clusters: fill `reviewer_same_incident` (Y/N/?) and rerun `make dedup` to summarize
- ✅ B: robustness across H3 resolutions (`spatial_resolution_agreement.csv`; res-8 rows in `models_robustness_*.csv`)
- ✅ C: model robustness checks (`models_robustness_*.csv`); draft findings ([findings.md](findings.md))
- ⬜ D: show Ryan and Prof. Xin for testing and feedback; fix issues

## Week 8: final delivery
- ✅ A: repo and documentation cleanup (README, this file, data_lineage.md)
- ✅ B: spatial outputs and the map's data layers finalized
- ✅ C: findings and limitations written up ([findings.md](findings.md))
- ✅ D: map built (`outputs/maps/map_v2.html`) · ⬜ publish it where residents can reach it · ⬜ build the final presentation
- ⬜ All: present to Ryan and the DA office

## Open questions for Ryan
- Disposition groups: is `NAT` (necessary action taken) a *confirmed* incident? Is `REF` a separate bucket? The current settings are in `config/funnel.yaml`.
- The 2023-style CAD vocabulary: is there an official crosswalk to the older codes? Ours is regex-based.
- EPR 2025 covers only about late April to early November 2025. Is a fuller extract available?
- ShotSpotter appears only in 2025 (868 alerts). Is there an earlier feed for the benchmark?
- Event dates computed from rules (Jazz Fest, Essence, Decadence) are approximate. Verify each year in `config/events.yaml`.
