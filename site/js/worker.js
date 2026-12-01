// Data worker: owns every cube (baked, live, uploaded) and answers queries off the main thread.
// Messages in:  {id, type: init|query|grid|detail|live|cancel|uploadParse|uploadMap|removeLayer, ...}
// Messages out: {id, type: result|progress|error, data}

import * as h3 from "./vendor-h3.js";
import { Store } from "./core/cube.js";
import { compileRules } from "./core/rules.js";
import { buildCalendar } from "./core/calendar.js";
import { aggFromPlain, aggToPlain, detectSchema, process311, processCfs, processEpr, processGeneric } from "./core/process.js";
import { Cancelled, cacheGet, cachePut, fetchAll, rowCount, viewMeta } from "./core/socrata.js";
import { CsvParser } from "./core/csv.js";

let base = "data/";
let manifest, cfg, rules, store;
const loaded = new Set();               // file names already in the store
const jobs = new Map();                 // job id -> AbortController
let pendingUpload = null;               // {name, fields, rows, schema}
const calCache = new Map();

const send = (id, type, data, transfer) => postMessage({ id, type, data }, transfer || []);
const getJ = async (f) => { const r = await fetch(base + f); if (!r.ok) throw new Error(`HTTP ${r.status} loading ${f}`); return r.json(); };

function calendarFor(y0, y1) {
  const k = `${y0}-${y1}`;
  if (!calCache.has(k)) calCache.set(k, buildCalendar(cfg.events, y0, y1));
  return calCache.get(k);
}

async function ensure(files, loader) {
  const todo = files.filter((f) => f && !loaded.has(f));
  const objs = await Promise.all(todo.map(getJ));
  todo.forEach((f, i) => { loader(f, objs[i]); loaded.add(f); });
}

async function ensureFor(q) {
  const F = manifest.files;
  const years = Object.keys(F.cfs_spatial).map(Number).filter((y) => y >= q.years[0] && y <= q.years[1]);
  if (q.police) await ensure(years.map((y) => F.cfs_spatial[y]), (f, o) => store.addBakedCfsSpatial(o, Number(f.match(/(\d{4})/)[1])));
  if ((q.conds || []).length) await ensure([F.s311_spatial], (f, o) => store.addBaked311Spatial(o));
  await ensure([F.cfs_temporal_city], (f, o) => store.addTemporal(store.cfsCity, o, {}));
  await ensure([F.s311_temporal_city], (f, o) => store.addTemporal(store.s311City, o, { metrics: ["n"] }));
  const sc = q.scope || { type: "city" };
  if (sc.type === "district") {
    await ensure(sc.ids.map((d) => F.cfs_temporal_district[d]), (f, o) =>
      store.addTemporal(store.cfsDistrict, o, { scoped: true, p: Number(f.match(/_(\d+)\.json$/)[1]) }));
    await ensure([F.s311_temporal_district], (f, o) => store.addTemporal(store.s311District, o, { scoped: true, metrics: ["n"] }));
  }
  if (sc.type === "zone") {
    await ensure([F.cfs_temporal_zone], (f, o) => store.addTemporal(store.cfsZone, o, { scoped: true, coarse: true }));
    await ensure([F.s311_temporal_zone], (f, o) => store.addTemporal(store.s311Zone, o, { scoped: true, coarse: true, metrics: ["n"] }));
  }
  if (sc.type === "hex") {
    await ensure([F.cfs_temporal_hex8], (f, o) => store.addTemporal(store.cfsHex8, o, { scoped: true, coarse: true }));
    await ensure([F.s311_temporal_hex8], (f, o) => store.addTemporal(store.s311Hex8, o, { scoped: true, coarse: true, metrics: ["n"] }));
  }
}

