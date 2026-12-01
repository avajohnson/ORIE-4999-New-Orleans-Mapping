// Dialogs: Add data (live from data.nola.gov / upload), Share, Export.
import { discover, viewMeta } from "../core/socrata.js";
import { detectSchema } from "../core/process.js";
import { toHash } from "../state.js";
import { DOW, MEASURE, STAGE, esc } from "./labels.js";
import { scale, formatValue } from "./map.js";
import { gridCanvas } from "./grid.js";
import { scopeName } from "./sidebar.js";

const $ = (s, r = document) => r.querySelector(s);
const TOKEN_KEY = "nola.socrataToken";
const token = () => { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; } };

export function initDialogs(ctx) {
  for (const d of document.querySelectorAll("dialog")) d.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) d.close(); });
  // tabs
  const add = $("#dlg-add");
  add.querySelectorAll("[role=tab]").forEach((b) => b.addEventListener("click", () => {
    add.querySelectorAll("[role=tab]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    add.querySelectorAll("[data-panel]").forEach((p) => { p.hidden = p.dataset.panel !== b.dataset.tab; });
  }));
  ctx.openAddData = () => { renderLive(ctx); renderUpload(ctx); add.showModal(); };
  ctx.loadLive = (key) => { const [kind, y] = key.split(":"); return startLive(ctx, { kind, year: Number(y) }); };
  ctx.removeLayer = async (layerId) => {
    await ctx.rpc("removeLayer", { layerId }).promise;
    ctx.uploads = ctx.uploads.filter((u) => u.layerId !== layerId);
    const live = ctx.liveSources.find((u) => u.layerId === layerId);
    ctx.liveSources = ctx.liveSources.filter((u) => u.layerId !== layerId);
    ctx.set({ generics: ctx.state.generics.filter((g) => g !== layerId), live: live ? ctx.state.live.filter((k) => k !== live.key) : ctx.state.live });
  };
  // share
  $("#btn-share").addEventListener("click", () => {
    $("#share-url").value = location.origin + location.pathname + toHash(ctx.state, ctx.manifest);
    $("#share-note").textContent = ctx.uploads.length ? "Uploaded layers stay on this computer and are not part of the link." : "";
    $("#dlg-share").showModal(); $("#share-url").select();
  });
  $("#share-copy").addEventListener("click", async (e) => {
    try { await navigator.clipboard.writeText($("#share-url").value); e.target.textContent = "Copied"; } catch { $("#share-url").select(); }
  });
  // export
  $("#btn-export").addEventListener("click", () => $("#dlg-export").showModal());
  $("#exp-hex").addEventListener("click", () => download(ctx, "hexes", hexCsv(ctx), "text/csv"));
  $("#exp-grid").addEventListener("click", () => download(ctx, "hour_weekday", gridCsv(ctx), "text/csv"));
  $("#exp-png").addEventListener("click", () => exportPng(ctx));
}

