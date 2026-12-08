// custom GitHub MCP - #160 part 2: daily usage rollups.
// One small JSON file per day next to the audit log (<USAGE_DIR>/<yyyy-mm>/<yyyy-mm-dd>.json, default dir
// "github-mcp-usage"), updated in the SAME commit as the audit append (audit.mjs), so a retried commit re-reads the old
// rollup and never counts twice. The admin usage page (#160 part 3) reads these instead of megabytes of raw JSON lines.
// Holds counts only - never argument values, paths or tokens (repo names are kept, as in the audit log).
// scripts/usage-rollup.mjs rebuilds a day from its raw .jsonl (backfill + a check that both paths agree).

export const ROLLUP_VERSION = 1;
// Upper bounds (ms) of the duration buckets; the last bucket is "slower than every bound".
export const MS_BUCKETS = [100, 250, 500, 1000, 2500, 5000, 10000, 30000];
export const SLOWEST_MAX = 20;
const OK_DECISIONS = new Set(["allow", "approve", "note"]);

export function emptyRollup(day) {
  return { v: ROLLUP_VERSION, day, events: 0, hours: {}, repos: {}, sources: {}, slowest: [] };
}

// Which of the server's GitHub identities served the call: names from src ("app=1,primary=2" -> "app+primary"), the
// extra token's name for older lines that only have token, "none" for a call that made no GitHub request, "unknown"
// for lines written before #160 part 1 (no src, no gh).
export function sourceKey(e) {
  if (e.src) {
    const names = String(e.src).split(",").map((p) => p.split("=")[0].trim()).filter(Boolean).sort();
    if (names.length) return names.join("+");
  }
  if (e.token) return `extra:${String(e.token).split(",")[0].trim()}`;
  if (e.gh === undefined) return e.tool === "(internal)" ? "none" : "unknown";
  return "none";
}

function bucketOf(ms) {
  const i = MS_BUCKETS.findIndex((b) => ms <= b);
  return i < 0 ? MS_BUCKETS.length : i;
}

function newCell() {
  return { calls: 0, errors: 0, refused: 0, writes: 0, gh: 0, ms: 0, timed: 0, msb: new Array(MS_BUCKETS.length + 1).fill(0) };
}

// Adds one cleaned audit event (audit.mjs cleanEvent shape). Mutates and returns r.
export function addEvent(r, e) {
  if (!e || !e.at || !e.tool) return r;
  const hour = String(e.at).slice(11, 13);
  if (!/^\d\d$/.test(hour)) return r;
  r.events++;
  const tool = e.tool === "(internal)" ? `(internal:${e.area || "other"})` : e.tool;
  const key = `${tool}|${e.conn || "-"}|${sourceKey(e)}`;
  const h = (r.hours[hour] ||= {});
  const c = (h[key] ||= newCell());
  const refused = !OK_DECISIONS.has(e.decision);
  const isWrite = e.effect === "write" || e.effect === "destructive";
  c.calls++;
  if (refused) c.refused++;
  else if (e.outcome === "error") c.errors++;
  if (isWrite && !refused && e.outcome !== "error") c.writes++;
  if (Number.isFinite(e.gh)) c.gh += e.gh;
  if (Number.isFinite(e.ms)) { c.ms += e.ms; c.timed++; c.msb[bucketOf(e.ms)]++; }
  // GitHub requests per source: from src counts ("app=1,primary=2"), else the whole gh on the source key.
  if (e.src) {
    for (const p of String(e.src).split(",")) {
      const [name, n] = p.split("=");
      const v = Number(n);
      if (name && Number.isFinite(v)) r.sources[name.trim()] = (r.sources[name.trim()] || 0) + v;
    }
  } else if (Number.isFinite(e.gh)) r.sources[sourceKey(e)] = (r.sources[sourceKey(e)] || 0) + e.gh;
  if (e.repo) {
    const rp = (r.repos[e.repo] ||= { calls: 0, writes: 0 });
    rp.calls++;
    if (isWrite && !refused && e.outcome !== "error") rp.writes++;
  }
  if (Number.isFinite(e.ms) && e.tool !== "(internal)") {
    r.slowest.push({ tool: e.tool, repo: e.repo || null, ms: e.ms, at: e.at });
    r.slowest.sort((a, b) => b.ms - a.ms || (a.at < b.at ? -1 : 1));
    if (r.slowest.length > SLOWEST_MAX) r.slowest.length = SLOWEST_MAX;
  }
  return r;
}

// a + b (b's numbers added into a copy of a). Used when a flush adds its batch to the stored day file.
export function mergeRollups(a, b) {
  const r = JSON.parse(JSON.stringify(a));
  r.events += b.events;
  for (const [hour, cells] of Object.entries(b.hours)) {
    const h = (r.hours[hour] ||= {});
    for (const [k, c] of Object.entries(cells)) {
      const t = (h[k] ||= newCell());
      for (const f of ["calls", "errors", "refused", "writes", "gh", "ms", "timed"]) t[f] += c[f] || 0;
      c.msb.forEach((n, i) => { t.msb[i] = (t.msb[i] || 0) + n; });
    }
  }
  for (const [repo, v] of Object.entries(b.repos)) {
    const t = (r.repos[repo] ||= { calls: 0, writes: 0 });
    t.calls += v.calls;
    t.writes += v.writes;
  }
  for (const [s, n] of Object.entries(b.sources)) r.sources[s] = (r.sources[s] || 0) + n;
  r.slowest = [...r.slowest, ...b.slowest].sort((x, y) => y.ms - x.ms || (x.at < y.at ? -1 : 1)).slice(0, SLOWEST_MAX);
  return r;
}

export function rollupOf(day, events) {
  const r = emptyRollup(day);
  for (const e of events) if (String(e.at || "").startsWith(day)) addEvent(r, e);
  return r;
}

// Parses a stored day file; anything unreadable or of another version starts again from empty (the raw .jsonl stays
// the source of truth and scripts/usage-rollup.mjs can rebuild it).
export function parseRollup(text, day) {
  try {
    const r = JSON.parse(String(text || ""));
    if (r && r.v === ROLLUP_VERSION && r.day === day && r.hours && r.repos && r.sources && Array.isArray(r.slowest)) return r;
  } catch {}
  return emptyRollup(day);
}

// Stable text (keys sorted) so the same numbers always give the same file.
export function stringifyRollup(r) {
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify({ ...sort(r), slowest: r.slowest }) + "\n";
}

// The update the audit append applies to the day file: old text -> new text.
export function rollupUpdater(day, events) {
  const add = rollupOf(day, events);
  return (oldText) => stringifyRollup(mergeRollups(parseRollup(oldText, day), add));
}

// Settings: USAGE_ROLLUP = on (default) | off; USAGE_DIR = folder (default github-mcp-usage, same rules as AUDIT_LOG_DIR).
export const USAGE_DEFAULTS = { on: true, dir: "github-mcp-usage" };
export function usageSettings(env = process.env) {
  const on = String(env.USAGE_ROLLUP ?? "").trim().toLowerCase() !== "off";
  const d = String(env.USAGE_DIR ?? "").trim().replace(/^\/+|\/+$/g, "");
  const ok = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(d) && !d.split("/").some((x) => x === "." || x === "..");
  return { on, dir: ok ? d : USAGE_DEFAULTS.dir };
}
