// Single source of UI state, synced to the URL hash (so every view is linkable).
// Uploaded layers are never written to the hash; live years are (as "live=cfs:2026,s311:2026").

export const MEASURES = ["count", "per1k", "rate_conf", "rate_conf_rep", "rate_call_rep"];
export const DAYTYPES = ["all", "weekday", "weekend", "event", "no_event", "no_confounder"];

export function defaultState(manifest) {
  const cats = manifest.dims.category.map((_, i) => i);
  const ys = manifest.years;
  return {
    police: true, stage: "calls", initiated: [0],           // resident-initiated only by default
    cats, conds: [], dup: false,
    measure: "count", eb: true, diff: false,
    years: [ys[0], ys[ys.length - 1]], daytype: "all", gridSel: [],
    res: 8, scope: { type: "city", ids: [] }, selection: [],
    outlines: { districts: true, zones: false, subzones: false },
    overlay: null, gridMode: "count", gridCompare: false,
    view: null, live: [], generics: [], genericCats: {},
  };
}

const list = (a) => a.join(".");
const nums = (s) => (s ? s.split(".").filter((x) => x !== "").map(Number) : []);

export function toHash(s, manifest) {
  const allCats = manifest.dims.category.length;
  const p = new URLSearchParams();
  if (!s.police) p.set("police", "0");
  if (s.stage !== "calls") p.set("stage", s.stage);
  if (list(s.initiated) !== "0") p.set("ini", list(s.initiated));
  if (s.cats.length !== allCats) p.set("cats", list(s.cats));
  if (s.conds.length) p.set("c311", list(s.conds));
  if (s.dup) p.set("dup", "1");
  if (s.measure !== "count") p.set("m", s.measure);
  if (!s.eb) p.set("eb", "0");
  if (s.diff) p.set("diff", "1");
  p.set("y", `${s.years[0]}-${s.years[1]}`);
  if (s.daytype !== "all") p.set("day", s.daytype);
  if (s.gridSel.length) p.set("cells", s.gridSel.map(([t, w]) => `${t}${w}`).join("."));
  if (s.res !== 8) p.set("res", String(s.res));
  if (s.scope.type !== "city") p.set("scope", `${s.scope.type}:${s.scope.ids.join(".")}`);
  if (s.selection.length) p.set("sel", s.selection.join("."));
  const o = s.outlines; p.set("ol", `${+o.districts}${+o.zones}${+o.subzones}`);
  if (s.overlay) p.set("ov", s.overlay);
  if (s.gridMode !== "count") p.set("gm", s.gridMode);
  if (s.gridCompare) p.set("gc", "1");
  if (s.view) p.set("v", [s.view.longitude, s.view.latitude, s.view.zoom].map((x) => x.toFixed(4)).join(","));
  if (s.live.length) p.set("live", s.live.join(","));
  return "#" + p.toString().replace(/%2C/g, ",").replace(/%3A/g, ":");
}

export function fromHash(hash, manifest) {
  const s = defaultState(manifest);
  const p = new URLSearchParams((hash || "").replace(/^#/, ""));
  const g = (k) => p.get(k);
  if (g("police") === "0") s.police = false;
  if (["calls", "conf", "rep"].includes(g("stage"))) s.stage = g("stage");
  if (g("ini") != null) s.initiated = nums(g("ini")).filter((x) => x >= 0 && x <= 2);
  if (g("cats") != null) s.cats = nums(g("cats")).filter((x) => x < manifest.dims.category.length);
  if (g("c311")) s.conds = nums(g("c311"));
  s.dup = g("dup") === "1";
  if (MEASURES.includes(g("m"))) s.measure = g("m");
  s.eb = g("eb") !== "0";
  s.diff = g("diff") === "1";
  const y = (g("y") || "").match(/^(\d{4})-(\d{4})$/);
  if (y) s.years = [Number(y[1]), Number(y[2])];
  if (DAYTYPES.includes(g("day"))) s.daytype = g("day");
  if (g("cells")) s.gridSel = g("cells").split(".").filter((x) => /^\d\d$/.test(x)).map((x) => [Number(x[0]), Number(x[1])]);
  if (g("res") === "9") s.res = 9;
  const sc = (g("scope") || "").match(/^(district|zone|hex):(.*)$/);
  if (sc) s.scope = { type: sc[1], ids: sc[2].split(".").filter(Boolean).map((x) => (sc[1] === "hex" ? x : Number(x))) };
  if (g("sel")) s.selection = g("sel").split(".").filter((x) => /^[0-9a-f]{15}$/.test(x));
  const ol = g("ol");
  if (ol && /^[01]{3}$/.test(ol)) s.outlines = { districts: ol[0] === "1", zones: ol[1] === "1", subzones: ol[2] === "1" };
  if (g("ov")) s.overlay = g("ov");
  if (g("gm") === "share") s.gridMode = "share";
  s.gridCompare = g("gc") === "1";
  const v = (g("v") || "").split(",").map(Number);
  if (v.length === 3 && v.every(Number.isFinite)) s.view = { longitude: v[0], latitude: v[1], zoom: v[2] };
  if (g("live")) s.live = g("live").split(",").filter((x) => /^(cfs|s311):\d{4}$/.test(x));
  return s;
}

/** The subset of state the worker needs for a query (scope hex ids are res-8 cell strings -> indices there). */
export function queryOf(s) {
  return { police: s.police, stage: s.stage, initiated: s.initiated, cats: s.cats, conds: s.conds, dup: s.dup,
           measure: s.measure, eb: s.eb, diff: s.diff, years: s.years, daytype: s.daytype, gridSel: s.gridSel,
           res: s.res, scope: s.scope, generics: s.generics, genericCats: s.genericCats };
}
