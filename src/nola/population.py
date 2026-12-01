"""Population denominators: ACS block groups -> H3 hexes by areal weighting.

TODOs covered
- Start the ACS population interpolation -> fetch_acs_blockgroups(), interpolate_to_hex()
- Compute per-capita hex counts           -> per_capita()

Block groups (finer than tracts) per Ryan. Areal weighting assumes population is spread
evenly within a block group; swap in maup (MGGG) or a gridded raster (NASA SEDAC GPW,
~1 km) later for a better prior - the interface (hex -> pop) stays the same.
"""

from __future__ import annotations

import os

import h3
import numpy as np
import pandas as pd
import requests

from . import config
from .h3utils import cell_polygon

CENSUS = "https://api.census.gov/data/{year}/acs/acs5"
TIGER = "https://www2.census.gov/geo/tiger/TIGER{year}/BG/tl_{year}_{state}_bg.zip"


def fetch_acs_blockgroups(year=None, variable=None, state=None, county=None) -> pd.DataFrame:
    p = config.params()["population"]
    year, variable = year or p["acs_year"], variable or p["acs_variable"]
    state, county = state or p["state_fips"], county or p["county_fips"]
    q = {"get": "NAME,{}".format(variable), "for": "block group:*", "in": "state:{} county:{} tract:*".format(state, county)}
    if os.getenv("CENSUS_API_KEY"):
        q["key"] = os.getenv("CENSUS_API_KEY")
    r = requests.get(CENSUS.format(year=year), params=q, timeout=120)
    r.raise_for_status()
    rows = r.json()
    df = pd.DataFrame(rows[1:], columns=rows[0])
    df["GEOID"] = df["state"] + df["county"] + df["tract"] + df["block group"]
    df["pop"] = pd.to_numeric(df[variable], errors="coerce")
    return df[["GEOID", "pop"]]


def load_blockgroup_geoms(year=None, state=None, county=None):
    import geopandas as gpd

    p = config.params()["population"]
    year, state, county = year or p["acs_year"], state or p["state_fips"], county or p["county_fips"]
    cache = config.EXTERNAL / "tl_{}_{}_bg.zip".format(year, state)
    if not cache.exists():
        r = requests.get(TIGER.format(year=year, state=state), timeout=300)
        r.raise_for_status()
        cache.write_bytes(r.content)
    g = gpd.read_file(cache)
    return g[g["COUNTYFP"] == county][["GEOID", "geometry"]]


def interpolate_to_hex(bg, res: int, pop_col: str = "pop"):
    """Areal-weighted hex population. `bg` is a GeoDataFrame with pop + geometry (any CRS)."""
    import geopandas as gpd

    area_crs = config.params()["geo"]["area_crs"]
    bg = bg.to_crs("EPSG:4326")
    cells = set()
    for geom in bg.geometry:
        polys = getattr(geom, "geoms", [geom])
        for poly in polys:
            cells |= set(h3.geo_to_cells(poly.buffer(0.003).__geo_interface__, res))
    hexes = gpd.GeoDataFrame({"h3": sorted(cells)}, geometry=[cell_polygon(c) for c in sorted(cells)],
                             crs="EPSG:4326").to_crs(area_crs)
    bgp = bg.to_crs(area_crs)
    bgp["bg_area"] = bgp.geometry.area
    inter = gpd.overlay(hexes, bgp[["GEOID", pop_col, "bg_area", "geometry"]], how="intersection")
    inter["w"] = inter.geometry.area / inter["bg_area"]
    inter["pop_part"] = inter[pop_col] * inter["w"]
    out = inter.groupby("h3", as_index=False)["pop_part"].sum().rename(columns={"pop_part": "pop"})
    return out.rename(columns={"h3": "h3_r{}".format(res)})


DP_URL = "https://www2.census.gov/geo/tiger/TIGER_DP/{year}ACS/ACS_{year}_5YR_BG_{state}.gdb.zip"
WATER_URL = "https://www2.census.gov/geo/tiger/TIGER{year}/AREAWATER/tl_{year}_{state}{county}_areawater.zip"


def _download(url: str, dest):
    if not dest.exists():
        r = requests.get(url, timeout=600)
        r.raise_for_status()
        dest.write_bytes(r.content)
    return dest


