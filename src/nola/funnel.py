"""Funnel stages, call-type crosswalk, empirical-Bayes smoothing, analysis tables.

TODOs covered
- Finalize the funnel-stage definitions and call-type crosswalk -> assign_stages(), apply_crosswalk(),
                                                                   crosswalk_review()
- Build analysis tables (hex x call type x funnel stage)         -> analysis_table()
"""

from __future__ import annotations

import re

import numpy as np
import pandas as pd

from . import config


# --------------------------------------------------------------------------- crosswalk
def apply_crosswalk(type_text: pd.Series, cfg: dict | None = None) -> pd.DataFrame:
    """type_text -> (category, report_expected). CSV overrides first, then regex rules in order."""
    cfg = cfg or config.load("funnel")
    overrides = pd.read_csv(config.CONFIG_DIR / "call_type_crosswalk.csv")
    ov = dict(zip(overrides["type_text"].str.upper(), zip(overrides["category"], overrides["report_expected"])))
    rules = [(c["name"], bool(c["report_expected"]), re.compile(c["pattern"], re.I)) for c in cfg["categories"]]
    expected = {c["name"]: bool(c["report_expected"]) for c in cfg["categories"]}

    def one(t):
        if t is None or (isinstance(t, float) and np.isnan(t)) or t is pd.NA:
            return ("unmapped", False)
        t = str(t).upper()
        if t in ov:
            cat, rep = ov[t]
            return (cat, str(rep).lower() == "true" if not isinstance(rep, bool) else rep)
        for name, rep, rx in rules:
            if rx.search(t):
                return (name, rep)
        return ("other", expected.get("other", False))

    uniq = pd.Series(type_text.dropna().unique())
    lut = {t: one(t) for t in uniq}
    mapped = type_text.map(lambda t: lut.get(t, ("unmapped", False)))
    return pd.DataFrame({"category": mapped.map(lambda x: x[0]),
                         "report_expected": mapped.map(lambda x: x[1])}, index=type_text.index)


def crosswalk_review(df: pd.DataFrame) -> pd.DataFrame:
    """Every observed type_text with its assigned category and counts by year - for the team to finalize."""
    ct = pd.crosstab(df["type_text"].fillna("<NA>"), df["year"])
    ct["total"] = ct.sum(axis=1)
    cw = apply_crosswalk(pd.Series(ct.index, index=ct.index))
    return ct.join(cw).sort_values("total", ascending=False)


# --------------------------------------------------------------------------- stages
def assign_stages(df: pd.DataFrame, cfg: dict | None = None) -> pd.DataFrame:
    """Adds disposition_group, stage_call, stage_confirmed, stage_reported(, stage_rtf)."""
    cfg = cfg or config.load("funnel")
    d = cfg["dispositions"]
    group = pd.Series("unknown", index=df.index)
    for g in ("confirmed", "unconfirmed", "excluded", "other"):
        group[df["disposition"].isin(d[g])] = g
    out = df.copy()
    out["disposition_group"] = group
    out["stage_call"] = group.ne("excluded")
    if "category" in out:
        out["stage_call"] &= out["category"].ne("test")
    out["stage_confirmed"] = out["stage_call"] & group.eq("confirmed")
    col = "has_incident_report" if cfg["report"].get("definition", "any_epr") == "incident_report" else "has_epr"
    if col not in out:
        col = "has_incident_report" if "has_incident_report" in out else "has_epr"
    has_rep = out.get(col, pd.Series(False, index=df.index)).fillna(False).astype(bool)
    obs = out["report_observed"].fillna(False).astype(bool) if "report_observed" in out else pd.Series(True, index=df.index)
    out["report_observed"] = obs
    out["stage_reported"] = out["stage_call"] & has_rep & obs
    out["stage_confirmed_reported"] = out["stage_confirmed"] & has_rep & obs
    # denominators for report rates: only months where EPR is published
    out["stage_call_obs"] = out["stage_call"] & obs
    out["stage_confirmed_obs"] = out["stage_confirmed"] & obs
    out["stage_rtf"] = out["stage_call"] & out["disposition"].eq("RTF")  # proxy when EPR join is thin
    out["is_goa"] = out["disposition"].eq("GOA")
    out["is_unfounded"] = out["disposition"].eq("UNF")
    return out


