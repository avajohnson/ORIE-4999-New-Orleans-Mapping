import { CATEGORY, CONDITION, DAYTYPE, EVENT, INITIATED, MEASURE, MEASURE_HELP, OVERLAY, STAGE, TOD, catLabel, esc } from "./labels.js";
import { fmtInt } from "../core/stats.js";

const $ = (s, r = document) => r.querySelector(s);
let catFilter = "";

export function initSidebar(ctx) {
  const sb = $("#sidebar");
  sb.addEventListener("change", (e) => onChange(ctx, e));
  sb.addEventListener("input", (e) => {
    if (e.target.id === "cat-search") { catFilter = e.target.value.toLowerCase(); renderSidebar(ctx); $("#cat-search").focus(); }
  });
  sb.addEventListener("click", (e) => onClick(ctx, e));
}

function onChange(ctx, e) {
  const t = e.target, s = ctx.state, d = t.dataset;
  if (d.police !== undefined) return ctx.set({ police: t.checked });
  if (d.stage) return ctx.set({ stage: d.stage });
  if (d.ini !== undefined) return ctx.set({ initiated: toggle(s.initiated, Number(d.ini), t.checked) });
  if (d.cat !== undefined) return ctx.set({ cats: toggle(s.cats, Number(d.cat), t.checked) });
  if (d.cond !== undefined) return ctx.set({ conds: toggle(s.conds, Number(d.cond), t.checked) });
  if (t.id === "dup") return ctx.set({ dup: t.checked });
  if (d.measure) return ctx.set({ measure: d.measure, diff: d.measure.startsWith("rate") ? s.diff : false });
  if (t.id === "eb") return ctx.set({ eb: t.checked });
  if (t.id === "diff") return ctx.set({ diff: t.checked });
  if (t.id === "y0" || t.id === "y1") {
    let y0 = Number($("#y0").value), y1 = Number($("#y1").value);
    if (y0 > y1) [y0, y1] = [y1, y0];
    return ctx.set({ years: [y0, y1] });
  }
  if (t.id === "daytype") return ctx.set({ daytype: t.value });
  if (d.res) return ctx.set({ res: Number(d.res), selection: [] });
  if (d.outline) return ctx.set({ outlines: { ...s.outlines, [d.outline]: t.checked } }, { query: false });
  if (d.overlay !== undefined) return ctx.set({ overlay: d.overlay || null }, { query: false });
  if (t.id === "jump") return jump(ctx, t.value);
  if (t.id === "event-scope") return renderSidebar(ctx);
  if (d.generic) return ctx.set({ generics: toggle(s.generics, d.generic, t.checked) });
}

function onClick(ctx, e) {
  const b = e.target.closest("button"); if (!b) return;
  const s = ctx.state, d = b.dataset, cats = ctx.manifest.dims.category;
  if (d.cats === "all") ctx.set({ cats: cats.map((_, i) => i) });
  if (d.cats === "none") ctx.set({ cats: [] });
  if (d.cats === "report") ctx.set({ cats: cats.map((c, i) => (ctx.config.funnel.report_expected[c] ? i : -1)).filter((i) => i >= 0) });
  if (d.clearcells !== undefined) ctx.set({ gridSel: [] });
  if (d.clearscope !== undefined) ctx.set({ scope: { type: "city", ids: [] }, selection: [] });
  if (d.add !== undefined) ctx.openAddData?.();
  if (d.remove) ctx.removeLayer?.(d.remove);
}

const toggle = (arr, v, on) => (on ? [...new Set([...arr, v])] : arr.filter((x) => x !== v)).sort((a, b) => (a > b ? 1 : -1));

function jump(ctx, v) {
  if (!v) return;
  const [type, id] = v.split(":");
  const b = ctx.boundaries;
  if (type === "district") {
    ctx.set({ scope: { type: "district", ids: [Number(id)] }, selection: [] });
    ctx.flyTo(b?.districts.features.find((f) => String(f.properties.district) === id));
  } else if (type === "zone") {
    const zi = ctx.manifest.dims.zone.indexOf(id);
    ctx.set({ scope: { type: "zone", ids: zi >= 0 ? [zi] : [] }, selection: [] });
    ctx.flyTo(b?.zones.features.find((f) => f.properties.zone === id));
  } else if (type === "subzone") {
    const f = b?.subzones.features.find((x) => x.properties.name === id);
    const zi = ctx.manifest.dims.zone.indexOf(f?.properties.zone);
    ctx.set({ scope: { type: "zone", ids: zi >= 0 ? [zi] : [] }, selection: [], outlines: { ...ctx.state.outlines, subzones: true } });
    ctx.flyTo(f);
  }
}

