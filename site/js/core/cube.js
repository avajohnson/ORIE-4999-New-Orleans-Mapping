// The cube store: baked (site/data), live (data.nola.gov) and uploaded cubes in one typed-array
// representation, and the queries the map / grid / detail drawer need. Pure module (no DOM, no
// fetch) so it runs in the worker and under node --test.

import { ebRates } from "./stats.js";

const CFS_M = ["calls", "conf", "rep", "calls_obs", "conf_obs", "goa", "unf"];
const TMP_M = ["calls", "conf", "rep"];

/** Undo delta encoding + column "same_as" aliases from the Python export. */
export function decodeColumnar(obj) {
  const cols = { ...obj.cols };
  for (const k of obj.delta || []) {
    const a = cols[k]; const out = new Array(a.length); let s = 0;
    for (let i = 0; i < a.length; i++) { s += a[i]; out[i] = s; } cols[k] = out;
  }
  for (const [k, base] of Object.entries(obj.same_as || {})) cols[k] = cols[base];
  return { n: obj.n, cols };
}

const U8 = (a) => Uint8Array.from(a);
const I32 = (a) => Int32Array.from(a);
const F64 = (a) => Float64Array.from(a);

export class Store {
  /** hex9 / hex8: lookup objects from hex9.json / hex8.json; dims from manifest; h3: h3-js module */
  constructor({ hex9, hex8, dims, h3, minPop }) {
    this.h3 = h3; this.dims = dims; this.minPop = minPop;
    this.cells9 = [...hex9.cells]; this.pop9 = [...hex9.pop]; this.dist9 = [...hex9.district]; this.zone9 = [...hex9.zone];
    this.sub9 = [...(hex9.subzone || [])];
    this.cells8 = [...hex8.cells]; this.pop8 = [...hex8.pop]; this.dist8 = [...hex8.district]; this.label8 = [...(hex8.label || [])];
    this.idx9 = new Map(this.cells9.map((c, i) => [c, i]));
    this.idx8 = new Map(this.cells8.map((c, i) => [c, i]));
    this.parent = this.cells9.map((c) => this.idx8.get(h3.cellToParent(c, 8)) ?? this.addCell8(h3.cellToParent(c, 8)));
    this.zones = [...dims.zone]; this.zoneIdx = new Map(this.zones.map((z, i) => [z, i]));
    this.cfs = []; this.cfsCity = []; this.cfsDistrict = []; this.cfsZone = []; this.cfsHex8 = [];
    this.s311 = []; this.s311City = []; this.s311District = []; this.s311Zone = []; this.s311Hex8 = [];
    this.generic = new Map();            // layerId -> {label, cats, spatial, city, hex8}
    this.sources = [];                   // [{kind, years, source, label, ...}]
  }

  addCell8(c) { const i = this.cells8.length; this.cells8.push(c); this.pop8.push(null); this.dist8.push(null); this.label8.push(""); this.idx8.set(c, i); return i; }
  cellIndex(c) {
    let i = this.idx9.get(c);
    if (i === undefined) {
      i = this.cells9.length; this.cells9.push(c); this.pop9.push(null); this.dist9.push(null); this.zone9.push(null); this.sub9.push(null);
      this.idx9.set(c, i);
      const p = this.h3.cellToParent(c, 8);
      this.parent.push(this.idx8.get(p) ?? this.addCell8(p));
    }
    return i;
  }
  zoneIndex(z) { let i = this.zoneIdx.get(z); if (i === undefined) { i = this.zones.length; this.zones.push(z); this.zoneIdx.set(z, i); } return i; }

