// Hour x weekday heatmap (canvas). Shows the current scope; selecting cells filters the map.
// The map can only filter by 6-hour block x weekday/weekend (the published aggregates' time
// grain), so a selection snaps to those blocks and the highlighted cells say exactly what applies.
import { DOW, STAGE, CONDITION, esc, placeTip } from "./labels.js";
import { fmtInt } from "../core/stats.js";
import { scopeName } from "./sidebar.js";

const SEQ = [[236, 243, 252], [204, 227, 253], [132, 185, 243], [51, 140, 237], [27, 100, 190], [14, 61, 126]];
const DIV = [[179, 38, 30], [236, 70, 71], [245, 163, 163], [239, 239, 239], [132, 185, 243], [51, 140, 237], [23, 87, 172]];
const M = { left: 40, top: 18, right: 10, bottom: 6 };
let cv, drag = null, hover = null, lastGeom = null;

export function initGrid(ctx) {
  cv = document.getElementById("gridcanvas");
  cv.tabIndex = 0;
  const cellAt = (ev) => {
    const g = lastGeom; if (!g) return null;
    const r = cv.getBoundingClientRect();
    const x = ev.clientX - r.left - M.left, y = ev.clientY - r.top - M.top;
    const h = Math.floor(x / g.cw), d = Math.floor(y / g.ch);
    return h >= 0 && h < 24 && d >= 0 && d < 7 ? { d, h } : null;
  };
  cv.addEventListener("pointerdown", (ev) => { const c = cellAt(ev); if (c) { drag = { a: c, b: c }; cv.setPointerCapture(ev.pointerId); draw(ctx); } });
  cv.addEventListener("pointermove", (ev) => {
    const c = cellAt(ev); hover = c;
    if (drag && c) drag.b = c;
    draw(ctx); showTip(ctx, ev, c);
  });
  cv.addEventListener("pointerleave", () => { hover = null; document.getElementById("tooltip").hidden = true; draw(ctx); });
  cv.addEventListener("pointerup", () => {
    if (!drag) return;
    const blocks = blocksFor(ctx, drag.a, drag.b);
    drag = null;
    const cur = new Set(ctx.state.gridSel.map(([t, w]) => `${t}${w}`));
    const add = blocks.filter(([t, w]) => !cur.has(`${t}${w}`));
    // clicking a single already-selected block toggles it off
    const next = add.length ? [...ctx.state.gridSel, ...add] : ctx.state.gridSel.filter(([t, w]) => !blocks.some(([a, b]) => a === t && b === w));
    ctx.set({ gridSel: next });
  });
  let kd = { d: 0, h: 12 };
  cv.addEventListener("keydown", (ev) => {
    const mv = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[ev.key];
    if (mv) { kd = { d: (kd.d + mv[0] + 7) % 7, h: (kd.h + mv[1] + 24) % 24 }; hover = kd; draw(ctx); ev.preventDefault(); }
    if (ev.key === "Enter" || ev.key === " ") { drag = { a: kd, b: kd }; cv.dispatchEvent(new PointerEvent("pointerup")); ev.preventDefault(); }
  });
  document.getElementById("grid-share").addEventListener("change", (e) => ctx.set({ gridMode: e.target.checked ? "share" : "count" }, { query: false }));
  document.getElementById("grid-compare").addEventListener("change", (e) => ctx.set({ gridCompare: e.target.checked }, { query: false }));
  new ResizeObserver(() => draw(ctx)).observe(document.getElementById("gridpane"));
  // draggable splitter between map and grid
  const sp = document.getElementById("splitter"), main = sp.parentElement;
  let start = null;
  const setSplit = (frac) => { main.style.gridTemplateRows = `${frac * 100}fr 6px ${(1 - frac) * 100}fr`; ctx.map?.resize(); };
  sp.addEventListener("pointerdown", (e) => { start = main.getBoundingClientRect(); sp.setPointerCapture(e.pointerId); });
  sp.addEventListener("pointermove", (e) => { if (start) setSplit(Math.min(0.85, Math.max(0.25, (e.clientY - start.top) / start.height))); });
  sp.addEventListener("pointerup", () => { start = null; });
  let frac = 0.65;
  sp.addEventListener("keydown", (e) => { if (e.key === "ArrowUp" || e.key === "ArrowDown") { frac = Math.min(0.85, Math.max(0.25, frac + (e.key === "ArrowUp" ? -0.05 : 0.05))); setSplit(frac); e.preventDefault(); } });
}

/** Cells (d,h) rectangle -> the (tod block, weekend) pairs it touches. */
function blocksFor(ctx, a, b) {
  const tods = ctx.config.temporal.tod_buckets;
  const out = new Set();
  for (let d = Math.min(a.d, b.d); d <= Math.max(a.d, b.d); d++)
    for (let h = Math.min(a.h, b.h); h <= Math.max(a.h, b.h); h++) {
      const t = tods.findIndex(([, lo, hi]) => h >= lo && h < hi);
      out.add(`${t}${d >= 5 ? 1 : 0}`);
    }
  return [...out].map((x) => [Number(x[0]), Number(x[1])]);
}
const blockOf = (ctx, d, h) => [ctx.config.temporal.tod_buckets.findIndex(([, lo, hi]) => h >= lo && h < hi), d >= 5 ? 1 : 0];

