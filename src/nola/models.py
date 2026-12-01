"""Explaining funnel gaps with 311 neighborhood conditions.

TODOs covered
- Compute 311 condition densities per hex                  -> hex_311_conditions()
- First negative binomial models                           -> nb_count_model()
- Funnel-rate models (calls -> confirmed -> reported)      -> funnel_rate_model()
- Spatial checks on model residuals; spatial lag model     -> fit_all() (uses spatial.py)
- Lead-lag panel regression (streetlight outages -> nighttime calls) -> lead_lag_panel()
- Model robustness checks                                  -> robustness()

Design notes
- Unit = H3 hex (res 9 for analysis, res 8 for robustness), 2019-2025 pooled.
- Hexes with < min_pop residents are dropped from per-capita models (CBD, port, airport, parks).
- 311 conditions enter as log(1 + requests per 1,000 residents). Total *other* 311 requests per
  1,000 enter as a control for a neighborhood's general propensity to contact the city -
  without it, "more streetlight reports" partly just means "more people who call the city".
- Police district fixed effects absorb district-level staffing / policy differences.
"""

from __future__ import annotations

import warnings

import h3
import numpy as np
import pandas as pd
import patsy
import statsmodels.api as sm
import statsmodels.formula.api as smf

from . import config

CONDS = ["cond_streetlight", "cond_illegal_dumping", "cond_blight"]
CRIME_CATS = ["violent", "property", "shooting", "shots_fired", "domestic"]


# --------------------------------------------------------------------------- 311 densities
def hex_311_conditions(s311: pd.DataFrame, res: int, pop: pd.DataFrame | None = None,
                       years: list[int] | None = None) -> pd.DataFrame:
    """Per-hex 311 condition counts, per km2 and per 1,000 residents.

    Uses requests created in the study window (reliable dates), excluding the city's own
    duplicate / invalid labels so one outage reported five times counts once.
    """
    cell = "h3_r{}".format(res)
    s = s311[s311["in_study_window"] & ~s311["is_duplicate"] & ~s311["is_invalid"] & s311[cell].notna()]
    if years:
        s = s[s["year"].isin(years)]
    g = s.groupby(cell).agg(n_311_total=("service_request", "size"),
                            **{c.replace("cond_", "n_"): (c, "sum") for c in CONDS})
    g["n_311_other"] = g["n_311_total"] - g[[c.replace("cond_", "n_") for c in CONDS]].sum(axis=1)
    area = h3.average_hexagon_area(res, unit="km^2")
    for c in CONDS + ["other"]:
        n = c.replace("cond_", "n_") if c != "other" else "n_311_other"
        g["{}_per_km2".format(n)] = g[n] / area
    g = g.reset_index()
    if pop is not None:
        g = g.merge(pop[[cell, "pop"]], on=cell, how="left")
        ok = g["pop"] >= config.params()["population"]["min_pop_per_hex"]
        for c in CONDS + ["other"]:
            n = c.replace("cond_", "n_") if c != "other" else "n_311_other"
            g["{}_per_1k".format(n)] = (g[n] / g["pop"] * 1000).where(ok)
    return g


