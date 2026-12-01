import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultState, fromHash, toHash } from "../js/state.js";

const manifest = { years: [2019, 2020, 2021, 2022, 2023, 2024, 2025],
  dims: { category: Array.from({ length: 17 }, (_, i) => "c" + i) } };

test("URL state round-trips", () => {
  const s = defaultState(manifest);
  Object.assign(s, { police: true, stage: "rep", initiated: [0, 1], cats: [1, 4, 6], conds: [0, 2], dup: true,
    measure: "rate_call_rep", eb: false, diff: true, years: [2021, 2024], daytype: "weekend", gridSel: [[3, 1], [0, 0]],
    res: 9, scope: { type: "district", ids: [7] }, selection: ["894446420b3ffff"],
    outlines: { districts: true, zones: true, subzones: false }, overlay: "hotspot_eb_rate_call_to_report",
    gridMode: "share", gridCompare: true, view: { longitude: -90.05, latitude: 29.97, zoom: 11.5 }, live: ["cfs:2026"] });
  const back = fromHash(toHash(s, manifest), manifest);
  for (const k of Object.keys(s)) if (!["generics", "genericCats"].includes(k)) assert.deepEqual(back[k], s[k], k);
});

test("defaults: resident calls, all categories, all years; junk hash ignored", () => {
  const d = fromHash("#m=evil&y=abcd&ini=9&live=x:1", manifest);
  assert.deepEqual(d.initiated, []);
  assert.equal(d.measure, "count");
  assert.deepEqual(d.years, [2019, 2025]);
  assert.deepEqual(d.live, []);
  assert.deepEqual(defaultState(manifest).initiated, [0]);
});