const LAST = ["other", "unmapped", "shotspotter", "test"];
const catRank = (c, rep) => (LAST.includes(c) ? 100 + LAST.indexOf(c) : rep[c] ? 0 : 10);

const info = (text) => `<button type="button" class="info" title="${esc(text)}" aria-label="${esc(text)}">i</button>`;

export function renderSidebar(ctx) {
  const s = ctx.state, m = ctx.manifest, cfg = ctx.config, dims = m.dims;
  const city = ctx.data?.hexes?.city;
  const sum311 = city ? city.s : null;
  const stageIdx = { calls: 0, conf: 1, rep: 2 };
  const rate = s.measure.startsWith("rate");
  const yearsAll = ctx.data?.years?.length ? ctx.data.years : m.years;
  const ov = ctx.overlays || { r8: {}, r9: {}, definitions: {} };
  const ovKeys = [...new Set([...Object.keys(ov.r8), ...Object.keys(ov.r9)])];
  const scopeLabel = scopeName(ctx);
  const repExp = cfg.funnel.report_expected;
  const sources = [...ctx.liveSources, ...ctx.uploads];

  const html = `
  <section class="sec" aria-labelledby="h-data"><h2 id="h-data">Datasets <span class="spacer"></span>
    <button class="btn small" data-add>+ Add data</button></h2>
    <div class="row"><label><input type="checkbox" data-police ${s.police ? "checked" : ""}> Police: calls → incidents → reports</label>
      <span class="badge">Baked</span></div>
    ${["calls", "conf", "rep"].map((k) => `<div class="row indent"><label><input type="radio" name="stage" data-stage="${k}" ${s.stage === k ? "checked" : ""} ${s.police ? "" : "disabled"}>
      ${STAGE[k]}</label><span class="n">${city ? fmtInt.format(city.m[stageIdx[k]]) : ""}</span></div>`).join("")}
    <div class="row indent"><span class="hint">Who started the call</span></div>
    ${INITIATED.map((lab, i) => `<div class="row indent"><label><input type="checkbox" data-ini="${i}" ${s.initiated.includes(i) ? "checked" : ""} ${s.police ? "" : "disabled"}> ${lab}</label></div>`).join("")}
    <div class="row" style="margin-top:6px"><span class="swatch" style="background:var(--s311)"></span><strong style="font-weight:600">311 conditions</strong>
      <span class="spacer" style="flex:1"></span><span class="n">${sum311 != null && s.conds.length ? fmtInt.format(sum311) : ""}</span><span class="badge">Baked</span></div>
    ${dims.condition.map((c, i) => `<div class="row indent"><label><input type="checkbox" data-cond="${i}" ${s.conds.includes(i) ? "checked" : ""}> ${CONDITION[c] || c}</label></div>`).join("")}
    <div class="row indent"><label><input type="checkbox" id="dup" ${s.dup ? "checked" : ""} ${s.conds.length ? "" : "disabled"}> Include requests the city labeled duplicate</label></div>
    ${sources.length ? `<div class="hint" style="margin-top:6px">Added layers</div>` : ""}
    ${sources.map((x) => `<div class="row">${x.kind === "generic" ? `<label><input type="checkbox" data-generic="${esc(x.layerId)}" ${s.generics.includes(x.layerId) ? "checked" : ""}> <span class="swatch" style="background:var(--gen)"></span>` : "<label>"}
      ${esc(x.label)}</label><span class="badge ${x.live ? "live" : "uploaded"}">${x.live ? "Live" : "Uploaded · not verified"}</span>
      <button class="iconbtn" data-remove="${esc(x.layerId)}" aria-label="Remove ${esc(x.label)}">×</button></div>`).join("")}
  </section>

  <section class="sec" aria-labelledby="h-cats"><h2 id="h-cats">Call categories <span class="spacer"></span>
    <button class="btn small" data-cats="all">All</button><button class="btn small" data-cats="none">None</button>
    <button class="btn small" data-cats="report" title="Violent, property, domestic and shootings: categories where a report normally follows">Report-expected</button></h2>
    <input class="full" id="cat-search" placeholder="Search categories" value="${esc(catFilter)}" aria-label="Search categories">
    <div class="cats">${dims.category.map((c, i) => ({ c, i })).sort((a, b) => catRank(a.c, repExp) - catRank(b.c, repExp))
      .filter(({ c }) => !catFilter || catLabel(c).toLowerCase().includes(catFilter))
      .map(({ c, i }) => `<div class="row"><label><input type="checkbox" data-cat="${i}" ${s.cats.includes(i) ? "checked" : ""} ${s.police ? "" : "disabled"}>
      ${catLabel(c)}${repExp[c] ? ' <span class="badge" title="report expected">R</span>' : ""}</label></div>`).join("")}</div>
  </section>

  <section class="sec" aria-labelledby="h-measure"><h2 id="h-measure">Measure (hex fill)</h2>
    ${Object.entries(MEASURE).map(([k, lab]) => `<div class="row"><label><input type="radio" name="measure" data-measure="${k}" ${s.measure === k ? "checked" : ""} ${s.police ? "" : "disabled"}> ${lab}</label>${info(MEASURE_HELP[k])}</div>`).join("")}
    <div class="row indent"><label><input type="checkbox" id="eb" ${s.eb ? "checked" : ""} ${rate ? "" : "disabled"}> Smoothed (empirical Bayes)</label>
      ${info("Pulls small hexes toward the citywide rate so a hex with 2 calls can't show 0% or 100%. Untick to see raw rates.")}</div>
    <div class="row indent"><label><input type="checkbox" id="diff" ${s.diff ? "checked" : ""} ${rate ? "" : "disabled"}> Difference from citywide rate</label></div>
  </section>

  <section class="sec" aria-labelledby="h-filters"><h2 id="h-filters">Filters</h2>
    <div class="yearrow"><select id="y0" class="full" aria-label="From year">${yearsAll.map((y) => `<option ${y === s.years[0] ? "selected" : ""}>${y}</option>`).join("")}</select>
      <span>to</span><select id="y1" class="full" aria-label="To year">${yearsAll.map((y) => `<option ${y === s.years[1] ? "selected" : ""}>${y}</option>`).join("")}</select></div>
    <label class="hint" for="daytype">Day type</label>
    <select id="daytype" class="full">${Object.entries(DAYTYPE).map(([k, l]) => `<option value="${k}" ${s.daytype === k ? "selected" : ""}>${l}</option>`).join("")}</select>
    ${s.gridSel.length ? `<div class="chips" style="margin-top:6px"><span class="chip">Hours: ${s.gridSel.map(([t, w]) => `${w ? "Sat–Sun" : "Mon–Fri"} ${TOD[dims.tod[t]] || dims.tod[t]}`).join(", ")}
      <button data-clearcells aria-label="Clear hour selection">×</button></span></div>` : ""}
    ${eventsBlock(ctx)}
  </section>

  <section class="sec" aria-labelledby="h-geo"><h2 id="h-geo">Geography</h2>
    <div class="row"><label><input type="radio" name="res" data-res="8" ${s.res === 8 ? "checked" : ""}> Neighborhood hexes (~0.7 km²)</label></div>
    <div class="row"><label><input type="radio" name="res" data-res="9" ${s.res === 9 ? "checked" : ""}> Few-block hexes (~0.1 km²)</label></div>
    <select id="jump" class="full" aria-label="Jump to an NOPD district, zone or subzone"><option value="">Jump to district / zone / subzone…</option>
      ${jumpOptions(ctx)}</select>
    ${s.scope.type !== "city" ? `<div class="chips" style="margin-top:6px"><span class="chip">Scope: ${esc(scopeLabel)} <button data-clearscope aria-label="Back to citywide">×</button></span></div>` : ""}
    <div class="row"><label><input type="checkbox" data-outline="districts" ${s.outlines.districts ? "checked" : ""}> District outlines</label></div>
    <div class="row"><label><input type="checkbox" data-outline="zones" ${s.outlines.zones ? "checked" : ""}> Zone outlines</label></div>
    <div class="row"><label><input type="checkbox" data-outline="subzones" ${s.outlines.subzones ? "checked" : ""}> Subzone (reporting district) outlines</label></div>
    <p class="hint">Official NOPD boundaries from data.nola.gov (${esc(ctx.boundaries?.zones_source || "")}, ${esc(ctx.boundaries?.subzones_source || "")}).</p>
  </section>

  <section class="sec" aria-labelledby="h-ov"><h2 id="h-ov">Analysis overlays</h2>
    <div class="row"><label><input type="radio" name="overlay" data-overlay="" ${!s.overlay ? "checked" : ""}> None</label></div>
    ${ovKeys.map((k) => {
      const ok = (ov[s.res === 9 ? "r9" : "r8"] || {})[k];
      return `<div class="row"><label title="${ok ? "" : "Available at the other hex size"}"><input type="radio" name="overlay" data-overlay="${k}" ${s.overlay === k ? "checked" : ""} ${ok ? "" : "disabled"}>
      ${OVERLAY[k] || k}</label>${info(ov.definitions[k] || "")}</div>`;
    }).join("")}
    ${m.include_underreport_overlay ? "" : `<p class="hint">Under-reporting flags are not published here until they have been reviewed with NOPD. See <a href="about.html#underreporting">About</a>.</p>`}
  </section>`;
  $("#sidebar").innerHTML = html;
}

