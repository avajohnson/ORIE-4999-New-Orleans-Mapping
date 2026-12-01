"""Website export: guard against sample data, cube schema, and the Python side of the JS parity
fixture (tests/fixtures/site/, read by site/tests/parity.test.mjs)."""

import json

import numpy as np
import pandas as pd
import pytest

from conftest import fake_311, fake_cfs, fake_epr
from nola import config, pipeline, site_export, socrata

FIX = config.ROOT / "tests" / "fixtures" / "site"
YEARS = [2023, 2024]


def _records(df):
    """DataFrame -> Socrata-JSON-like records (strings; nested location kept as a dict)."""
    out = []
    for r in df.to_dict(orient="records"):
        out.append({k: (v if isinstance(v, dict) else (None if pd.isna(v) else str(v))) for k, v in r.items()})
    return out


@pytest.fixture
def mini_pipeline(tmp_path, monkeypatch):
    dirs = {n: tmp_path / n for n in ("RAW", "METADATA", "INTERIM", "PROCESSED", "EXTERNAL", "FIGURES", "TABLES", "MAPS")}
    for n, d in dirs.items():
        monkeypatch.setattr(config, n, d)
    monkeypatch.setattr(config, "ALL_DIRS", list(dirs.values()))
    monkeypatch.setattr(config, "OUTPUTS", tmp_path)
    monkeypatch.setattr(pipeline, "P", dirs["PROCESSED"])
    monkeypatch.setattr(pipeline, "I", dirs["INTERIM"])
    monkeypatch.setattr(pipeline, "T", dirs["TABLES"])
    monkeypatch.setattr(config, "years", lambda: YEARS)
    config.ensure_dirs()
    raw = {"cfs": {}, "epr": {}}
    for i, y in enumerate(YEARS):
        cfs = fake_cfs(700, year=y, seed=10 + i)
        cfs.loc[3, "typetext"] = "SHOTSPOTTER- REPORTED GUNSHOTS"       # sensor, not resident
        cfs.loc[4, "disposition"] = "TST"                                # dropped
        cfs.loc[5, "nopd_item"] = cfs.loc[6, "nopd_item"]                # duplicate item
        cfs.loc[7, "policedistrict"] = "0"                               # filled from beat
        cfs.loc[8, "location"] = None                                    # state-plane fallback
        raw["cfs"][y] = cfs
        socrata._tidy(cfs.copy()).to_parquet(dirs["RAW"] / "calls_for_service_{}.parquet".format(y))
        epr = fake_epr(cfs, frac=0.45, seed=20 + i)
        raw["epr"][y] = epr
        epr.to_parquet(dirs["RAW"] / "epr_{}.parquet".format(y))
    s = fake_311(1500, seed=7)
    s.loc[2, "service_request"] = s.loc[3, "service_request"]           # duplicate id
    s.loc[9, "status"] = "Duplicate Request"
    raw["s311"] = s
    s.to_parquet(dirs["RAW"] / "service_311_all.parquet")
    for step in ("clean", "join", "h3", "calendar"):
        pipeline.main([step])
    return dirs, raw


def _cube_records(df, keys, metrics):
    d = df[keys + metrics].copy()
    d = d[(d[metrics] != 0).any(axis=1)]
    return sorted([[*(x if isinstance(x, str) else int(x) for x in r[:len(keys)]), *(round(float(v), 3) for v in r[len(keys):])]
                   for r in d.itertuples(index=False)], key=lambda r: [str(x) for x in r])


