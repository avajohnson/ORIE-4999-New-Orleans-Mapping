// Bootstrap: worker RPC, state <-> URL, query scheduling, and the views.
import { defaultState, fromHash, queryOf, toHash } from "./state.js";
import { initSidebar, renderSidebar } from "./views/sidebar.js";
import { initMap, renderMap, flyToFeature } from "./views/map.js";
import { initGrid, renderGrid } from "./views/grid.js";
import { renderDetail } from "./views/detail.js";
import { renderLegend, renderTable } from "./views/legend.js";
import { initDialogs } from "./views/dialogs.js";

// ---------------------------------------------------------------- worker RPC
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
let seq = 0;
const pending = new Map();
worker.onmessage = (ev) => {
  const { id, type, data } = ev.data;
  const p = pending.get(id); if (!p) return;
  if (type === "progress") { p.onProgress?.(data); return; }
  pending.delete(id);
  type === "error" ? p.reject(Object.assign(new Error(data.message), data)) : p.resolve(data);
};
export function rpc(type, payload = {}, onProgress) {
  const id = ++seq;
  return { id, promise: new Promise((resolve, reject) => { pending.set(id, { resolve, reject, onProgress }); worker.postMessage({ id, type, ...payload }); }) };
}

// ---------------------------------------------------------------- app context
const ctx = {
  state: null, manifest: null, config: null, data: null, boundaries: null, overlays: null, events: null,
  hex8: null, hex9: null, liveSources: [], uploads: [], labels: {},
  set(patch, { query = true, replace = false } = {}) {
    Object.assign(ctx.state, patch);
    const h = toHash(ctx.state, ctx.manifest);
    if (location.hash !== h) history[replace ? "replaceState" : "pushState"](null, "", h);
    renderSidebar(ctx);
    if (query) schedule(); else renderAll();
  },
  status(msg) { const s = document.getElementById("status"); s.hidden = !msg; s.textContent = msg || ""; },
  flyTo: (f) => flyToFeature(ctx, f),
};
window.__nola = ctx;                         // for debugging and the browser smoke test

let timer = null, inflight = 0, lastQuery = 0;
function schedule() { clearTimeout(timer); timer = setTimeout(runQuery, 30); }
async function runQuery() {
  const my = ++lastQuery;
  inflight++; ctx.status(inflight > 0 && !ctx.data ? "Loading data…" : "");
  const t0 = performance.now();
  try {
    const data = await rpc("query", { q: queryOf(ctx.state) }).promise;
    if (my !== lastQuery) return;           // a newer query superseded this one
    ctx.data = data; ctx.queryMs = performance.now() - t0;
    renderAll();
    if (ctx.state.selection.length) loadDetail();
    else document.getElementById("detail").hidden = true;
  } catch (e) { ctx.status("Error: " + e.message); console.error(e); }
  finally { inflight--; if (my === lastQuery) ctx.status(""); }
}
export async function loadDetail() {
  const s = ctx.state;
  if (!s.selection.length) { document.getElementById("detail").hidden = true; return; }
  const d = await rpc("detail", { q: queryOf(s), hexes: s.selection }).promise;
  renderDetail(ctx, d);
}
function renderAll() {
  renderMap(ctx); renderLegend(ctx); renderTable(ctx); renderGrid(ctx);
  document.body.dataset.ready = "1";
}
ctx.renderAll = renderAll;
ctx.loadDetail = loadDetail;
ctx.rpc = rpc;

// ---------------------------------------------------------------- boot
async function boot() {
  const getJ = (f) => fetch("data/" + f).then((r) => { if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`); return r.json(); });
  const init = await rpc("init", { base: new URL("data/", location.href).href }).promise;
  ctx.manifest = init.manifest; ctx.config = init.config;
  const [boundaries, overlays, events, hex8, hex9] = await Promise.all([
    getJ("boundaries.json").catch(() => null), getJ("overlays.json").catch(() => ({ r8: {}, r9: {}, definitions: {} })),
    getJ("events_lift.json").catch(() => ({ rows: [] })), getJ("hex8.json"), getJ("hex9.json")]);
  Object.assign(ctx, { boundaries, overlays, events, hex8, hex9 });
  ctx.hex8Index = new Map(hex8.cells.map((c, i) => [c, i]));
  ctx.hex9Index = new Map(hex9.cells.map((c, i) => [c, i]));
  ctx.state = location.hash ? fromHash(location.hash, ctx.manifest) : defaultState(ctx.manifest);
  const m = ctx.manifest;
  const updated = Math.max(...m.datasets.map((d) => d.rows_updated_at || 0));
  document.getElementById("freshness").textContent =
    `Baked ${m.years[0]}–${m.years[m.years.length - 1]} · source updated ${new Date(updated * 1000).toLocaleDateString()} · exported ${m.exported_at.slice(0, 10)}`;
  initSidebar(ctx); initMap(ctx); initGrid(ctx); initDialogs(ctx);
  renderSidebar(ctx);
  window.addEventListener("popstate", () => { ctx.state = fromHash(location.hash, ctx.manifest); renderSidebar(ctx); schedule(); });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !document.querySelector("dialog[open]") && (ctx.state.selection.length || ctx.state.scope.type === "hex")) {
      ctx.set({ selection: [], scope: { type: "city", ids: [] } });
    }
  });
  document.getElementById("toggle-sidebar").addEventListener("click", (e) => {
    const L = document.getElementById("layout"); const c = L.classList.toggle("collapsed");
    e.currentTarget.setAttribute("aria-expanded", String(!c)); ctx.map?.resize();
  });
  // live years in a shared link: reload them
  for (const key of ctx.state.live) ctx.loadLive?.(key);
  schedule();
}
boot().catch((e) => { ctx.status("Could not load the site data: " + e.message); console.error(e); });
