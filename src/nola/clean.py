"""Cleaning for Calls for Service (CFS), Electronic Police Reports (EPR) and 311.

Key facts (from the data dictionaries and the full Nov 2026 pull):
- CFS fields are stable 2019-2025: nopd_item, type_, typetext, priority, initialtype*, mapx/mapy
  (Louisiana South State Plane, ftUS), timecreate/dispatch/arrive/closed, disposition(text),
  selfinitiated (Y/N), beat, block_address, zip, policedistrict, location (point; some 0,0).
  The *vocabulary* of type codes changes in the 2023-2024 tables (new CAD codes such as
  STFIRED / MISC) and returns to the old codes in 2025 - handled by the crosswalk in funnel.py.
- CFS item numbers look like 'A0000124'; EPR item numbers like 'A-00001-24'. normalize_item_id()
  maps both to 'A0000124' so the join works. The last two digits are the item year.
- EPR has one row per charge/offender/victim -> collapse to one row per item for the funnel.
  EPR has no coordinates (block address text only), so its location comes from the CFS side.
  The 2019 EPR table has no report_type column; every 2019 item is treated as having an
  incident report (supplementals are rare and can't be told apart that year).
- 311 Date Created is unreliable before 2019-01-03; ~41K rows have 0,0 coordinates.

Every row-dropping decision is recorded with log_step() and written to
outputs/tables/cleaning_log.csv by the pipeline (see docs/data_lineage.md).
"""

from __future__ import annotations

import re

import numpy as np
import pandas as pd
from pyproj import Transformer

from . import config

ITEM_RE = re.compile(r"^[A-Z]\d{7}$")
MAX_INTERVAL_MIN = 24 * 60          # dispatch/travel/response longer than a day -> NaN

CLEANING_LOG: list[dict] = []


def log_step(source: str, step: str, before: int, after: int, note: str = "") -> None:
    CLEANING_LOG.append({"source": source, "step": step, "rows_before": int(before),
                         "rows_after": int(after), "rows_dropped": int(before - after), "note": note})


def cleaning_log() -> pd.DataFrame:
    return pd.DataFrame(CLEANING_LOG, columns=["source", "step", "rows_before", "rows_after",
                                               "rows_dropped", "note"])


# --------------------------------------------------------------------------- helpers
def normalize_item_id(s: pd.Series) -> pd.Series:
    """'A-00001-24' / 'a0000124 ' -> 'A0000124'."""
    return s.astype("string").str.upper().str.replace(r"[^A-Z0-9]", "", regex=True)


def item_year(item_id: pd.Series) -> pd.Series:
    """Two-digit year suffix of a normalized item number -> 4-digit year (Int64)."""
    return (pd.to_numeric(item_id.str[-2:], errors="coerce") + 2000).astype("Int64")


def in_bbox(lat: pd.Series, lon: pd.Series) -> pd.Series:
    b = config.params()["geo"]["bbox"]
    return lat.between(b["min_lat"], b["max_lat"]) & lon.between(b["min_lon"], b["max_lon"])


def state_plane_to_lonlat(x: pd.Series, y: pd.Series) -> tuple[np.ndarray, np.ndarray]:
    crs = config.params()["geo"]["state_plane_crs"]
    t = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    lon, lat = t.transform(pd.to_numeric(x, errors="coerce").to_numpy(float),
                           pd.to_numeric(y, errors="coerce").to_numpy(float))
    return np.asarray(lon), np.asarray(lat)


def _ts(s: pd.Series) -> pd.Series:
    return pd.to_datetime(s, errors="coerce", format="mixed")


def _col(df: pd.DataFrame, *names: str) -> pd.Series:
    """First column that exists (schemas drift slightly across years)."""
    for n in names:
        if n in df.columns:
            return df[n]
    return pd.Series(pd.NA, index=df.index)


def _text(s: pd.Series, upper: bool = True) -> pd.Series:
    """Trim, collapse internal whitespace, optional upper-case; 'NULL'/'' -> NA."""
    s = s.astype("string").str.strip().str.replace(r"\s+", " ", regex=True)
    s = s.mask(s.str.upper().isin(["", "NULL", "NONE", "NAN"]))
    return s.str.upper() if upper else s


def _window() -> tuple[pd.Timestamp, pd.Timestamp]:
    ys = config.years()
    return pd.Timestamp("{}-01-01".format(min(ys))), pd.Timestamp("{}-01-01".format(max(ys) + 1))


