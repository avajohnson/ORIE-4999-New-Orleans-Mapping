// Integration: the query engine on the real baked data (skipped if site/data hasn't been exported)
// reproduces the headline numbers from docs/findings.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Store } from "../js/core/cube.js";

const D = new URL("../data/", import.meta.url);
const have = existsSync(new URL("manifest.json", D));
globalThis.__dirname ??= new URL("../assets/vendor/", import.meta.url).pathname;
const h3 = await import("../assets/vendor/h3-js.es.js");
const read = (f) => JSON.parse(readFileSync(new URL(f, D), "utf8"));

test("baked store reproduces the citywide funnel", { skip: !have && "run make site first" }, () => {
  const man = read("manifest.json"), cfg = read("config.json");
  const st = new Store({ hex9: read("hex9.json"), hex8: read("hex8.json"), dims: man.dims, h3, minPop: cfg.population.min_pop_per_hex });
  for (const [y, f] of Object.entries(man.files.cfs_spatial)) st.addBakedCfsSpatial(read(f), Number(y));
  st.addTemporal(st.cfsCity, read(man.files.cfs_temporal_city), {});
  const all = man.dims.category.map((_, i) => i);
  const repExp = man.dims.category.map((c, i) => (cfg.funnel.report_expected[c] ? i : -1)).filter((i) => i >= 0);
  const base = { years: [2019, 2025], police: true, stage: "calls", initiated: [0], cats: all, daytype: "all", res: 8 };
  const r = st.queryHexes(base);
  // resident calls with a hex (police-facility and ungeocoded calls have none)
  assert.ok(r.city.m[0] > 1.35e6 && r.city.m[0] < 1.6e6, String(r.city.m[0]));
  const conf = r.city.m[1] / r.city.m[0];
  assert.ok(Math.abs(conf - 0.74) < 0.02, String(conf));
  const rr = st.queryHexes({ ...base, cats: repExp });
  const c2r = rr.city.m[2] / rr.city.m[3];
  assert.ok(Math.abs(c2r - 0.66) < 0.02, String(c2r));
  // the grid's citywide totals include calls without a hex: must be >= the map's
  const g = st.queryGrid(base);
  assert.ok(g.city.reduce((a, b) => a + b, 0) >= r.city.m[0]);
  // EB rates exist and are in [0, 1]
  const mz = st.measure(rr, { ...base, cats: repExp, measure: "rate_call_rep", eb: true }, 3);
  const vals = mz.values.filter((v) => v != null);
  assert.ok(vals.length > 200 && vals.every((v) => v >= 0 && v <= 1));
});