def test_parity_fixture_and_cubes(mini_pipeline):
    dirs, raw = mini_pipeline
    P, T = dirs["PROCESSED"], dirs["TABLES"]
    j = pd.read_parquet(P / "cfs_epr_h3.parquet")
    cal = pd.read_parquet(P / "calendar.parquet")
    d = site_export.cfs_frame(j, cal)
    sp = site_export.cfs_spatial(d).rename(columns={"h3_r9": "cell"})
    city = site_export.cfs_temporal(d, None)
    dist = site_export.cfs_temporal(d[d["police_district"].between(1, 8).fillna(False)], "police_district").rename(columns={"police_district": "p"})
    zone = site_export.cfs_temporal(d.dropna(subset=["zone"]), "zone").rename(columns={"zone": "p"})
    hex8 = site_export.cfs_temporal(d.dropna(subset=["h3_r8"]), "h3_r8").rename(columns={"h3_r8": "p"})

    s311 = pd.read_parquet(P / "s311_h3.parquet")
    lk = pd.read_csv(T / "hex_r9_to_nopd_district_zone.csv")
    ss = site_export.s311_frame(s311, cal)
    ss["police_district"] = ss["h3_r9"].map(dict(zip(lk["h3_r9"], lk["police_district"])))
    s_sp = site_export.s311_spatial(ss).rename(columns={"h3_r9": "cell"})
    s_city = site_export.s311_temporal(ss, None)

    # sanity on the Python side
    assert d["i"].eq(2).sum() >= 1                      # ShotSpotter became sensor-initiated
    assert set(sp.columns) >= {"cell", "y", "k", "t", "i", "d", *site_export.CFS_METRICS}
    assert (sp["rep"] <= sp["conf_obs"]).all() and (sp["conf"] <= sp["calls"]).all()

    m = site_export.CFS_METRICS
    tm = site_export.TEMPORAL_METRICS
    expected = {
        "cfs_spatial": _cube_records(sp, ["cell", "y", "k", "t", "i", "d"], m),
        "cfs_city": _cube_records(city, ["y", "k", "i", "d", "w", "h"], tm),
        "cfs_district": _cube_records(dist, ["p", "y", "k", "i", "d", "w", "h"], tm),
        "cfs_zone": _cube_records(zone, ["p", "i", "w", "h"], tm),
        "cfs_hex8": _cube_records(hex8, ["p", "i", "w", "h"], tm),
        "s311_spatial": _cube_records(s_sp, ["cell", "y", "k", "t", "d"], ["n", "dup", "res_sum", "res_n"]),
        "s311_city": _cube_records(s_city, ["y", "k", "d", "w", "h"], ["n"]),
    }
    cfg = site_export.site_config([])
    dims = {"category": site_export.categories(), "condition": site_export.CONDITIONS,
            "initiated_by": site_export.INITIATED}
    calx = {str(r.date.date()): int(v) for r, v in zip(cal.itertuples(), site_export.day_type(cal["date"], cal))}
    FIX.mkdir(parents=True, exist_ok=True)
    (FIX / "config.json").write_text(json.dumps({"config": cfg, "dims": dims, "years": YEARS,
                                                 "hex9_district": dict(zip(lk["h3_r9"], lk["police_district"].astype(int)))},
                                                default=str, indent=0))
    (FIX / "raw.json").write_text(json.dumps({
        "cfs": {str(y): _records(socrata._tidy(raw["cfs"][y].copy()).assign(location=raw["cfs"][y]["location"])) for y in YEARS},
        "epr": {str(y): _records(raw["epr"][y]) for y in YEARS},
        "s311": _records(raw["s311"]),
    }, default=str))
    (FIX / "expected.json").write_text(json.dumps({**expected, "day_type": calx}))
    assert len(expected["cfs_spatial"]) > 100 and len(expected["s311_spatial"]) > 100


def test_guard_refuses_sample(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "RAW", tmp_path / "raw")
    monkeypatch.setattr(config, "METADATA", tmp_path / "raw" / "metadata")
    (tmp_path / "raw" / "metadata").mkdir(parents=True)
    ds = config.datasets()
    for source in ("calls_for_service", "epr", "service_311"):
        for key, did in ds[source].items():
            pd.DataFrame({"a": range(20)}).to_parquet(tmp_path / "raw" / "{}_{}.parquet".format(source, key))
            (tmp_path / "raw" / "metadata" / "{}.json".format(did)).write_text(json.dumps(
                {"id": did, "columns": [{"cachedContents": {"non_null": 400000, "null": 0}}]}))
    with pytest.raises(SystemExit, match="sample"):
        site_export.guard_full_data()


def test_columnar_delta_roundtrip():
    df = pd.DataFrame({"c": [5, 2, 9, 2], "k": [1, 0, 3, 2], "calls": [1, 2, 3, 4]})
    out = site_export.columnar(df, ["c", "k", "calls"])
    c = np.cumsum(out["cols"]["c"])
    assert sorted(zip(c, out["cols"]["k"], out["cols"]["calls"])) == sorted(zip(df.c, df.k, df.calls))
    assert out["delta"] == ["c"]


def test_day_type_codes():
    cal = pd.DataFrame({"date": pd.to_datetime(["2024-07-04", "2024-07-06", "2024-07-08", "2024-07-09"]),
                        "any_event": [True, False, False, False], "any_confounder": [False, False, True, False]})
    assert site_export.day_type(cal["date"], cal).tolist() == [2, 1, 4, 0]
