// Raw rows -> cubes, mirroring the Python pipeline step for step:
//   clean.clean_cfs / clean_epr_rows / collapse_epr / clean_311, join.join_cfs_epr + epr_coverage,
//   funnel.apply_crosswalk / assign_stages, h3 indexing, site_export cube aggregation.
// Used for live data.nola.gov pulls and uploaded files. Parity with the baked cubes is tested in
// site/tests/parity.test.mjs against fixtures written by tests/test_site_export.py.

import { inBbox, parsePoint, statePlaneToLonLat } from "./geo.js";
import { dayType } from "./calendar.js";
import { DAY_MS, dow, fieldGetter, ITEM_RE, monthKey, normalizeItemId, parseTs, text } from "./text.js";

const num = (v) => (v == null || v === "" ? NaN : Number(v));

/** Sparse aggregation: key -> Float64Array of metrics. */
export class Agg {
  constructor(dimNames, metricNames) { this.dims = dimNames; this.metrics = metricNames; this.map = new Map(); }
  add(keyParts, values) {
    const k = keyParts.join("|");
    let a = this.map.get(k);
    if (!a) { a = new Float64Array(this.metrics.length); this.map.set(k, a); }
    for (let i = 0; i < values.length; i++) a[i] += values[i];
  }
  /** -> {n, cols: {dim: [...], metric: [...]}} with dims as strings/numbers as given. */
  toColumns() {
    const cols = Object.fromEntries([...this.dims, ...this.metrics].map((d) => [d, []]));
    for (const [k, a] of this.map) {
      const parts = k.split("|");
      this.dims.forEach((d, i) => cols[d].push(/^-?\d+$/.test(parts[i]) ? Number(parts[i]) : parts[i]));
      this.metrics.forEach((m, i) => cols[m].push(a[i]));
    }
    return { n: this.map.size, cols };
  }
}

export const CFS_METRICS = ["calls", "conf", "rep", "calls_obs", "conf_obs", "goa", "unf"];
export const TEMPORAL_METRICS = ["calls", "conf", "rep"];

// --------------------------------------------------------------------------- EPR
/** EPR rows -> Map(item_id -> {inc}) restricted to item years in [lo, hi]. */
export function processEpr(rows, fields, { window }) {
  const get = fieldGetter(fields);
  const items = new Map();
  for (const r of rows) {
    const id = normalizeItemId(get(r, "item_number", "Item_Number"));
    if (!id || !ITEM_RE.test(id)) continue;
    const y = 2000 + Number(id.slice(-2));
    if (!(y >= window[0] && y <= window[1])) continue;
    const rt = text(get(r, "report_type", "Report_Type"), false);
    const it = items.get(id) || { inc: false, known: false };
    if (rt != null) it.known = true;
    if (rt === "Incident Report") it.inc = true;
    items.set(id, it);
  }
  for (const it of items.values()) it.inc = it.inc || !it.known;   // 2019 has no report_type
  return items;
}

// --------------------------------------------------------------------------- CFS
/**
 * @param rows    raw Socrata / CSV rows (objects)
 * @param fields  field names present in rows
 * @param ctx     {cfg, rules, cal, h3, window:[y0,y1], eprItems: Map|null}
 * @returns {spatial, city, district, zone, hex8, stats}
 */
