// Browser client for data.nola.gov (Socrata SODA 2.x, CORS-enabled, no token required).
// Paging with $limit/$offset/$order=:id, retry with backoff on 429/5xx/network errors (resumes at
// the same offset), cancellation, progress, optional user app token (never stored in the repo).

export const PAGE = 50000;

export class Cancelled extends Error { constructor() { super("cancelled"); this.name = "Cancelled"; } }

const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Cancelled()); }, { once: true });
});

export async function getJson(url, { token, signal, retries = 6, fetchImpl = fetch } = {}) {
  let lastErr;
  for (let a = 0; a <= retries; a++) {
    if (signal?.aborted) throw new Cancelled();
    try {
      const r = await fetchImpl(url, { headers: token ? { "X-App-Token": token } : {}, signal });
      if (r.status === 429 || r.status >= 500) { lastErr = new Error("HTTP " + r.status); await sleep(Math.min(30000, 1000 * 2 ** a), signal); continue; }
      if (!r.ok) throw Object.assign(new Error("HTTP " + r.status + " for " + url), { fatal: true });
      return await r.json();
    } catch (e) {
      if (e.name === "AbortError" || e instanceof Cancelled) throw new Cancelled();
      if (e.fatal) throw e;
      lastErr = e;                                   // network loss: back off and retry this page
      await sleep(Math.min(30000, 1000 * 2 ** a), signal);
    }
  }
  throw lastErr;
}

/** Dataset metadata: name, rowsUpdatedAt, field names. */
export async function viewMeta(domain, id, opts) {
  const m = await getJson(`https://${domain}/api/views/${id}.json`, opts);
  return { id, name: m.name, rowsUpdatedAt: m.rowsUpdatedAt, fields: (m.columns || []).map((c) => c.fieldName).filter((f) => !f.startsWith(":")) };
}

export async function rowCount(domain, id, where, opts) {
  const q = new URLSearchParams({ $select: "count(*)" });
  if (where) q.set("$where", where);
  const r = await getJson(`https://${domain}/resource/${id}.json?${q}`, opts);
  return Number(r[0]?.count ?? r[0]?.count_1 ?? 0);
}

/** Page through a dataset. onPage(rows, offset, total) is called per page. */
export async function fetchAll(domain, id, { select, where, group, total, onPage, ...opts }) {
  let offset = 0;
  const rows = [];
  for (;;) {
    const q = new URLSearchParams({ $limit: String(PAGE), $offset: String(offset), $order: group ? group.split(",")[0] : ":id" });
    if (select) q.set("$select", select);
    if (where) q.set("$where", where);
    if (group) q.set("$group", group);
    const page = await getJson(`https://${domain}/resource/${id}.json?${q}`, opts);
    for (const r of page) rows.push(r);
    offset += page.length;
    onPage?.(page.length, offset, total);
    if (page.length < PAGE) break;
  }
  return rows;
}

/** Discovery API: yearly CFS / EPR tables on the domain (CORS-enabled). */
export async function discover(domain, opts) {
  const out = [];
  for (const q of ["Calls for Service", "Electronic Police Report"]) {
    const r = await getJson(`https://api.us.socrata.com/api/catalog/v1?domains=${domain}&q=${encodeURIComponent(q)}&limit=60`, opts);
    for (const x of r.results || []) {
      const name = x.resource?.name || "";
      const m = name.match(/^(Calls? for Service|Electronic Police Report)\s+(\d{4})$/i);
      if (m) out.push({ id: x.resource.id, name, kind: /call/i.test(m[1]) ? "cfs" : "epr", year: Number(m[2]),
                        updatedAt: x.resource.data_updated_at });
    }
  }
  return out;
}

// ---------------------------------------------------------------- IndexedDB cache (aggregates only)
const DB = "nola-calls-mapped", STORE = "aggregates";
function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
export async function cacheGet(key) {
  try { const db = await open(); return await new Promise((res) => { const g = db.transaction(STORE).objectStore(STORE).get(key); g.onsuccess = () => res(g.result); g.onerror = () => res(undefined); }); }
  catch { return undefined; }
}
export async function cachePut(key, value) {
  try { const db = await open(); await new Promise((res) => { const t = db.transaction(STORE, "readwrite"); t.objectStore(STORE).put(value, key); t.oncomplete = res; t.onerror = res; }); }
  catch { /* private mode / quota: cache is a convenience */ }
}