// ---------------------------------------------------------------- live
function renderLive(ctx) {
  const p = $('#dlg-add [data-panel="live"]');
  const cfg = ctx.config, baked = ctx.manifest.years;
  const known = Object.entries(cfg.datasets.calls_for_service).map(([y, id]) => ({ y, id, kind: "Calls for Service" }))
    .concat(Object.entries(cfg.datasets.epr).map(([y, id]) => ({ y, id, kind: "Electronic Police Reports" })));
  p.innerHTML = `
    <p class="hint">New yearly tables are pulled straight from data.nola.gov in your browser and aggregated the same way as the baked data (same cleaning rules, from <a href="data/config.json" target="_blank">config.json</a>). Raw rows are discarded after aggregation; results are cached on this computer.</p>
    <div class="row"><button class="btn primary" id="live-discover">Check for new data</button>
      <span class="hint" id="live-discover-msg"></span></div>
    <div class="reglist" id="live-new"></div>
    <details style="margin-top:8px"><summary>Datasets already in the site (${baked[0]}–${baked[baked.length - 1]})</summary>
      <div class="reglist">${known.map((k) => `<div class="row"><span style="flex:1">${k.kind} ${k.y}</span><code>${k.id}</code><span class="badge">Baked</span></div>`).join("")}
      <div class="row"><span style="flex:1">311 OPCD Calls (2012–present), 2019–${baked[baked.length - 1]}</span><code>${cfg.datasets.service_311}</code><span class="badge">Baked</span></div></div></details>
    <details style="margin-top:8px"><summary>Add dataset by ID</summary>
      <div class="mapgrid" style="margin-top:6px"><label for="live-id">Socrata ID or URL</label><input class="full" id="live-id" placeholder="e.g. 4xwx-sfte or https://data.nola.gov/…">
      <label for="live-year">Year</label><input class="full" id="live-year" type="number" min="2010" max="2100" placeholder="e.g. 2026">
      <label for="live-epr">Matching EPR ID (optional)</label><input class="full" id="live-epr" placeholder="joins police reports"></div>
      <div class="row"><button class="btn" id="live-add">Load</button><span class="hint" id="live-add-msg"></span></div></details>
    <details style="margin-top:8px"><summary>Socrata app token (optional)</summary>
      <p class="hint">Raises API rate limits. Stored only in this browser (localStorage), never sent anywhere except data.nola.gov.</p>
      <input class="full" id="live-token" value="${esc(token())}" placeholder="paste token"></details>
    <div id="live-progress" hidden><div class="progress"><div></div></div><div class="row"><span class="hint" id="live-msg" style="flex:1"></span><button class="btn small" id="live-cancel">Cancel</button></div></div>`;
  $("#live-token").addEventListener("change", (e) => { try { localStorage.setItem(TOKEN_KEY, e.target.value.trim()); } catch { /* ignore */ } });
  $("#live-discover").addEventListener("click", async () => {
    const msg = $("#live-discover-msg"); msg.textContent = "Searching data.nola.gov…";
    try {
      const found = await discover(cfg.domain, { token: token() });
      const maxBaked = baked[baked.length - 1];
      const cfsNew = found.filter((f) => f.kind === "cfs" && f.year > maxBaked);
      const epr = new Map(found.filter((f) => f.kind === "epr").map((f) => [f.year, f.id]));
      const now = new Date().getFullYear();
      const s311 = []; for (let y = maxBaked + 1; y <= now; y++) s311.push(y);
      msg.textContent = cfsNew.length ? "" : `No Calls for Service table newer than ${maxBaked} yet.`;
      $("#live-new").innerHTML = [
        ...cfsNew.map((f) => `<div class="row"><span style="flex:1">${esc(f.name)} ${epr.has(f.year) ? "+ Electronic Police Report " + f.year : "<span class='hint'>(no EPR table yet: reports unavailable)</span>"}</span>
          <code>${f.id}</code><button class="btn small" data-load="cfs:${f.year}" data-id="${f.id}" data-epr="${epr.get(f.year) || ""}" data-epr2="${epr.get(f.year + 1) || ""}">Load</button></div>`),
        ...s311.map((y) => `<div class="row"><span style="flex:1">311 requests created in ${y}</span><code>${cfg.datasets.service_311}</code>
          <button class="btn small" data-load="s311:${y}" data-id="${cfg.datasets.service_311}">Load</button></div>`),
      ].join("");
      $("#live-new").querySelectorAll("[data-load]").forEach((b) => b.addEventListener("click", () => {
        const [kind, y] = b.dataset.load.split(":");
        startLive(ctx, { kind, year: Number(y), id: b.dataset.id, eprId: b.dataset.epr || null, eprIdsExtra: b.dataset.epr2 ? [b.dataset.epr2] : [] });
      }));
    } catch (e) { msg.textContent = "Search failed: " + e.message + ". Use Add dataset by ID."; }
  });
  $("#live-add").addEventListener("click", async () => {
    const m = $("#live-add-msg");
    const id = ($("#live-id").value.match(/[a-z0-9]{4}-[a-z0-9]{4}/i) || [])[0];
    const year = Number($("#live-year").value);
    if (!id || !year) { m.textContent = "Enter a dataset ID and a year."; return; }
    if (baked.includes(year)) { m.textContent = `${year} is already baked into the site.`; return; }
    m.textContent = "Checking schema…";
    try {
      const meta = await viewMeta(cfg.domain, id, { token: token() });
      const kind = detectSchema(meta.fields);
      if (kind !== "cfs" && kind !== "s311") { m.textContent = `“${meta.name}” isn't a Calls for Service or 311 table (fields: ${meta.fields.slice(0, 6).join(", ")}…). Download it as CSV and use Upload to map its columns.`; return; }
      m.textContent = `Detected ${kind === "cfs" ? "Calls for Service" : "311"}: ${meta.name}`;
      startLive(ctx, { kind, year, id, eprId: ($("#live-epr").value.match(/[a-z0-9]{4}-[a-z0-9]{4}/i) || [])[0] || null });
    } catch (e) { m.textContent = "Could not read that dataset: " + e.message; }
  });
}

