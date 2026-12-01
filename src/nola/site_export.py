"""Export the static website's baked data (site/data/) from the processed pipeline outputs.

    python -m nola.pipeline site          # or: make site

Everything the browser needs is written here, and nothing record-level is: every file holds
counts aggregated over at least an H3 res-9 cell x year x category x 6-hour block (or coarser).
The same cube schema is produced in the browser for live (data.nola.gov) and uploaded data by
site/js/core/*.js; tests/test_site_export.py + site/tests/parity.test.mjs check they agree.

Cube dimensions (dictionary-encoded integers; dictionaries live in manifest.json["dims"]):
  c  hex index into hex9.json          y  year
  k  call category / 311 condition      t  time-of-day block (config temporal.tod_buckets)
  i  initiated_by (resident/officer/sensor)
  d  day type = kind * 2 + weekend, kind: 0 ordinary, 1 event day, 2 confounder day
  w  day of week (Mon=0)                h  hour
  p  scope id (district number, zone code index, or res-8 hex index)
"""

from __future__ import annotations

import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import h3
import numpy as np
import pandas as pd

from . import config

SITE = config.ROOT / "site"
SITE_DATA = SITE / "data"

INITIATED = ["resident", "officer", "sensor"]
DAY_KINDS = ["ordinary", "event", "confounder"]
CONDITIONS = ["streetlight", "illegal_dumping", "blight", "other"]
CFS_METRICS = ["calls", "conf", "rep", "calls_obs", "conf_obs", "goa", "unf"]
TEMPORAL_METRICS = ["calls", "conf", "rep"]

DEFAULT_SITE = {"min_cell_count": 3, "include_underreport_overlay": False, "max_file_mb": 5.0,
                "max_total_mb": 25.0}


def site_params() -> dict:
    return {**DEFAULT_SITE, **(config.params().get("site") or {})}


# --------------------------------------------------------------------------- guard
def raw_row_check() -> pd.DataFrame:
    """Raw parquet rows vs the source row count in the saved Socrata metadata."""
    ds = config.datasets()
    rows = []
    for source in ("calls_for_service", "epr", "service_311"):
        for key, did in ds[source].items():
            f = config.RAW / "{}_{}.parquet".format(source, key)
            meta = config.METADATA / "{}.json".format(did)
            n_raw = len(pd.read_parquet(f, columns=[])) if f.exists() else 0
            expected = None
            if meta.exists():
                m = json.loads(meta.read_text())
                cc = (m.get("columns") or [{}])[0].get("cachedContents") or {}
                expected = cc.get("count") or ((cc.get("non_null") or 0) + (cc.get("null") or 0)) or None
                expected = int(expected) if expected is not None else None
            rows.append({"source": source, "key": key, "dataset_id": did, "raw_rows": n_raw,
                         "source_rows": expected,
                         "ok": n_raw > 0 and (expected is None or n_raw >= 0.99 * int(expected))})
    return pd.DataFrame(rows)


def guard_full_data() -> pd.DataFrame:
    chk = raw_row_check()
    bad = chk[~chk["ok"]]
    if len(bad):
        raise SystemExit("[site] refusing to export: raw data looks like a sample or is missing:\n{}\n"
                         "Run `make fetch && make all` first.".format(bad.to_string(index=False)))
    return chk


# --------------------------------------------------------------------------- shared encodings
def tod_index(hour: pd.Series) -> pd.Series:
    out = pd.Series(-1, index=hour.index, dtype="int64")
    for i, (_, (lo, hi)) in enumerate(config.params()["temporal"]["tod_buckets"].items()):
        out[(hour >= lo) & (hour < hi)] = i
    return out


def day_type(dates: pd.Series, cal: pd.DataFrame) -> pd.Series:
    """kind * 2 + weekend; kind 2 = confounder (wins), 1 = event, 0 = ordinary."""
    c = cal.set_index("date")
    d = pd.to_datetime(dates).dt.normalize()
    conf = d.map(c["any_confounder"]).fillna(False).astype(bool)
    ev = d.map(c["any_event"]).fillna(False).astype(bool)
    kind = np.where(conf, 2, np.where(ev, 1, 0))
    weekend = (d.dt.dayofweek >= 5).astype(int)
    return pd.Series(kind * 2 + weekend, index=dates.index)