# --------------------------------------------------------------------------- CFS
def clean_cfs(raw: pd.DataFrame) -> pd.DataFrame:
    n_raw = len(raw)
    df = pd.DataFrame(index=raw.index)
    df["item_id"] = normalize_item_id(_col(raw, "nopd_item"))
    df["type_code"] = _text(_col(raw, "type_", "type"))
    df["type_text"] = _text(_col(raw, "typetext"))
    df["priority"] = _text(_col(raw, "priority"))
    df["initial_type_code"] = _text(_col(raw, "initialtype"))
    df["initial_type_text"] = _text(_col(raw, "initialtypetext"))
    df["initial_priority"] = _text(_col(raw, "initialpriority"))
    for out, src in [("time_create", "timecreate"), ("time_dispatch", "timedispatch"),
                     ("time_arrive", "timearrive"), ("time_closed", "timeclosed")]:
        df[out] = _ts(_col(raw, src))
    df["disposition"] = _text(_col(raw, "disposition"))
    df["disposition_text"] = _text(_col(raw, "dispositiontext"))
    df["self_initiated"] = _col(raw, "selfinitiated").astype("string").str.strip().str.upper().eq("Y").fillna(False).astype(bool)
    df["beat"] = _text(_col(raw, "beat"))
    df["block_address"] = _text(_col(raw, "block_address"), upper=False)
    df["zip"] = _text(_col(raw, "zip"))
    df["police_district"] = pd.to_numeric(_col(raw, "policedistrict"), errors="coerce").astype("Int64")
    df.loc[~df["police_district"].between(1, 8).fillna(False), "police_district"] = pd.NA
    for c in [c for c in raw.columns if c.startswith("region_")]:
        df[c] = raw[c]
    df["source_year"] = _col(raw, "source_year")

    # --- row filters (each logged)
    ok = df["item_id"].str.match(ITEM_RE.pattern).fillna(False)
    log_step("cfs", "drop invalid/missing item number", len(df), int(ok.sum()), "must match [A-Z]#######")
    df = df[ok]
    n = len(df)
    df = df.sort_values("time_closed", na_position="first").drop_duplicates("item_id", keep="last")
    log_step("cfs", "drop duplicate item numbers", n, len(df), "same item in >1 row/table; keep latest close")
    n = len(df)
    df = df[df["time_create"].notna()]
    log_step("cfs", "drop missing create time", n, len(df))
    lo, hi = _window()
    n = len(df)
    df = df[(df["time_create"] >= lo) & (df["time_create"] < hi)]
    log_step("cfs", "drop create time outside study years", n, len(df), "{:%Y-%m-%d} to {:%Y-%m-%d}".format(lo, hi))
    n = len(df)
    df = df[~df["disposition"].isin(["TST"])]
    log_step("cfs", "drop test calls (disposition TST)", n, len(df))

    df["item_year"] = item_year(df["item_id"])
    df["item_year_mismatch"] = df["item_year"] != df["time_create"].dt.year

    # District / zone / subzone from beat (NOPD thinks in these units - Ryan)
    parts = df["beat"].str.extract(config.params()["cfs"]["beat_regex"])
    df["beat_district"] = pd.to_numeric(parts["district"], errors="coerce").astype("Int64")
    df["zone"] = parts["district"] + parts["zone"]
    df["subzone"] = df["beat"].where(parts["subzone"].notna())
    # Fill missing police_district from the beat
    df["police_district"] = df["police_district"].fillna(df["beat_district"].where(df["beat_district"].between(1, 8)))

    # Coordinates: Socrata point first, fall back to State Plane mapx/mapy
    r = raw.loc[df.index]
    lon = pd.to_numeric(_col(r, "location_lon"), errors="coerce")
    lat = pd.to_numeric(_col(r, "location_lat"), errors="coerce")
    ok = in_bbox(lat, lon)
    sp_lon, sp_lat = state_plane_to_lonlat(_col(r, "mapx"), _col(r, "mapy"))
    sp_lon, sp_lat = pd.Series(sp_lon, index=r.index), pd.Series(sp_lat, index=r.index)
    sp_ok = in_bbox(sp_lat, sp_lon)
    df["lon"] = lon.where(ok, sp_lon.where(sp_ok))
    df["lat"] = lat.where(ok, sp_lat.where(sp_ok))
    df["coord_source"] = np.select([ok, sp_ok], ["point", "state_plane"], default="none")

    # Timestamps that run backwards or past a day are data-entry errors, not slow responses
    for c in ("time_dispatch", "time_arrive", "time_closed"):
        bad = (df[c] < df["time_create"]) | (df[c] - df["time_create"] > pd.Timedelta(days=7))
        df.loc[bad, c] = pd.NaT
    m = lambda a, b: (df[b] - df[a]).dt.total_seconds() / 60  # noqa: E731
    df["dispatch_delay_min"] = m("time_create", "time_dispatch")
    df["travel_min"] = m("time_dispatch", "time_arrive")
    df["response_min"] = m("time_create", "time_arrive")
    for c in ("dispatch_delay_min", "travel_min", "response_min"):
        df.loc[(df[c] < 0) | (df[c] > MAX_INTERVAL_MIN), c] = np.nan

    df["year"] = df["time_create"].dt.year.astype("Int64")
    df["month"] = df["time_create"].dt.month.astype("Int64")
    df["hour"] = df["time_create"].dt.hour.astype("Int64")
    df["dow"] = df["time_create"].dt.day_of_week.astype("Int64")
    df["date"] = df["time_create"].dt.normalize()
    df["is_night"] = (df["hour"] >= 18) | (df["hour"] < 6)

    df["at_police_facility"] = police_facility_blocks(df)
    log_step("cfs", "flag police-facility geocodes (kept, but no hex)", len(df), len(df),
             "{:,} calls on {} station/HQ/jail blocks".format(int(df["at_police_facility"].sum()),
                                                                df.loc[df["at_police_facility"], "block_address"].nunique()))

    log_step("cfs", "TOTAL", n_raw, len(df),
             "geocoded {:.1%}; state-plane fallback {:.2%}".format(
                 df["coord_source"].ne("none").mean(), df["coord_source"].eq("state_plane").mean()))
    print("[clean] CFS: {:,} -> {:,} rows; geocoded {:.1%}".format(n_raw, len(df), df["coord_source"].ne("none").mean()))
    return df.sort_values("time_create").reset_index(drop=True)


