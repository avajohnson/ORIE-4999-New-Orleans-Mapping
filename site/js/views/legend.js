// Legend (always visible) and the sortable table view (accessible alternative to the map).
import { scale, formatValue, SUPPRESSED } from "./map.js";
import { MEASURE, STAGE, esc } from "./labels.js";
import { fmtInt, pct } from "../core/stats.js";

export function renderLegend(ctx) {
  const el = document.getElementById("legend");
  const H = ctx.data?.hexes; if (!H) return;
  const s = ctx.state, sc = scale(ctx), min = ctx.manifest.min_cell_count;
  const unit = s.measure === "count" ? STAGE[s.stage] : MEASURE[s.measure];
  let rows = "";
  if (!s.police) rows = `<div class="note">Police layer off.</div>`;
  else if (sc.kind === "diverging") {
    const labs = ["much lower", "lower", "slightly lower", "near citywide", "slightly higher", "higher", "much higher"];
    rows = sc.colors.map((c, i) => `<div class="r"><span class="sw" style="background:${c}"></span>${labs[i]}${i === 0 ? ` (&lt; ${formatValue(ctx, sc.breaks[0])})` : i === 6 ? ` (&gt; ${formatValue(ctx, sc.breaks[5])})` : ""}</div>`).join("");
  } else {
    const vals = H.value.filter((v) => v != null);
    const lo = [Math.min(...vals), ...sc.breaks], hi = [...sc.breaks, Math.max(...vals)];
    rows = sc.colors.map((c, i) => `<div class="r"><span class="sw" style="background:${c}"></span>${formatValue(ctx, lo[i])} – ${formatValue(ctx, hi[i])}</div>`).join("");
  }
  const title = s.measure.startsWith("rate")
    ? `${MEASURE[s.measure]}${s.diff ? " vs citywide" : ""}${s.eb ? " (smoothed)" : " (raw)"} · citywide ${pct(H.cityRate)}`
    : s.measure === "per1k" ? `${STAGE[s.stage]} per 1,000 residents per year (quintiles)` : `${unit} per hex (quintiles)`;
  el.innerHTML = `<div class="t">${esc(title)}</div>${rows}
    <div class="r"><span class="sw" style="background:rgb(${SUPPRESSED.join(",")})"></span>under ${min} records, or too few residents for per-capita</div>
    ${s.conds.length ? `<div class="r"><span class="swatch" style="background:var(--s311)"></span>311 conditions (dot size = count)</div>` : ""}
    ${s.generics.length ? `<div class="r"><span class="swatch" style="background:var(--gen)"></span>Uploaded layer (dot size = count)</div>` : ""}
    ${s.overlay ? `<div class="r"><span class="sw" style="border:2px solid #b3261e;background:none"></span>hot spot / high &nbsp;<span class="sw" style="border:2px solid #1757ac;background:none"></span>cold spot / low</div>` : ""}
    <div class="note">${H.cells.length.toLocaleString()} hexes · res ${H.res} · ${s.years[0]}–${s.years[1]}</div>`;
}

let sortKey = "value", sortDir = -1;
export function renderTable(ctx) {
  const el = document.getElementById("tablepanel");
  const btn = document.getElementById("btn-table");
  if (!btn.dataset.bound) {
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => { el.hidden = !el.hidden; btn.setAttribute("aria-expanded", String(!el.hidden)); renderTable(ctx); });
    el.addEventListener("click", (e) => {
      const th = e.target.closest("th[data-k]");
      if (th) { sortDir = sortKey === th.dataset.k ? -sortDir : -1; sortKey = th.dataset.k; renderTable(ctx); }
      const tr = e.target.closest("tr[data-cell]");
      if (tr) ctx.set({ selection: [tr.dataset.cell], scope: { type: "hex", ids: [tr.dataset.cell] } });
    });
  }
  if (el.hidden || !ctx.data) return;
  const H = ctx.data.hexes, s = ctx.state, min = ctx.manifest.min_cell_count;
  const rows = H.cells.map((c, i) => ({ cell: c, value: H.value[i], n: H.count[i], district: H.district[i],
    near: s.res === 8 ? ctx.hex8.label[ctx.hex8Index.get(c)] || "" : "", s311: H.s[i] }))
    .filter((r) => r.n >= min || s.conds.length);
  rows.sort((a, b) => { const x = a[sortKey], y = b[sortKey]; return (x == null) - (y == null) || (x > y ? 1 : x < y ? -1 : 0) * sortDir; });
  const head = [["cell", "Hex"], ["near", "Near"], ["district", "District"], ["value", MEASURE[s.measure]], ["n", STAGE[s.stage]], ...(s.conds.length ? [["s311", "311"]] : [])];
  el.innerHTML = `<table><caption class="visually-hidden">Hexes sorted by ${esc(sortKey)}</caption><thead><tr>${head.map(([k, l]) =>
    `<th data-k="${k}" aria-sort="${sortKey === k ? (sortDir < 0 ? "descending" : "ascending") : "none"}" scope="col">${esc(l)}${sortKey === k ? (sortDir < 0 ? " ▾" : " ▴") : ""}</th>`).join("")}</tr></thead>
    <tbody>${rows.slice(0, 200).map((r) => `<tr data-cell="${r.cell}" tabindex="0"><td>${r.cell}</td><td>${esc(r.near)}</td><td>${r.district ?? "–"}</td>
      <td>${r.n < min ? "–" : formatValue(ctx, r.value)}</td><td>${r.n > 0 && r.n < min ? "&lt;" + min : fmtInt.format(r.n)}</td>${s.conds.length ? `<td>${fmtInt.format(r.s311)}</td>` : ""}</tr>`).join("")}</tbody></table>
    <p class="hint" style="padding:0 8px">${rows.length > 200 ? `Top 200 of ${rows.length.toLocaleString()} hexes. ` : ""}Click a row to select the hex. Hexes with fewer than ${min} records are left out.</p>`;
}