# --------------------------------------------------------------------------- design table
def hex_design(j: pd.DataFrame, cond: pd.DataFrame, pop: pd.DataFrame, res: int,
               years: list[int] | None = None, exclude_districts: list[int] | None = None) -> pd.DataFrame:
    """One row per populated hex: funnel counts (resident-initiated calls), 311 covariates, district."""
    cell = "h3_r{}".format(res)
    d = j[j["stage_call"] & ~j["self_initiated"] & j[cell].notna()]
    if years:
        d = d[d["year"].isin(years)]
    rep = d[d["report_expected"]]
    g = d.groupby(cell).agg(n_calls=("item_id", "size"), n_confirmed=("stage_confirmed", "sum"),
                            police_district=("police_district", lambda s: s.mode().iloc[0] if s.notna().any() else np.nan))
    # report stage: only months where EPR is published
    g = g.join(rep.groupby(cell).agg(n_rep_calls=("stage_call_obs", "sum"), n_rep_confirmed=("stage_confirmed_obs", "sum"),
                                     n_rep_reported=("stage_confirmed_reported", "sum")))
    g = g.join(d[d["category"].isin(CRIME_CATS)].groupby(cell).size().rename("n_crime_calls"))
    g = g.join(d[d["category"].isin(CRIME_CATS) & d["is_night"]].groupby(cell).size().rename("n_night_crime_calls"))
    g = g.fillna(0).reset_index()
    out = pop[[cell, "pop"]].merge(g, on=cell, how="left").merge(cond, on=cell, how="left", suffixes=("", "_c"))
    out = out.drop(columns=[c for c in out.columns if c.endswith("_c")])
    cnt = [c for c in out.columns if c.startswith("n_")]
    out[cnt] = out[cnt].fillna(0)
    out = out[out["pop"] >= config.params()["population"]["min_pop_per_hex"]].copy()
    out = out[out["police_district"].notna() & (out["police_district"] > 0)]
    if exclude_districts:
        out = out[~out["police_district"].isin(exclude_districts)]
    out["police_district"] = out["police_district"].astype(int).astype(str)
    out["log_pop"] = np.log(out["pop"])
    for n in ["n_streetlight", "n_illegal_dumping", "n_blight", "n_311_other"]:
        out["l_{}".format(n[2:])] = np.log1p(out[n] / out["pop"] * 1000)
    return out.reset_index(drop=True)


X_311 = ["l_streetlight", "l_illegal_dumping", "l_blight", "l_311_other"]


def _tidy(fit, model: str, exp: bool = True) -> pd.DataFrame:
    ci = fit.conf_int()
    out = pd.DataFrame({"model": model, "term": fit.params.index, "coef": fit.params.values,
                        "se": fit.bse.values, "p_value": fit.pvalues.values,
                        "ci_low": ci[0].values, "ci_high": ci[1].values})
    if exp:
        for c in ("coef", "ci_low", "ci_high"):
            out["exp_" + c] = np.exp(out[c])
    return out


def _nb_alpha(formula: str, data: pd.DataFrame, offset=None) -> float:
    """Cameron-Trivedi auxiliary regression for the NB2 dispersion parameter."""
    pois = smf.glm(formula, data=data, family=sm.families.Poisson(), offset=offset).fit()
    y = pois.model.endog
    mu = pois.mu
    aux = ((y - mu) ** 2 - y) / mu
    return float(max(sm.OLS(aux, mu).fit().params[0], 1e-6))


def nb_count_model(d: pd.DataFrame, outcome: str, x: list[str] | None = None, offset: str = "log_pop",
                   name: str | None = None, fe: bool = True):
    """NB2 GLM: count ~ 311 covariates + district FE, offset log(pop). exp(coef) = rate ratio."""
    x = x or X_311
    fe = fe and d["police_district"].nunique() > 1
    f = "{} ~ {}".format(outcome, " + ".join(x + (["C(police_district)"] if fe else [])))
    off = d[offset] if offset else None
    alpha = _nb_alpha(f, d, off)
    fit = smf.glm(f, data=d, family=sm.families.NegativeBinomial(alpha=alpha), offset=off).fit()
    t = _tidy(fit, name or "nb_{}".format(outcome))
    t.attrs.update({"alpha": alpha, "n": int(fit.nobs), "aic": float(fit.aic), "deviance": float(fit.deviance)})
    return fit, t


def funnel_rate_model(d: pd.DataFrame, success: str, trials: str, x: list[str] | None = None,
                      name: str | None = None, fe: bool = True):
    """Quasi-binomial GLM on a funnel rate (e.g. confirmed -> reported). exp(coef) = odds ratio."""
    x = x or X_311
    dd = d[d[trials] > 0].copy()
    dd["_fail"] = dd[trials] - dd[success]
    fe = fe and dd["police_district"].nunique() > 1
    rhs = " + ".join(x + (["C(police_district)"] if fe else []))
    X = patsy.dmatrix(rhs, dd, return_type="dataframe")
    # proportions + var_weights = trials, so the Pearson X2 dispersion is computed on the count
    # scale (statsmodels' 2-column endog form under-states it badly)
    y = (dd[success] / dd[trials]).astype(float)
    fit = sm.GLM(y, X, family=sm.families.Binomial(), var_weights=dd[trials].astype(float)).fit(scale="X2")
    t = _tidy(fit, name or "binom_{}_{}".format(success, trials))
    t.attrs.update({"n": int(fit.nobs), "scale": float(fit.scale)})
    return fit, t, dd


