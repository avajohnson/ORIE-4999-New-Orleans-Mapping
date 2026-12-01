// Text, field and timestamp helpers shared by every adapter. Mirrors clean._text / normalize_item_id.

/** Field-name key used to match API fields, CSV export headers and display names alike:
 *  "NOPD_Item", "nopd_item", "TimeCreate" -> "nopditem", "timecreate". */
export const fieldKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

/** Build a getter that reads a row by any of several canonical names. */
export function fieldGetter(fields) {
  const byKey = new Map(fields.map((f) => [fieldKey(f), f]));
  return (row, ...names) => {
    for (const n of names) {
      const f = byKey.get(fieldKey(n));
      if (f !== undefined && row[f] !== undefined) return row[f];
    }
    return undefined;
  };
}

const NULLISH = new Set(["", "NULL", "NONE", "NAN"]);

/** Trim, collapse whitespace, null-ish -> null, optional upper-case (clean._text). */
export function text(v, upper = true) {
  if (v == null) return null;
  const s = String(v).trim().replace(/\s+/g, " ");
  if (NULLISH.has(s.toUpperCase())) return null;
  return upper ? s.toUpperCase() : s;
}

/** "A-00001-24" / "a0000124 " -> "A0000124" (clean.normalize_item_id). */
export function normalizeItemId(v) {
  if (v == null) return null;
  const s = String(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s || null;
}

export const ITEM_RE = /^[A-Z]\d{7}$/;

/** Socrata floating timestamps are local wall-clock times with no zone. Parse to a UTC-millis
 *  number that *encodes the wall clock* (so getUTCHours() is the local hour) - no zone math. */
export function parseTs(v) {
  if (v == null || v === "") return NaN;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?/);
  if (m) {
    const ms = m[7] ? Number((m[7] + "000").slice(0, 3)) : 0;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), ms);
  }
  // US export format: 01/31/2025 11:05:00 PM
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?/i);
  if (m) {
    let h = +(m[4] || 0);
    if (m[7]) { const pm = m[7].toUpperCase() === "PM"; if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
    return Date.UTC(+m[3], +m[1] - 1, +m[2], h, +(m[5] || 0), +(m[6] || 0));
  }
  return NaN;
}

export const DAY_MS = 86400000;
/** Mon=0 ... Sun=6, like pandas dayofweek. */
export const dow = (ms) => (new Date(ms).getUTCDay() + 6) % 7;
export const dateKey = (ms) => new Date(ms).toISOString().slice(0, 10);
export const monthKey = (ms) => new Date(ms).toISOString().slice(0, 7);