let liveJob = null;
async function startLive(ctx, { kind, year, id, eprId, eprIdsExtra = [] }) {
  const cfg = ctx.config;
  id ||= kind === "s311" ? cfg.datasets.service_311 : cfg.datasets.calls_for_service[String(year)];
  if (kind === "cfs" && !id) {           // shared link to a live year: rediscover its IDs
    const found = await discover(cfg.domain, { token: token() }).catch(() => []);
    id = found.find((f) => f.kind === "cfs" && f.year === year)?.id;
    eprId = found.find((f) => f.kind === "epr" && f.year === year)?.id || null;
    const next = found.find((f) => f.kind === "epr" && f.year === year + 1)?.id;
    if (next) eprIdsExtra = [next];
    if (!id) { ctx.status(`No Calls for Service ${year} table on data.nola.gov`); return; }
  }
  const pr = $("#live-progress");
  if (pr) pr.hidden = false;
  const bar = pr?.querySelector(".progress > div"), msg = $("#live-msg");
  ctx.status(`Loading ${kind === "cfs" ? "Calls for Service" : "311"} ${year} from data.nola.gov…`);
  const job = ctx.rpc("live", { job: { kind, year, id, eprId, eprIdsExtra, token: token() } }, (p) => {
    if (bar && p.total) bar.style.width = Math.min(100, (p.done / p.total) * 100) + "%";
    if (msg) msg.textContent = p.msg;
    ctx.status(p.msg);
  });
  liveJob = job.id;
  const cancel = $("#live-cancel");
  if (cancel) cancel.onclick = () => ctx.rpc("cancel", { job: liveJob });
  try {
    const r = await job.promise;
    const key = `${kind}:${year}`;
    ctx.liveSources = ctx.liveSources.filter((x) => x.key !== key);
    ctx.liveSources.push({ layerId: r.source, key, kind, live: true,
      label: `${r.name} · Live · data.nola.gov · updated ${new Date(r.updatedAt * 1000).toLocaleDateString()}${r.cached ? " (cached)" : ""}` });
    if (msg) msg.textContent = `Loaded ${(r.stats.calls ?? r.stats.kept ?? 0).toLocaleString()} records for ${year}.` +
      (r.stats.report_months_observed ? ` Police reports observed for ${r.stats.report_months_observed.length} months.` : "");
    const ys = ctx.state.years;
    ctx.set({ live: [...new Set([...ctx.state.live, key])], years: [Math.min(ys[0], year), Math.max(ys[1], year)] });
  } catch (e) {
    if (msg) msg.textContent = e.cancelled ? "Cancelled." : "Failed: " + e.message;
    ctx.status(e.cancelled ? "" : "Live load failed: " + e.message);
  } finally { setTimeout(() => ctx.status(""), 2500); }
}

