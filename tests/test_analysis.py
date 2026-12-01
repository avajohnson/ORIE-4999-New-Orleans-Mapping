"""Unit tests for the week 4-7 analysis modules (synthetic data, no network)."""

import h3
import numpy as np
import pandas as pd

from nola import underreport as ur
from nola.dedup import cfs_clusters, flag_prior_match
from nola.funnel import apply_crosswalk, funnel_plot_table
from nola.join import epr_coverage
from nola.spatial import gi_star, h3_weights, morans_i

C0 = h3.latlng_to_cell(29.95, -90.07, 9)


def test_crosswalk_new_cad_vocabulary_and_sensors():
    t = pd.Series(["SHOOTING (PD)", "ASSAULT W/WEAPON - SHOOTING (PD)", "RECLASS: MURDER BY SHOOOTING",
                   "SHOTSPOTTER- REPORTED GUNSHOTS", "ALARM: COMMERCIAL - BURGLARY", "CAD TEST",
                   "DISORDERLY CONDUCT", "RECOVERY OF REPORTED STOLEN VEHICLE"])
    assert apply_crosswalk(t)["category"].tolist() == [
        "shooting", "shooting", "shooting", "shotspotter", "alarm", "test", "disturbance", "admin"]


def test_epr_coverage_flags_unpublished_months():
    months = pd.date_range("2025-01-01", periods=6, freq="MS")
    rows = []
    for i, m in enumerate(months):
        matched = 0.05 if i in (0, 5) else 0.7          # months 0 and 5 have no EPR
        for k in range(100):
            rows.append({"time_create": m + pd.Timedelta(hours=k), "disposition": "RTF", "has_epr": k < matched * 100})
    obs, tab = epr_coverage(pd.DataFrame(rows))
    assert tab["report_observed"].tolist() == [False, True, True, True, True, False]
    assert obs.sum() == 400


def _call(item, t, cell=C0, cat="shots_fired", self_init=False, disp="NAT"):
    return {"item_id": item, "time_create": pd.Timestamp(t), "h3_r9": cell, "h3_r8": h3.cell_to_parent(cell, 8),
            "category": cat, "self_initiated": self_init, "disposition": disp, "police_district": 1}


def test_link_calls_counts_neighbors_excludes_anchor_and_placebo():
    nb = [c for c in h3.grid_ring(C0, 1)][0]
    far = [c for c in h3.grid_ring(C0, 3)][0]
    anchor = _call("S1", "2024-05-01 22:00", cat="shooting")
    calls = pd.DataFrame([
        anchor,
        _call("A", "2024-05-01 21:58"),                  # same cell, in window
        _call("B", "2024-05-01 22:10", cell=nb),         # adjacent cell, in window
        _call("C", "2024-05-01 22:12", disp="DUP"),      # CAD duplicate still counts as a caller
        _call("D", "2024-05-01 23:30"),                  # outside window
        _call("E", "2024-05-01 22:05", cell=far),        # too far
        _call("F", "2024-05-08 22:03"),                  # +7 days, same hour -> placebo
    ])
    linked = ur.link_calls(pd.DataFrame([anchor]), calls, k=1, before_min=15, after_min=15)
    assert linked["linked_calls"].iloc[0] == 3
    assert linked["placebo_calls"].iloc[0] == 1 / 4      # one hit across 4 shifted windows


def test_hex_underreporting_flags_quiet_hex():
    rng = np.random.default_rng(0)
    rows = []
    for h in range(30):
        cell = h3.latlng_to_cell(29.85 + h * 0.03, -90.0, 8)            # well-separated hexes
        rate = 0.2 if h == 0 else 3.0
        for _ in range(12):
            rows.append({"item_id": "x", "h3_r8": cell, "police_district": 1,
                         "linked_calls": rng.poisson(rate), "placebo_calls": 0.1})
    quiet = h3.latlng_to_cell(29.85, -90.0, 8)
    g = ur.hex_underreporting(pd.DataFrame(rows), cell="h3_r8")
    assert g.iloc[0]["h3_r8"] == quiet and g.iloc[0]["flag_low_response"]
    assert g["flag_low_response"].sum() <= 2               # at most one chance flag among 29 normal hexes


def test_funnel_plot_limits_widen_for_small_units():
    rng = np.random.default_rng(1)
    n = np.r_[[100, 10, 30], rng.integers(80, 200, 30)]
    k = np.r_[[40, 4, 1], rng.binomial(n[3:], 0.4)]
    g = pd.DataFrame({"u": list("abc") + ["u{}".format(i) for i in range(30)], "k": k, "n": n})
    d = funnel_plot_table(g, "k", "n", "u", min_den=1).set_index("u")
    assert d.at["b", "hi_95"] - d.at["b", "lo_95"] > d.at["a", "hi_95"] - d.at["a", "lo_95"]
    assert d.at["c", "outlier"].startswith("low")


def test_h3_weights_and_hotspot_detects_cluster():
    cells = list(h3.grid_disk(C0, 6))
    hot = set(h3.grid_disk(C0, 1))
    y = pd.Series([10.0 if c in hot else 1.0 for c in cells], index=cells)
    w = h3_weights(cells)
    assert w.cardinalities[C0] == 6
    assert morans_i(y, w)["I"] > 0.3
    g = gi_star(y, w).set_index("cell")
    assert g.at[C0, "hotspot"] == "hot"


def test_dedup_window_and_cfs_clusters():
    nb = list(h3.grid_ring(C0, 1))[0]
    df = pd.DataFrame({
        "service_request": ["1", "2", "3", "4"],
        "request_reason": ["Pothole", "Pothole", "Pothole", "Streetlight"],
        "h3_r9": [C0, nb, C0, C0],
        "date_created": pd.to_datetime(["2024-01-01 08:00", "2024-01-01 09:00", "2024-01-03 08:00", "2024-01-01 08:30"]),
    })
    f = flag_prior_match(df, window_hours=2, k=1)
    assert f.to_dict() == {"1": False, "2": True, "3": False, "4": False}
    calls = pd.DataFrame([_call("A", "2024-01-01 08:00", cat="disturbance"),
                          _call("B", "2024-01-01 08:20", cat="disturbance", disp="DUP"),
                          _call("C", "2024-01-01 08:35", cat="disturbance"),
                          _call("D", "2024-01-01 12:00", cat="disturbance")])
    cl = cfs_clusters(calls.assign(type_text="X", block_address="1XX MAIN"), window_min=30, k=0).set_index("item_id")
    assert cl.loc[["A", "B", "C"], "cluster_id"].nunique() == 1 and cl.at["A", "cluster_size"] == 3
    assert cl.at["D", "cluster_size"] == 1


def test_two_shooting_anchors_do_not_count_each_other():
    a1 = _call("S1", "2024-05-01 22:00", cat="shooting")
    a2 = _call("S2", "2024-05-01 22:01", cat="shooting")          # second victim, same event
    j = pd.DataFrame([a1, a2, _call("A", "2024-05-01 22:03")])
    anchors = pd.DataFrame([a1, a2])
    linked = ur.link_calls(anchors, ur.gunfire_calls(j, anchors), k=0, before_min=15, after_min=15)
    assert linked["linked_calls"].tolist() == [1, 1]
