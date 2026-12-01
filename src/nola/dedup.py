"""Spatiotemporal duplicate flagging on H3 cells.

Rule: a record is flagged as a likely duplicate if an *earlier* record with the same key (311:
request reason or type; CFS: call category or type text) exists in the same or a k-ring-adjacent
H3 cell within `window` hours. 311 adds an optional condition that the earlier request was still
open when the new one arrived (people re-report what hasn't been fixed).

Labels used for scoring:
- 311: status 'Duplicate Request' / 'Duplicate Case' (~37K labeled by the city).
- CFS: disposition 'DUP' (CAD 'duplicate item').

TODOs covered
- Tune the dedup rule on 311 and report precision and recall -> evaluate(), tune_311()
- Apply dedup to Calls for Service; hand-check 100 clusters  -> evaluate_cfs(), cfs_clusters(),
                                                                 hand_check_sample()

Caveat for Comms: CFS is incident-level, so true call-level dedup needs OPCD call logs. CAD
already folds most repeat callers into one item; DUP items are the ones it didn't fold.
"""

from __future__ import annotations

import h3
import numpy as np
import pandas as pd


def _cells(df: pd.DataFrame, res: int) -> pd.Series:
    """h3 cell at `res`, reusing h3_r9 parents/children where possible."""
    col = "h3_r{}".format(res)
    if col in df:
        return df[col]
    if res < 9 and "h3_r9" in df:
        return df["h3_r9"].map(lambda c: h3.cell_to_parent(c, res) if isinstance(c, str) else None)
    return pd.Series([h3.latlng_to_cell(a, b, res) if pd.notna(a) and pd.notna(b) else None
                      for a, b in zip(df["lat"], df["lon"])], index=df.index)


def nearest_prior(df: pd.DataFrame, k: int, key: str = "request_reason", cell: str = "h3_r9",
                  ts: str = "date_created", id_col: str = "service_request",
                  close_col: str | None = "date_closed", max_hours: float | None = None) -> pd.DataFrame:
    """For each record and each cell of its k-ring: the nearest earlier record with the same key.

    One merge serves every window: returns long rows (id, gap_h, prior_open) - a record is flagged
    for window w if any of its rows has gap_h <= w (and prior_open, if required).
    """
    use_close = close_col is not None and close_col in df
    cols = [id_col, key, cell, ts] + ([close_col] if use_close else [])
    base = df[cols].dropna(subset=[id_col, key, cell, ts]).copy()
    base[id_col] = base[id_col].astype(str)
    left = base[[id_col, key, cell, ts]].assign(
        ring=base[cell].map(lambda c: list(h3.grid_disk(c, k)))).explode("ring")
    right = base.rename(columns={cell: "ring", ts: "prior_ts", id_col: "prior_id"})
    if use_close:
        right = right.rename(columns={close_col: "prior_closed"})
    m = pd.merge_asof(
        left.sort_values(ts), right.sort_values("prior_ts"),
        left_on=ts, right_on="prior_ts", by=["ring", key], direction="backward",
        tolerance=pd.Timedelta(hours=max_hours) if max_hours else None, allow_exact_matches=False,
    )
    m = m[m["prior_id"].notna() & m["prior_id"].ne(m[id_col])]
    out = pd.DataFrame({id_col: m[id_col].to_numpy(),
                        "gap_h": ((m[ts] - m["prior_ts"]).dt.total_seconds() / 3600).to_numpy()})
    out["prior_open"] = (m["prior_closed"].isna() | (m["prior_closed"] > m[ts])).to_numpy() if use_close else True
    return out


def flags_from_prior(prior: pd.DataFrame, window_hours: float, index: pd.Index, id_col: str = "service_request",
                     require_open: bool = False) -> pd.Series:
    hit = prior["gap_h"] <= window_hours
    if require_open:
        hit &= prior["prior_open"]
    f = hit.groupby(prior[id_col]).any()
    return f.reindex(index, fill_value=False).astype(bool)


def flag_prior_match(df: pd.DataFrame, window_hours: float, k: int, key: str = "request_reason",
                     cell: str = "h3_r9", ts: str = "date_created", id_col: str = "service_request",
                     require_open: bool = False, close_col: str = "date_closed") -> pd.Series:
    """True if an earlier record with the same key in the same/adjacent cell is within the window
    (and, if require_open, was still open when the new one arrived)."""
    prior = nearest_prior(df, k, key, cell, ts, id_col, close_col if require_open else None, window_hours)
    ids = pd.Index(df[id_col].dropna().astype(str).unique())
    return flags_from_prior(prior, window_hours, ids, id_col, require_open).rename("flagged")