export function processCfs(rows, fields, ctx) {
  const { cfg, rules, cal, h3, window } = ctx;
  const get = fieldGetter(fields);
  const bbox = cfg.geo.bbox;
  const stats = { raw: rows.length, invalid_item: 0, duplicate_item: 0, no_time: 0, outside_years: 0, test: 0,
                  no_coords: 0, facility: 0, calls: 0 };

  // 1. parse + item filter + keep the latest close per item
  const byItem = new Map();
  for (const r of rows) {
    const id = normalizeItemId(get(r, "nopd_item", "NOPD_Item"));
    if (!id || !ITEM_RE.test(id)) { stats.invalid_item++; continue; }
    const rec = {
      id,
      type_text: text(get(r, "typetext", "TypeText")),
      disposition: text(get(r, "disposition", "Disposition")),
      self: String(get(r, "selfinitiated", "SelfInitiated") ?? "").trim().toUpperCase() === "Y",
      beat: text(get(r, "beat", "Beat")),
      block: text(get(r, "block_address", "BLOCK_ADDRESS"), false),
      pd: num(get(r, "policedistrict", "PoliceDistrict")),
      tc: parseTs(get(r, "timecreate", "TimeCreate")),
      tclosed: parseTs(get(r, "timeclosed", "TimeClosed")),
      loc: get(r, "location", "Location", "geocoded_column"),
      lon0: num(get(r, "location_lon")), lat0: num(get(r, "location_lat")),
      mapx: get(r, "mapx", "MapX"), mapy: get(r, "mapy", "MapY"),
    };
    const prev = byItem.get(id);
    if (prev) {
      stats.duplicate_item++;
      const a = Number.isNaN(prev.tclosed) ? -Infinity : prev.tclosed;
      const b = Number.isNaN(rec.tclosed) ? -Infinity : rec.tclosed;
      if (b >= a) byItem.set(id, rec);
    } else byItem.set(id, rec);
  }

  // 2. row filters
  const lo = Date.UTC(window[0], 0, 1), hi = Date.UTC(window[1] + 1, 0, 1);
  const recs = [];
  for (const r of byItem.values()) {
    if (Number.isNaN(r.tc)) { stats.no_time++; continue; }
    if (r.tc < lo || r.tc >= hi) { stats.outside_years++; continue; }
    if (r.disposition === "TST") { stats.test++; continue; }
    recs.push(r);
  }

  // 3. police-facility geocodes: exported block list + the same data rule on this batch
  const fac = cfg.cfs.facility;
  const facBlocks = new Set(cfg.cfs.facility_blocks || []);
  if (fac) {
    const adm = new RegExp(fac.admin_regex);
    const cnt = new Map();
    for (const r of recs) {
      if (r.block == null) continue;
      const c = cnt.get(r.block) || [0, 0];
      c[0]++; if (r.type_text && adm.test(r.type_text)) c[1]++;
      cnt.set(r.block, c);
    }
    for (const [b, [n, a]] of cnt) if (n >= fac.min_calls && a / n >= fac.min_admin_share) facBlocks.add(b);
  }

  // 4. derive fields
  const repDef = cfg.funnel.report_definition;
  const eprItems = ctx.eprItems;
  for (const r of recs) {
    const beat = rules.parseBeat(r.beat);
    let pd = r.pd >= 1 && r.pd <= 8 ? r.pd : null;
    if (pd == null && beat.district >= 1 && beat.district <= 8) pd = beat.district;
    r.district = pd; r.zone = beat.zone;
    let [lon, lat] = Number.isFinite(r.lon0) ? [r.lon0, r.lat0] : parsePoint(r.loc);
    if (!inBbox(lat, lon, bbox)) {
      [lon, lat] = statePlaneToLonLat(r.mapx, r.mapy);
      if (!inBbox(lat, lon, bbox)) { lon = NaN; lat = NaN; }
    }
    r.fac = r.block != null && facBlocks.has(r.block);
    if (r.fac) stats.facility++;
    if (!Number.isFinite(lat)) stats.no_coords++;
    r.cell = Number.isFinite(lat) && !r.fac ? h3.latLngToCell(lat, lon, 9) : null;
    const cw = rules.crosswalk(r.type_text);
    r.k = cw.k; r.category = cw.category;
    const sensor = cw.category === "shotspotter";
    r.i = sensor ? 2 : r.self ? 1 : 0;
    const g = rules.dispositionGroup(r.disposition);
    r.call = g !== "excluded" && cw.category !== "test";
    r.conf = r.call && g === "confirmed";
    const e = eprItems ? eprItems.get(r.id) : undefined;
    r.hasEpr = e !== undefined;
    r.hasRep = repDef === "incident_report" ? !!(e && e.inc) : r.hasEpr;
    r.month = monthKey(r.tc);
  }

  // 5. EPR coverage by month (join.epr_coverage): RTF match rate >= ratio x median month
  const observed = new Set();
  if (eprItems) {
    const m = new Map();
    for (const r of recs) if (r.disposition === "RTF") { const a = m.get(r.month) || [0, 0]; a[0]++; if (r.hasEpr) a[1]++; m.set(r.month, a); }
    const rates = [...m.values()].map(([n, k]) => k / n).sort((a, b) => a - b);
    if (rates.length) {
      const mid = rates.length / 2;
      const med = rates.length % 2 ? rates[Math.floor(mid)] : (rates[mid - 1] + rates[mid]) / 2;
      for (const [mo, [n, k]] of m) if (k / n >= cfg.funnel.epr_coverage_min_ratio * med) observed.add(mo);
    }
  }

  // 6. aggregate calls into the cubes
  const spatial = new Agg(["cell", "y", "k", "t", "i", "d"], CFS_METRICS);
  const city = new Agg(["y", "k", "i", "d", "w", "h"], TEMPORAL_METRICS);
  const district = new Agg(["p", "y", "k", "i", "d", "w", "h"], TEMPORAL_METRICS);
  const zone = new Agg(["p", "i", "w", "h"], TEMPORAL_METRICS);
  const hex8 = new Agg(["p", "i", "w", "h"], TEMPORAL_METRICS);
  for (const r of recs) {
    if (!r.call) continue;
    stats.calls++;
    const obs = observed.has(r.month);
    const rep = r.conf && r.hasRep && obs ? 1 : 0;
    const vals = [1, r.conf ? 1 : 0, rep, obs ? 1 : 0, r.conf && obs ? 1 : 0,
                  r.disposition === "GOA" ? 1 : 0, r.disposition === "UNF" ? 1 : 0];
    const y = new Date(r.tc).getUTCFullYear(), hr = new Date(r.tc).getUTCHours(), w = dow(r.tc);
    const t = rules.todOf(hr), d = dayType(cal, r.tc), dk = d >> 1;
    const tv = [1, vals[1], rep];
    if (r.cell) {
      spatial.add([r.cell, y, r.k, t, r.i, d], vals);
      hex8.add([h3.cellToParent(r.cell, 8), r.i, w, hr], tv);
    }
    city.add([y, r.k, r.i, dk, w, hr], tv);
    if (r.district != null) district.add([r.district, y, r.k, r.i, dk, w, hr], tv);
    if (r.zone != null) zone.add([r.zone, r.i, w, hr], tv);
  }
  stats.report_months_observed = [...observed].sort();
  return { spatial, city, district, zone, hex8, stats };
}