# --------------------------------------------------------------------------- run all + spatial checks
MODEL_SPECS = [
    # name, kind, outcome / (success, trials)
    ("resident_calls", "nb", "n_calls", None),
    ("crime_calls", "nb", "n_crime_calls", None),
    ("night_crime_calls", "nb", "n_night_crime_calls", None),
    ("confirmed_given_call", "binom", "n_confirmed", "n_calls"),
    ("reported_given_confirmed", "binom", "n_rep_reported", "n_rep_confirmed"),
    ("reported_given_call", "binom", "n_rep_reported", "n_rep_calls"),
]


def fit_all(d: pd.DataFrame, res: int, label: str = "main", spatial: bool = True) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Fit every spec. Returns (coefficients, diagnostics incl. residual Moran's I)."""
    from .spatial import residual_moran

    cell = "h3_r{}".format(res)
    coefs, diags = [], []
    for name, kind, a, b in MODEL_SPECS:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            if kind == "nb":
                fit, t = nb_count_model(d, a, name=name)
                cells = d[cell]
                resid = fit.resid_pearson
            else:
                fit, t, dd = funnel_rate_model(d, a, b, name=name)
                cells = dd[cell]
                resid = fit.resid_pearson
        t["spec"] = label
        t["res"] = res
        coefs.append(t)
        diag = {"spec": label, "res": res, "model": name, **{k: v for k, v in t.attrs.items()}}
        if spatial:
            m = residual_moran(pd.Series(np.asarray(resid)), cells.to_numpy())
            diag.update({"resid_moran_I": m["I"], "resid_moran_p": m["p_sim"]})
        diags.append(diag)
    return pd.concat(coefs, ignore_index=True), pd.DataFrame(diags)


def spatial_lag_check(d: pd.DataFrame, res: int) -> pd.DataFrame:
    """Spatial-lag (ML) version of the two key models on log rates, for comparison with the GLMs.

    y = log((reports + 0.5) / (confirmed + 1)) and log(resident calls per 1,000 + 1).
    """
    from .spatial import spatial_lag_model

    cell = "h3_r{}".format(res)
    dd = d.copy()
    dd["y_report_rate"] = np.log((dd["n_rep_reported"] + 0.5) / (dd["n_rep_confirmed"] + 1))
    dd["y_calls_pc"] = np.log1p(dd["n_calls"] / dd["pop"] * 1000)
    out = []
    for y in ("y_report_rate", "y_calls_pc"):
        sub = dd[dd["n_rep_confirmed"] > 0] if y == "y_report_rate" else dd
        t = spatial_lag_model(sub, y, X_311, cell)
        t["outcome"] = y
        t["rho"] = t.attrs["rho"]
        t["pseudo_r2"] = t.attrs["pr2"]
        t["n"] = t.attrs["n"]
        out.append(t)
    return pd.concat(out, ignore_index=True)


def robustness(j, s311, pops: dict, res_list=(9, 8)) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Same models under alternative specs: resolution, excluding COVID/Ida years, excluding the
    tourist core (District 8), and pre/post the 2023 CAD vocabulary change."""
    specs = [("main", {}), ("no_2020_2021", {"years": [2019, 2022, 2023, 2024, 2025]}),
             ("no_district_8", {"exclude_districts": [8]}),
             ("2019_2022", {"years": [2019, 2020, 2021, 2022]}),
             ("2023_2025", {"years": [2023, 2024, 2025]})]
    coefs, diags = [], []
    for res in res_list:
        for label, kw in specs:
            if res != res_list[0] and label != "main":
                continue
            cond = hex_311_conditions(s311, res, years=kw.get("years"))   # same years as the calls
            d = hex_design(j, cond, pops[res], res, **kw)
            if len(d) < 30:
                print("[models] skipping robustness spec {} at res {}: only {} hexes".format(label, res, len(d)))
                continue
            c, dg = fit_all(d, res, label=label, spatial=(label == "main"))
            coefs.append(c)
            diags.append(dg)
    return pd.concat(coefs, ignore_index=True), pd.concat(diags, ignore_index=True)


# --------------------------------------------------------------------------- lead-lag panel
def lead_lag_panel(j: pd.DataFrame, s311: pd.DataFrame, res: int = 8, lags=(1, 2, 3), leads=(1,),
                   min_calls: int = 50) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Hex x month Poisson with hex and month fixed effects, cluster-robust by hex.

    y_ht  = resident crime calls at night (18:00-05:59) in hex h, month t
    x_ht  = streetlight-outage 311 requests (non-duplicate) in months t-1..t-3, same month t,
            and t+1 (a lead: future outages should NOT predict calls - placebo).
    Daytime crime calls are fit with the same spec as a second placebo (streetlights shouldn't
    matter by day). Returns (coefficient table, panel used).
    """
    cell = "h3_r{}".format(res)
    calls = j[j["stage_call"] & ~j["self_initiated"] & j["category"].isin(CRIME_CATS) & j[cell].notna()].copy()
    calls["ym"] = calls["time_create"].dt.to_period("M")
    s = s311[s311["in_study_window"] & s311["cond_streetlight"] & ~s311["is_duplicate"] & ~s311["is_invalid"]
             & s311[cell].notna()].copy()
    s["ym"] = s["date_created"].dt.to_period("M")
    months = pd.period_range("{}-01".format(min(config.years())), "{}-12".format(max(config.years())), freq="M")
    active = calls[cell].value_counts()
    hexes = active[active >= min_calls].index
    idx = pd.MultiIndex.from_product([hexes, months], names=[cell, "ym"])
    p = pd.DataFrame(index=idx)
    p["night"] = calls[calls["is_night"]].groupby([cell, "ym"]).size()
    p["day"] = calls[~calls["is_night"]].groupby([cell, "ym"]).size()
    p["sl"] = s.groupby([cell, "ym"]).size()
    p = p.fillna(0).reset_index()
    p = p.sort_values([cell, "ym"])
    terms = []
    for L in lags:
        p["sl_lag{}".format(L)] = p.groupby(cell)["sl"].shift(L)
        terms.append("sl_lag{}".format(L))
    for L in leads:
        p["sl_lead{}".format(L)] = p.groupby(cell)["sl"].shift(-L)
        terms.append("sl_lead{}".format(L))
    terms = ["sl"] + terms
    p = p.dropna(subset=terms)
    # log1p of the counts so a single burst of reports doesn't dominate
    for t in terms:
        p["l" + t] = np.log1p(p[t])
    p["ym_s"] = p["ym"].astype(str)
    out = []
    # Sharper test of the streetlight mechanism: does an outage shift a hex's crime calls toward
    # night? Night share ~ outages with hex + month FE. Area-wide shocks that raise calls at all
    # hours cancel out of the share.
    p["tot"] = p["night"] + p["day"]
    ps = p[p["tot"] > 0].copy()
    ps["night_share"] = ps["night"] / ps["tot"]
    X = patsy.dmatrix("{} + C({}) + C(ym_s)".format(" + ".join("l" + t for t in terms), cell), ps,
                      return_type="dataframe")
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        fs = sm.GLM(ps["night_share"], X, family=sm.families.Binomial(), var_weights=ps["tot"]).fit(
            cov_type="cluster", cov_kwds={"groups": pd.factorize(ps[cell])[0]})
    t = _tidy(fs, "panel_night_share")
    t = t[t["term"].str.startswith("lsl")]
    t["n_obs"] = int(fs.nobs)
    t["n_hexes"] = int(ps[cell].nunique())
    out.append(t)
    for y in ("night", "day"):
        # drop hexes with no events in this outcome (FE Poisson can't use them)
        keep = p.groupby(cell)[y].transform("sum") > 0
        dd = p[keep]
        f = "{} ~ {} + C({}) + C(ym_s)".format(y, " + ".join("l" + t for t in terms), cell)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            fit = smf.glm(f, data=dd, family=sm.families.Poisson()).fit(
                cov_type="cluster", cov_kwds={"groups": pd.factorize(dd[cell])[0]})
        t = _tidy(fit, "panel_{}_crime_calls".format(y))
        t = t[t["term"].str.startswith("lsl")]
        t["n_obs"] = int(fit.nobs)
        t["n_hexes"] = int(dd[cell].nunique())
        out.append(t)
    return pd.concat(out, ignore_index=True), p