  // ----------------------------------------------------------------- loading
  addBakedCfsSpatial(obj, year, source = "baked") {
    const { n, cols } = decodeColumnar(obj);
    this.cfs.push({ year, source, n, c: I32(cols.c), k: U8(cols.k), t: U8(cols.t), i: U8(cols.i), d: U8(cols.d),
                    m: CFS_M.map((m) => F64(cols[m])) });
  }
  addTemporal(list, obj, { scoped, coarse, metrics = TMP_M, source = "baked", p = null }) {
    const { n, cols } = decodeColumnar(obj);
    const ch = { source, n, coarse, w: U8(cols.w), h: U8(cols.h), m: metrics.map((m) => F64(cols[m])) };
    if (!coarse) { ch.y = Int32Array.from(cols.y); ch.k = U8(cols.k); ch.d = U8(cols.d); }
    if (cols.i) ch.i = U8(cols.i);
    if (scoped) ch.p = cols.p ? I32(cols.p) : Int32Array.from({ length: n }, () => p);
    list.push(ch);
  }
  addBaked311Spatial(obj, source = "baked") {
    const { n, cols } = decodeColumnar(obj);
    this.s311.push({ source, n, c: I32(cols.c), y: Int32Array.from(cols.y), k: U8(cols.k), t: U8(cols.t), d: U8(cols.d),
                     m: ["n", "dup", "res_sum", "res_n"].map((m) => F64(cols[m])) });
  }

  /** Cubes from core/process.js (live / uploaded): Agg objects with string cells / zones. */
  addProcessedCfs(out, source, years) {
    const sp = out.spatial.toColumns().cols;
    const byYear = new Map();
    sp.cell.forEach((c, r) => { const y = sp.y[r]; if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(r); });
    for (const [y, rows] of byYear) {
      const pick = (a) => rows.map((r) => a[r]);
      this.cfs.push({ year: y, source, n: rows.length, c: I32(rows.map((r) => this.cellIndex(sp.cell[r]))),
                      k: U8(pick(sp.k)), t: U8(pick(sp.t)), i: U8(pick(sp.i)), d: U8(pick(sp.d)),
                      m: CFS_M.map((m) => F64(pick(sp[m]))) });
    }
    this.addTemporal(this.cfsCity, out.city.toColumns(), { source });
    const dc = out.district.toColumns();
    this.addTemporal(this.cfsDistrict, dc, { scoped: true, source });
    const zc = out.zone.toColumns(); zc.cols.p = zc.cols.p.map((z) => this.zoneIndex(z));
    this.addTemporal(this.cfsZone, zc, { scoped: true, coarse: true, source });
    const hc = out.hex8.toColumns(); hc.cols.p = hc.cols.p.map((c) => this.idx8.get(c) ?? this.addCell8(c));
    this.addTemporal(this.cfsHex8, hc, { scoped: true, coarse: true, source });
    this.sources.push({ kind: "cfs", source, years });
  }
  addProcessed311(out, source, years) {
    const sp = out.spatial.toColumns().cols;
    this.s311.push({ source, n: sp.cell.length, c: I32(sp.cell.map((c) => this.cellIndex(c))), y: Int32Array.from(sp.y),
                     k: U8(sp.k), t: U8(sp.t), d: U8(sp.d), m: ["n", "dup", "res_sum", "res_n"].map((m) => F64(sp[m])) });
    this.addTemporal(this.s311City, out.city.toColumns(), { metrics: ["n"], source });
    this.addTemporal(this.s311District, out.district.toColumns(), { scoped: true, metrics: ["n"], source });
    const zc = out.zone.toColumns(); zc.cols.p = zc.cols.p.map((z) => (typeof z === "number" ? z : this.zoneIndex(z)));
    this.addTemporal(this.s311Zone, zc, { scoped: true, coarse: true, metrics: ["n"], source });
    const hc = out.hex8.toColumns(); hc.cols.p = hc.cols.p.map((c) => this.idx8.get(c) ?? this.addCell8(c));
    this.addTemporal(this.s311Hex8, hc, { scoped: true, coarse: true, metrics: ["n"], source });
    this.sources.push({ kind: "s311", source, years });
  }
  addGeneric(id, label, out) {
    const sp = out.spatial.toColumns().cols, ci = out.city.toColumns(), hx = out.hex8.toColumns();
    const layer = { id, label, cats: out.cats,
      spatial: { n: sp.cell.length, c: I32(sp.cell.map((c) => this.cellIndex(c))), y: Int32Array.from(sp.y), k: Int32Array.from(sp.k),
                 t: U8(sp.t), d: U8(sp.d), m: [F64(sp.n)] },
      city: [], hex8: [] };
    this.addTemporal(layer.city, ci, { metrics: ["n"], source: "uploaded" });
    hx.cols.p = hx.cols.p.map((c) => this.idx8.get(c) ?? this.addCell8(c));
    this.addTemporal(layer.hex8, hx, { scoped: true, coarse: true, metrics: ["n"], source: "uploaded" });
    this.generic.set(id, layer);
  }
  removeGeneric(id) { this.generic.delete(id); }
  removeSource(source) {
    const keep = (a) => a.filter((ch) => ch.source !== source);
    for (const k of ["cfs", "cfsCity", "cfsDistrict", "cfsZone", "cfsHex8", "s311", "s311City", "s311District", "s311Zone", "s311Hex8"]) this[k] = keep(this[k]);
    this.sources = this.sources.filter((s) => s.source !== source);
  }

