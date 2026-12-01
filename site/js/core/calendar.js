// Holiday & event calendar from config.events (config/events.yaml). Mirrors src/nola/events.py so
// live years (2026+) get the same day types as the baked data. External lists (second lines,
// permits) are not available in the browser and are skipped, as they are when the files are absent.

const DAY = 86400000;
const utc = (y, m, d) => Date.UTC(y, m - 1, d);
const key = (ms) => new Date(ms).toISOString().slice(0, 10);
const wd = (ms) => (new Date(ms).getUTCDay() + 6) % 7;   // Mon=0

export function easter(y) {                // anonymous Gregorian algorithm (events.easter)
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(y, month, day);
}
export const mardiGras = (y) => easter(y) - 47 * DAY;

export function nthWeekday(y, month, weekday, n) {
  if (n > 0) {
    let d = utc(y, month, 1);
    d += ((weekday - wd(d) + 7) % 7) * DAY;
    return d + (n - 1) * 7 * DAY;
  }
  const last = utc(month === 12 ? y + 1 : y, month === 12 ? 1 : month + 1, 1) - DAY;
  return last - ((wd(last) - weekday + 7) % 7) * DAY;
}

const span = (start, n) => Array.from({ length: n }, (_, i) => start + i * DAY);

function ruleDates(name, y) {
  if (name === "jazz_fest") { const fri = nthWeekday(y, 4, 4, -1); return [...span(fri, 3), ...span(fri + 6 * DAY, 4)]; }
  if (name === "essence_fest") { const j5 = utc(y, 7, 5); const fri = j5 - ((wd(j5) - 4 + 7) % 7) * DAY; return span(fri, 3); }
  if (name === "southern_decadence") { const labor = nthWeekday(y, 9, 0, 1); return span(labor - 4 * DAY, 5); }
  if (name === "bayou_classic") return [nthWeekday(y, 11, 3, 4) + 2 * DAY];
  return [];
}

/** Map "YYYY-MM-DD" -> {event: bool, confounder: bool, labels: string[]} for [startYear, endYear]. */
export function buildCalendar(cfg, startYear, endYear) {
  const events = new Map();      // name -> Set(dateKey)
  const kinds = new Map();
  const add = (name, ds, kind = "event") => {
    if (!events.has(name)) events.set(name, new Set());
    for (const d of ds) events.get(name).add(key(d));
    kinds.set(name, kind);
  };
  const carn = cfg.carnival;
  for (let y = startYear; y <= endYear; y++) {
    const mg = mardiGras(y);
    add("mardi_gras_day", [mg]);
    add("lundi_gras", [mg - DAY]);
    const s = utc(y, carn.season_start.month, carn.season_start.day);
    add("carnival_season", span(s, Math.round((mg - s) / DAY) + 1));
    const cancelled = (carn.parades_cancelled_years || []).includes(y);
    add("parade_day", cancelled ? [] : carn.parade_offsets_days.map((o) => mg + o * DAY));
    for (const f of cfg.fixed || []) add(f.name, [utc(y, f.month, f.day)]);
    for (const [name, rule] of Object.entries(cfg.rules || {})) {
      const c = ((rule || {}).cancelled_years || []).includes(y);
      add(name, c ? [] : ruleDates(name, y));
    }
  }
  for (const ev of cfg.explicit || []) {
    const s = Date.parse(String(ev.start).slice(0, 10) + "T00:00:00Z");
    const e = Date.parse(String(ev.end ?? ev.start).slice(0, 10) + "T00:00:00Z");
    add(ev.name, span(s, Math.round((e - s) / DAY) + 1), ev.kind || "event");
  }
  const out = new Map();
  const start = utc(startYear, 1, 1), end = utc(endYear, 12, 31);
  for (let d = start; d <= end; d += DAY) {
    const k = key(d);
    let ev = false, cf = false;
    const labels = [];
    for (const [name, set] of events) {
      if (!set.has(k)) continue;
      const kind = kinds.get(name);
      if (kind === "confounder") cf = true;
      else if (name !== "carnival_season") { ev = true; labels.push(name); }
    }
    out.set(k, { event: ev, confounder: cf, labels });
  }
  return out;
}

/** Day type code shared with the Python export: kind * 2 + weekend (kind 2 confounder > 1 event > 0). */
export function dayType(cal, ms) {
  const c = cal.get(key(ms));
  const kind = c ? (c.confounder ? 2 : c.event ? 1 : 0) : 0;
  return kind * 2 + (wd(ms) >= 5 ? 1 : 0);
}