def initiated_index(df: pd.DataFrame) -> pd.Series:
    if "initiated_by" in df:
        return df["initiated_by"].map({k: i for i, k in enumerate(INITIATED)}).fillna(1).astype(int)
    return df["self_initiated"].astype(int)


def condition_index(s: pd.DataFrame) -> pd.Series:
    return pd.Series(np.select([s["cond_streetlight"].astype(bool), s["cond_illegal_dumping"].astype(bool),
                                s["cond_blight"].astype(bool)], [0, 1, 2], 3), index=s.index)


def categories() -> list[str]:
    cats = [c["name"] for c in config.load("funnel")["categories"]]
    return cats + [c for c in ("other", "unmapped") if c not in cats]


# --------------------------------------------------------------------------- cubes
def cfs_frame(j: pd.DataFrame, cal: pd.DataFrame) -> pd.DataFrame:
    """Calls (stage_call) with the cube keys attached. Rows without a res-9 hex are kept for the
    temporal cubes (district totals) but dropped from the spatial cube."""
    d = j[j["stage_call"]].copy()
    cats = categories()
    d["k"] = d["category"].map({c: i for i, c in enumerate(cats)}).fillna(len(cats) - 1).astype(int)
    d["t"] = tod_index(d["hour"])
    d["i"] = initiated_index(d)
    d["d"] = day_type(d["date"], cal)
    d["w"] = d["dow"].astype(int)
    d["h"] = d["hour"].astype(int)
    d["y"] = d["year"].astype(int)
    def flag(col):
        return d[col].fillna(False).astype(bool).astype(int)

    d["calls"] = 1
    d["conf"] = flag("stage_confirmed")
    d["rep"] = flag("stage_confirmed_reported")
    d["calls_obs"] = flag("stage_call_obs")
    d["conf_obs"] = flag("stage_confirmed_obs")
    d["goa"] = flag("is_goa")
    d["unf"] = flag("is_unfounded")
    return d


def cfs_spatial(d: pd.DataFrame) -> pd.DataFrame:
    g = d.dropna(subset=["h3_r9"]).groupby(["h3_r9", "y", "k", "t", "i", "d"], observed=True)[CFS_METRICS].sum()
    return g.reset_index()