// ---------------------------------------------------------------- upload
function renderUpload(ctx) {
  const p = $('#dlg-add [data-panel="upload"]');
  p.innerHTML = `
    <p><strong>Your file is processed on this computer and is not uploaded anywhere.</strong></p>
    <p class="hint">CSV or GeoJSON points. Calls for Service and 311 exports from data.nola.gov are recognised automatically (also with their CSV column names, e.g. NOPD_Item, TypeText, TimeCreate); anything else gets a column-mapping step.</p>
    <input type="file" id="up-file" accept=".csv,.geojson,.json,text/csv,application/geo+json">
    <div id="up-progress" hidden><div class="progress"><div></div></div><div class="row"><span class="hint" id="up-msg" style="flex:1"></span><button class="btn small" id="up-cancel">Cancel</button></div></div>
    <div id="up-step"></div>`;
  $("#up-file").addEventListener("change", (e) => parseFile(ctx, e.target.files[0]));
}

async function parseFile(ctx, file) {
  if (!file) return;
  const pr = $("#up-progress"), bar = pr.querySelector(".progress > div"), msg = $("#up-msg"), step = $("#up-step");
  pr.hidden = false; step.innerHTML = "";
  const job = ctx.rpc("uploadParse", { file }, (p) => { bar.style.width = Math.min(100, (p.done / p.total) * 100) + "%"; msg.textContent = p.msg; });
  $("#up-cancel").onclick = () => ctx.rpc("cancel", { job: job.id });
  try {
    const r = await job.promise;
    msg.textContent = `${r.n.toLocaleString()} rows, ${r.fields.length} columns read.`;
    const opts = (sel) => `<option value="">—</option>` + r.fields.map((f) => `<option ${f === sel ? "selected" : ""}>${esc(f)}</option>`).join("");
    const guess = (re) => r.fields.find((f) => re.test(f)) || "";
    const schemaName = { cfs: "Calls for Service", s311: "311 requests", epr: "Electronic Police Reports" }[r.schema];
    step.innerHTML = `
      ${r.schema === "cfs" || r.schema === "s311" ? `<p>Recognised as <strong>${schemaName}</strong>. It will be cleaned with the same rules as the baked data.</p>
        <div class="row"><button class="btn primary" id="up-known">Add as ${schemaName}</button></div><p class="hint">Or map it as a generic point layer:</p>` : ""}
      ${r.schema === "epr" ? `<p class="hint">Recognised as Electronic Police Reports. EPR has no coordinates of its own; load the matching Calls for Service year from data.nola.gov instead, which joins reports automatically.</p>` : ""}
      <div class="mapgrid">
        <label for="m-lat">Latitude</label><select id="m-lat" class="full">${opts(guess(/^(lat|latitude|y_?lat|__lat)$/i))}</select>
        <label for="m-lon">Longitude</label><select id="m-lon" class="full">${opts(guess(/^(lon|lng|long|longitude|__lon)$/i))}</select>
        <label for="m-x">…or X / Y</label><span><select id="m-x">${opts(guess(/^(x|mapx)$/i))}</select> <select id="m-y">${opts(guess(/^(y|mapy)$/i))}</select>
          <select id="m-crs"><option value="EPSG:3452">Louisiana South State Plane ft (EPSG:3452)</option><option value="EPSG:4326">WGS84 lon/lat</option></select></span>
        <label for="m-point">…or a point column</label><select id="m-point" class="full">${opts(guess(/^(location|point|the_geom|geocoded_column)$/i))}</select>
        <label for="m-time">Date / time</label><select id="m-time" class="full">${opts(guess(/(date|time|created)/i))}</select>
        <span></span><span class="hint" id="m-preview"></span>
        <label for="m-cat">Category (optional)</label><select id="m-cat" class="full">${opts("")}</select>
        <label for="m-id">ID for de-duplication (optional)</label><select id="m-id" class="full">${opts("")}</select>
      </div>
      <div class="row"><button class="btn" id="up-generic">Add point layer</button></div>
      <div id="up-result"></div>`;
    const prev = () => { const f = $("#m-time").value; $("#m-preview").textContent = f ? "e.g. " + r.sample.slice(0, 3).map((x) => x[f]).join(" · ") : ""; };
    $("#m-time").addEventListener("change", prev); prev();
    $("#up-known")?.addEventListener("click", () => finishUpload(ctx, { asGeneric: false }));
    $("#up-generic").addEventListener("click", () => {
      const v = (id) => $(id).value || undefined;
      const mapping = { lat: v("#m-lat"), lon: v("#m-lon"), x: v("#m-x"), y: v("#m-y"), crs: v("#m-crs"), point: v("#m-point"),
                        time: v("#m-time"), category: v("#m-cat"), id: v("#m-id") };
      if (!mapping.lat && !mapping.x && !mapping.point) mapping.lat = undefined;
      if (!(mapping.lat && mapping.lon) && !(mapping.x && mapping.y) && !mapping.point && !r.fields.includes("__lat")) { $("#up-result").innerHTML = `<p class="err">Choose latitude/longitude, X/Y or a point column.</p>`; return; }
      if (!mapping.time) { $("#up-result").innerHTML = `<p class="err">Choose a date/time column.</p>`; return; }
      if (!mapping.lat) { delete mapping.lat; delete mapping.lon; }
      finishUpload(ctx, { asGeneric: true, mapping });
    });
  } catch (e) { msg.textContent = e.cancelled ? "Cancelled." : "Could not read the file: " + e.message; }
}