# --------------------------------------------------------------------------- smoothing
def eb_beta_binomial(successes: pd.Series, trials: pd.Series, min_trials: int = 1) -> pd.Series:
    """Empirical-Bayes posterior mean for a rate, Beta prior fit by method of moments.

    Low-count hexes are pulled toward the citywide rate so they don't produce misleading
    extremes; high-count hexes keep their observed rate.
    """
    k = successes.astype(float)
    n = trials.astype(float)
    use = n >= min_trials
    if use.sum() < 2:
        return pd.Series(np.where(n > 0, k / n.replace(0, np.nan), np.nan), index=k.index)
    p = k[use] / n[use]
    mu = k[use].sum() / n[use].sum()
    # Variance of observed rates minus expected binomial noise -> between-hex variance
    var_obs = np.average((p - mu) ** 2, weights=n[use])
    var_binom = mu * (1 - mu) * np.mean(1 / n[use])
    tau2 = max(var_obs - var_binom, 1e-8)
    s = max(mu * (1 - mu) / tau2 - 1, 1e-6)   # prior strength alpha + beta
    alpha, beta = mu * s, (1 - mu) * s
    return ((k + alpha) / (n + alpha + beta)).where(n > 0)


# --------------------------------------------------------------------------- tables
def funnel_counts(df: pd.DataFrame, by: list[str]) -> pd.DataFrame:
    calls = df[df["stage_call"]]
    g = calls.groupby(by, dropna=False).agg(
        n_calls=("stage_call", "size"),
        n_confirmed=("stage_confirmed", "sum"),
        n_reported=("stage_reported", "sum"),
        n_confirmed_reported=("stage_confirmed_reported", "sum"),
        n_calls_obs=("stage_call_obs", "sum"),
        n_confirmed_obs=("stage_confirmed_obs", "sum"),
        n_rtf=("stage_rtf", "sum"),
        n_goa=("is_goa", "sum"),
        n_unfounded=("is_unfounded", "sum"),
        n_self_initiated=("self_initiated", "sum"),
    ).reset_index()
    g["n_resident"] = g["n_calls"] - g["n_self_initiated"]
    g["rate_confirmed"] = g["n_confirmed"] / g["n_calls"]
    g["rate_reported_given_confirmed"] = g["n_confirmed_reported"] / g["n_confirmed_obs"].replace(0, np.nan)
    g["rate_call_to_report"] = g["n_confirmed_reported"] / g["n_calls_obs"].replace(0, np.nan)
    g["share_goa_unf"] = (g["n_goa"] + g["n_unfounded"]) / g["n_calls"]
    g["share_self_initiated"] = g["n_self_initiated"] / g["n_calls"]
    # EB-smoothed rates, shrunk toward the citywide rate *within* each call category
    for num, den, name in [("n_confirmed", "n_calls", "eb_rate_confirmed"),
                           ("n_confirmed_reported", "n_calls_obs", "eb_rate_call_to_report"),
                           ("n_confirmed_reported", "n_confirmed_obs", "eb_rate_reported_given_confirmed")]:
        if "category" in by:
            parts = [eb_beta_binomial(sub[num], sub[den]) for _, sub in g.groupby("category")]
            g[name] = pd.concat(parts).reindex(g.index)
        else:
            g[name] = eb_beta_binomial(g[num], g[den])
    return g


def analysis_table(df: pd.DataFrame, res: int, extra_by: list[str] | None = None) -> pd.DataFrame:
    """Wide table: one row per hex x category (x extras) with counts at each funnel stage."""
    by = ["h3_r{}".format(res), "category"] + (extra_by or [])
    return funnel_counts(df.dropna(subset=["h3_r{}".format(res)]), by)


def long_stage_table(wide: pd.DataFrame, id_cols: list[str]) -> pd.DataFrame:
    """hex x call type x funnel stage (long format) for plotting / BI tools."""
    stages = {"n_calls": "1_call", "n_confirmed": "2_confirmed_incident",
              "n_confirmed_reported": "3_filed_report"}
    long = wide.melt(id_vars=id_cols, value_vars=list(stages), var_name="stage", value_name="count")
    long["stage"] = long["stage"].map(stages)
    return long