def cfs_temporal(d: pd.DataFrame, scope: str | None) -> pd.DataFrame:
    """scope None = citywide with full detail; 'police_district' = full detail per district;
    'zone' / 'h3_r8' = coarse (initiated_by x dow x hour only)."""
    d = d.assign(dk=d["d"] // 2)
    if scope in (None, "police_district"):
        keys = ([scope] if scope else []) + ["y", "k", "i", "dk", "w", "h"]
    else:
        keys = [scope, "i", "w", "h"]
    g = d.dropna(subset=[scope] if scope else []).groupby(keys, observed=True)[TEMPORAL_METRICS].sum()
    return g.reset_index().rename(columns={"dk": "d"})


def s311_frame(s: pd.DataFrame, cal: pd.DataFrame) -> pd.DataFrame:
    d = s[s["in_study_window"] & ~s["is_invalid"] & s["h3_r9"].notna()].copy()
    d["k"] = condition_index(d)
    hour = d["date_created"].dt.hour
    d["t"] = tod_index(hour)
    d["d"] = day_type(d["date_created"], cal)
    d["w"] = d["date_created"].dt.dayofweek.astype(int)
    d["h"] = hour.astype(int)
    d["y"] = d["year"].astype(int)
    dup = d["is_duplicate"].astype(bool)
    d["n"] = (~dup).astype(int)
    d["dup"] = dup.astype(int)
    rd = d["resolution_days"].where(~dup)
    d["res_sum"] = rd.fillna(0).round(3)
    d["res_n"] = rd.notna().astype(int)
    return d


def s311_spatial(d: pd.DataFrame) -> pd.DataFrame:
    g = d.groupby(["h3_r9", "y", "k", "t", "d"], observed=True)[["n", "dup", "res_sum", "res_n"]].sum().reset_index()
    g["res_sum"] = g["res_sum"].round().astype(int)
    return g


def s311_temporal(d: pd.DataFrame, scope: str | None) -> pd.DataFrame:
    d = d.assign(dk=d["d"] // 2)
    keys = ([scope] if scope else []) + (["y", "k", "dk", "w", "h"] if scope in (None, "police_district") else ["w", "h"])
    g = d.dropna(subset=[scope] if scope else []).groupby(keys, observed=True)[["n"]].sum()
    return g.reset_index().rename(columns={"dk": "d"})


# --------------------------------------------------------------------------- writing
def columnar(df: pd.DataFrame, cols: list[str], rename: dict | None = None, delta: tuple = ("c", "p")) -> dict:
    """Column arrays. The hex/scope index column (c or p) is sorted and delta-encoded
    (listed in "delta"); the browser undoes it with a running sum."""
    key = next((c for c in cols if c in delta), None)
    if key is not None:
        df = df.sort_values([key] + [c for c in cols if c != key][:3], kind="stable")
    out = {}
    for c in cols:
        v = df[c]
        if pd.api.types.is_float_dtype(v) and not np.allclose(v.fillna(0) % 1, 0):
            out[(rename or {}).get(c, c)] = [None if pd.isna(x) else round(float(x), 4) for x in v]
        else:
            vals = [int(x) for x in v]
            if c == key:
                vals = [vals[0]] + [b - a for a, b in zip(vals, vals[1:])] if vals else []
            out[(rename or {}).get(c, c)] = vals
    return {"n": len(df), "cols": out, "delta": [key] if key else []}


def write_json(path: Path, obj) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(obj, separators=(",", ":"), allow_nan=False, default=str)
    path.write_text(text)
    return len(text.encode())


def git_commit() -> str | None:
    try:
        return subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=config.ROOT,
                                       text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:  # noqa: BLE001
        return None


def site_config(facility_blocks: list[str]) -> dict:
    """Every rule the browser needs, from config/*.yaml - the JS never hard-codes them."""
    p, f, ds, ev = config.params(), config.load("funnel"), config.datasets(), config.load("events")
    ov = pd.read_csv(config.CONFIG_DIR / "call_type_crosswalk.csv")
    rep = {c["name"]: bool(c["report_expected"]) for c in f["categories"]}
    return {
        "domain": ds["domain"],
        "datasets": {"calls_for_service": {str(k): v for k, v in ds["calls_for_service"].items()},
                     "epr": {str(k): v for k, v in ds["epr"].items()},
                     "service_311": ds["service_311"]["all"]},
        "years": config.years(),
        "h3": p["h3"], "geo": p["geo"],
        "temporal": {"tod_buckets": [[k, v[0], v[1]] for k, v in p["temporal"]["tod_buckets"].items()]},
        "population": {"min_pop_per_hex": p["population"]["min_pop_per_hex"]},
        "site": site_params(),
        "service_311": {k: v for k, v in p["service_311"].items()},
        "cfs": {"beat_regex": p["cfs"]["beat_regex"], "facility": p["cfs"].get("facility"),
                "facility_blocks": facility_blocks, "max_interval_min": 24 * 60},
        "funnel": {
            "dispositions": f["dispositions"],
            "report_definition": f["report"].get("definition", "any_epr"),
            "categories": [{"name": c["name"], "report_expected": bool(c["report_expected"]),
                            "pattern": c["pattern"]} for c in f["categories"]],
            "overrides": [{"type_text": str(r.type_text).upper(), "category": r.category,
                           "report_expected": str(r.report_expected).lower() == "true"} for r in ov.itertuples()],
            "report_expected": rep,
            "epr_coverage_min_ratio": 0.5,
        },
        "events": ev,
    }


def hex_tables(j: pd.DataFrame, s311: pd.DataFrame) -> tuple[list[str], dict, dict]:
    """hex9 universe (calls, 311, population) with population + NOPD lookup; same for res 8."""
    pop9 = pd.read_parquet(config.PROCESSED / "hex_r9_population.parquet").set_index("h3_r9")["pop"]
    pop8 = pd.read_parquet(config.PROCESSED / "hex_r8_population.parquet").set_index("h3_r8")["pop"]
    cells = sorted(set(j["h3_r9"].dropna()) | set(s311["h3_r9"].dropna()) | set(pop9.index))
    lk = pd.read_csv(config.TABLES / "hex_r9_to_nopd_district_zone.csv").set_index("h3_r9")
    lk8 = pd.read_csv(config.TABLES / "hex_r8_to_nopd_district_zone.csv").set_index("h3_r8")
    zones = sorted(set(lk["zone"].dropna()) | set(lk8["zone"].dropna()) | set(j["zone"].dropna()))
    zi = {z: i for i, z in enumerate(zones)}

    def opt_int(v):
        return None if pd.isna(v) else int(v)

    lab = j.dropna(subset=["h3_r8", "block_address"]).groupby("h3_r8")["block_address"].agg(lambda x: x.mode().iloc[0])
    h9 = {"cells": cells,
          "pop": [None if pd.isna(pop9.get(c)) else round(float(pop9.get(c)), 1) for c in cells],
          "district": [opt_int(lk["police_district"].get(c)) if c in lk.index else None for c in cells],
          "zone": [zi.get(lk["zone"].get(c)) if c in lk.index and pd.notna(lk["zone"].get(c)) else None for c in cells],
          "subzone": [lk["subzone"].get(c) if c in lk.index and pd.notna(lk["subzone"].get(c)) else None for c in cells]}
    cells8 = sorted({h3.cell_to_parent(c, 8) for c in cells} | set(pop8.index))
    h8 = {"cells": cells8,
          "pop": [None if pd.isna(pop8.get(c)) else round(float(pop8.get(c)), 1) for c in cells8],
          "district": [opt_int(lk8["police_district"].get(c)) if c in lk8.index else None for c in cells8],
          "zone": [zi.get(lk8["zone"].get(c)) if c in lk8.index and pd.notna(lk8["zone"].get(c)) else None for c in cells8],
          "label": [lab.get(c, "") for c in cells8]}
    return zones, h9, h8


def boundaries(tol: float = 0.0002) -> dict | None:
    """Official NOPD zones (q549-95xv) + reporting districts / subzones (4irm-jnd2) from
    data.nola.gov, simplified; districts dissolved from zones."""
    import geopandas as gpd

    from .socrata import _session

    bdir = config.EXTERNAL / "boundaries"
    bdir.mkdir(parents=True, exist_ok=True)
    out = {}
    for name, did in (("zones", "q549-95xv"), ("subzones", "4irm-jnd2")):
        f = bdir / "{}.geojson".format(did)
        if not f.exists():
            r = _session().get("https://{}/resource/{}.geojson?$limit=5000".format(config.datasets()["domain"], did), timeout=300)
            r.raise_for_status()
            f.write_text(r.text)
        g = gpd.read_file(f)
        keep = ["district", "zone"] + (["name"] if name == "subzones" else [])
        g = g[keep + ["geometry"]].copy()
        if name == "zones":
            # dissolve the full-detail zones (closing hairline gaps) before simplifying, so district
            # outlines have no interior slivers
            m = g.to_crs(config.params()["geo"]["area_crs"])
            m["geometry"] = m.geometry.buffer(2)
            dist = m.dissolve(by="district", as_index=False)[["district", "geometry"]]
            dist["geometry"] = dist.geometry.buffer(-2)
            dist = dist.to_crs("EPSG:4326")
            dist["geometry"] = dist.geometry.simplify(tol, preserve_topology=True)
            out["districts"] = json.loads(dist.to_json(drop_id=True))
        g["geometry"] = g.geometry.simplify(tol, preserve_topology=True)
        out[name] = json.loads(g.to_json(drop_id=True))
        out[name + "_source"] = did
    for gj in (out["zones"], out["subzones"], out["districts"]):     # round coordinates (~10 m)
        for ft in gj["features"]:
            ft["geometry"] = _round_geom(ft["geometry"])
            ft.pop("bbox", None)
        gj.pop("bbox", None)
    return out


def _round_geom(g, nd=5):
    def r(c):
        return [r(x) for x in c] if isinstance(c[0], (list, tuple)) else [round(c[0], nd), round(c[1], nd)]
    return {"type": g["type"], "coordinates": r(g["coordinates"])}


def overlays(h9: dict, h8: dict) -> dict:
    """Analysis overlays per hex: Gi* hotspots, NB model residuals, (optionally) under-reporting flags."""
    sp = site_params()
    out = {"definitions": {}, "r9": {}, "r8": {}}
    for r, key in ((9, "r9"), (8, "r8")):
        f = config.PROCESSED / "hex_r{}_hotspots.parquet".format(r)
        if f.exists():
            hs = pd.read_parquet(f).set_index("h3_r{}".format(r))
            cells = h9["cells"] if r == 9 else h8["cells"]
            for v in ("eb_rate_call_to_report", "eb_rate_confirmed", "resident_calls_per_1k"):
                col = "{}_hotspot".format(v)
                if col in hs:
                    m = hs[col].to_dict()
                    out[key]["hotspot_" + v] = [{"hot": 1, "cold": -1}.get(m.get(c), 0) for c in cells]
    out["definitions"]["hotspot_eb_rate_call_to_report"] = (
        "Getis-Ord Gi* hot (+1) / cold (-1) spot of the smoothed call-to-report rate, H3 neighbor ring, "
        "permutation p-values, Benjamini-Hochberg FDR 5%.")
    out["definitions"]["hotspot_eb_rate_confirmed"] = "Gi* hot/cold spot of the smoothed call-to-confirmed rate (FDR 5%)."
    out["definitions"]["hotspot_resident_calls_per_1k"] = "Gi* hot/cold spot of resident calls per 1,000 residents (FDR 5%)."
    # model residuals: NB resident-call model at res 9 (Pearson residuals)
    f = config.PROCESSED / "model_design_hex_r9.parquet"
    if f.exists():
        from .models import nb_count_model

        d = pd.read_parquet(f)
        fit, _ = nb_count_model(d, "n_calls", name="resident_calls")
        res = pd.Series(np.asarray(fit.resid_pearson), index=d["h3_r9"].to_numpy())
        out["r9"]["resid_resident_calls"] = [None if pd.isna(res.get(c)) else round(float(res.get(c)), 3)
                                             for c in h9["cells"]]
        out["definitions"]["resid_resident_calls"] = (
            "Pearson residual of the negative-binomial model of resident calls on 311 conditions, population "
            "and district (positive = more calls than the model expects).")
    if sp["include_underreport_overlay"]:
        f = config.TABLES / "underreport_shootings_hex_r8.csv"
        if f.exists():
            u = pd.read_csv(f).set_index("h3_r8")
            out["r8"]["underreport_gunfire"] = [
                2 if u["flag_low_response"].get(c, False) else (1 if u["watch_low_response"].get(c, False) else 0)
                for c in h8["cells"]]
            out["definitions"]["underreport_gunfire"] = (
                "2 = significantly fewer resident gunfire calls per confirmed shooting than expected (FDR 5%); "
                "1 = watch list (p < 0.05, not significant after correction).")
    return out


def events_lift(d: pd.DataFrame, cal: pd.DataFrame) -> dict:
    """Named events: mean resident calls on event days vs the same weekday +/-4 weeks (clean days),
    citywide and per district. Mirrors temporal.holiday_lift_ratio."""
    ev_cols = [c for c in cal.columns if c in {"mardi_gras_day", "lundi_gras", "parade_day", "jazz_fest", "essence_fest",
                                               "southern_decadence", "bayou_classic", "sugar_bowl", "super_bowl_lix",
                                               "new_years_day", "july_4", "halloween", "new_years_eve"}]
    res = d[d["i"] == 0]
    daily = res.groupby(["date", "police_district"]).size().unstack(fill_value=0)
    idx = pd.date_range(cal["date"].min(), cal["date"].max(), freq="D")
    daily = daily.reindex(idx, fill_value=0)
    daily["all"] = daily.sum(axis=1)
    c = cal.set_index("date").reindex(idx)
    clean = ~(c["any_event"].fillna(False) | c["any_confounder"].fillna(False) | c["carnival_season"].fillna(False))
    rows = []
    for ev in ev_cols:
        days = c.index[c[ev].fillna(False).astype(bool)]
        for scope in daily.columns:
            ev_n, base_n, n_days = [], [], 0
            for day in days:
                ref = [day + pd.Timedelta(weeks=w) for w in range(-4, 5) if w]
                ref = [x for x in ref if x in daily.index and clean.get(x, False)]
                if len(ref) >= 2:
                    ev_n.append(daily.at[day, scope])
                    base_n.append(daily.loc[ref, scope].mean())
                    n_days += 1
            if n_days:
                rows.append({"event": ev, "scope": "all" if scope == "all" else int(scope), "days": n_days,
                             "mean_event": round(float(np.mean(ev_n)), 2), "mean_baseline": round(float(np.mean(base_n)), 2)})
    return {"rows": rows, "note": "Resident calls per day on event days vs the same weekday up to 4 weeks before/after "
                                  "(excluding other events, confounders and carnival season)."}


def export_site(out_dir: Path = SITE_DATA) -> dict:
    """Write site/data/*. Returns the manifest."""
    chk = guard_full_data()
    sp = site_params()
    P = config.PROCESSED
    j = pd.read_parquet(P / "cfs_epr_h3.parquet")
    s311 = pd.read_parquet(P / "s311_h3.parquet")
    cal = pd.read_parquet(P / "calendar.parquet")
    zones, h9, h8 = hex_tables(j, s311)
    zi = {z: i for i, z in enumerate(zones)}
    i9 = {c: i for i, c in enumerate(h9["cells"])}
    i8 = {c: i for i, c in enumerate(h8["cells"])}
    facility_blocks = sorted(j.loc[j.get("at_police_facility", pd.Series(False, index=j.index)).fillna(False).astype(bool),
                                   "block_address"].dropna().unique().tolist())

    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.json"):
        old.unlink()
    files, sizes = {}, {}

    def put(name, obj):
        sizes[name] = write_json(out_dir / name, obj)
        return name

    # CFS
    d = cfs_frame(j, cal)
    sp_cube = cfs_spatial(d)
    sp_cube["c"] = sp_cube["h3_r9"].map(i9)
    years = sorted(sp_cube["y"].unique().tolist())
    files["cfs_spatial"] = {}
    for y in years:
        part = sp_cube[sp_cube["y"] == y]
        cols = ["c", "k", "t", "i", "d"] + CFS_METRICS
        same = [m for m, base in (("calls_obs", "calls"), ("conf_obs", "conf")) if part[m].equals(part[base])]
        obj = columnar(part, [c for c in cols if c not in same])
        obj["same_as"] = {m: {"calls_obs": "calls", "conf_obs": "conf"}[m] for m in same}   # every month observed
        files["cfs_spatial"][int(y)] = put("cfs_spatial_{}.json".format(y), obj)
    city = cfs_temporal(d, None)
    files["cfs_temporal_city"] = put("cfs_temporal_city.json", columnar(city, ["y", "k", "i", "d", "w", "h"] + TEMPORAL_METRICS))
    dist = cfs_temporal(d[d["police_district"].between(1, 8).fillna(False)], "police_district")
    files["cfs_temporal_district"] = {}
    for p_, part in dist.groupby("police_district"):     # one file per district, loaded on demand
        files["cfs_temporal_district"][int(p_)] = put("cfs_temporal_district_{}.json".format(int(p_)), columnar(
            part, ["y", "k", "i", "d", "w", "h"] + TEMPORAL_METRICS))
    z = cfs_temporal(d.dropna(subset=["zone"]), "zone")
    z["p"] = z["zone"].map(zi)
    files["cfs_temporal_zone"] = put("cfs_temporal_zone.json", columnar(z.dropna(subset=["p"]), ["p", "i", "w", "h"] + TEMPORAL_METRICS))
    hx = cfs_temporal(d.dropna(subset=["h3_r8"]), "h3_r8")
    hx["p"] = hx["h3_r8"].map(i8)
    files["cfs_temporal_hex8"] = put("cfs_temporal_hex8.json", columnar(hx.dropna(subset=["p"]), ["p", "i", "w", "h"] + TEMPORAL_METRICS))

    # 311 (district / zone via the hex lookup - 311 has no police district field)
    s = s311_frame(s311, cal)
    s["police_district"] = s["h3_r9"].map(dict(zip(h9["cells"], h9["district"])))
    s["zone"] = s["h3_r9"].map(dict(zip(h9["cells"], [zones[x] if x is not None else None for x in h9["zone"]])))
    s["h3_r8"] = s["h3_r9"].map(lambda c: h3.cell_to_parent(c, 8))
    ss = s311_spatial(s)
    ss["c"] = ss["h3_r9"].map(i9)
    files["s311_spatial"] = put("s311_spatial.json", columnar(ss, ["c", "y", "k", "t", "d", "n", "dup", "res_sum", "res_n"]))
    files["s311_temporal_city"] = put("s311_temporal_city.json", columnar(s311_temporal(s, None), ["y", "k", "d", "w", "h", "n"]))
    sd = s311_temporal(s.dropna(subset=["police_district"]), "police_district")
    files["s311_temporal_district"] = put("s311_temporal_district.json", columnar(sd, ["police_district", "y", "k", "d", "w", "h", "n"], {"police_district": "p"}))
    sz = s311_temporal(s.dropna(subset=["zone"]), "zone")
    sz["p"] = sz["zone"].map(zi)
    files["s311_temporal_zone"] = put("s311_temporal_zone.json", columnar(sz.dropna(subset=["p"]), ["p", "w", "h", "n"]))
    sh = s311_temporal(s, "h3_r8")
    sh["p"] = sh["h3_r8"].map(i8)
    files["s311_temporal_hex8"] = put("s311_temporal_hex8.json", columnar(sh.dropna(subset=["p"]), ["p", "w", "h", "n"]))

    # lookups, overlays, boundaries, calendar, events, config
    files["hex9"] = put("hex9.json", h9)
    files["hex8"] = put("hex8.json", h8)
    files["overlays"] = put("overlays.json", overlays(h9, h8))
    b = boundaries()
    if b:
        files["boundaries"] = put("boundaries.json", b)
    calx = cal[["date"]].copy()
    calx["d"] = day_type(cal["date"], cal)
    calx["label"] = cal["event_label"].fillna("")
    files["calendar"] = put("calendar.json", {"start": str(cal["date"].min().date()), "d": [int(x) for x in calx["d"]],
                                              "label": calx["label"].tolist()})
    files["events_lift"] = put("events_lift.json", events_lift(d, cal))
    files["config"] = put("config.json", site_config(facility_blocks))
    # EPR tables aren't split strictly by item year (e.g. 2026 items can sit in the 2025 table).
    # Ship the item numbers *after* the baked window that already appear in baked EPR tables so a
    # live pull of a later year joins them too. Item numbers only - no other fields.
    from .clean import normalize_item_id
    after = set()
    for f in sorted(config.RAW.glob("epr_*.parquet")):
        ids = normalize_item_id(pd.read_parquet(f, columns=["item_number"])["item_number"]).dropna()
        ids = ids[ids.str.match(r"^[A-Z]\d{7}$")]
        yr = pd.to_numeric(ids.str[-2:], errors="coerce") + 2000
        after |= set(ids[yr > max(config.years())])
    files["epr_items_after_window"] = put("epr_items_after_window.json", {"items": sorted(after)})

    # manifest
    ds = config.datasets()
    meta = {}
    for f in config.METADATA.glob("*.json"):
        m = json.loads(f.read_text())
        meta[m.get("id")] = {"name": m.get("name"), "rowsUpdatedAt": m.get("rowsUpdatedAt")}
    datasets = []
    for r in chk.itertuples():
        datasets.append({"source": r.source, "year": None if r.key == "all" else int(r.key), "dataset_id": r.dataset_id,
                         "name": meta.get(r.dataset_id, {}).get("name"), "source_rows": r.source_rows,
                         "rows_pulled": int(r.raw_rows),
                         "rows_updated_at": meta.get(r.dataset_id, {}).get("rowsUpdatedAt")})
    total = sum(sizes.values())
    manifest = {
        "title": "NOLA Calls Mapped",
        "exported_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pipeline_commit": git_commit(),
        "domain": ds["domain"],
        "years": years,
        "min_cell_count": sp["min_cell_count"],
        "include_underreport_overlay": sp["include_underreport_overlay"],
        "dims": {"category": categories(), "initiated_by": INITIATED, "day_kind": DAY_KINDS,
                 "condition": CONDITIONS, "tod": [k for k in config.params()["temporal"]["tod_buckets"]],
                 "zone": zones, "cfs_metrics": CFS_METRICS, "temporal_metrics": TEMPORAL_METRICS},
        "coverage": {"temporal_zone_hex8": "initiated_by x day-of-week x hour only (all years, categories, day types)"},
        "datasets": datasets,
        "files": files,
        "bytes": sizes,
        "total_bytes": total,
    }
    sizes["manifest.json"] = write_json(out_dir / "manifest.json", manifest)
    big = {k: v for k, v in sizes.items() if v > sp["max_file_mb"] * 1e6}
    if big:
        raise SystemExit("[site] files over {} MB: {}".format(sp["max_file_mb"], big))
    if total > sp["max_total_mb"] * 1e6:
        print("[site] WARNING total {:.1f} MB exceeds budget {} MB".format(total / 1e6, sp["max_total_mb"]))
    return manifest
