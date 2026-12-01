"""Under-reporting test (Ryan's gunshot example), with a placebo.

Idea: every confirmed shooting is an event that residents nearby *could* call about. Count the
resident-initiated gunfire calls (shots fired / shooting, including calls CAD closed as DUP -
those are extra callers) that land in the same or adjacent H3 cell within a short window around
the shooting. Areas where shootings draw few calls are candidate "normalized" areas.

Placebo: the same ring, the same time of day, shifted +/- 7 and 14 days. That measures the
background rate of gunfire calls at that place and hour when no confirmed shooting happened, so
excess = observed - placebo is the response *caused by* the shooting. A permutation placebo
(shuffle shootings across hexes within a police district) tests whether the between-hex
spread in calls per shooting is larger than chance.

TODOs covered
- Build neighbor and time windows that link shots-fired calls to shootings  -> link_calls(),
                                                                               choose_window()
- Under-reporting test with placebo                                          -> hex_underreporting(),
                                                                               permutation_placebo()
- Repeat for property crime (burglary reports vs resident calls)             -> property_underreporting()
"""

from __future__ import annotations

import h3
import numpy as np
import pandas as pd
from scipy import stats

from .funnel import eb_beta_binomial

GUNFIRE_CATS = ("shots_fired", "shooting")
PLACEBO_SHIFTS_DAYS = (-14, -7, 7, 14)


def shootings(j: pd.DataFrame) -> pd.DataFrame:
    """Confirmed shootings: CFS 'BY SHOOTING' calls that were confirmed or produced a report.

    One anchor per item; calls CAD itself marked DUP/VOI are not anchors.
    """
    s = j[(j["category"] == "shooting") & j["stage_call"]
          & (j["stage_confirmed"] | j["has_epr"]) & j["h3_r9"].notna()]
    return s


def gunfire_calls(j: pd.DataFrame, anchors: pd.DataFrame | None = None) -> pd.DataFrame:
    """Resident-initiated gunfire calls, *including* DUP (extra callers about the same event).

    Other confirmed shootings (anchors) are left out: two victims of one event are two anchors,
    and each would otherwise count the other as a resident call.
    """
    c = j[j["category"].isin(GUNFIRE_CATS) & ~j["self_initiated"] & j["h3_r9"].notna()
          & ~j["disposition"].isin(["VOI", "TST"])]
    if anchors is not None:
        c = c[~c["item_id"].isin(anchors["item_id"])]
    return c


def _count_near(anchors: pd.DataFrame, calls: pd.DataFrame, k: int, before_min: float, after_min: float,
                shift_days: float = 0.0, cell: str = "h3_r9") -> np.ndarray:
    """For each anchor, count calls in grid_disk(cell, k) within [t-before, t+after] (+shift)."""
    by_cell = {c: g["time_create"].sort_values().to_numpy() for c, g in calls.groupby(cell)}
    ids_by_cell = {c: g.sort_values("time_create")["item_id"].to_numpy() for c, g in calls.groupby(cell)}
    out = np.zeros(len(anchors), dtype=int)
    shift = np.timedelta64(int(shift_days * 86400), "s")
    lo_d, hi_d = np.timedelta64(int(before_min * 60), "s"), np.timedelta64(int(after_min * 60), "s")
    for i, (c, t, item) in enumerate(zip(anchors[cell], anchors["time_create"].to_numpy(), anchors["item_id"])):
        t = t + shift
        n = 0
        for nb in h3.grid_disk(c, k):
            arr = by_cell.get(nb)
            if arr is None:
                continue
            a, b = np.searchsorted(arr, t - lo_d, "left"), np.searchsorted(arr, t + hi_d, "right")
            n += b - a
            if shift_days == 0 and b > a:
                n -= int((ids_by_cell[nb][a:b] == item).sum())   # don't count the anchor itself
        out[i] = n
    return out


def link_calls(anchors: pd.DataFrame, calls: pd.DataFrame, k: int, before_min: float,
               after_min: float) -> pd.DataFrame:
    """Observed and placebo (mean over shifted windows) call counts per anchor."""
    obs = _count_near(anchors, calls, k, before_min, after_min)
    plac = np.mean([_count_near(anchors, calls, k, before_min, after_min, s) for s in PLACEBO_SHIFTS_DAYS], axis=0)
    return anchors.assign(linked_calls=obs, placebo_calls=plac, excess_calls=obs - plac)