def load_blockgroups_dp(year: int = 2022, state=None, county=None):
    """No-key fallback: Census 'TIGER/Line with Selected Demographic and Economic Data' geodatabase
    (ACS 5-year, block groups, geometry + B01003 total population in one download)."""
    import geopandas as gpd
    import pyogrio

    p = config.params()["population"]
    state, county = state or p["state_fips"], county or p["county_fips"]
    f = _download(DP_URL.format(year=year, state=state), config.EXTERNAL / "ACS_{}_5YR_BG_{}.gdb.zip".format(year, state))
    layers = [name for name, _ in pyogrio.list_layers(f)]
    geo = gpd.read_file(f, layer=next(n for n in layers if n.startswith("ACS_")))
    geo = geo[geo["COUNTYFP"] == county]
    pop = gpd.read_file(f, layer="X01_AGE_AND_SEX", columns=["GEOIDFQ", "B01003_E001"], ignore_geometry=True)
    out = geo.merge(pop, on="GEOIDFQ", how="left").rename(columns={"B01003_E001": "pop"})
    return out[["GEOID", "pop", "geometry"]]


def clip_to_land(bg, year: int = 2022, state=None, county=None, min_water_km2: float = 0.01):
    """Remove TIGER area-water polygons (lake, river, canals) so areal weighting puts people on land."""
    import geopandas as gpd

    p = config.params()["population"]
    state, county = state or p["state_fips"], county or p["county_fips"]
    f = _download(WATER_URL.format(year=year, state=state, county=county),
                  config.EXTERNAL / "tl_{}_{}{}_areawater.zip".format(year, state, county))
    area_crs = config.params()["geo"]["area_crs"]
    water = gpd.read_file(f).to_crs(area_crs)
    water = water[water.geometry.area >= min_water_km2 * 1e6]
    land = bg.to_crs(area_crs).copy()
    land["geometry"] = land.geometry.difference(water.union_all())
    land = land[~land.geometry.is_empty]
    return land


def build_hex_population(resolutions=(8, 9)) -> dict[int, pd.DataFrame]:
    """ACS block-group population -> hexes. Uses the Census API when CENSUS_API_KEY is set
    (vintage = params population.acs_year), otherwise the TIGER_DP geodatabase (ACS 2022)."""
    p = config.params()["population"]
    bg = None
    if os.getenv("CENSUS_API_KEY"):
        try:
            acs = fetch_acs_blockgroups()
            bg = load_blockgroup_geoms().merge(acs, on="GEOID", how="left")
            year = p["acs_year"]
        except Exception as e:  # noqa: BLE001 - fall back to the file download
            print("[population] Census API failed ({}); using TIGER_DP file".format(e))
    if bg is None:
        year = p.get("acs_dp_year", 2022)
        bg = load_blockgroups_dp(year)
    land = clip_to_land(bg, year=min(int(year), 2022))
    print("[population] ACS {} block groups: {} (pop {:,.0f}), clipped to land".format(year, len(land), land["pop"].sum()))
    out = {r: interpolate_to_hex(land, r) for r in resolutions}
    for r, df in out.items():
        df.attrs["acs_year"] = year
    return out


def per_capita(counts: pd.DataFrame, pop: pd.DataFrame, cell_col: str, count_cols: list[str],
               per: int = 1000, min_pop: int | None = None) -> pd.DataFrame:
    """Rates per `per` residents. Hexes below min_pop get NaN (tourist/industrial areas)."""
    min_pop = config.params()["population"]["min_pop_per_hex"] if min_pop is None else min_pop
    out = counts.merge(pop, on=cell_col, how="left")
    denom = out["pop"].where(out["pop"] >= min_pop)
    for c in count_cols:
        out["{}_per_{}".format(c, per)] = out[c] / denom * per
    out["low_pop_hex"] = denom.isna()
    return out.replace([np.inf, -np.inf], np.nan)


def acs_vintage() -> int:
    """ACS vintage the population step uses (API with a key, otherwise the TIGER_DP file)."""
    p = config.params()["population"]
    return int(p["acs_year"] if os.getenv("CENSUS_API_KEY") else p.get("acs_dp_year", 2022))
