# %% [markdown]
# # 02 · Feasibility: CFS–EPR match rate, dispositions, code stability
# Run `make clean-data join qa` first. These numbers decide how hard we can lean on the funnel.

# %%
import pandas as pd

from nola import config

T = config.TABLES
pd.read_csv(T / "match_cfs_overall.csv", index_col=0)

# %% [markdown]
# ## Match rate by year and by disposition
# Full pull (Dec 2026): RTF ("report to follow") ~71% matched, GOA ~1.5%, NAT ~0.4%;
# 95-98% of EPR items find their call. If these move, the join key or disposition meaning
# has shifted - flag to Ryan.

# %%
display(pd.read_csv(T / "match_cfs_by_year.csv", index_col=0))  # noqa: F821
display(pd.read_csv(T / "match_disposition_vs_epr.csv", index_col=0))  # noqa: F821

# %% [markdown]
# ## Reverse direction: reports with no call record (walk-ins, online reports, follow-ups)

# %%
pd.read_csv(T / "match_epr_in_cfs_by_year.csv", index_col=0)

# %% [markdown]
# ## EPR coverage by month
# EPR 2025 only covers ~late April to early November. Months where RTF calls stop matching are
# marked `report_observed = False` and left out of every report-stage rate.

# %%
cov = pd.read_csv(T / "qa_epr_coverage_by_month.csv", index_col=0)
cov[~cov["report_observed"]]

# %% [markdown]
# ## Cleaning log (rows dropped at each step)

# %%
pd.read_csv(T / "cleaning_log.csv")

# %% [markdown]
# ## Code stability by year (`unstable = True` -> code not present every year)

# %%
for col in ("disposition", "priority"):
    print(col)
    display(pd.read_csv(T / "qa_cfs_{}_by_year.csv".format(col), index_col=0).head(25))  # noqa: F821
pd.read_csv(T / "qa_cfs_type_text_jaccard.csv")

# %% [markdown]
# ## Completeness by year (geocoding, beats, missing arrivals, unmapped call types)

# %%
pd.read_csv(T / "qa_cfs_completeness_by_year.csv", index_col=0)

# %% [markdown]
# ## Call-type crosswalk review -> edit `config/funnel.yaml` / `config/call_type_crosswalk.csv`

# %%
cw = pd.read_csv(T / "qa_call_type_crosswalk_review.csv", index_col=0)
cw[cw["category"].isin(["other", "unmapped"])].head(40)
