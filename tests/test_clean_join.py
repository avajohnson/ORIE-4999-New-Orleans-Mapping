import pandas as pd

from conftest import fake_311, fake_cfs, fake_epr
from nola import clean
from nola.join import join_cfs_epr, match_rate_report
from nola.socrata import _tidy


def test_normalize_item_id():
    s = pd.Series(["A-00001-24", "a0000124 ", "K-12777-24", None])
    out = clean.normalize_item_id(s)
    assert out.iloc[0] == out.iloc[1] == "A0000124"
    assert out.iloc[2] == "K1277724"
    assert pd.isna(out.iloc[3])


def test_state_plane_lands_in_new_orleans():
    lon, lat = clean.state_plane_to_lonlat(pd.Series(["3680000"]), pd.Series(["530000"]))
    assert -90.2 < lon[0] < -89.9 and 29.9 < lat[0] < 30.0


def test_clean_cfs_coords_and_beats():
    raw = fake_cfs(500)
    df = clean.clean_cfs(_tidy(raw)).set_index("item_id")
    first = clean.normalize_item_id(raw["nopd_item"]).iloc[0]
    assert df.at[first, "coord_source"] == "state_plane"     # 0,0 point fell back to mapx/mapy
    assert df["coord_source"].ne("none").all()
    assert set(df["zone"].dropna()) <= {"7L", "2U", "1A", "8B"}
    assert (df["response_min"].dropna() == 15).all()
    assert df.index.str.match(clean.ITEM_RE.pattern).all()


def test_clean_cfs_drops_bad_rows_and_logs():
    raw = fake_cfs(300)
    raw.loc[1, "nopd_item"] = "BAD-ID"
    raw.loc[2, "nopd_item"] = raw.loc[3, "nopd_item"]                  # duplicate item number
    raw.loc[4, "timecreate"] = "2031-01-01T00:00:00.000"              # outside study years
    raw.loc[5, "disposition"] = "TST"
    raw.loc[6, "timearrive"] = "2000-01-01T00:00:00.000"              # arrival before create
    clean.CLEANING_LOG.clear()
    df = clean.clean_cfs(_tidy(raw))
    assert len(df) == 300 - 4
    log = clean.cleaning_log().set_index("step")
    assert log.at["drop invalid/missing item number", "rows_dropped"] == 1
    assert log.at["drop duplicate item numbers", "rows_dropped"] == 1
    assert log.at["drop create time outside study years", "rows_dropped"] == 1
    assert log.at["drop test calls (disposition TST)", "rows_dropped"] == 1
    assert (df["response_min"].dropna() >= 0).all()


def test_epr_2019_without_report_type_counts_as_incident_report():
    rows = pd.DataFrame({"item_number": ["A-00001-19", "A-00001-19", "B-00002-62"],
                         "disposition": "OPEN", "signal_type": "21", "source_year": 2019})
    items = clean.collapse_epr(clean.clean_epr_rows(rows))
    assert list(items["item_id"]) == ["A0000119"]                     # 2062 item-year dropped
    assert items["has_incident_report"].all()


def test_join_matches_hyphenated_epr_ids():
    raw = fake_cfs(800)
    cfs = clean.clean_cfs(_tidy(raw))
    items = clean.collapse_epr(clean.clean_epr_rows(fake_epr(raw, frac=0.5)))
    assert items["item_id"].is_unique
    j = join_cfs_epr(cfs, items)
    assert abs(j["has_epr"].mean() - 0.5) < 0.01
    rep = match_rate_report(j, items)
    assert rep["epr_in_cfs_by_year"]["match_rate"].iloc[0] == 1.0


def test_clean_311_drops_zero_coords_and_flags():
    s = clean.clean_311(fake_311(1000))
    assert len(s) <= 980 and (s["lat"] != 0).all()
    assert s["cond_streetlight"].any() and s["cond_illegal_dumping"].any() and s["cond_blight"].any()
    assert not s.loc[s["request_reason"] == "Pothole", ["cond_streetlight", "cond_blight"]].any().any()
