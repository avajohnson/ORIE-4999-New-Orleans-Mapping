# Design notes: map tool and layouts (Week 1, role D)

## Map tool comparison

| Option | H3 support | Sharing | Data privacy | Verdict |
|---|---|---|---|---|
| **deck.gl `H3HexagonLayer`, standalone HTML** | Native: draws hexes straight from cell ids, no polygons to ship | One file opens in any browser, no server or account | Embeds only pre-aggregated hex counts, never records | **Chosen** |
| Kepler.gl | Native H3 | Needs the app or an exported HTML bundle; heavy | Usually loads row-level data | Good for exploring, too heavy for residents |
| Folium / Leaflet | None: H3 cells must become GeoJSON polygons (≈5 MB at res 9) | Single HTML file | Fine | Slower and larger at res 9 |
| ArcGIS Online / Tableau | Via polygons; licensed | Needs accounts or a server | Depends on hosting | Licensing and account barrier for residents |
| Streamlit / Dash | Via pydeck | Needs a running Python server | Fine | Hosting burden after the semester |

Notes on the choice:
- The basemap is CARTO light tiles. If tiles are blocked, the hexes and the district outlines (dissolved from the hexes themselves) still render, so the map stays readable without them.
- Library versions are pinned (`h3-js@4.1.0`, `deck.gl@9.0.38`) so the file keeps working as the libraries update.

## Map layout (as built: `src/nola/templates/map_v2.html`)

```
┌───────────────────────────────────────────────────────────────────────┐
│ Title · one-line explainer                                            │
│ [Layer ▾] [Year ▾] [Category ▾] [Time of day ▾] [District ▾] [Measure ▾]   total │
├───────────────────────────────────────────────────────────────────────┤
│                                                       [Table view]    │
│           H3 hexes (res 8) + district outlines/labels                 │
│                                                                       │
│ ┌ Legend ─────────┐                              ┌ About this layer ┐ │
│ │ classes + note  │                              │ definition       │ │
│ └─────────────────┘                              └──────────────────┘ │
└───────────────────────────────────────────────────────────────────────┘
```

- Funnel layers use a diverging scale centered on the citywide rate, because the research question is about divergence from the citywide pattern.
- Volume and 311 layers use a sequential scale with quintile classes.
- Flags and hotspots use categorical colors.
- Year, category and time-of-day filters apply to the density layer only. They are greyed out on the other layers, whose metrics are pooled over 2019–2025 for stability.

## Scorecard layout (as built: `src/nola/scorecards.py`)

1. Header: district, years, population.
2. **Funnel and volume vs citywide**: one row per measure, with district value, citywide value, difference, rank of 8, and a position bar among the districts.
3. **Under-reporting flags**: the list of flagged areas with a nearby block address and a plain-language reason. The watch-list tier is labelled as such.
4. Two columns: resident calls and call→report rate by year; top call types and top 311 requests.
5. Method and source note.

The index page compares all eight districts side by side.