# --------------------------------------------------------------------------- funnel plots
def funnel_plot_table(g: pd.DataFrame, num: str, den: str, unit: str, min_den: int = 20) -> pd.DataFrame:
    """Funnel-plot outliers: each unit's rate vs. binomial control limits around the pooled rate.

    Limits at 95% (z=1.96) and 99.8% (z=3.09) widen as the denominator shrinks, so small units
    aren't flagged just for being noisy. Overdispersion is handled with a multiplicative phi
    (Spiegelhalter 2005): limits are widened by sqrt(phi) when phi > 1.
    """
    d = g[g[den] >= min_den][[unit, num, den]].copy()
    p0 = d[num].sum() / d[den].sum()
    d["rate"] = d[num] / d[den]
    se = np.sqrt(p0 * (1 - p0) / d[den])
    z = (d["rate"] - p0) / se
    phi = max(float((z ** 2).mean()), 1.0)
    d["z"] = z
    d["z_adj"] = z / np.sqrt(phi)
    for lvl, zc in (("95", 1.96), ("998", 3.09)):
        d["lo_" + lvl] = (p0 - zc * np.sqrt(phi) * se).clip(0, 1)
        d["hi_" + lvl] = (p0 + zc * np.sqrt(phi) * se).clip(0, 1)
    d["outlier"] = np.select([d["z_adj"] < -3.09, d["z_adj"] > 3.09, d["z_adj"] < -1.96, d["z_adj"] > 1.96],
                             ["low_998", "high_998", "low_95", "high_95"], "in_control")
    d.attrs.update({"p0": p0, "phi": phi})
    return d.sort_values("z_adj")


def plot_funnel(d: pd.DataFrame, num: str, den: str, title: str, path, label_col: str | None = None) -> None:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    p0, phi = d.attrs["p0"], d.attrs["phi"]
    n = np.linspace(max(d[den].min(), 5), d[den].max() * 1.05, 400)
    se = np.sqrt(p0 * (1 - p0) / n) * np.sqrt(phi)
    fig, ax = plt.subplots(figsize=(8, 4.6), dpi=150)
    for zc, ls in ((1.96, "--"), (3.09, ":")):
        ax.plot(n, np.clip(p0 + zc * se, 0, 1), color="#6b6a66", lw=1, ls=ls)
        ax.plot(n, np.clip(p0 - zc * se, 0, 1), color="#6b6a66", lw=1, ls=ls)
    ax.axhline(p0, color="#1f1f1d", lw=1)
    col = d["outlier"].map({"low_998": "#b8432f", "low_95": "#e0907f", "high_998": "#184f95",
                            "high_95": "#86b6ef"}).fillna("#c9c8c3")
    ax.scatter(d[den], d["rate"], s=12, c=col, linewidths=0)
    if label_col:
        show = ["low_998", "high_998"] + (["low_95", "high_95"] if len(d) <= 200 else [])
        for _, r in d[d["outlier"].isin(show)].iterrows():
            ax.annotate(str(r[label_col]), (r[den], r["rate"]), fontsize=6, color="#4a4945",
                        xytext=(3, 2), textcoords="offset points")
    ax.set_xscale("log")
    ax.set_xlabel("{} (log scale)".format(den.replace("_", " ")), fontsize=8, color="#6b6a66")
    ax.set_ylabel("{} / {}".format(num.replace("_", " "), den.replace("_", " ")), fontsize=8, color="#6b6a66")
    ax.set_title(title, loc="left", fontsize=11, color="#1f1f1d")
    ax.text(0.99, 0.02, "dashed 95%, dotted 99.8% limits; phi={:.1f}".format(phi), transform=ax.transAxes,
            ha="right", fontsize=7, color="#6b6a66")
    for s in ax.spines.values():
        s.set_visible(False)
    ax.tick_params(labelsize=7, colors="#6b6a66", length=0)
    ax.grid(color="#eeede9", lw=0.6)
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def hex_funnel_overall(j: pd.DataFrame, res: int) -> pd.DataFrame:
    """Per hex: resident-call funnel (all categories) + report funnel (report-expected categories)."""
    cell = "h3_r{}".format(res)
    d = j[j[cell].notna() & ~j["self_initiated"]]
    allc = funnel_counts(d, [cell])[[cell, "n_calls", "n_confirmed", "rate_confirmed", "eb_rate_confirmed",
                                     "n_goa", "n_unfounded", "share_goa_unf"]]
    rep = funnel_counts(d[d["report_expected"]], [cell])[
        [cell, "n_calls_obs", "n_confirmed_obs", "n_confirmed_reported", "rate_reported_given_confirmed",
         "eb_rate_reported_given_confirmed", "rate_call_to_report", "eb_rate_call_to_report"]]
    # report-stage denominators only count months where EPR is published
    rep = rep.rename(columns={"n_calls_obs": "n_rep_calls", "n_confirmed_obs": "n_rep_confirmed"})
    si = j[j[cell].notna() & j["stage_call"]].groupby(cell)["self_initiated"].agg(["mean", "size"])
    si.columns = ["share_self_initiated_all", "n_calls_all"]
    return allc.merge(rep, on=cell, how="left").merge(si.reset_index(), on=cell, how="left")
