// Parity: the browser pipeline (site/js/core) must reproduce the Python pipeline's cubes exactly on
// the same raw fixture. Fixtures are written by tests/test_site_export.py (run pytest first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCalendar, dayType } from "../js/core/calendar.js";
import { compileRules } from "../js/core/rules.js";
import { process311, processCfs, processEpr } from "../js/core/process.js";

globalThis.__dirname ??= new URL("../assets/vendor/", import.meta.url).pathname;   // h3-js node shim
const h3 = await import("../assets/vendor/h3-js.es.js");

const FIX = new URL("../../tests/fixtures/site/", import.meta.url);
const read = (f) => JSON.parse(readFileSync(new URL(f, FIX), "utf8"));
const { config: cfg, dims, years, hex9_district } = read("config.json");
const raw = read("raw.json");
const expected = read("expected.json");
const rules = compileRules(cfg, dims);
const cal = buildCalendar(cfg.events, years[0], years[years.length - 1]);
const window = [years[0], years[years.length - 1]];

const rowsOf = (agg, round = 3) => agg.toColumns().cols && [...agg.map].map(([k, a]) => [
  ...k.split("|").map((x) => (/^-?\d+$/.test(x) ? Number(x) : x)), ...[...a].map((v) => Math.round(v * 10 ** round) / 10 ** round),
]).filter((r) => r.slice(agg.dims.length).some((v) => v !== 0));
const sortRows = (rows) => rows.map((r) => r.map((x) => (typeof x === "number" ? Number(x.toFixed(3)) : x)))
  .sort((a, b) => (a.map(String).join("|") < b.map(String).join("|") ? -1 : 1));
const sameRows = (got, exp, label) => {
  const g = sortRows(got), e = sortRows(exp);
  assert.equal(g.length, e.length, `${label}: row count ${g.length} vs ${e.length}`);
  for (let i = 0; i < e.length; i++) assert.deepEqual(g[i], e[i], `${label}: row ${i}`);
};

const cfsRows = years.flatMap((y) => raw.cfs[String(y)]);
const eprRows = years.flatMap((y) => raw.epr[String(y)]);
const fieldsOf = (rows) => [...new Set(rows.flatMap((r) => Object.keys(r)))];

test("calendar day types match events.py", () => {
  for (const [d, code] of Object.entries(expected.day_type)) {
    assert.equal(dayType(cal, Date.parse(d + "T12:00:00Z")), code, d);
  }
});

test("CFS + EPR cubes match the Python pipeline", () => {
  const eprItems = processEpr(eprRows, fieldsOf(eprRows), { window });
  const out = processCfs(cfsRows, fieldsOf(cfsRows), { cfg, rules, cal, h3, window, eprItems });
  sameRows(rowsOf(out.spatial), expected.cfs_spatial, "cfs_spatial");
  sameRows(rowsOf(out.city), expected.cfs_city, "cfs_city");
  sameRows(rowsOf(out.district), expected.cfs_district, "cfs_district");
  sameRows(rowsOf(out.zone), expected.cfs_zone, "cfs_zone");
  sameRows(rowsOf(out.hex8), expected.cfs_hex8, "cfs_hex8");
  assert.ok(out.stats.duplicate_item >= 2 && out.stats.test >= 2);
});

test("311 cubes match the Python pipeline", () => {
  const hexDistrict = (c) => (c in hex9_district ? { district: hex9_district[c], zone: null } : null);
  const out = process311(raw.s311, fieldsOf(raw.s311), { cfg, rules, cal, h3, window, hexDistrict });
  sameRows(rowsOf(out.spatial), expected.s311_spatial, "s311_spatial");
  sameRows(rowsOf(out.city), expected.s311_city, "s311_city");
});