function hexResult(q) {
  const qr = store.queryHexes(q);
  const mz = store.measure(qr, q, manifest.min_cell_count);
  const res = qr.res;
  const cells = res === 9 ? store.cells9 : store.cells8;
  const out = { res, cells: [], value: [], count: [], m: [], s: [], dup: [], resDays: [], pop: [], district: [], gen: {} };
  const stage = { calls: 0, conf: 1, rep: 2 }[q.stage || "calls"];
  for (let h = 0; h < qr.n; h++) {
    const any = qr.m[0][h] > 0 || qr.s[h] > 0 || [...qr.gen.values()].some((g) => g[h] > 0);
    if (!any) continue;
    out.cells.push(cells[h]);
    out.value.push(mz.values[h]);
    out.count.push(qr.m[stage][h]);
    out.m.push(qr.m.map((a) => a[h]));
    out.s.push(qr.s[h]); out.dup.push(qr.dup[h]);
    out.resDays.push(qr.resN[h] > 0 ? qr.resSum[h] / qr.resN[h] : null);
    out.pop.push(res === 9 ? store.pop9[h] : store.pop8[h]);
    out.district.push(res === 9 ? store.dist9[h] : store.dist8[h]);
    for (const [id, g] of qr.gen) (out.gen[id] ||= []).push(g[h]);
  }
  out.city = qr.city; out.cityRate = mz.city; out.kind = mz.kind; out.years = qr.years;
  return out;
}

// ---------------------------------------------------------------------------- live data
async function liveJob(id, job) {
  const ac = new AbortController(); jobs.set(id, ac);
  const opts = { token: job.token || undefined, signal: ac.signal };
  const domain = cfg.domain;
  const progress = (msg, done, total) => send(id, "progress", { msg, done, total });
  try {
    const y = job.year;
    const win = [y, y];
    const cal = calendarFor(y, y);
    if (job.kind === "cfs") {
      const meta = await viewMeta(domain, job.id, opts);
      const eprIds = [job.eprId, ...(job.eprIdsExtra || [])].filter(Boolean);
      const eprMetas = [];
      for (const eid of eprIds) eprMetas.push(await viewMeta(domain, eid, opts));
      const eprMeta = eprMetas[0] || null;
      const key = `cfs|${job.id}|${meta.rowsUpdatedAt}|${eprMetas.map((m) => m.id + ":" + m.rowsUpdatedAt).join(",")}`;
      let out = !job.refresh && await cacheGet(key);
      let cached = !!out;
      if (out) out = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, k === "stats" ? v : aggFromPlain(v)]));
      else {
        let eprItems = null;
        if (eprMetas.length) {
          // the year's EPR table plus the next one (reports can land in a neighbouring year's table)
          eprItems = new Map();
          for (const em of eprMetas) {
            const sel = ["item_number", em.fields.includes("report_type") ? "report_type" : null].filter(Boolean).join(",");
            const total = await rowCount(domain, em.id, null, opts);
            const rows = await fetchAll(domain, em.id, { ...opts, select: sel, group: sel, total,
              onPage: (n, done) => progress(`${em.name}: ${done.toLocaleString()} item rows`, done, total) });
            for (const [k, v] of processEpr(rows, sel.split(","), { window: win })) {
              const cur = eprItems.get(k); eprItems.set(k, cur ? { inc: cur.inc || v.inc } : v);
            }
          }
        }
        // items of this year already present in the baked EPR tables (shipped by the export)
        const after = await getJ("epr_items_after_window.json").catch(() => ({ items: [] }));
        const sfx = String(y).slice(-2);
        for (const it of after.items) if (it.endsWith(sfx)) { (eprItems ||= new Map()); if (!eprItems.has(it)) eprItems.set(it, { inc: true }); }
        const want = ["nopd_item", "typetext", "disposition", "selfinitiated", "beat", "block_address", "policedistrict",
                      "timecreate", "timeclosed", "location", "mapx", "mapy"];
        const fields = want.filter((f) => meta.fields.includes(f));
        const missing = want.filter((f) => !meta.fields.includes(f));
        const total = await rowCount(domain, job.id, null, opts);
        const rows = await fetchAll(domain, job.id, { ...opts, select: fields.join(","), total,
          onPage: (n, done) => progress(`Calls for service ${y}: ${done.toLocaleString()} / ${total.toLocaleString()} rows`, done, total) });
        progress(`Processing ${rows.length.toLocaleString()} calls…`, total, total);
        out = processCfs(rows, fields, { cfg, rules, cal, h3, window: win, eprItems });
        out.stats.missing_fields = missing;
        out.stats.epr_items = eprItems ? eprItems.size : 0;
        await cachePut(key, Object.fromEntries(Object.entries(out).map(([k, v]) => [k, k === "stats" ? v : aggToPlain(v)])));
        cached = false;
      }
      const source = `live:cfs:${y}`;
      store.removeSource(source);
      store.addProcessedCfs(out, source, [y]);
      return { source, year: y, kind: "cfs", stats: out.stats, cached, updatedAt: meta.rowsUpdatedAt, name: meta.name };
    }
    if (job.kind === "s311") {
      const meta = await viewMeta(domain, job.id, opts);
      const where = `date_created >= '${y}-01-01T00:00:00' AND date_created < '${y + 1}-01-01T00:00:00'`;
      const key = `s311|${job.id}|${y}|${meta.rowsUpdatedAt}`;
      let out = !job.refresh && await cacheGet(key);
      const cached = !!out;
      if (out) out = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, k === "stats" ? v : aggFromPlain(v)]));
      else {
        const want = ["service_request", "request_type", "request_reason", "date_created", "date_modified", "case_close_date", "status", "latitude", "longitude"];
        const fields = want.filter((f) => meta.fields.includes(f));
        const total = await rowCount(domain, job.id, where, opts);
        const rows = await fetchAll(domain, job.id, { ...opts, select: fields.join(","), where, total,
          onPage: (n, done) => progress(`311 ${y}: ${done.toLocaleString()} / ${total.toLocaleString()} rows`, done, total) });
        out = process311(rows, fields, { cfg, rules, cal, h3, window: win, hexDistrict });
        await cachePut(key, Object.fromEntries(Object.entries(out).map(([k, v]) => [k, k === "stats" ? v : aggToPlain(v)])));
      }
      const source = `live:s311:${y}`;
      store.removeSource(source);
      store.addProcessed311(out, source, [y]);
      return { source, year: y, kind: "s311", stats: out.stats, cached, updatedAt: meta.rowsUpdatedAt, name: meta.name };
    }
    throw new Error("unknown live kind " + job.kind);
  } finally { jobs.delete(id); }
}