function values(ctx) {
  const G = ctx.data?.grid; if (!G) return null;
  const s = ctx.state;
  const sum = (a) => a.reduce((x, y) => x + y, 0) || 1;
  const share = s.gridMode === "share" || s.gridCompare;
  const g = share ? G.grid.map((v) => v / sum(G.grid)) : Array.from(G.grid);
  if (s.gridCompare) { const c = G.city.map((v) => v / sum(G.city)); return { v: g.map((x, i) => x - c[i]), kind: "diff" }; }
  return { v: g, kind: share ? "share" : "count" };
}

export function renderGrid(ctx) {
  const G = ctx.data?.grid; if (!G) return;
  const s = ctx.state;
  document.getElementById("grid-share").checked = s.gridMode === "share";
  document.getElementById("grid-compare").checked = s.gridCompare;
  document.getElementById("grid-compare").disabled = s.scope.type === "city";
  const what = G.dataset === "cfs" ? `${STAGE[s.stage]}` : G.dataset === "s311" ? `311: ${s.conds.map((k) => CONDITION[ctx.manifest.dims.condition[k]]).join(", ")}` : G.dataset === "generic" ? "Uploaded layer" : "No dataset selected";
  const total = G.grid.reduce((a, b) => a + b, 0);
  document.getElementById("gridtitle").textContent = `Hour × weekday · ${what} · ${scopeName(ctx)} · ${fmtInt.format(total)}`;
  document.getElementById("gridnote").innerHTML = G.coarse && G.ignored.length
    ? `For a ${s.scope.type}, the grid covers all ${esc(G.ignored.join(", "))} (the published per-${s.scope.type} hour data isn't broken down further). The map still applies every filter.` : "";
  draw(ctx);
}

function draw(ctx) {
  if (!cv || !ctx.data?.grid) return;
  const V = values(ctx); if (!V) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, Hh = 210;
  cv.width = W * dpr; cv.height = Hh * dpr; cv.style.height = Hh + "px";
  const c = cv.getContext("2d"); c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = "#ffffff"; c.fillRect(0, 0, W, Hh);
  const cw = (W - M.left - M.right) / 24, ch = (Hh - M.top - M.bottom) / 7;
  lastGeom = { cw, ch };
  const vals = V.v;
  let color;
  if (V.kind === "diff") {
    const mx = Math.max(1e-9, ...vals.map(Math.abs));
    color = (x) => DIV[Math.max(0, Math.min(6, Math.round(3 + (x / mx) * 3)))];
  } else {                                   // quintiles of the 168 cells (like the map)
    const sorted = vals.filter((x) => x > 0).sort((a, b) => a - b);
    const br = [1, 2, 3, 4].map((i) => sorted[Math.floor((i * sorted.length) / 5)] ?? Infinity);
    color = (x) => { if (x <= 0) return SEQ[0]; let b = 0; while (b < 4 && x > br[b]) b++; return SEQ[b + 1]; };
  }
  const sel = new Set(ctx.state.gridSel.map(([t, w]) => `${t}${w}`));
  const dragBlocks = drag ? new Set(blocksFor(ctx, drag.a, drag.b).map(([t, w]) => `${t}${w}`)) : null;
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) {
    const x = M.left + h * cw, y = M.top + d * ch;
    c.fillStyle = `rgb(${color(vals[d * 24 + h]).join(",")})`;
    c.fillRect(x + 1, y + 1, cw - 2, ch - 2);                  // 2px surface gap between cells
    const [t, wk] = blockOf(ctx, d, h);
    if (sel.has(`${t}${wk}`) || dragBlocks?.has(`${t}${wk}`)) { c.strokeStyle = "#191919"; c.lineWidth = 2; c.strokeRect(x + 1.5, y + 1.5, cw - 3, ch - 3); }
    if (hover && hover.d === d && hover.h === h) { c.strokeStyle = "#1757ac"; c.lineWidth = 2; c.strokeRect(x + 1, y + 1, cw - 2, ch - 2); }
  }
  c.fillStyle = "#666666"; c.font = "11px system-ui, sans-serif"; c.textBaseline = "middle";
  DOW.forEach((n, d) => c.fillText(n, 6, M.top + d * ch + ch / 2));
  c.textAlign = "center"; c.textBaseline = "alphabetic";
  for (let h = 0; h < 24; h += 3) c.fillText(String(h).padStart(2, "0"), M.left + h * cw + cw / 2, 12);
  c.textAlign = "left";
}

function showTip(ctx, ev, cell) {
  const tt = document.getElementById("tooltip");
  if (!cell) { tt.hidden = true; return; }
  const G = ctx.data.grid, V = values(ctx);
  const i = cell.d * 24 + cell.h, n = G.grid[i], min = ctx.manifest.min_cell_count;
  const v = V.v[i];
  const shown = V.kind === "count" ? (n > 0 && n < min ? `&lt;${min}` : fmtInt.format(n)) : V.kind === "share" ? (v * 100).toFixed(2) + "% of week"
    : ((v > 0 ? "+" : "") + (v * 100).toFixed(2) + " pts vs citywide share");
  tt.innerHTML = `<b>${DOW[cell.d]} ${String(cell.h).padStart(2, "0")}:00</b><br>${shown}${V.kind !== "count" ? `<br><span class="muted">${n > 0 && n < min ? "&lt;" + min : fmtInt.format(n)} records</span>` : ""}<br><span class="muted">Click or drag to filter the map</span>`;
  placeTip(tt, ev.clientX, ev.clientY - 90);
}

export function gridCanvas() { return cv; }