  years() {
    const ys = new Set();
    for (const ch of this.cfs) ys.add(ch.year);
    for (const ch of this.s311) for (const y of ch.y) ys.add(y);
    return [...ys].sort((a, b) => a - b);
  }

  // ----------------------------------------------------------------- filters
  static dayOk(dt, d) {      // d = kind*2 + weekend
    const kind = d >> 1, wk = d & 1;
    switch (dt) {
      case "weekday": return wk === 0;
      case "weekend": return wk === 1;
      case "event": return kind === 1;
      case "no_event": return kind !== 1;
      case "no_confounder": return kind !== 2;
      default: return true;
    }
  }
  static dayKindOk(dt, dk, w) {
    switch (dt) {
      case "weekday": return w < 5;
      case "weekend": return w >= 5;
      case "event": return dk === 1;
      case "no_event": return dk !== 1;
      case "no_confounder": return dk !== 2;
      default: return true;
    }
  }

  // ----------------------------------------------------------------- map query
  /**
   * @returns {res, n, cells[], m: Float64Array[7] per hex (CFS), s: Float64Array (311 selected), dup, gen: Map(id->F64),
   *           city: {m: [7 totals], s, years}}
   */
  queryHexes(q) {
    const res = q.res === 9 ? 9 : 8;
    const N = res === 9 ? this.cells9.length : this.cells8.length;
    const map = res === 9 ? null : this.parent;
    const m = CFS_M.map(() => new Float64Array(N));
    const cats = new Uint8Array(256); for (const k of q.cats) cats[k] = 1;
    const ini = new Uint8Array(3); for (const i of q.initiated) ini[i] = 1;
    const sel = q.gridSel && q.gridSel.length ? new Set(q.gridSel.map(([t, wk]) => t * 2 + wk)) : null;
    const dayOkTab = new Uint8Array(6); for (let d = 0; d < 6; d++) dayOkTab[d] = Store.dayOk(q.daytype, d) ? 1 : 0;
    const yrs = new Set();
    if (q.police) {
      for (const ch of this.cfs) {
        if (ch.year < q.years[0] || ch.year > q.years[1]) continue;
        yrs.add(ch.year);
        const { c, k, t, i, d } = ch, mm = ch.m;
        for (let r = 0; r < ch.n; r++) {
          if (!cats[k[r]] || !ini[i[r]] || !dayOkTab[d[r]]) continue;
          if (sel && !sel.has(t[r] * 2 + (d[r] & 1))) continue;
          const h = map ? map[c[r]] : c[r];
          for (let j = 0; j < 7; j++) m[j][h] += mm[j][r];
        }
      }
    }
    const s = new Float64Array(N), dup = new Float64Array(N), resSum = new Float64Array(N), resN = new Float64Array(N);
    const conds = new Uint8Array(8); for (const k of q.conds || []) conds[k] = 1;
    if ((q.conds || []).length) {          // q.dup: also count requests the city labeled duplicate
      for (const ch of this.s311) {
        const { c, y, k, t, d } = ch, [n, du, rs, rn] = ch.m;
        for (let r = 0; r < ch.n; r++) {
          if (y[r] < q.years[0] || y[r] > q.years[1] || !conds[k[r]]) continue;
          if (!dayOkTab[d[r]] || (sel && !sel.has(t[r] * 2 + (d[r] & 1)))) continue;
          const h = map ? map[c[r]] : c[r];
          s[h] += n[r] + (q.dup ? du[r] : 0); dup[h] += du[r]; resSum[h] += rs[r]; resN[h] += rn[r];
          yrs.add(y[r]);
        }
      }
    }
    const gen = new Map();
    for (const id of q.generics || []) {
      const L = this.generic.get(id); if (!L) continue;
      const g = new Float64Array(N); const sp = L.spatial;
      const kk = q.genericCats?.[id];
      for (let r = 0; r < sp.n; r++) {
        if (sp.y[r] < q.years[0] || sp.y[r] > q.years[1] || !dayOkTab[sp.d[r]]) continue;
        if (kk && !kk.includes(sp.k[r])) continue;
        if (sel && !sel.has(sp.t[r] * 2 + (sp.d[r] & 1))) continue;
        g[map ? map[sp.c[r]] : sp.c[r]] += sp.m[0][r];
      }
      gen.set(id, g);
    }
    const tot = m.map((a) => a.reduce((x, y) => x + y, 0));
    return { res, n: N, m, s, dup, resSum, resN, gen, city: { m: tot, s: s.reduce((a, b) => a + b, 0) }, years: [...yrs].sort() };
  }