// --------------------------------------------------------------------------- 311
const roundHalfEven = (x) => {
  const f = Math.floor(x), diff = x - f;
  if (Math.abs(diff - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
};

/** @param ctx {cfg, rules, cal, h3, window, hexDistrict: (cell9)->{district, zone}|null} */
export function process311(rows, fields, ctx) {
  const { cfg, rules, cal, h3, window } = ctx;
  const get = fieldGetter(fields);
  const p = cfg.service_311;
  const bbox = cfg.geo.bbox;
  const reliableFrom = parseTs(p.reliable_created_from);
  const dupSet = new Set(p.duplicate_status), invSet = new Set(p.invalid_status);
  const stats = { raw: rows.length, no_id: 0, duplicate_id: 0, bad_coords: 0, test: 0, kept: 0 };

  const byId = new Map();
  for (const r of rows) {
    const id = text(get(r, "service_request", "Service_Request"));
    if (!id) { stats.no_id++; continue; }
    let lat = num(get(r, "latitude", "Latitude")), lon = num(get(r, "longitude", "Longitude"));
    if (!Number.isFinite(lat)) [lon, lat] = parsePoint(get(r, "geocoded_column", "location", "Location"));
    const rec = {
      reason: text(get(r, "request_reason", "Request_Reason"), false),
      created: parseTs(get(r, "date_created", "Date_Created")),
      modified: parseTs(get(r, "date_modified", "Date_Modified")),
      closed: parseTs(get(r, "case_close_date", "Case_Close_Date")),
      status: text(get(r, "status", "Status"), false),
      lat, lon,
    };
    const prev = byId.get(id);
    if (prev) {
      stats.duplicate_id++;
      const a = Number.isNaN(prev.modified) ? -Infinity : prev.modified;
      const b = Number.isNaN(rec.modified) ? -Infinity : rec.modified;
      if (b >= a) byId.set(id, rec);
    } else byId.set(id, rec);
  }

  const lo = Date.UTC(window[0], 0, 1), hi = Date.UTC(window[1] + 1, 0, 1);
  const spatial = new Agg(["cell", "y", "k", "t", "d"], ["n", "dup", "res_sum", "res_n"]);
  const city = new Agg(["y", "k", "d", "w", "h"], ["n"]);
  const district = new Agg(["p", "y", "k", "d", "w", "h"], ["n"]);
  const zone = new Agg(["p", "w", "h"], ["n"]);
  const hex8 = new Agg(["p", "w", "h"], ["n"]);
  for (const r of byId.values()) {
    if (!inBbox(r.lat, r.lon, bbox)) { stats.bad_coords++; continue; }
    if (r.status === "Test") { stats.test++; continue; }
    const reliable = !Number.isNaN(r.created) && r.created >= reliableFrom;
    if (!reliable || r.created < lo || r.created >= hi) continue;
    if (invSet.has(r.status)) continue;
    stats.kept++;
    const isDup = dupSet.has(r.status);
    let res = (r.closed - r.created) / DAY_MS;
    if (!Number.isFinite(res) || res < 0) res = NaN;
    const cell = h3.latLngToCell(r.lat, r.lon, 9);
    const k = rules.condition(r.reason);
    const dt = new Date(r.created), y = dt.getUTCFullYear(), hr = dt.getUTCHours(), w = dow(r.created);
    const d = dayType(cal, r.created);
    const resOk = !isDup && Number.isFinite(res);
    spatial.add([cell, y, k, rules.todOf(hr), d],
                [isDup ? 0 : 1, isDup ? 1 : 0, resOk ? Math.round(res * 1000) / 1000 : 0, resOk ? 1 : 0]);
    if (isDup) continue;
    city.add([y, k, d >> 1, w, hr], [1]);
    const lk = ctx.hexDistrict ? ctx.hexDistrict(cell) : null;
    if (lk && lk.district != null) district.add([lk.district, y, k, d >> 1, w, hr], [1]);
    if (lk && lk.zone != null) zone.add([lk.zone, w, hr], [1]);
    hex8.add([h3.cellToParent(cell, 8), w, hr], [1]);
  }
  for (const a of spatial.map.values()) a[2] = roundHalfEven(a[2]);
  return { spatial, city, district, zone, hex8, stats };
}

// --------------------------------------------------------------------------- generic (uploads)
/**
 * Any point file with a user-supplied column mapping.
 * mapping: {lat, lon} | {x, y, crs:"EPSG:3452"} ; time ; category? ; id?
 */
export function processGeneric(rows, mapping, ctx) {
  const { cfg, rules, cal, h3 } = ctx;
  const bbox = cfg.geo.bbox;
  const stats = { raw: rows.length, bad_coords: 0, bad_time: 0, kept: 0, minDate: null, maxDate: null };
  const cats = [];
  const catIdx = new Map();
  const spatial = new Agg(["cell", "y", "k", "t", "d"], ["n"]);
  const city = new Agg(["y", "k", "d", "w", "h"], ["n"]);
  const hex8 = new Agg(["p", "w", "h"], ["n"]);
  const seen = mapping.id ? new Set() : null;
  for (const r of rows) {
    if (seen) { const id = r[mapping.id]; if (id != null && id !== "") { if (seen.has(id)) continue; seen.add(id); } }
    let lon, lat;
    if (mapping.lat) { lat = num(r[mapping.lat]); lon = num(r[mapping.lon]); }
    else if (mapping.point) [lon, lat] = parsePoint(r[mapping.point]);
    else [lon, lat] = mapping.crs === "EPSG:4326" ? [num(r[mapping.x]), num(r[mapping.y])] : statePlaneToLonLat(r[mapping.x], r[mapping.y]);
    if (!inBbox(lat, lon, bbox)) { stats.bad_coords++; continue; }
    const ts = mapping.time ? parseTs(r[mapping.time]) : NaN;
    if (Number.isNaN(ts)) { stats.bad_time++; continue; }
    const label = mapping.category ? (text(r[mapping.category], false) ?? "(blank)") : "all";
    if (!catIdx.has(label)) { catIdx.set(label, cats.length); cats.push(label); }
    const k = catIdx.get(label);
    const dt = new Date(ts), y = dt.getUTCFullYear(), hr = dt.getUTCHours(), w = dow(ts), d = dayType(cal, ts);
    const cell = h3.latLngToCell(lat, lon, 9);
    spatial.add([cell, y, k, rules.todOf(hr), d], [1]);
    city.add([y, k, d >> 1, w, hr], [1]);
    hex8.add([h3.cellToParent(cell, 8), w, hr], [1]);
    stats.kept++;
    const dk = dt.toISOString().slice(0, 10);
    if (!stats.minDate || dk < stats.minDate) stats.minDate = dk;
    if (!stats.maxDate || dk > stats.maxDate) stats.maxDate = dk;
  }
  return { spatial, city, hex8, cats, stats };
}

// --------------------------------------------------------------------------- schema detection
export function detectSchema(fields) {
  const keys = new Set(fields.map((f) => String(f).toLowerCase().replace(/[^a-z0-9]/g, "")));
  if (keys.has("nopditem") && (keys.has("typetext") || keys.has("type"))) return "cfs";
  if (keys.has("itemnumber") && (keys.has("signaltype") || keys.has("reporttype") || keys.has("chargecode"))) return "epr";
  if (keys.has("servicerequest") && (keys.has("requesttype") || keys.has("requestreason")) && keys.has("datecreated")) return "s311";
  return null;
}

/** Plain-object round trip for Agg (IndexedDB cache). */
export const aggToPlain = (a) => ({ dims: a.dims, metrics: a.metrics, entries: [...a.map] });
export function aggFromPlain(p) { const a = new Agg(p.dims, p.metrics); a.map = new Map(p.entries); return a; }