function hexDistrict(cell) {
  const i = store.idx9.get(cell);
  if (i !== undefined && store.dist9[i] != null) return { district: store.dist9[i], zone: store.zone9[i] };
  const p = store.idx8.get(h3.cellToParent(cell, 8));
  return p !== undefined && store.dist8[p] != null ? { district: store.dist8[p], zone: null } : null;
}

// ---------------------------------------------------------------------------- uploads
async function parseUpload(id, file) {
  const ac = new AbortController(); jobs.set(id, ac);
  try {
    const name = file.name || "upload";
    let fields, rows = [];
    if (/\.(geo)?json$/i.test(name)) {
      const gj = JSON.parse(await file.text());
      const feats = gj.type === "FeatureCollection" ? gj.features : Array.isArray(gj) ? gj : [];
      for (const f of feats) {
        const p = { ...(f.properties || f) };
        if (f.geometry?.type === "Point") { p.__lon = f.geometry.coordinates[0]; p.__lat = f.geometry.coordinates[1]; }
        rows.push(p);
      }
      fields = [...new Set(rows.slice(0, 2000).flatMap((r) => Object.keys(r)))];
    } else {
      const parser = new CsvParser(); const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
      let header = null, read = 0;
      for (;;) {
        if (ac.signal.aborted) throw new Cancelled();
        const { value, done } = await reader.read();
        const got = done ? parser.end() : parser.push(value);
        for (const r of got) {
          if (!header) { header = r; continue; }
          if (r.length === 1 && r[0] === "") continue;
          const o = {}; for (let i = 0; i < header.length; i++) o[header[i]] = r[i] ?? ""; rows.push(o);
        }
        read += value ? value.length : 0;
        send(id, "progress", { msg: `Reading ${name}: ${rows.length.toLocaleString()} rows`, done: read, total: file.size });
        if (done) break;
      }
      fields = header || [];
    }
    const schema = detectSchema(fields);
    pendingUpload = { name, fields, rows, schema };
    return { name, fields, schema, n: rows.length, sample: rows.slice(0, 5) };
  } finally { jobs.delete(id); }
}