  /** Per-hex display values for the chosen measure (count / per1k / rates, EB or raw, diff). */
  measure(qr, q, minCount) {
    const { m, res } = qr;
    const pop = res === 9 ? this.pop9 : this.pop8;
    const stage = { calls: 0, conf: 1, rep: 2 }[q.stage || "calls"];
    const nYears = Math.max(1, qr.years.length);
    const N = qr.n;
    const rateDef = { rate_conf: [1, 0], rate_conf_rep: [2, 4], rate_call_rep: [2, 3] }[q.measure];
    const out = new Array(N).fill(null);
    let city = null;
    if (q.measure === "count") for (let h = 0; h < N; h++) out[h] = m[stage][h] || null;
    else if (q.measure === "per1k") {
      for (let h = 0; h < N; h++) { const p = pop[h]; if (m[stage][h] && p != null && p >= this.minPop) out[h] = m[stage][h] / p * 1000 / nYears; }
    } else if (rateDef) {
      const [kj, nj] = rateDef;
      const k = Array.from(m[kj]), n = Array.from(m[nj]);
      const raw = n.map((v, i) => (v >= minCount ? k[i] / v : null));
      const vals = q.eb ? ebRates(k, n) : raw;
      for (let h = 0; h < N; h++) out[h] = n[h] >= minCount ? vals[h] : null;
      const K = qr.city.m[kj], Nn = qr.city.m[nj];
      city = Nn > 0 ? K / Nn : null;
      if (q.diff && city != null) for (let h = 0; h < N; h++) if (out[h] != null) out[h] -= city;
    }
    return { values: out, city, kind: rateDef ? (q.diff ? "diverging" : "rate") : "count" };
  }