def _score(pred: pd.Series, truth: pd.Series) -> dict:
    tp = int((pred & truth).sum())
    fp = int((pred & ~truth).sum())
    fn = int((~pred & truth).sum())
    prec = tp / (tp + fp) if tp + fp else float("nan")
    rec = tp / (tp + fn) if tp + fn else float("nan")
    f1 = 2 * prec * rec / (prec + rec) if prec and rec else float("nan")
    return {"tp": tp, "fp": fp, "fn": fn, "precision": prec, "recall": rec, "f1": f1,
            "flag_rate": float(pred.mean()), "label_rate": float(truth.mean())}


def evaluate(df: pd.DataFrame, windows, ks, key: str = "request_reason", res: int = 9,
             open_opts=(False,)) -> pd.DataFrame:
    """311 grid over ring size x window (x require_open). Scored on reliable-date, non-invalid requests."""
    d = df[df["created_reliable"] & ~df["is_invalid"]].copy()
    d["service_request"] = d["service_request"].astype(str)
    d = d.drop_duplicates("service_request")
    d["_cell"] = _cells(d, res)
    truth = d.set_index("service_request")["is_duplicate"].astype(bool)
    rows = []
    for k in ks:
        prior = nearest_prior(d, k, key, "_cell", max_hours=max(windows))
        for ro in open_opts:
            for w in windows:
                pred = flags_from_prior(prior, w, truth.index, require_open=ro)
                rows.append({"key": key, "res": res, "ring_k": k, "window_hours": w,
                             "require_open": ro, **_score(pred, truth)})
    return pd.DataFrame(rows).sort_values("f1", ascending=False)


def tune_311(df: pd.DataFrame, windows, ks, keys=("request_reason", "request_type"), res_list=(9, 10, 11),
             open_opts=(False, True)) -> pd.DataFrame:
    """Full grid: key x resolution x ring x window x require_open."""
    parts = []
    for key in keys:
        for res in res_list:
            parts.append(evaluate(df, windows, ks, key=key, res=res, open_opts=open_opts))
    return pd.concat(parts, ignore_index=True).sort_values("f1", ascending=False)


def by_reason_performance(df: pd.DataFrame, rule: dict, top: int = 15) -> pd.DataFrame:
    """Precision/recall of the chosen rule for the most common request reasons."""
    d = df[df["created_reliable"] & ~df["is_invalid"]].copy()
    d["service_request"] = d["service_request"].astype(str)
    d["_cell"] = _cells(d, int(rule["res"]))
    pred = flag_prior_match(d, rule["window_hours"], int(rule["ring_k"]), key=rule["key"], cell="_cell",
                            require_open=bool(rule["require_open"]))
    d = d.drop_duplicates("service_request").set_index("service_request")
    d["pred"] = pred.reindex(d.index, fill_value=False).astype(bool)
    rows = []
    for reason, g in d.groupby("request_reason"):
        rows.append({"request_reason": reason, "n": len(g), **_score(g["pred"], g["is_duplicate"].astype(bool))})
    return pd.DataFrame(rows).sort_values("n", ascending=False).head(top)


# --------------------------------------------------------------------------- CFS
def evaluate_cfs(j: pd.DataFrame, windows_min, ks, keys=("category", "type_text"), res: int = 9) -> pd.DataFrame:
    """Score the rule against CAD's own DUP disposition (resident-initiated calls only)."""
    d = j[~j["self_initiated"] & j["h3_r9"].notna() & ~j["disposition"].isin(["VOI", "TST"])].copy()
    d["_cell"] = _cells(d, res)
    truth = d.set_index("item_id")["disposition"].eq("DUP")
    rows = []
    for key in keys:
        for k in ks:
            prior = nearest_prior(d, k, key, "_cell", ts="time_create", id_col="item_id", close_col=None,
                                  max_hours=max(windows_min) / 60)
            for w in windows_min:
                pred = flags_from_prior(prior, w / 60, truth.index, id_col="item_id")
                rows.append({"key": key, "res": res, "ring_k": k, "window_min": w, **_score(pred, truth)})
    return pd.DataFrame(rows).sort_values("f1", ascending=False)


