// Rules compiled from site/data/config.json (written by the Python export from config/*.yaml).
// Nothing here is hard-coded: categories, dispositions, regexes and buckets all come from config.

/** Python regex -> JS RegExp (named groups use (?<n>...) in JS). */
export const pyRegex = (p, flags = "") => new RegExp(String(p).replace(/\(\?P</g, "(?<"), flags);

export function compileRules(cfg, dims) {
  const f = cfg.funnel;
  const cats = dims.category;
  const catIndex = new Map(cats.map((c, i) => [c, i]));
  const rules = f.categories.map((c) => ({ name: c.name, rep: c.report_expected, rx: pyRegex(c.pattern, "i") }));
  const overrides = new Map(f.overrides.map((o) => [o.type_text, { name: o.category, rep: o.report_expected }]));
  const cache = new Map();

  /** type_text (already upper-cased/trimmed) -> {category, k, report_expected}; funnel.apply_crosswalk */
  function crosswalk(t) {
    if (t == null) return { category: "unmapped", k: catIndex.get("unmapped") ?? cats.length - 1, report_expected: false };
    let hit = cache.get(t);
    if (hit) return hit;
    const ov = overrides.get(t);
    if (ov) hit = { category: ov.name, report_expected: ov.rep };
    else {
      const r = rules.find((x) => x.rx.test(t));
      hit = r ? { category: r.name, report_expected: r.rep } : { category: "other", report_expected: false };
    }
    hit.k = catIndex.has(hit.category) ? catIndex.get(hit.category) : catIndex.get("other");
    cache.set(t, hit);
    return hit;
  }

  const groupOf = new Map();
  for (const g of ["confirmed", "unconfirmed", "excluded", "other"]) for (const d of f.dispositions[g] || []) groupOf.set(d, g);
  const dispositionGroup = (d) => (d == null ? "unknown" : groupOf.get(d) || "unknown");

  const beatRx = pyRegex(cfg.cfs.beat_regex);
  function parseBeat(beat) {
    const m = beat ? beat.match(beatRx) : null;
    if (!m) return { district: null, zone: null, subzone: null };
    return { district: Number(m.groups.district), zone: m.groups.district + m.groups.zone, subzone: beat };
  }

  const s = cfg.service_311;
  const conditions = Object.entries(s.conditions).map(([name, p]) => ({ name, rx: pyRegex(p, "i") }));
  const condIndex = new Map(dims.condition.map((c, i) => [c, i]));
  /** request_reason -> condition index (first match: streetlight, illegal_dumping, blight, else other) */
  function condition(reason) {
    const r = reason || "";
    for (const c of conditions) if (c.rx.test(r)) return condIndex.get(c.name);
    return condIndex.get("other");
  }

  const tods = cfg.temporal.tod_buckets;            // [[name, lo, hi], ...]
  const todOf = (hour) => tods.findIndex(([, lo, hi]) => hour >= lo && hour < hi);

  return { crosswalk, dispositionGroup, parseBeat, condition, todOf, catIndex, cats };
}