def choose_window(anchors: pd.DataFrame, calls: pd.DataFrame, ks=(0, 1, 2),
                  windows=((15, 15), (30, 30), (60, 30), (60, 60), (120, 60)),
                  max_placebo_share: float = 0.02) -> pd.DataFrame:
    """Grid over ring size and window. Signal = excess calls per shooting; noise = placebo.

    Bigger windows catch more true calls (block masking can put a caller one hex over) but also
    more background. Rule: among windows whose placebo calls are <= max_placebo_share of linked
    calls, take the one with the most excess calls per shooting (first row of the result).
    snr = excess / sqrt(placebo) is reported for reference.
    """
    rows = []
    for k in ks:
        for before, after in windows:
            lk = link_calls(anchors, calls, k, before, after)
            m_obs, m_pl = lk["linked_calls"].mean(), lk["placebo_calls"].mean()
            rows.append({"ring_k": k, "before_min": before, "after_min": after,
                         "mean_linked": m_obs, "mean_placebo": m_pl, "mean_excess": m_obs - m_pl,
                         "share_with_any_linked": (lk["linked_calls"] > 0).mean(),
                         "snr": (m_obs - m_pl) / np.sqrt(max(m_pl, 1e-3)),
                         "placebo_share_of_linked": m_pl / m_obs if m_obs else np.nan})
    g = pd.DataFrame(rows)
    g["eligible"] = g["placebo_share_of_linked"] <= max_placebo_share
    return g.sort_values(["eligible", "mean_excess"], ascending=[False, False])


def _gamma_poisson_eb(events: pd.Series, exposure: pd.Series) -> pd.Series:
    """EB posterior mean of a Poisson rate (events per unit exposure), Gamma prior by moments."""
    y, e = events.astype(float), exposure.astype(float)
    use = e > 0
    mu = y[use].sum() / e[use].sum()
    r = y[use] / e[use]
    var_obs = np.average((r - mu) ** 2, weights=e[use])
    tau2 = max(var_obs - mu * np.mean(1 / e[use]), 1e-8)
    shape, rate = mu ** 2 / tau2, mu / tau2
    return ((y + shape) / (e + rate)).where(use)