def cfs_clusters(j: pd.DataFrame, window_min: float, k: int, key: str = "category", res: int = 9) -> pd.DataFrame:
    """Chain-link resident calls into clusters: a call joins the cluster of the nearest earlier
    call with the same key in the same/adjacent cell within the window. Returns one row per call
    with cluster_id and cluster_size."""
    d = j[~j["self_initiated"] & j["h3_r9"].notna() & ~j["disposition"].isin(["VOI", "TST"])].copy()
    d["_cell"] = _cells(d, res)
    base = d[["item_id", key, "_cell", "time_create"]].dropna()
    left = base.assign(ring=base["_cell"].map(lambda c: list(h3.grid_disk(c, k)))).explode("ring")
    right = base.rename(columns={"_cell": "ring", "time_create": "prior_ts", "item_id": "prior_id"})
    m = pd.merge_asof(left.sort_values("time_create"), right.sort_values("prior_ts"), left_on="time_create",
                      right_on="prior_ts", by=["ring", key], direction="backward",
                      tolerance=pd.Timedelta(minutes=window_min), allow_exact_matches=False)
    m = m[m["prior_id"].notna() & m["prior_id"].ne(m["item_id"])]
    # nearest prior per call
    m = m.sort_values("prior_ts").groupby("item_id").tail(1)
    parent = dict(zip(m["item_id"], m["prior_id"]))

    def root(x):
        seen = 0
        while x in parent and seen < 10_000:
            x = parent[x]
            seen += 1
        return x

    d["cluster_id"] = d["item_id"].map(root)
    d["cluster_size"] = d.groupby("cluster_id")["item_id"].transform("size")
    d["cluster_order"] = d.groupby("cluster_id")["time_create"].rank(method="first").astype(int)
    return d.drop(columns="_cell")


def hand_check_sample(clusters: pd.DataFrame, n: int = 100, seed: int = 0) -> pd.DataFrame:
    """Sample n multi-call clusters for manual review. One row per call, blank columns to fill in.

    Auto-checks (to speed up the human pass, not replace it):
    - auto_same_block: every call in the cluster shares the block address
    - auto_has_cad_dup: at least one follow-on call is CAD-labeled DUP
    - auto_minutes_span: first-to-last call minutes
    """
    multi = clusters[clusters["cluster_size"] > 1]
    ids = pd.Series(multi["cluster_id"].unique())
    pick = ids.sample(min(n, len(ids)), random_state=seed)
    s = multi[multi["cluster_id"].isin(pick)].sort_values(["cluster_id", "time_create"]).copy()
    g = s.groupby("cluster_id")
    s["auto_same_block"] = g["block_address"].transform(lambda x: x.nunique() == 1)
    s["auto_has_cad_dup"] = g["disposition"].transform(lambda x: x.iloc[1:].eq("DUP").any())
    s["auto_minutes_span"] = g["time_create"].transform(lambda x: (x.max() - x.min()).total_seconds() / 60).round(1)
    s["reviewer_same_incident"] = ""     # Y / N / ? - fill in by hand
    s["reviewer_notes"] = ""
    cols = ["cluster_id", "cluster_size", "cluster_order", "item_id", "time_create", "type_text", "category",
            "priority", "disposition", "block_address", "police_district", "h3_r9", "auto_same_block",
            "auto_has_cad_dup", "auto_minutes_span", "reviewer_same_incident", "reviewer_notes"]
    return s[[c for c in cols if c in s.columns]]


def hand_check_summary(sample: pd.DataFrame) -> pd.DataFrame:
    if sample.empty:
        return pd.DataFrame([{"clusters": 0, "calls": 0}])
    for c in ("auto_same_block", "auto_has_cad_dup"):
        sample = sample.assign(**{c: sample[c].astype(str).str.lower().eq("true")})
    sample = sample.assign(cluster_size=pd.to_numeric(sample["cluster_size"]),
                           auto_minutes_span=pd.to_numeric(sample["auto_minutes_span"]))
    g = sample.groupby("cluster_id").agg(size=("cluster_size", "first"), same_block=("auto_same_block", "first"),
                                         has_dup=("auto_has_cad_dup", "first"), span=("auto_minutes_span", "first"))
    return pd.DataFrame([{
        "clusters": len(g), "calls": int(g["size"].sum()), "median_size": float(g["size"].median()),
        "share_same_block": float(g["same_block"].mean()), "share_with_cad_dup": float(g["has_dup"].mean()),
        "share_same_block_or_dup": float((g["same_block"] | g["has_dup"]).mean()),
        "median_span_min": float(g["span"].median()),
        "reviewed_by_hand": int((sample["reviewer_same_incident"].fillna("").astype(str).str.len() > 0).groupby(sample["cluster_id"]).any().sum()),
    }])


def flag_counts(pred: pd.Series) -> dict:
    return {"flagged": int(pred.sum()), "n": int(len(pred)), "rate": float(np.mean(pred))}
