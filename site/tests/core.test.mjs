import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { statePlaneToLonLat, parsePoint } from "../js/core/geo.js";
import { normalizeItemId, parseTs, fieldGetter } from "../js/core/text.js";
import { compileRules } from "../js/core/rules.js";
import { CsvParser, parseCsv } from "../js/core/csv.js";
import { detectSchema } from "../js/core/process.js";
import { easter, mardiGras } from "../js/core/calendar.js";

const { config: cfg, dims } = JSON.parse(readFileSync(new URL("../../tests/fixtures/site/config.json", import.meta.url)));
const rules = compileRules(cfg, dims);

test("State Plane (EPSG:3452 ftUS) matches pyproj to < 1e-7 degrees", () => {
  const ref = [[3680000, 530000, -90.07285957807855, 29.951361653458985],
               [3704299, 559101, -89.99506269107616, 30.030621199507323],
               [3600000, 500000, -90.32629848971752, 29.871046861016445],
               [3750000, 600000, -89.84897581149531, 30.141527866470213]];
  for (const [x, y, lon, lat] of ref) {
    const [gl, gt] = statePlaneToLonLat(x, y);
    assert.ok(Math.abs(gl - lon) < 1e-7 && Math.abs(gt - lat) < 1e-7, `${x},${y} -> ${gl},${gt}`);
  }
  assert.ok(statePlaneToLonLat(null, 5).every(Number.isNaN));
});

test("Socrata point shapes", () => {
  assert.deepEqual(parsePoint({ type: "Point", coordinates: [-90.1, 29.9] }), [-90.1, 29.9]);
  assert.deepEqual(parsePoint("POINT (-90.1 29.9)"), [-90.1, 29.9]);
  assert.deepEqual(parsePoint("(29.9, -90.1)"), [-90.1, 29.9]);
  assert.deepEqual(parsePoint({ latitude: "29.9", longitude: "-90.1" }), [-90.1, 29.9]);
});

test("item-number normalization (CFS A0000124 <-> EPR A-00001-24)", () => {
  assert.equal(normalizeItemId("A-00001-24"), "A0000124");
  assert.equal(normalizeItemId(" a0000124 "), "A0000124");
  assert.equal(normalizeItemId(null), null);
});

test("timestamps keep the local wall clock (no time-zone shift)", () => {
  const ms = parseTs("2025-01-01T23:59:42.233000");
  assert.equal(new Date(ms).getUTCHours(), 23);
  assert.equal(new Date(parseTs("01/31/2025 11:05:00 PM")).getUTCHours(), 23);
  assert.ok(Number.isNaN(parseTs("not a date")));
});

test("crosswalk order and both CAD vocabularies", () => {
  const c = (t) => rules.crosswalk(t).category;
  assert.equal(c("AGGRAVATED BATTERY BY SHOOTING"), "shooting");
  assert.equal(c("SHOOTING (PD)"), "shooting");
  assert.equal(c("DISCHARGING FIREARM"), "shots_fired");
  assert.equal(c("TRAFFIC STOP"), "proactive");
  assert.equal(c("AUTO ACCIDENT"), "traffic");
  assert.equal(c("ALARM: COMMERCIAL - BURGLARY"), "alarm");
  assert.equal(c("SIMPLE BURGLARY"), "property");
  assert.equal(c("SHOTSPOTTER- REPORTED GUNSHOTS"), "shotspotter");
  assert.equal(c("RECOVERY OF REPORTED STOLEN VEHICLE"), "admin");      // CSV override
  assert.equal(c("SOMETHING NEW"), "other");
  assert.equal(c(null), "unmapped");
  assert.equal(rules.crosswalk("SIMPLE BURGLARY").report_expected, true);
});

test("311 condition regexes match on request reason", () => {
  const k = (r) => dims.condition[rules.condition(r)];
  assert.equal(k("Streetlight Outage/Malfunction"), "streetlight");
  assert.equal(k("Street Light Knocked Down/Leaning"), "streetlight");
  assert.equal(k("New Streetlight Request"), "other");
  assert.equal(k("Traffic Signal Malfunctioning/Damaged"), "other");
  assert.equal(k("Illegal Dumping"), "illegal_dumping");
  assert.equal(k("Property Maintenance"), "blight");
  assert.equal(k("Abandoned/Junk Vehicles"), "other");
});

test("CSV parser: quotes, escaped quotes, CRLF, BOM, chunk boundaries", () => {
  const text = '﻿a,b,c\r\n1,"x, y",3\r\n2,"he said ""hi""",\n3,"multi\nline",z';
  const whole = parseCsv(text);
  assert.deepEqual(whole.fields, ["a", "b", "c"]);
  assert.equal(whole.rows[0].b, "x, y");
  assert.equal(whole.rows[1].b, 'he said "hi"');
  assert.equal(whole.rows[2].b, "multi\nline");
  for (let cut = 1; cut < text.length; cut++) {          // every possible chunk split
    const p = new CsvParser();
    const rows = [...p.push(text.slice(0, cut)), ...p.push(text.slice(cut)), ...p.end()];
    assert.equal(rows.length, 4, `cut ${cut}`);
    assert.equal(rows[2][1], 'he said "hi"', `cut ${cut}`);
  }
});

test("schema detection from API fields and CSV export headers", () => {
  assert.equal(detectSchema(["nopd_item", "typetext", "timecreate"]), "cfs");
  assert.equal(detectSchema(["NOPD_Item", "Type_", "TypeText", "TimeCreate"]), "cfs");
  assert.equal(detectSchema(["item_number", "signal_type", "report_type"]), "epr");
  assert.equal(detectSchema(["service_request", "request_type", "date_created"]), "s311");
  assert.equal(detectSchema(["lat", "lng", "when"]), null);
  const get = fieldGetter(["NOPD_Item"]);
  assert.equal(get({ NOPD_Item: "A1" }, "nopd_item"), "A1");
});

test("Mardi Gras = Easter - 47", () => {
  assert.equal(new Date(easter(2024)).toISOString().slice(0, 10), "2024-03-31");
  assert.equal(new Date(mardiGras(2025)).toISOString().slice(0, 10), "2025-03-04");
});