def police_facility_blocks(df: pd.DataFrame) -> pd.Series:
    """True for calls geocoded to a police station / HQ / jail block (see params cfs.facility)."""
    f = config.params()["cfs"].get("facility")
    if not f:
        return pd.Series(False, index=df.index)
    adm = df["type_text"].str.contains(f["admin_regex"], na=False, regex=True)
    g = adm.groupby(df["block_address"]).agg(["size", "mean"])
    blocks = g[(g["size"] >= f["min_calls"]) & (g["mean"] >= f["min_admin_share"])].index
    return df["block_address"].isin(blocks).fillna(False).astype(bool)


# --------------------------------------------------------------------------- EPR
def clean_epr_rows(raw: pd.DataFrame) -> pd.DataFrame:
    n_raw = len(raw)
    df = pd.DataFrame(index=raw.index)
    df["item_id"] = normalize_item_id(_col(raw, "item_number"))
    df["district"] = pd.to_numeric(_col(raw, "district"), errors="coerce").astype("Int64")
    df["block_address"] = _text(_col(raw, "location"), upper=False)
    df["disposition"] = _text(_col(raw, "disposition"))
    df["signal_type"] = _text(_col(raw, "signal_type"))
    df["signal_description"] = _text(_col(raw, "signal_description"))
    df["occurred_dt"] = _ts(_col(raw, "occurred_date_time"))
    df["charge_code"] = _text(_col(raw, "charge_code"))
    df["charge_description"] = _text(_col(raw, "charge_description"))
    df["report_type"] = _text(_col(raw, "report_type"), upper=False)
    df["persontype"] = _text(_col(raw, "persontype"))
    df["victim_fatal_status"] = _text(_col(raw, "victim_fatal_status"), upper=False)
    df["source_year"] = _col(raw, "source_year")

    ok = df["item_id"].str.match(ITEM_RE.pattern).fillna(False)
    log_step("epr", "drop invalid/missing item number", len(df), int(ok.sum()))
    df = df[ok]
    ys = config.years()
    df["item_year"] = item_year(df["item_id"])
    n = len(df)
    df = df[df["item_year"].between(min(ys), max(ys)).fillna(False)]
    log_step("epr", "drop item year outside study years", n, len(df),
             "suffix years like 2062/2091 are typos; pre-2019 items are old cases")
    n = len(df)
    exact = raw.loc[df.index].astype(str).duplicated()          # publisher artifact (huge in 2023-24)
    df = df[~exact.to_numpy()]
    log_step("epr", "drop exact duplicate raw rows", n, len(df), "identical in every published column")
    n = len(df)
    df = df.drop_duplicates()
    log_step("epr", "drop rows identical on kept fields", n, len(df),
             "differ only in person-level detail (race/age/offender id) the funnel doesn't use")
    lo, hi = _window()
    bad = (df["occurred_dt"] < lo - pd.DateOffset(years=5)) | (df["occurred_dt"] >= hi)
    df.loc[bad, "occurred_dt"] = pd.NaT
    log_step("epr", "TOTAL (rows)", n_raw, len(df), "{} implausible occurred dates set to NaT".format(int(bad.sum())))
    return df.reset_index(drop=True)


