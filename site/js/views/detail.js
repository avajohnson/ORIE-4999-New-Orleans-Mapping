// Detail drawer for the selected hexes.
import { CONDITION, OVERLAY, STAGE, catLabel, esc } from "./labels.js";
import { fmtInt, pct } from "../core/stats.js";

export function renderDetail(ctx, d) {
  const el = document.getElementById("detail");
  const s = ctx.state, min = ctx.manifest.min_cell_count, dims = ctx.manifest.dims;
  const sel = s.selection;
  if (!sel.length) { el.hidden = true; return; }
  const H = ctx.data.hexes;
  const sup = (n) => (n > 0 && n < min ? `&lt;${min}` : fmtInt.format(n));
  // NOPD units + population from the lookups
  const res9 = s.res === 9;
  const lk = sel.map((c) => {
    if (res9) { const i = ctx.hex9Index.get(c); return i === undefined ? {} : { district: ctx.hex9.district[i], zone: ctx.hex9.zone[i], sub: ctx.hex9.subzone[i], pop: ctx.hex9.pop[i] }; }
    const i = ctx.hex8Index.get(c); return i === undefined ? {} : { district: ctx.hex8.district[i], zone: ctx.hex8.zone[i], pop: ctx.hex8.pop[i], label: ctx.hex8.label[i] };
  });
  const uniq = (k) => [...new Set(lk.map((x) => x[k]).filter((x) => x != null))];
  const pop = lk.reduce((a, x) => a + (x.pop || 0), 0);
  const [calls, conf, rep, callsObs, confObs, goa, unf] = d.funnel;
  const C = ctx.data.hexes.city.m;
  const rate = (k, n) => (n >= min ? k / n : null);
  const cityConf = C[1] / C[0], cityRep = C[2] / C[4], cityCall = C[2] / C[3];
  const bar = (label, n, of, r, cr) => `<div class="fbar"><span>${label}</span>
    <span class="track" role="img" aria-label="${label}: ${n}"><span class="fill" style="width:${of > 0 ? Math.max(1, (n / of) * 100) : 0}%"></span></span>
    <span class="v">${sup(n)}</span></div>${r !== undefined ? `<div class="hint" style="margin:-2px 0 4px 116px">${pct(r)} <span class="muted">vs ${pct(cr)} citywide</span></div>` : ""}`;
  const cats = d.cats.map((n, k) => ({ k, n })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 8);
  const ovKey = res9 ? "r9" : "r8";
  const idxs = sel.map((c) => (res9 ? ctx.hex9Index : ctx.hex8Index).get(c));
  const flags = Object.entries(ctx.overlays[ovKey] || {}).map(([k, arr]) => {
    const v = idxs.map((i) => (i === undefined ? null : arr[i])).filter((x) => x != null && x !== 0);
    if (!v.length) return "";
    const txt = k.startsWith("resid") ? `residual ${v.map((x) => x.toFixed(2)).join(", ")}` : v.map((x) => (x > 0 ? "hot spot" : "cold spot")).join(", ");
    return `<tr><td>${OVERLAY[k] || k}</td><td>${esc(txt)}</td></tr>`;
  }).join("");
  const dists = uniq("district");
  const title = sel.length === 1 ? (lk[0].label ? `Near ${esc(lk[0].label)}` : `Hex ${sel[0]}`) : `${sel.length} hexes`;
  el.innerHTML = `
    <div class="row"><h2 style="flex:1">${title}</h2><button class="iconbtn" id="detail-close" aria-label="Close details">×</button></div>
    <div class="muted">${sel.length === 1 ? sel[0] + " · " : ""}res ${s.res}</div>
    <table class="kv" style="margin-top:8px"><tbody>
      <tr><td>NOPD district</td><td>${dists.join(", ") || "–"}</td></tr>
      <tr><td>Zone</td><td>${uniq("zone").map((z) => dims.zone[z]).join(", ") || "–"}</td></tr>
      ${res9 ? `<tr><td>Subzone</td><td>${uniq("sub").join(", ") || "–"}</td></tr>` : ""}
      <tr><td>Population (ACS 2022)</td><td>${pop ? fmtInt.format(pop) : "–"}</td></tr>
    </tbody></table>
    <h3>Funnel · ${s.years[0]}–${s.years[1]}, selected categories</h3>
    ${bar(STAGE.calls, calls, calls)}
    ${bar(STAGE.conf, conf, calls, rate(conf, calls), cityConf)}
    ${bar(STAGE.rep, rep, calls, rate(rep, confObs), cityRep)}
    <div class="hint">Report rates use confirmed incidents in months when police reports were published. Call → report: ${pct(rate(rep, callsObs))} vs ${pct(cityCall)} citywide. Gone on arrival / unfounded: ${sup(goa + unf)}.</div>
    <h3>Top call categories</h3>
    <table class="kv"><tbody>${cats.map((x) => `<tr><td>${catLabel(dims.category[x.k])}</td><td>${sup(x.n)}</td></tr>`).join("") || "<tr><td>None</td><td></td></tr>"}</tbody></table>
    <h3>311 conditions</h3>
    <table class="kv"><tbody>${d.conds.map((n, k) => `<tr><td>${CONDITION[dims.condition[k]]}</td><td>${sup(n)}</td></tr>`).join("")}</tbody></table>
    ${flags ? `<h3>Analysis flags</h3><table class="kv"><tbody>${flags}</tbody></table>` : ""}
    <h3>More</h3>
    ${dists.map((x) => `<div><a href="scorecards/district_${x}.html" target="_blank" rel="noopener">District ${x} scorecard</a></div>`).join("")}
    <button class="btn small" id="detail-copy" style="margin-top:8px">Copy link to this view</button>`;
  el.hidden = false;
  document.getElementById("detail-close").onclick = () => ctx.set({ selection: [], scope: { type: "city", ids: [] } });
  document.getElementById("detail-copy").onclick = async (e) => {
    try { await navigator.clipboard.writeText(location.href); e.target.textContent = "Copied"; } catch { e.target.textContent = location.href; }
  };
  ctx.map?.resize();
}