async function finishUpload(ctx, opts) {
  const out = $("#up-result") || $("#up-step");
  try {
    const r = await ctx.rpc("uploadMap", { opts }).promise;
    if (r.error) { out.innerHTML = `<p class="err">${esc(r.error)}</p>`; return; }
    const st = r.stats;
    const dropped = [["outside Orleans / bad coordinates", st.bad_coords ?? st.no_coords], ["bad or missing dates", st.bad_time ?? st.no_time],
                     ["duplicate IDs", st.duplicate_item ?? st.duplicate_id]].filter(([, n]) => n);
    out.innerHTML = `<p><strong>Added “${esc(r.label)}”.</strong> Rows read: ${st.raw.toLocaleString()}. Kept: ${(st.kept ?? st.calls ?? 0).toLocaleString()}.
      ${dropped.map(([k, n]) => `Dropped ${n.toLocaleString()} (${k}).`).join(" ")} ${st.minDate ? `Dates ${st.minDate} to ${st.maxDate}.` : ""} ${r.years ? "Years " + r.years.join(", ") + "." : ""}</p>
      ${r.note ? `<p class="hint">${esc(r.note)}</p>` : ""}`;
    ctx.uploads.push({ layerId: r.layerId, label: r.label, kind: r.kind });
    if (r.kind === "generic") ctx.set({ generics: [...ctx.state.generics, r.layerId] });
    else { const ys = ctx.state.years; ctx.set({ years: [Math.min(ys[0], ...r.years), Math.max(ys[1], ...r.years)] }); }
  } catch (e) { out.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}

// ---------------------------------------------------------------- export
function stamp(ctx) {
  const s = ctx.state;
  return `${MEASURE[s.measure]}${s.measure.startsWith("rate") && s.diff ? " vs citywide" : ""} · ${STAGE[s.stage]} · ${s.years[0]}–${s.years[1]} · ${scopeName(ctx)}`;
}
function csvCell(v) { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
function hexCsv(ctx) {
  const H = ctx.data.hexes, min = ctx.manifest.min_cell_count;
  const head = ["h3_cell", "resolution", "district", "population", "calls", "confirmed", "reports", "calls_months_observed", "confirmed_months_observed",
                "gone_on_arrival", "unfounded", "measure", "value", "311_selected"];
  const sup = (n) => (n > 0 && n < min ? `<${min}` : n);
  const lines = [`# NOLA Calls Mapped export · ${stamp(ctx)} · counts under ${min} suppressed · source: data.nola.gov, manifest exported ${ctx.manifest.exported_at}`, head.join(",")];
  H.cells.forEach((c, i) => {
    const m = H.m[i];
    lines.push([c, H.res, H.district[i] ?? "", H.pop[i] ?? "", ...m.map(sup), ctx.state.measure, H.count[i] < min ? "" : H.value[i] ?? "", sup(H.s[i])].map(csvCell).join(","));
  });
  return lines.join("\n");
}
function gridCsv(ctx) {
  const G = ctx.data.grid, min = ctx.manifest.min_cell_count;
  const lines = [`# ${stamp(ctx)}${G.coarse ? " · grid covers all " + G.ignored.join(", ") : ""}`, "weekday,hour,count,citywide_count"];
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) {
    const n = G.grid[d * 24 + h], c = G.city[d * 24 + h];
    lines.push([DOW[d], h, n > 0 && n < min ? `<${min}` : n, c > 0 && c < min ? `<${min}` : c].join(","));
  }
  return lines.join("\n");
}
function download(ctx, name, text, type) {
  const blob = text instanceof Blob ? text : new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = `nola_${name}_${ctx.state.years.join("-")}.${type === "image/png" ? "png" : "csv"}`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function exportPng(ctx) {
  const map = ctx.map, deckCanvas = ctx.overlay?._deck?.canvas;
  ctx.overlay?._deck?.redraw(true);
  const mc = map.getCanvas(), gc = gridCanvas();
  const W = mc.width, scaleF = W / mc.clientWidth;
  const legendH = 120 * scaleF, gridH = gc.height * (W / gc.width), titleH = 40 * scaleF, footH = 26 * scaleF;
  const c = document.createElement("canvas"); c.width = W; c.height = titleH + mc.height + legendH + gridH + footH;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = "#191919"; g.font = `600 ${16 * scaleF}px system-ui, sans-serif`; g.fillText("NOLA Calls Mapped", 12 * scaleF, 18 * scaleF);
  g.font = `${12 * scaleF}px system-ui, sans-serif`; g.fillStyle = "#666"; g.fillText(stamp(ctx), 12 * scaleF, 34 * scaleF);
  g.drawImage(mc, 0, titleH);
  if (deckCanvas) g.drawImage(deckCanvas, 0, titleH, mc.width, mc.height);
  // legend
  const sc = scale(ctx); let y = titleH + mc.height + 18 * scaleF;
  g.fillStyle = "#666"; g.fillText(document.querySelector("#legend .t")?.textContent || "", 12 * scaleF, y);
  if (sc) {
    const vals = ctx.data.hexes.value.filter((v) => v != null);
    const lo = sc.kind === "diverging" ? null : [Math.min(...vals), ...sc.breaks];
    sc.colors.forEach((col, i) => {
      const x = 12 * scaleF + i * 150 * scaleF; y = titleH + mc.height + 40 * scaleF;
      g.fillStyle = col; g.fillRect(x, y, 18 * scaleF, 12 * scaleF);
      g.fillStyle = "#191919";
      g.fillText(sc.kind === "diverging" ? ["much lower", "lower", "slightly lower", "≈ citywide", "slightly higher", "higher", "much higher"][i] : `≥ ${formatValue(ctx, lo[i])}`, x + 24 * scaleF, y + 11 * scaleF);
    });
  }
  g.drawImage(gc, 0, titleH + mc.height + legendH, W, gridH);
  g.fillStyle = "#666"; g.font = `${11 * scaleF}px system-ui, sans-serif`;
  g.fillText(`Source: data.nola.gov (Calls for Service, Electronic Police Reports, 311) · exported ${ctx.manifest.exported_at.slice(0, 10)} · basemap © CARTO © OpenStreetMap contributors · counts under ${ctx.manifest.min_cell_count} suppressed`,
    12 * scaleF, c.height - 9 * scaleF);
  c.toBlob((b) => download(ctx, "map", b, "image/png"), "image/png");
}