def hex_underreporting(linked: pd.DataFrame, cell: str = "h3_r8", min_events: int = 3,
                       alpha: float = 0.05, watch_min_events: int = 10,
                       pop: pd.DataFrame | None = None) -> pd.DataFrame:
    """Per-hex calls per shooting, placebo-adjusted, EB-smoothed, with a one-sided Poisson test.

    flag_low_response: the hex had >= min_events shootings and drew significantly fewer linked
    calls than the citywide rate would predict (lower-tail negative-binomial p, Benjamini-Hochberg
    q < alpha).
    """
    g = linked.groupby(cell).agg(n_shootings=("item_id", "size"), linked_calls=("linked_calls", "sum"),
                                 placebo_calls=("placebo_calls", "sum"),
                                 police_district=("police_district", lambda s: s.mode().iloc[0] if s.notna().any() else pd.NA))
    g["calls_per_shooting"] = g["linked_calls"] / g["n_shootings"]
    g["placebo_per_shooting"] = g["placebo_calls"] / g["n_shootings"]
    g["excess_per_shooting"] = g["calls_per_shooting"] - g["placebo_per_shooting"]
    city = g["linked_calls"].sum() / g["n_shootings"].sum()
    g["eb_calls_per_shooting"] = _gamma_poisson_eb(g["linked_calls"], g["n_shootings"])
    expected = city * g["n_shootings"]
    if pop is not None and g["linked_calls"].sum() >= 10:
        # Denser hexes have more people within earshot. Expected calls per shooting from a Poisson
        # model on log(population), so sparse areas aren't flagged just for being sparse.
        import statsmodels.api as sm

        g = g.join(pop.set_index(cell)["pop"])
        lp = np.log(g["pop"].clip(lower=10).fillna(10))
        X = sm.add_constant(lp.rename("log_pop"))
        fit = sm.GLM(g["linked_calls"], X, family=sm.families.Poisson(), offset=np.log(g["n_shootings"])).fit()
        expected = pd.Series(fit.predict(X, offset=np.log(g["n_shootings"])), index=g.index)
        city = expected / g["n_shootings"]             # per-hex expected rate (density-adjusted)
        g.attrs["density_coef"] = float(fit.params["log_pop"])
    g["expected_calls"] = expected
    # Calls per shooting are overdispersed (one shooting can draw a flood of calls), so test with a
    # negative binomial: per-shooting counts ~ NB(mean=city, size=r); a hex's total over n shootings
    # ~ NB(size=n*r, same p). r from the citywide per-shooting mean/variance (method of moments).
    # Dispersion from the spread of per-shooting counts *within* hexes. Using the citywide spread
    # would fold in the between-hex differences we're testing for and make the test too
    # conservative.
    m = float(linked["linked_calls"].mean())
    y = linked["linked_calls"].astype(float)
    hex_mean = y.groupby(linked[cell]).transform("mean")
    n_hex = linked.groupby(cell)[cell].transform("size")
    multi = n_hex > 1
    v = float((((y - hex_mean) ** 2)[multi]).sum() / max(int(multi.sum()) - linked.loc[multi, cell].nunique(), 1))
    r = m ** 2 / (v - m) if v > m else np.inf
    if np.isfinite(r):
        prob = r / (r + city)
        g["p_low"] = stats.nbinom.cdf(g["linked_calls"], g["n_shootings"] * r, prob)
        g["p_high"] = stats.nbinom.sf(g["linked_calls"] - 1, g["n_shootings"] * r, prob)
    else:
        g["p_low"] = stats.poisson.cdf(g["linked_calls"], expected)
        g["p_high"] = stats.poisson.sf(g["linked_calls"] - 1, expected)
    elig = g["n_shootings"] >= min_events
    q = pd.Series(np.nan, index=g.index)
    if elig.any():
        p = g.loc[elig, "p_low"].to_numpy()
        order = np.argsort(p)
        ranked = p[order] * len(p) / (np.arange(len(p)) + 1)
        qq = np.minimum.accumulate(ranked[::-1])[::-1]
        qv = np.empty_like(qq)
        qv[order] = np.minimum(qq, 1)
        q[elig] = qv
    g["q_low"] = q
    g["flag_low_response"] = elig & (g["q_low"] < alpha)
    g["flag_low_response_unadj"] = elig & (g["p_low"] < alpha)
    # Watch list: individually unusual (unadjusted p) with enough shootings to mean something.
    # Exploratory - not significant after multiple-testing correction unless flag_low_response.
    g["watch_low_response"] = (g["n_shootings"] >= watch_min_events) & (g["p_low"] < alpha) & ~g["flag_low_response"]
    out = g.reset_index().sort_values("p_low")
    out.attrs.update({"citywide_calls_per_shooting": m, "nb_size": r,
                      "density_coef": g.attrs.get("density_coef")})
    return out


def permutation_placebo(linked: pd.DataFrame, cell: str = "h3_r8", n_perm: int = 500,
                        min_events: int = 3, seed: int = 0) -> dict:
    """Is the between-hex spread in calls-per-shooting bigger than chance?

    Statistic: Pearson chi-square of linked calls vs expected across eligible hexes. Null:
    shuffle each shooting's linked-call count across shootings *within its police district*
    (keeps district-level differences, breaks the hex signal).
    """
    rng = np.random.default_rng(seed)
    d = linked.dropna(subset=[cell]).copy()
    d["police_district"] = d["police_district"].fillna(-1)

    def chi2(df):
        g = df.groupby(cell).agg(n=("linked_calls", "size"), y=("linked_calls", "sum"))
        g = g[g["n"] >= min_events]
        mu = g["y"].sum() / g["n"].sum()
        e = mu * g["n"]
        return float((((g["y"] - e) ** 2) / e.replace(0, np.nan)).sum()), int(len(g))

    obs, n_hex = chi2(d)
    null = []
    vals = d["linked_calls"].to_numpy()
    groups = [np.flatnonzero(d["police_district"].to_numpy() == v) for v in d["police_district"].unique()]
    for _ in range(n_perm):
        perm = vals.copy()
        for idx in groups:
            perm[idx] = rng.permutation(vals[idx])
        null.append(chi2(d.assign(linked_calls=perm))[0])
    null = np.array(null)
    return {"chi2_observed": obs, "chi2_null_mean": float(null.mean()), "chi2_null_p95": float(np.quantile(null, .95)),
            "p_value": float((1 + (null >= obs).sum()) / (1 + n_perm)), "n_hexes": n_hex, "n_perm": n_perm}