function mapUpload(opts) {
  const up = pendingUpload; if (!up) throw new Error("no upload pending");
  const years = new Set();
  const layerId = "upload:" + Date.now();
  if (up.schema === "cfs" || up.schema === "s311") {
    // known schemas merge into the main cubes, but only for years the site doesn't already have
    const getYear = (r) => { for (const k of Object.keys(r)) if (/^(timecreate|date_?created)$/i.test(k.replace(/[^a-z_]/gi, ""))) { const m = String(r[k]).match(/(\d{4})/); return m && Number(m[1]); } return null; };
    for (const r of up.rows.slice(0, 50000)) { const y = getYear(r); if (y) years.add(y); }
    const have = new Set(store.years());
    const overlap = [...years].filter((y) => have.has(y));
    if (overlap.length && !opts.asGeneric) {
      return { error: `This file covers ${overlap.join(", ")}, which the site already has. Remove those rows, or map it as a generic point layer instead.` };
    }
    if (!opts.asGeneric) {
      const ys = [...years].sort(); const win = [ys[0], ys[ys.length - 1]];
      const cal = calendarFor(win[0], win[1]);
      if (up.schema === "cfs") {
        const out = processCfs(up.rows, up.fields, { cfg, rules, cal, h3, window: win, eprItems: null });
        store.addProcessedCfs(out, layerId, ys);
        pendingUpload = null;
        return { layerId, kind: "cfs", label: up.name, stats: out.stats, years: ys, note: "No police-report file was joined, so report rates are unavailable for these years." };
      }
      const out = process311(up.rows, up.fields, { cfg, rules, cal, h3, window: win, hexDistrict });
      store.addProcessed311(out, layerId, ys);
      pendingUpload = null;
      return { layerId, kind: "s311", label: up.name, stats: out.stats, years: ys };
    }
  }
  const mapping = opts.mapping || {};
  if (up.rows[0] && "__lat" in up.rows[0] && !mapping.lat && !mapping.x && !mapping.point) { mapping.lat = "__lat"; mapping.lon = "__lon"; }
  const ys = [];
  for (const r of up.rows.slice(0, 50000)) { const m = String(r[mapping.time] ?? "").match(/(\d{4})/); if (m) ys.push(Number(m[1])); }
  const y0 = Math.min(...ys, 2019), y1 = Math.max(...ys, 2019);
  const out = processGeneric(up.rows, mapping, { cfg, rules, cal: calendarFor(y0, y1), h3 });
  store.addGeneric(layerId, up.name, out);
  pendingUpload = null;
  return { layerId, kind: "generic", label: up.name, cats: out.cats, stats: out.stats };
}

// ---------------------------------------------------------------------------- dispatch
onmessage = async (ev) => {
  const { id, type } = ev.data;
  try {
    let data;
    if (type === "init") {
      base = ev.data.base || base;
      manifest = await getJ("manifest.json");
      cfg = await getJ("config.json");
      const [hex9, hex8] = await Promise.all([getJ("hex9.json"), getJ("hex8.json")]);
      rules = compileRules(cfg, manifest.dims);
      store = new Store({ hex9, hex8, dims: manifest.dims, h3, minPop: cfg.population.min_pop_per_hex });
      data = { manifest, config: cfg };
    } else if (type === "query") {
      const q = ev.data.q;
      if (q.scope?.type === "hex") {        // cell strings -> res-8 indices (res-9 cells use their parent)
        q.scope = { type: "hex", ids: [...new Set(q.scope.ids.map((c) => store.idx8.get(h3.getResolution(c) === 8 ? c : h3.cellToParent(c, 8))))]
          .filter((x) => x !== undefined) };
      }
      await ensureFor(q);
      data = { hexes: hexResult(q), grid: store.queryGrid(q), years: store.years() };
    } else if (type === "detail") {
      data = store.detail(ev.data.q, ev.data.hexes.map((c) => (ev.data.q.res === 9 ? store.idx9.get(c) : store.idx8.get(c))));
    } else if (type === "live") data = await liveJob(id, ev.data.job);
    else if (type === "cancel") { jobs.get(ev.data.job)?.abort(); data = true; }
    else if (type === "uploadParse") data = await parseUpload(id, ev.data.file);
    else if (type === "uploadMap") data = mapUpload(ev.data.opts);
    else if (type === "removeLayer") { store.removeSource(ev.data.layerId); store.removeGeneric(ev.data.layerId); data = true; }
    else if (type === "lookup") {
      data = { district9: store.dist9, zone9: store.zone9 };
    } else throw new Error("unknown message " + type);
    send(id, "result", data);
  } catch (e) {
    send(id, "error", { message: e instanceof Cancelled ? "Cancelled" : String(e.message || e), cancelled: e instanceof Cancelled });
  }
};