function eventsBlock(ctx) {
  const ev = ctx.events?.rows || [];
  if (!ev.length) return "";
  const sel = document.getElementById("event-scope")?.value || "all";
  const rows = ev.filter((r) => String(r.scope) === sel).sort((a, b) => b.mean_event / b.mean_baseline - a.mean_event / a.mean_baseline);
  return `<details style="margin-top:8px"><summary>Named events: lift vs ordinary days</summary>
    <select id="event-scope" class="full" style="margin:6px 0" aria-label="Events scope"><option value="all">Citywide</option>
    ${[1, 2, 3, 4, 5, 6, 7, 8].map((d) => `<option value="${d}" ${sel === String(d) ? "selected" : ""}>District ${d}</option>`).join("")}</select>
    <table class="kv"><tbody>${rows.map((r) => `<tr><td>${EVENT[r.event] || r.event} <span class="muted">(${r.days} days)</span></td>
      <td>${((r.mean_event / r.mean_baseline - 1) * 100).toFixed(0)}%</td></tr>`).join("")}</tbody></table>
    <p class="hint">${esc(ctx.events.note)} The map can filter to event days as a group ("Day type"); individual events are shown here because the published aggregates don't break the map down by event.</p></details>`;
}

function jumpOptions(ctx) {
  const b = ctx.boundaries; if (!b) return "";
  const dist = [...new Set(b.districts.features.map((f) => String(f.properties.district)))].sort((a, c) => a - c);
  const zones = b.zones.features.map((f) => f.properties.zone).sort();
  const subs = b.subzones.features.map((f) => f.properties.name).sort();
  return `<optgroup label="Districts">${dist.map((d) => `<option value="district:${d}">District ${d}</option>`).join("")}</optgroup>
    <optgroup label="Zones">${zones.map((z) => `<option value="zone:${z}">Zone ${z}</option>`).join("")}</optgroup>
    <optgroup label="Subzones">${subs.map((z) => `<option value="subzone:${z}">Subzone ${z}</option>`).join("")}</optgroup>`;
}

export function scopeName(ctx) {
  const sc = ctx.state.scope;
  if (sc.type === "district") return `District ${sc.ids.join(", ")}`;
  if (sc.type === "zone") return `Zone ${sc.ids.map((i) => ctx.manifest.dims.zone[i]).join(", ")}`;
  if (sc.type === "hex") return sc.ids.length === 1 ? `hex ${sc.ids[0]}` : `${sc.ids.length} hexes`;
  return "Citywide";
}
export { CATEGORY };