def collapse_epr(rows: pd.DataFrame) -> pd.DataFrame:
    """One row per item number. Incident-report fields win over supplementals.

    has_incident_report is True if any row is an Incident Report, or if the item comes from a
    table with no report_type column (2019) - every EPR item starts with an incident report.
    """
    rows = rows.assign(_is_inc=rows["report_type"].eq("Incident Report").fillna(False),
                       _rt_known=rows["report_type"].notna())
    rows = rows.sort_values(["item_id", "_is_inc"], ascending=[True, False])
    first = rows.groupby("item_id", as_index=False).first()
    fatal = rows["victim_fatal_status"].astype("string").str.contains(r"^fatal", case=False, na=False)
    agg = rows.assign(_fatal=fatal).groupby("item_id").agg(
        epr_rows=("item_id", "size"),
        _any_inc=("_is_inc", "any"),
        report_type_known=("_rt_known", "any"),
        has_supplemental=("report_type", lambda s: s.eq("Supplemental Report").any()),
        n_charges=("charge_code", "nunique"),
        any_fatal=("_fatal", "any"),
        epr_years=("source_year", lambda s: ",".join(sorted({str(v) for v in s.dropna()}))),
    ).reset_index()
    agg["has_incident_report"] = agg["_any_inc"] | ~agg["report_type_known"]
    agg = agg.drop(columns="_any_inc")
    out = first[["item_id", "district", "block_address", "disposition", "signal_type",
                 "signal_description", "occurred_dt"]].merge(agg, on="item_id")
    out = out.rename(columns={"disposition": "epr_disposition", "district": "epr_district",
                              "block_address": "epr_block_address"})
    log_step("epr", "collapse to one row per item", len(rows), len(out))
    return out


# --------------------------------------------------------------------------- 311
def clean_311(raw: pd.DataFrame) -> pd.DataFrame:
    p = config.params()["service_311"]
    n_raw = len(raw)
    df = pd.DataFrame(index=raw.index)
    df["service_request"] = _text(_col(raw, "service_request"))
    df["request_type"] = _text(_col(raw, "request_type"), upper=False)
    df["request_reason"] = _text(_col(raw, "request_reason"), upper=False)
    df["date_created"] = _ts(_col(raw, "date_created"))
    df["date_modified"] = _ts(_col(raw, "date_modified"))
    df["date_closed"] = _ts(_col(raw, "case_close_date"))
    df["request_status"] = _text(_col(raw, "request_status"), upper=False)
    df["status"] = _text(_col(raw, "status"), upper=False)
    df["responsible_agency"] = _text(_col(raw, "responsible_agency"), upper=False)
    df["final_address"] = _text(_col(raw, "final_address"), upper=False)
    df["council_district"] = _text(_col(raw, "address_councildis"))
    df["lat"] = pd.to_numeric(_col(raw, "latitude", "geocoded_column_lat"), errors="coerce")
    df["lon"] = pd.to_numeric(_col(raw, "longitude", "geocoded_column_lon"), errors="coerce")

    n = len(df)
    df = df[df["service_request"].notna()]
    log_step("311", "drop missing service_request id", n, len(df))
    n = len(df)
    df = df.sort_values("date_modified", na_position="first").drop_duplicates("service_request", keep="last")
    log_step("311", "drop duplicate service_request ids", n, len(df), "keep latest modification")
    n = len(df)
    df = df[in_bbox(df["lat"], df["lon"])]
    log_step("311", "drop 0,0 / out-of-parish coordinates", n, len(df))
    n = len(df)
    df = df[~df["status"].isin(["Test"])]
    log_step("311", "drop test requests", n, len(df))
    print("[clean] 311: {:,} -> {:,} rows".format(n_raw, len(df)))

    lo, hi = _window()
    df["created_reliable"] = df["date_created"] >= pd.Timestamp(p["reliable_created_from"])
    df["in_study_window"] = df["created_reliable"] & (df["date_created"] >= lo) & (df["date_created"] < hi)
    df["is_duplicate"] = df["status"].isin(p["duplicate_status"])
    df["is_invalid"] = df["status"].isin(p["invalid_status"])
    text = df["request_reason"].fillna("")
    for name, pattern in p["conditions"].items():
        df["cond_{}".format(name)] = text.str.contains(pattern, case=False, regex=True)
    df["resolution_days"] = (df["date_closed"] - df["date_created"]).dt.total_seconds() / 86400
    df.loc[~df["created_reliable"] | (df["resolution_days"] < 0), "resolution_days"] = np.nan
    df["year"] = df["date_created"].dt.year.astype("Int64")
    df["month"] = df["date_created"].dt.month.astype("Int64")
    log_step("311", "TOTAL", n_raw, len(df),
             "{:.1%} in study window with reliable created date".format(df["in_study_window"].mean()))
    return df.sort_values("date_created").reset_index(drop=True)
