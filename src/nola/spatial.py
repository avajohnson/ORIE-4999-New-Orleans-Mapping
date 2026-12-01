"""Spatial statistics on H3 hexes: weights from H3 neighbor rings, Moran's I, Getis-Ord Gi*,
and a spatial-lag model for residual checks.

TODOs covered
- Moran's I and Gi* hotspot analysis                         -> morans_i(), gi_star()
- Spatial checks on model residuals; spatial lag model       -> residual_moran(), spatial_lag_model()
- Robustness checks across H3 resolutions                    -> (called per resolution from pipeline)

Weights come straight from H3 topology: hex i and j are neighbors if j is in grid_disk(i, k).
Hexes are equal-area, so no boundary-shape distortion (unlike tracts or police zones).
"""

from __future__ import annotations

import warnings

import h3
import numpy as np
import pandas as pd


def h3_weights(cells, k: int = 1, transform: str = "R"):
    """libpysal W where neighbors are the other cells of grid_disk(cell, k) present in `cells`."""
    from libpysal.weights import W

    cells = list(cells)
    present = set(cells)
    neigh = {c: [n for n in h3.grid_disk(c, k) if n != c and n in present] for c in cells}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")      # islands are fine; they just get no lag
        w = W(neigh, id_order=cells, silence_warnings=True)
    w.transform = transform
    return w


def morans_i(y: pd.Series, w, permutations: int = 999, seed: int = 0) -> dict:
    from esda.moran import Moran

    np.random.seed(seed)
    m = Moran(np.asarray(y, float), w, permutations=permutations)
    return {"I": m.I, "EI": m.EI, "z_norm": m.z_norm, "p_norm": m.p_norm, "p_sim": m.p_sim,
            "n": int(w.n), "islands": len(w.islands)}


def gi_star(y: pd.Series, w, alpha: float = 0.05, permutations: int = 999, seed: int = 0) -> pd.DataFrame:
    """Getis-Ord Gi* per hex. Classes use a Benjamini-Hochberg FDR cut on the permutation p-values."""
    from esda.getisord import G_Local

    np.random.seed(seed)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        g = G_Local(np.asarray(y, float), w, transform="R", permutations=permutations, star=True)
    p = np.asarray(g.p_sim, float)
    z = np.asarray(g.Zs, float)
    # Benjamini-Hochberg
    order = np.argsort(p)
    ranked = p[order] * len(p) / (np.arange(len(p)) + 1)
    q = np.minimum.accumulate(ranked[::-1])[::-1]
    qv = np.empty_like(q)
    qv[order] = np.minimum(q, 1)
    cls = np.where(qv < alpha, np.where(z > 0, "hot", "cold"), "ns")
    cls_raw = np.where(p < alpha, np.where(z > 0, "hot", "cold"), "ns")
    return pd.DataFrame({"cell": w.id_order, "gi_z": z, "gi_p_sim": p, "gi_q_fdr": qv,
                         "hotspot": cls, "hotspot_unadjusted": cls_raw})


def hotspot_table(df: pd.DataFrame, cell_col: str, value_cols: list[str], k: int = 1,
                  alpha: float = 0.05) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Run Moran's I + Gi* for each value column. Returns (global summary, per-hex wide table)."""
    d = df.dropna(subset=[cell_col]).drop_duplicates(cell_col).set_index(cell_col)
    rows, per_hex = [], pd.DataFrame(index=d.index)
    for col in value_cols:
        y = d[col].dropna()
        if len(y) < 30 or y.nunique() < 3:
            continue
        w = h3_weights(y.index, k=k)
        if w.islands:                      # isolated hexes can't be part of a cluster
            y = y.drop(index=w.islands)
            w = h3_weights(y.index, k=k)
        m = morans_i(y, w)
        rows.append({"variable": col, "k": k, **m})
        g = gi_star(y, w, alpha=alpha).set_index("cell")
        per_hex["{}_gi_z".format(col)] = g["gi_z"]
        per_hex["{}_gi_q".format(col)] = g["gi_q_fdr"]
        per_hex["{}_hotspot".format(col)] = g["hotspot"]
    return pd.DataFrame(rows), per_hex.reset_index().rename(columns={"index": cell_col})


def residual_moran(resid: pd.Series, cells: pd.Series, k: int = 1) -> dict:
    """Moran's I of model residuals on the H3 neighbor graph (cells aligned to resid)."""
    r = pd.Series(np.asarray(resid, float), index=list(cells))
    r = r[~r.index.duplicated()]
    w = h3_weights(r.index, k=k)
    if w.islands:
        r = r.drop(index=w.islands)
        w = h3_weights(r.index, k=k)
    return morans_i(r, w)


def spatial_lag(values: pd.Series, k: int = 1) -> pd.Series:
    """Row-standardized neighbor average of a hex-indexed Series (islands -> 0)."""
    from libpysal.weights import lag_spatial

    w = h3_weights(values.index, k=k)
    return pd.Series(lag_spatial(w, values.to_numpy(float)), index=values.index)


def spatial_lag_model(df: pd.DataFrame, y: str, x: list[str], cell_col: str, k: int = 1) -> pd.DataFrame:
    """ML spatial-lag model y = rho*Wy + Xb + e (spreg). Returns a tidy coefficient table."""
    from spreg import ML_Lag

    d = df.dropna(subset=[y, *x, cell_col]).drop_duplicates(cell_col)
    w = h3_weights(d[cell_col], k=k)
    if w.islands:
        keep = ~d[cell_col].isin(w.islands)
        d = d[keep]
        w = h3_weights(d[cell_col], k=k)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        m = ML_Lag(d[[y]].to_numpy(float), d[x].to_numpy(float), w=w, name_y=y, name_x=x,
                   name_w="h3_k{}".format(k))
    names = list(m.name_x)
    if len(names) < len(np.ravel(m.betas)):     # older spreg versions don't list the lag term
        names.append("W_" + y)
    z = [t[0] for t in m.z_stat]
    p = [t[1] for t in m.z_stat]
    out = pd.DataFrame({"term": names, "coef": np.ravel(m.betas), "se": np.ravel(m.std_err),
                        "z": z, "p_value": p})
    out.attrs.update({"rho": float(m.rho), "pr2": float(m.pr2), "aic": float(m.aic), "n": int(m.n)})
    return out
