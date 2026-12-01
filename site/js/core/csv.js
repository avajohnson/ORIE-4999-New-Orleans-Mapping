// Streaming RFC 4180 CSV parser: quoted fields, escaped quotes, CRLF/LF, BOM. Feed text chunks,
// get row arrays back; the first row is the header. Used for uploads (100-200 MB files are read
// in chunks so the page never holds the whole text).

export class CsvParser {
  constructor() { this.field = ""; this.row = []; this.inQuotes = false; this.pendingQuote = false; this.first = true; }

  /** Parse a chunk; returns complete rows (arrays of strings). */
  push(chunk) {
    const rows = [];
    let s = chunk;
    if (this.first) { if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); this.first = false; }
    let field = this.field, row = this.row, inQ = this.inQuotes, pq = this.pendingQuote;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inQ) {
        if (pq) {                                   // previous char was a quote inside quotes
          pq = false;
          if (ch === '"') { field += '"'; continue; }
          inQ = false;                              // closing quote; fall through to unquoted handling
        } else if (ch === '"') { pq = true; continue; } else { field += ch; continue; }
      }
      if (ch === '"' && field === "") { inQ = true; continue; }
      if (ch === ",") { row.push(field); field = ""; continue; }
      if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; continue; }
      if (ch === "\r") continue;
      field += ch;
    }
    this.field = field; this.row = row; this.inQuotes = inQ; this.pendingQuote = pq;
    return rows;
  }

  /** Flush the last row (file without trailing newline). */
  end() {
    if (this.pendingQuote) { this.inQuotes = false; this.pendingQuote = false; }
    if (this.field !== "" || this.row.length) { this.row.push(this.field); const r = this.row; this.row = []; this.field = ""; return [r]; }
    return [];
  }
}

/** Convenience for small strings: -> {fields, rows: [{field: value}]} */
export function parseCsv(text) {
  const p = new CsvParser();
  const all = [...p.push(text), ...p.end()].filter((r) => !(r.length === 1 && r[0] === ""));
  const [fields, ...rest] = all;
  return { fields, rows: rest.map((r) => Object.fromEntries(fields.map((f, i) => [f, r[i] ?? ""]))) };
}