  // ----------------------------------------------------------------- grid query
  /**
   * scope: {type: "city"|"district"|"zone"|"hex", ids: [...]}. Hex scope uses res-8 indices.
   * Returns {grid: Float64Array(168), city: Float64Array(168), coarse, ignored: [...filters not applied]}
   */
  queryGrid(q, districtLoaded = () => true) {
    const dataset = q.police ? "cfs" : (q.conds || []).length ? "s311" : (q.generics || [])[0] ? "generic" : null;
    const metric = { calls: 0, conf: 1, rep: 2 }[q.stage || "calls"];
    const cats = new Set(q.cats), ini = new Set(q.initiated), conds = new Set(q.conds || []);
    const scope = q.scope || { type: "city" };
    const g = new Float64Array(168), city = new Float64Array(168);
    let coarse = false;
    const full = (list, out, pFilter) => {
      for (const ch of list) {
        for (let r = 0; r < ch.n; r++) {
          if (pFilter && !pFilter(ch.p[r])) continue;
          const y = ch.y[r]; if (y < q.years[0] || y > q.years[1]) continue;
          if (!Store.dayKindOk(q.daytype, ch.d[r], ch.w[r])) continue;
          if (dataset === "cfs") { if (!cats.has(ch.k[r]) || !ini.has(ch.i[r])) continue; out[ch.w[r] * 24 + ch.h[r]] += ch.m[metric][r]; }
          else if (dataset === "s311") { if (!conds.has(ch.k[r])) continue; out[ch.w[r] * 24 + ch.h[r]] += ch.m[0][r]; }
          else { const kk = q.genericCats?.[q.generics[0]]; if (kk && !kk.includes(ch.k[r])) continue; out[ch.w[r] * 24 + ch.h[r]] += ch.m[0][r]; }
        }
      }
    };
    const coarseSum = (list, out, pFilter, useI) => {
      for (const ch of list) for (let r = 0; r < ch.n; r++) {
        if (!pFilter(ch.p[r])) continue;
        if (useI && ch.i && !ini.has(ch.i[r])) continue;
        out[ch.w[r] * 24 + ch.h[r]] += ch.m[dataset === "cfs" ? metric : 0][r];
      }
    };
    if (!dataset) return { grid: g, city, dataset, coarse, ignored: [] };
    const cityList = dataset === "cfs" ? this.cfsCity : dataset === "s311" ? this.s311City : this.generic.get(q.generics[0])?.city || [];
    full(cityList, city, null);
    if (scope.type === "city") g.set(city);
    else if (scope.type === "district") {
      const ids = new Set(scope.ids);
      full(dataset === "cfs" ? this.cfsDistrict : this.s311District, g, (p) => ids.has(p));
    } else {
      coarse = true;
      const ids = new Set(scope.ids);
      const list = scope.type === "zone" ? (dataset === "cfs" ? this.cfsZone : this.s311Zone)
        : dataset === "cfs" ? this.cfsHex8 : dataset === "s311" ? this.s311Hex8 : this.generic.get(q.generics[0])?.hex8 || [];
      coarseSum(list, g, (p) => ids.has(p), true);
    }
    const ignored = [];
    if (coarse) {
      const allYears = this.years();
      if (q.years[0] > allYears[0] || q.years[1] < allYears[allYears.length - 1]) ignored.push("year range");
      if (dataset === "cfs" && q.cats.length < this.dims.category.length) ignored.push("call categories");
      if (dataset === "cfs" && metric !== 0) ignored.push("funnel stage");
      if (dataset === "s311" && conds.size < this.dims.condition.length) ignored.push("311 conditions");
      if (q.daytype && q.daytype !== "all") ignored.push("day type");
    }
    return { grid: g, city, dataset, coarse, ignored };
  }

  // ----------------------------------------------------------------- detail
  /** Category breakdown and funnel totals for a set of hexes at the current resolution. */
  detail(q, hexIds) {
    const want = new Set(hexIds);
    const res = q.res === 9 ? 9 : 8;
    const cats = new Float64Array(this.dims.category.length);
    const funnel = new Float64Array(7);
    const ini = new Set(q.initiated);
    const sel = q.gridSel && q.gridSel.length ? new Set(q.gridSel.map(([t, wk]) => t * 2 + wk)) : null;
    for (const ch of this.cfs) {
      if (ch.year < q.years[0] || ch.year > q.years[1]) continue;
      for (let r = 0; r < ch.n; r++) {
        const h = res === 9 ? ch.c[r] : this.parent[ch.c[r]];
        if (!want.has(h) || !ini.has(ch.i[r]) || !Store.dayOk(q.daytype, ch.d[r])) continue;
        if (sel && !sel.has(ch.t[r] * 2 + (ch.d[r] & 1))) continue;
        cats[ch.k[r]] += ch.m[0][r];
        if (q.cats.includes(ch.k[r])) for (let j = 0; j < 7; j++) funnel[j] += ch.m[j][r];
      }
    }
    const conds = new Float64Array(this.dims.condition.length);
    for (const ch of this.s311) for (let r = 0; r < ch.n; r++) {
      if (ch.y[r] < q.years[0] || ch.y[r] > q.years[1]) continue;
      const h = res === 9 ? ch.c[r] : this.parent[ch.c[r]];
      if (want.has(h) && Store.dayOk(q.daytype, ch.d[r])) conds[ch.k[r]] += ch.m[0][r];
    }
    return { cats: Array.from(cats), funnel: Array.from(funnel), conds: Array.from(conds) };
  }
}