def placebo_flag_rate(linked: pd.DataFrame, cell: str = "h3_r8", min_events: int = 3,
                      pop: pd.DataFrame | None = None) -> dict:
    """Run the same flagging on placebo-window counts: should flag about as often as chance.

    If placebo windows flag as many hexes as real windows, the flags reflect background call
    rates, not responses to shootings.
    """
    real = hex_underreporting(linked, cell, min_events, pop=pop)
    pl = linked.assign(linked_calls=np.round(linked["placebo_calls"]).astype(int))
    fake = hex_underreporting(pl, cell, min_events, pop=pop)
    return {"flagged_real": int(real["flag_low_response"].sum()), "flagged_placebo": int(fake["flag_low_response"].sum()),
            "flagged_real_unadj": int(real["flag_low_response_unadj"].sum()),
            "flagged_placebo_unadj": int(fake["flag_low_response_unadj"].sum()),
            "watch_real": int(real["watch_low_response"].sum()), "watch_placebo": int(fake["watch_low_response"].sum()),
            "eligible_hexes": int((real["n_shootings"] >= min_events).sum())}


# --------------------------------------------------------------------------- property crime
BURGLARY_RE = r"BURGLARY"


def property_underreporting(j: pd.DataFrame, cell: str = "h3_r8", min_reports: int = 10) -> pd.DataFrame:
    """Burglary: how do reports come in, per hex?

    - share_officer_initiated: burglary reports whose CFS item was self-initiated (found by
      police, not called in by a resident). High share = residents aren't the ones reporting.
    - resident_calls_per_report: resident burglary calls (incl. DUP extra callers, GOA, UNF)
      per filed burglary report - fewer calls per report = less resident engagement.
    - median_delay_h: hours from EPR occurred time to the call (late discovery / hesitation).
    All EB-smoothed toward the citywide value; hexes flagged when the EB share of resident-
    initiated reports is in the bottom decile among hexes with >= min_reports reports.
    """
    b = j[j["type_text"].str.contains(BURGLARY_RE, na=False) & ~j["type_text"].str.contains("ALARM", na=False)
          & j[cell].notna() & ~j["disposition"].isin(["VOI", "TST"]) & j["report_observed"]]
    rep = b[b["stage_reported"]].copy()
    rep["delay_h"] = (rep["time_create"] - rep["occurred_dt"]).dt.total_seconds() / 3600
    rep.loc[(rep["delay_h"] < 0) | (rep["delay_h"] > 24 * 90), "delay_h"] = np.nan
    g = rep.groupby(cell).agg(n_reports=("item_id", "size"),
                              n_reports_resident=("self_initiated", lambda s: int((~s).sum())),
                              median_delay_h=("delay_h", "median"))
    calls = b[~b["self_initiated"]].groupby(cell).size().rename("resident_calls")
    g = g.join(calls, how="outer").fillna({"n_reports": 0, "n_reports_resident": 0, "resident_calls": 0})
    g["share_officer_initiated"] = 1 - g["n_reports_resident"] / g["n_reports"].replace(0, np.nan)
    g["eb_share_resident_reports"] = eb_beta_binomial(g["n_reports_resident"], g["n_reports"])
    g["resident_calls_per_report"] = g["resident_calls"] / g["n_reports"].replace(0, np.nan)
    elig = g["n_reports"] >= min_reports
    cut = g.loc[elig, "eb_share_resident_reports"].quantile(0.10) if elig.any() else np.nan
    g["flag_low_resident_reporting"] = elig & (g["eb_share_resident_reports"] <= cut)   # bottom decile (descriptive)
    return g.reset_index()
