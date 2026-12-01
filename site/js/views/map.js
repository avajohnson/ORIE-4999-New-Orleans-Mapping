// Map: MapLibre basemap (CARTO Positron, no key) + deck.gl H3 layers. Hex fill = chosen measure;
// overlays drawn so they don't fight the fill: 311/upload counts as centroid dots, hot/cold spots as
// thick outlines, NOPD boundaries as thin lines.
import { quantileBreaks, fmt1, fmtInt, pct, pp } from "../core/stats.js";
import { STAGE, MEASURE, esc, placeTip } from "./labels.js";
import { toHash } from "../state.js";
import { scopeName } from "./sidebar.js";

export const SEQ = ["#cce3fd", "#84b9f3", "#338ced", "#1b64be", "#0e3d7e"];          // blue 100/250/400/550/700
export const DIV = ["#b3261e", "#ec4647", "#f5a3a3", "#efefef", "#84b9f3", "#338ced", "#1757ac"]; // below <- 0 -> above
export const SUPPRESSED = [218, 218, 214];
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const SEQ_RGB = SEQ.map(rgb), DIV_RGB = DIV.map(rgb);
const binOf = (x, br) => { let b = 0; while (b < br.length && x > br[b]) b++; return b; };

let overlay;
export function initMap(ctx) {
  const v = ctx.state.view || { longitude: -90.02, latitude: 29.99, zoom: 10.6 };
  const map = new maplibregl.Map({
    container: "map", style: "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json",
    center: [v.longitude, v.latitude], zoom: v.zoom, attributionControl: { compact: false },
    preserveDrawingBuffer: true, dragRotate: false, pitchWithRotate: false,
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  overlay = new deck.MapboxOverlay({ interleaved: false, layers: [] });
  map.addControl(overlay);
  map.on("moveend", () => {
    const c = map.getCenter();
    ctx.state.view = { longitude: c.lng, latitude: c.lat, zoom: map.getZoom() };
    history.replaceState(null, "", toHash(ctx.state, ctx.manifest));
  });
  map.on("error", (e) => console.warn("basemap:", e?.error?.message || e));
  ctx.map = map; ctx.overlay = overlay;
}

export function flyToFeature(ctx, f) {
  if (!f || !ctx.map) return;
  let [x0, y0, x1, y1] = [180, 90, -180, -90];
  const walk = (c) => (typeof c[0] === "number" ? ([x0, y0, x1, y1] = [Math.min(x0, c[0]), Math.min(y0, c[1]), Math.max(x1, c[0]), Math.max(y1, c[1])]) : c.forEach(walk));
  walk(f.geometry.coordinates);
  ctx.map.fitBounds([[x0, y0], [x1, y1]], { padding: 40, duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 600 });
}

/** Colors for the current values; shared by legend/table/export. */
export function scale(ctx) {
  const H = ctx.data?.hexes; if (!H) return null;
  const vals = H.value;
  if (H.kind === "diverging") {
    const dev = vals.filter((v) => v != null).map(Math.abs).sort((a, b) => a - b);
    const q = (p) => dev[Math.min(dev.length - 1, Math.floor(p * dev.length))] || 0.0001;
    const s = [q(0.5), q(0.8), q(0.95)];
    const br = [-s[2], -s[1], -s[0], s[0], s[1], s[2]];
    return { kind: "diverging", breaks: br, colors: DIV, color: (v) => DIV_RGB[binOf(v, br)] };
  }
  const br = quantileBreaks(vals, SEQ.length);
  return { kind: H.kind, breaks: br, colors: SEQ, color: (v) => SEQ_RGB[binOf(v, br)] };
}

export function formatValue(ctx, v) {
  const H = ctx.data.hexes;
  if (v == null) return "–";
  if (H.kind === "diverging") return pp(v);
  if (H.kind === "rate") return pct(v);
  return ctx.state.measure === "per1k" ? fmt1.format(v) : fmtInt.format(v);
}

export function renderMap(ctx) {
  const H = ctx.data?.hexes; if (!H || !overlay) return;
  const s = ctx.state, min = ctx.manifest.min_cell_count;
  const sc = scale(ctx);
  const rows = H.cells.map((cell, i) => ({ cell, i, v: H.value[i], n: H.count[i] }));
  const fillRows = s.police ? rows.filter((r) => r.n > 0) : [];
  const layers = [];
  layers.push(new deck.H3HexagonLayer({
    id: "fill", data: fillRows, pickable: true, filled: true, stroked: true, extruded: false,
    getHexagon: (r) => r.cell, lineWidthMinPixels: 0.5, getLineColor: [255, 255, 255, 200],
    getFillColor: (r) => (r.n < min || r.v == null ? [...SUPPRESSED, 150] : [...sc.color(r.v), 210]),
    updateTriggers: { getFillColor: [ctx.data, s.measure] },
  }));
  // analysis overlay: thick outlines
  if (s.overlay) {
    const key = s.res === 9 ? "r9" : "r8";
    const arr = ctx.overlays[key]?.[s.overlay];
    const cells = s.res === 9 ? ctx.hex9.cells : ctx.hex8.cells;
    if (arr) {
      const isResid = s.overlay.startsWith("resid");
      const data = cells.map((c, i) => ({ cell: c, v: arr[i] })).filter((d) => d.v != null && (isResid ? Math.abs(d.v) >= 1.5 : d.v !== 0));
      layers.push(new deck.H3HexagonLayer({
        id: "overlay", data, filled: false, stroked: true, getHexagon: (d) => d.cell, lineWidthUnits: "pixels", getLineWidth: 3,
        getLineColor: (d) => (d.v > 0 ? [179, 38, 30, 255] : [23, 87, 172, 255]), pickable: false,
      }));
    }
  }
  // 311 + uploaded layers as centroid dots
  const dot = (id, vals, color) => {
    const data = H.cells.map((c, i) => ({ cell: c, n: vals[i] })).filter((d) => d.n > 0);
    const mx = Math.max(1, ...data.map((d) => d.n));
    return new deck.ScatterplotLayer({
      id, data, pickable: true, radiusUnits: "pixels", getPosition: (d) => { const [la, lo] = h3.cellToLatLng(d.cell); return [lo, la]; },
      getRadius: (d) => 2 + 9 * Math.sqrt(d.n / mx), getFillColor: [...color, 200], stroked: true, getLineColor: [255, 255, 255, 230],
      lineWidthMinPixels: 1, updateTriggers: { getRadius: [ctx.data] },
    });
  };
  if (s.conds.length) layers.push(dot("s311", H.s, [244, 114, 48]));
  for (const id of s.generics) if (H.gen[id]) layers.push(dot("gen-" + id, H.gen[id], [106, 76, 226]));
  // selection
  if (s.selection.length) layers.push(new deck.H3HexagonLayer({
    id: "sel", data: s.selection.map((c) => ({ cell: c })), filled: false, stroked: true, getHexagon: (d) => d.cell,
    lineWidthUnits: "pixels", getLineWidth: 3, getLineColor: [25, 25, 25, 255] }));
  // boundaries: thin lines
  const b = ctx.boundaries;
  if (b) {
    if (s.outlines.subzones) layers.push(new deck.GeoJsonLayer({ id: "subzones", data: b.subzones, filled: false, stroked: true, getLineColor: [80, 80, 80, 110], lineWidthMinPixels: 0.6 }));
    if (s.outlines.zones) layers.push(new deck.GeoJsonLayer({ id: "zones", data: b.zones, filled: false, stroked: true, getLineColor: [60, 60, 60, 170], lineWidthMinPixels: 1 }));
    if (s.outlines.districts) {
      layers.push(new deck.GeoJsonLayer({ id: "districts", data: b.districts, filled: false, stroked: true, getLineColor: [25, 25, 25, 220], lineWidthMinPixels: 1.8 }));
      layers.push(new deck.TextLayer({ id: "dlabels", data: b.districts.features.map((f) => ({ d: f.properties.district, pos: centroid(f) })),
        getPosition: (d) => d.pos, getText: (d) => "D" + d.d, getSize: 13, getColor: [25, 25, 25, 230], fontWeight: 600,
        outlineWidth: 3, outlineColor: [255, 255, 255, 230], fontSettings: { sdf: true } }));
    }
  }
  overlay.setProps({
    layers,
    onHover: (info) => tooltip(ctx, info),
    onClick: (info, ev) => click(ctx, info, ev),
    getCursor: ({ isHovering }) => (isHovering ? "pointer" : "grab"),
  });
}

function centroid(f) {
  let sx = 0, sy = 0, n = 0;
  const walk = (c) => (typeof c[0] === "number" ? (sx += c[0], sy += c[1], n++) : c.forEach(walk));
  walk(f.geometry.coordinates);
  return [sx / n, sy / n];
}

function tooltip(ctx, info) {
  const tt = document.getElementById("tooltip");
  const o = info.object;
  if (!o || !o.cell) { tt.hidden = true; return; }
  const H = ctx.data.hexes, s = ctx.state, min = ctx.manifest.min_cell_count;
  const i = H.cells.indexOf(o.cell);
  if (i < 0) { tt.hidden = true; return; }
  const m = H.m[i];
  const sup = (n) => (n > 0 && n < min ? `&lt;${min}` : fmtInt.format(n));
  const label = s.res === 8 ? ctx.hex8.label[ctx.hex8Index.get(o.cell)] : "";
  const lines = [
    `<b>${esc(label || o.cell)}</b>${H.district[i] ? ` · District ${H.district[i]}` : ""}`,
    s.police ? `${MEASURE[s.measure]}: <b>${H.count[i] < min && s.measure !== "count" ? "suppressed" : (H.count[i] < min ? sup(H.count[i]) : formatValue(ctx, H.value[i]))}</b>` : "",
    s.police ? `${STAGE.calls}: ${sup(m[0])} · confirmed ${sup(m[1])} · reports ${sup(m[2])}` : "",
    s.conds.length ? `311 (selected): ${sup(H.s[i])}${H.resDays[i] != null ? ` · avg ${fmt1.format(H.resDays[i])} days to close` : ""}` : "",
    ...s.generics.filter((id) => H.gen[id]).map((id) => `${esc(ctx.uploads.find((u) => u.layerId === id)?.label || "Upload")}: ${sup(H.gen[id][i])}`),
    H.pop[i] != null ? `<span class="muted">Population ≈ ${fmtInt.format(H.pop[i])}${H.pop[i] < ctx.config.population.min_pop_per_hex ? " (too few for per-capita)" : ""}</span>` : "",
    `<span class="muted">${o.cell} · click to select, Shift-click to add</span>`,
  ].filter(Boolean);
  tt.innerHTML = lines.join("<br>");
  const w = document.getElementById("map").getBoundingClientRect();
  placeTip(tt, w.left + info.x, w.top + info.y);
}

function click(ctx, info, ev) {
  const o = info.object;
  if (!o || !o.cell) return;
  const s = ctx.state;
  const add = ev?.srcEvent?.shiftKey;
  let sel = add ? (s.selection.includes(o.cell) ? s.selection.filter((c) => c !== o.cell) : [...s.selection, o.cell]) : [o.cell];
  if (!add && s.selection.length === 1 && s.selection[0] === o.cell) sel = [];
  ctx.set({ selection: sel, scope: sel.length ? { type: "hex", ids: sel } : { type: "city", ids: [] } });
}

export { scopeName };
