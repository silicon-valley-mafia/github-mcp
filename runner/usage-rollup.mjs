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
  // gaAA01 usage review B3: a refused call never reaches GitHub; since 2026-12-15 audit.mjs writes gh: 0 for allowed
  // calls without a request, so "unknown" is left for lines from before #160 part 1 only
  if (e.gh === undefined) return e.tool === "(internal)" || (e.decision && !OK_DECISIONS.has(e.decision)) ? "none" : "unknown";
  return "none";
}

function bucketOf(ms) {
  const i = MS_BUCKETS.findIndex((b) => ms <= b);
  return i < 0 ? MS_BUCKETS.length : i;
}

// #178: error kinds per cell (audit `err`: not_found, bad_args, refused, stale_head, rate_limited, ...). Optional map
// `ek`, only on cells that had errors, so older day files (no ek) stay valid and unchanged cells stay byte-identical.
const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/;
export function errKind(err) { const k = String(err || "").toLowerCase(); return KIND_RE.test(k) ? k : "other"; }
function addKind(c, kind, n) { if (!n) return; const m = (c.ek ||= {}); m[kind] = (m[kind] || 0) + n; }
function addKinds(t, c) { for (const [k, n] of Object.entries((c && c.ek) || {})) addKind(t, errKind(k), Number(n) || 0); }

// Usage batch 2 (owner OK 2026-12-15, "keeping a few example error messages ... ok if it mentions repo names"): per day
// and tool up to MSG_PER_TOOL distinct cleaned messages (audit msg = kinds other / refused / bad_args only, redacted by
// audit.mjs errMsgOf) with count, kind, last time and last repo. Optional map `msgs`, so older day files stay valid.
// e2e test calls and internal lines are left out.
export const MSG_PER_TOOL = 5;
const MSG_TOOLS_MAX = 200;
function addMsg(r, tool, m) {
  const msg = String(m.msg || "").slice(0, 200);
  if (!msg) return;
  const all = (r.msgs ||= {});
  if (!all[tool] && Object.keys(all).length >= MSG_TOOLS_MAX) return;
  const t = (all[tool] ||= {});
  const x = t[msg];
  if (!x) {
    if (Object.keys(t).length >= MSG_PER_TOOL) return;
    t[msg] = { k: errKind(m.k), n: m.n || 1, last: String(m.last || "").slice(0, 40), ...(m.repo ? { repo: String(m.repo).slice(0, 140) } : {}) };
    return;
  }
  x.n += m.n || 1;
  if (String(m.last || "") >= String(x.last || "")) { x.last = String(m.last || "").slice(0, 40); if (m.repo) x.repo = String(m.repo).slice(0, 140); else delete x.repo; }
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
  // #171: e2e calls (test:1) are kept apart as connection "test:<id>" so the page can leave them out.
  const isTest = e.test === "1" || e.test === 1 || e.test === true;
  const key = `${tool}|${isTest ? "test:" : ""}${e.conn || "-"}|${sourceKey(e)}`;
  const h = (r.hours[hour] ||= {});
  const c = (h[key] ||= newCell());
  const refused = !OK_DECISIONS.has(e.decision);
  const isWrite = e.effect === "write" || e.effect === "destructive";
  c.calls++;
  if (refused) c.refused++;
  else if (e.outcome === "error") {
    c.errors++; addKind(c, errKind(e.err), 1);
    if (e.msg && !isTest && e.tool !== "(internal)") addMsg(r, e.tool, { msg: e.msg, k: e.err, n: 1, last: e.at, repo: e.repo });
  }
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
  if (e.repo && !isTest) {
    const rp = (r.repos[e.repo] ||= { calls: 0, writes: 0 });
    rp.calls++;
    if (isWrite && !refused && e.outcome !== "error") rp.writes++;
  }
  // usage batch 2: full_app commands per connection and risk level (optional map fa {"conn|risk": n})
  if (e.tool === "full_app" && !isTest && /^[1-5]$/.test(String(e.risk || ""))) { const k = `${e.conn || "-"}|${e.risk}`; (r.fa ||= {})[k] = (r.fa[k] || 0) + 1; }
  if (Number.isFinite(e.ms) && e.tool !== "(internal)" && !isTest) {
    r.slowest.push({ tool: e.tool, repo: e.repo || null, ms: e.ms, at: e.at });
    r.slowest.sort((a, b) => b.ms - a.ms || (a.at < b.at ? -1 : 1));
    if (r.slowest.length > SLOWEST_MAX) r.slowest.length = SLOWEST_MAX;
  }
  return r;
}

// #160 part 2b: rate-limit samples. At every audit flush the token pool's last known remaining / limit per source (from
// GitHub's x-ratelimit headers - no extra request) is folded into an optional map
//   rate: { "HH": { "<source>": { min, limit, n } } }   = lowest calls left seen in that UTC hour, the limit, samples.
// Only present when samples were taken, so older day files and sample-less days stay byte-identical.
function rateCell(h, name, min, limit, n) {
  const t = h[name];
  if (!t) { h[name] = { min, limit: Number.isFinite(limit) ? limit : null, n }; return; }
  t.min = Math.min(t.min, min);
  if (Number.isFinite(limit)) t.limit = Math.max(t.limit ?? 0, limit);
  t.n += n;
}
export function addRateSamples(r, at, samples) {
  const hour = String(at || "").slice(11, 13);
  if (!/^\d\d$/.test(hour) || !Array.isArray(samples)) return r;
  for (const s of samples) {
    if (!s || !s.source || !Number.isFinite(s.remaining)) continue;
    rateCell(((r.rate ||= {})[hour] ||= {}), String(s.source).slice(0, 40), s.remaining, s.limit, 1);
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
      addKinds(t, c);
    }
  }
  for (const [repo, v] of Object.entries(b.repos)) {
    const t = (r.repos[repo] ||= { calls: 0, writes: 0 });
    t.calls += v.calls;
    t.writes += v.writes;
  }
  for (const [s, n] of Object.entries(b.sources)) r.sources[s] = (r.sources[s] || 0) + n;
  for (const [k, n] of Object.entries(b.fa || {})) (r.fa ||= {})[k] = (r.fa[k] || 0) + n;
  for (const [tool, ms] of Object.entries(b.msgs || {})) for (const [msg, m] of Object.entries(ms)) addMsg(r, tool, { msg, ...m });
  for (const [hour, srcs] of Object.entries(b.rate || {})) {
    for (const [name, c] of Object.entries(srcs)) rateCell(((r.rate ||= {})[hour] ||= {}), name, c.min, c.limit, c.n || 0);
  }
  r.slowest = [...r.slowest, ...b.slowest].sort((x, y) => y.ms - x.ms || (x.at < y.at ? -1 : 1)).slice(0, SLOWEST_MAX);
  return r;
}

export function rollupOf(day, events) {
  const r = emptyRollup(day);
  for (const e of events) if (String(e.at || "").startsWith(day)) addEvent(r, e);
  return r;
}

// Only a confirmed absence (null) permits initialization. A failed read is not an empty day.
export function inspectRollup(text, day) {
  if (text === null) return { status: "missing" };
  if (typeof text !== "string" && !(text instanceof Uint8Array)) return { status: "unavailable" };
  const invalid = { status: "invalid" };
  const map = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  const counts = (v) => map(v) && Object.values(v).every(count);
  const hour = (h) => /^(?:[01]\d|2[0-3])$/.test(h);
  try {
    const r = JSON.parse(typeof text === "string" ? text : new TextDecoder("utf-8", { fatal: true }).decode(text));
    if (!map(r) || r.v !== ROLLUP_VERSION || r.day !== day || !count(r.events) || !map(r.hours) ||
        !map(r.repos) || !counts(r.sources) || !Array.isArray(r.slowest)) return invalid;
    let total = 0;
    for (const [h, cells] of Object.entries(r.hours)) {
      if (!hour(h) || !map(cells)) return invalid;
      for (const [key, c] of Object.entries(cells)) {
        if (!/^[^|]+\|[^|]+\|[^|]+$/.test(key) || !map(c) ||
            ![c.calls, c.errors, c.refused, c.writes, c.gh, c.ms, c.timed].every(count) ||
            c.errors + c.refused + c.writes > c.calls || c.timed > c.calls ||
            !Array.isArray(c.msb) || c.msb.length !== MS_BUCKETS.length + 1 || !c.msb.every(count) ||
            c.msb.reduce((a, b) => a + b, 0) !== c.timed || (c.ek !== undefined && !counts(c.ek))) return invalid;
        total += c.calls;
      }
    }
    if (total !== r.events || !Object.values(r.repos).every(v => map(v) && count(v.calls) && count(v.writes) && v.writes <= v.calls) ||
        !r.slowest.every(s => map(s) && typeof s.tool === "string" && typeof s.at === "string" && count(s.ms)) ||
        (r.fa !== undefined && !counts(r.fa))) return invalid;
    if (r.rate !== undefined && (!map(r.rate) || !Object.entries(r.rate).every(([h, sources]) => hour(h) && map(sources) &&
        Object.values(sources).every(c => map(c) && count(c.min) && count(c.n) && (c.limit === null || count(c.limit)))))) return invalid;
    if (r.msgs !== undefined && (!map(r.msgs) || !Object.values(r.msgs).every(ms => map(ms) &&
        Object.values(ms).every(m => map(m) && count(m.n) && typeof m.k === "string" && typeof m.last === "string")))) return invalid;
    return { status: "valid", rollup: r };
  } catch { return invalid; }
}

export function parseRollup(text, day) {
  const result = inspectRollup(text, day);
  if (result.status === "valid") return result.rollup;
  if (result.status === "missing") return emptyRollup(day);
  throw Object.assign(new Error(`usage rollup ${result.status}; rebuild required`), { rollupStatus: result.status });
}

// Stable text (keys sorted) so the same numbers always give the same file.
export function stringifyRollup(r) {
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify({ ...sort(r), slowest: r.slowest }) + "\n";
}

// The update the audit append applies to the day file: old text -> new text.
// rate (#160 part 2b, optional): { at, samples: [{source, remaining, limit}] } - used only when at is on this day.
export function rollupUpdater(day, events, rate = null) {
  return (oldText) => {
    const current = parseRollup(oldText, day);
    const add = rollupOf(day, events);
    if (rate && String(rate.at || "").startsWith(day)) addRateSamples(add, rate.at, rate.samples);
    return stringifyRollup(mergeRollups(current, add));
  };
}

// ---- #160 part 3: reading the rollups for the admin usage page --------------------------------------------------------

// Duration percentile from the bucket counts, as the bucket's upper bound label ("<=500 ms", "> 30000 ms").
export function percentileLabel(msb, q) {
  const total = (msb || []).reduce((a, b) => a + b, 0);
  if (!total) return null;
  let acc = 0;
  for (let i = 0; i < msb.length; i++) {
    acc += msb[i];
    if (acc >= q * total) return i < MS_BUCKETS.length ? `<=${MS_BUCKETS[i]} ms` : `>${MS_BUCKETS[MS_BUCKETS.length - 1]} ms`;
  }
  return null;
}

function addCell(t, c) {
  for (const f of ["calls", "errors", "refused", "writes", "gh", "ms", "timed"]) t[f] += c[f] || 0;
  (c.msb || []).forEach((n, i) => { t.msb[i] = (t.msb[i] || 0) + n; });
  addKinds(t, c);
}
// Errors before #178 have no kind: whatever the kinds don't cover is reported as "unknown".
function kindsOf(c) {
  const m = { ...((c && c.ek) || {}) };
  const known = Object.values(m).reduce((a, b) => a + b, 0);
  if (c && c.errors > known) m.unknown = c.errors - known;
  return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
}
function rowsOf(map, keyName) {
  return Object.entries(map).map(([k, c]) => ({
    [keyName]: k, calls: c.calls, errors: c.errors, refused: c.refused, writes: c.writes, gh: c.gh,
    error_pct: c.calls ? Math.round((1000 * c.errors) / c.calls) / 10 : 0,
    avg_ms: c.timed ? Math.round(c.ms / c.timed) : null, p50: percentileLabel(c.msb, 0.5), p95: percentileLabel(c.msb, 0.95),
    gh_per_call: c.calls ? Math.round((10 * c.gh) / c.calls) / 10 : 0,
    ...(c.errors ? { error_kinds: kindsOf(c) } : {}),
  })).sort((a, b) => b.calls - a.calls || (a[keyName] < b[keyName] ? -1 : 1));
}

// rollups = [{day, rollup|null}] (newest first or any order). One view for the page: totals, per tool / connection /
// source (with p50 / p95 from the buckets), GitHub requests per source, top repos, a time series (hourly for one day,
// daily otherwise) and the slowest calls. Internal lines ("(internal:area)") count in by_source and series only.
// tests (#171): false (default) leaves out the e2e calls (connection "test:<id>"); their count is in test_calls.
// gh_by_source always includes them: their GitHub requests did use the quota.
// Owner request 2026-12-09: periods longer than this many days are charted per week (Monday, UTC) - a year of daily
// bars is unreadable.
export const WEEKLY_AFTER_DAYS = 92;
function byWeek(points) {
  const out = [];
  for (const p of points) {
    const d = new Date(p.t + "T00:00:00Z");
    const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
    let w = out[out.length - 1];
    if (!w || w.t !== monday) out.push((w = { t: monday, calls: 0, errors: 0, internal_gh: 0 }));
    w.calls += p.calls; w.errors += p.errors; w.internal_gh += p.internal_gh;
  }
  return out;
}
// Usage batch 2 (2026-12-15): only = one connection id (its test:<id> calls too); internal lines are left out then and
// gh_by_source comes from that connection's own calls. Repos, slowest calls, examples and token limits are kept for all
// agents (day files do not split them per connection) - filter says so. conn_ids = every connection seen (for the picker).
export function summarise(rollups, { tests = false, conn: only = null } = {}) {
  const connIds = new Set(), ghOnly = {};
  const tools = {}, conns = {}, srcs = {};
  const testCalls = { calls: 0, errors: 0, included: !!tests };
  const totals = { calls: 0, errors: 0, refused: 0, writes: 0, gh: 0, ms: 0, timed: 0, msb: new Array(MS_BUCKETS.length + 1).fill(0) };
  const ghBySource = {}, repos = {}, series = [], days = [], missing = [], rateLow = {}, examples = {}, fa = {}, faRisk = {}, rw = {};
  let slowest = [];
  const hourly = rollups.length === 1;
  for (const { day, rollup, issue } of [...rollups].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    if(issue&&!rollup)continue;
    if (!rollup) { missing.push(day); if (!hourly) series.push({ t: day, calls: 0, errors: 0, internal_gh: 0 }); continue; }
    days.push(day);
    const dayPoint = { t: day, calls: 0, errors: 0, internal_gh: 0 };
    for (const hour of Object.keys(rollup.hours).sort()) {
      const point = { t: `${day}T${hour}`, calls: 0, errors: 0, internal_gh: 0 };
      for (const [key, c] of Object.entries(rollup.hours[hour])) {
        const [tool, conn, src] = key.split("|");
        const internal = tool.startsWith("(internal");
        const blank = () => ({ calls: 0, errors: 0, refused: 0, writes: 0, gh: 0, ms: 0, timed: 0, msb: new Array(MS_BUCKETS.length + 1).fill(0) });
        if (internal) { if (only) continue; addCell((srcs[`${src} ${tool}`] ||= blank()), c); point.internal_gh += c.gh || 0; continue; }
        if (!conn.startsWith("test:")) connIds.add(conn);
        if (only && conn !== only && conn !== "test:" + only) continue;
        if (only && c.gh) ghOnly[src] = (ghOnly[src] || 0) + c.gh;
        if (conn.startsWith("test:")) { testCalls.calls += c.calls; testCalls.errors += c.errors; if (!tests) continue; }
        addCell((srcs[src] ||= blank()), c);
        addCell((tools[tool] ||= blank()), c);
        addCell((conns[conn] ||= blank()), c);
        addCell(totals, c);
        point.calls += c.calls; point.errors += c.errors;
      }
      if (hourly) series.push(point);
      dayPoint.calls += point.calls; dayPoint.errors += point.errors; dayPoint.internal_gh += point.internal_gh;
    }
    if (!hourly) series.push(dayPoint);
    for (const [s, n] of Object.entries(rollup.sources || {})) ghBySource[s] = (ghBySource[s] || 0) + n;
    // #160 part 2b: per source the lowest calls left in the window, its limit and the UTC hour it was seen
    for (const hour of Object.keys(rollup.rate || {}).sort()) {
      for (const [s, c] of Object.entries(rollup.rate[hour])) {
        if (!Number.isFinite(c.min)) continue;
        if (!rateLow[s] || c.min < rateLow[s].min) rateLow[s] = { min: c.min, limit: c.limit ?? null, at: `${day}T${hour}` };
      }
    }
    for (const [r, v] of Object.entries(rollup.repos || {})) { const t = (repos[r] ||= { calls: 0, writes: 0 }); t.calls += v.calls; t.writes += v.writes; }
    for (const [k, n] of Object.entries(rollup.fa || {})) {
      const [cn, rk] = k.split("|");
      if (only && cn !== only) continue;
      const x = (fa[cn] ||= { conn: cn, total: 0 });
      x[rk] = (x[rk] || 0) + n; x.total += n; faRisk[rk] = (faRisk[rk] || 0) + n;
    }
    // writes per repository per day: total, days with writes, busiest day
    for (const [rp, v] of Object.entries(rollup.repos || {})) if (v.writes) {
      const w = (rw[rp] ||= { repo: rp, writes: 0, days: 0, busiest_day: null, busiest: 0 });
      w.writes += v.writes; w.days++;
      if (v.writes > w.busiest) { w.busiest = v.writes; w.busiest_day = day; }
    }
    for (const [tool, ms] of Object.entries(rollup.msgs || {})) for (const [msg, m] of Object.entries(ms || {})) {
      const k = tool + "\u0000" + msg, x = examples[k];
      if (!x) examples[k] = { tool, msg, kind: errKind(m.k), n: Number(m.n) || 0, last: m.last || null, repo: m.repo || null };
      else { x.n += Number(m.n) || 0; if (String(m.last || "") >= String(x.last || "")) { x.last = m.last || x.last; x.repo = m.repo || null; } }
    }
    slowest = [...slowest, ...(rollup.slowest || [])].sort((a, b) => b.ms - a.ms).slice(0, SLOWEST_MAX);
  }
  return {
    days, missing, test_calls: testCalls,
    totals: { calls: totals.calls, errors: totals.errors, refused: totals.refused, writes: totals.writes, gh: totals.gh,
      avg_ms: totals.timed ? Math.round(totals.ms / totals.timed) : null, p50: percentileLabel(totals.msb, 0.5), p95: percentileLabel(totals.msb, 0.95) },
    by_tool: rowsOf(tools, "tool"), by_conn: rowsOf(conns, "conn"), by_source: rowsOf(srcs, "source"),
    gh_by_source: only ? ghOnly : ghBySource, conn_ids: [...connIds].sort(),
    ...(only ? { filter: { conn: only } } : {}),
    repos: Object.entries(repos).map(([repo, v]) => ({ repo, ...v })).sort((a, b) => b.calls - a.calls).slice(0, 50),
    series: hourly || series.length <= WEEKLY_AFTER_DAYS ? { unit: hourly ? "hour" : "day", points: series } : { unit: "week", points: byWeek(series) }, slowest,
    ...(Object.keys(rateLow).length ? { rate_low: rateLow } : {}),
    ...(Object.keys(faRisk).length ? { full_app: { by_risk: faRisk, by_conn: Object.values(fa).sort((a, b) => b.total - a.total || (a.conn < b.conn ? -1 : 1)) } } : {}),
    ...(Object.keys(rw).length ? { repo_writes: Object.values(rw).sort((a, b) => b.writes - a.writes || (a.repo < b.repo ? -1 : 1)).slice(0, 10) } : {}),
    ...(Object.keys(examples).length ? { error_examples: Object.values(examples).sort((a, b) => b.n - a.n || String(b.last || "").localeCompare(String(a.last || "")) || (a.tool + a.msg).localeCompare(b.tool + b.msg)).slice(0, 20) } : {}),
  };
}

// Owner request 2026-12-09: no 31-day cap. A period may be any range of days up to USAGE_RANGE_MAX (about 13
// months); "all" = from the first day that has a rollup file to today.
export const USAGE_RANGE_MAX = 400;
export const USAGE_DAYS_MAX = USAGE_RANGE_MAX; // kept for old callers
// gaAA01 usage review B6: was 120, so "last 365 days" / "everything" re-read most days on every load
const USAGE_CACHE_DAYS = USAGE_RANGE_MAX + 2; // parsed days kept in memory (counts only, a few KB each)
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v) => typeof v === "string" && DAY_RE.test(v) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);

// q = { days: N | "all" } or { from, to } (YYYY-MM-DD, UTC). -> { from, to, clamped } or throws a plain-words error.
export function usagePeriod(q, today, firstRecorded = null, max = USAGE_RANGE_MAX) {
  let from, to = today, clamped = false;
  if (q && (q.from !== undefined || q.to !== undefined)) {
    if (q.from !== undefined && !isDay(q.from)) throw new Error("from must be a date like 2026-12-01");
    if (q.to !== undefined && q.to !== "" && !isDay(q.to)) throw new Error("to must be a date like 2026-12-09");
    to = q.to ? (q.to > today ? today : q.to) : today;
    from = q.from || to;
    if (from > to) throw new Error("from is after to");
  } else if (q && String(q.days).toLowerCase() === "all") {
    from = firstRecorded && firstRecorded <= today ? firstRecorded : today;
  } else {
    const n = Math.max(1, Math.round(Number(q && q.days)) || 1);
    if (n > max) clamped = true;
    from = addDays(today, -(Math.min(n, max) - 1));
  }
  const span = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (span > max) { from = addDays(to, -(max - 1)); clamped = true; }
  return { from, to, clamped };
}

// readDay(day) -> text | null (missing). listDays() (optional) -> every day that has a rollup file, so "all" knows
// where the data starts and days without a file cost no GitHub request. Past days are cached 10 min, today 60 s.
export function makeUsageReader({ readDay, snapshot = null, listDays = null, now = () => Date.now(), maxDays = USAGE_RANGE_MAX }) {
  const cache = new Map(); // day -> { at, rollup }
  let reads = 0, listed = null;
  async function recorded() {
    if (!listDays) return null;
    if (listed && now() - listed.at < 600000) return listed.days;
    const days=await listDays();
    if(!Array.isArray(days))throw Error('Usage listing unavailable');
    listed={at:now(),days:[...new Set(days)].filter(isDay).sort()};
    return listed.days;
  }
  async function one(day, today, known) {
    const {index,reader,failed,key}=known;
    const cacheKey=key?key(day)+day:day;
    const c=cache.get(cacheKey);
    if(!failed && c && now()-c.at<(day===today?60000:600000))return {day,rollup:c.rollup};
    if(!failed && index && day!==today && !index.has(day))return {day,rollup:null};
    reads++;
    let r=null,issue;
    try {
      const value=await reader(day,today);
      if(value && Object.hasOwn(value,'rollup')){r=value.rollup;issue=value.issue;}
      else {
        const parsed=inspectRollup(value,day);
        if(parsed.status==='valid')r=parsed.rollup;
        else if(parsed.status!=='missing')issue=parsed.status;
        else if(index?.has(day))issue='unavailable';
      }
    } catch {issue='unavailable';}
    if(issue||failed){listed=null;cache.delete(cacheKey);return {day,rollup:r,issue:issue||'unavailable'};}
    cache.set(cacheKey,{at:now(),rollup:r});
    if (cache.size > USAGE_CACHE_DAYS) cache.delete(cache.keys().next().value);
    return { day, rollup: r };
  }
  async function period(q) {
    const today = new Date(now()).toISOString().slice(0, 10);
    let rec=null,source,failed=false;
    try {
      if(snapshot){source=await snapshot();rec=[...new Set(source.days)].filter(isDay).sort();failed=!!source.incomplete;}
      else rec=await recorded();
    } catch {failed=true;listed=null;}
    const per = usagePeriod(q, today, rec && rec.length ? rec[0] : null, maxDays);
    const list = [];
    for (let d = per.to; d >= per.from; d = addDays(d, -1)) list.push(d);
    // an empty list (folder not found, wrong branch) is "unknown", not "no data": every day is then read
    const known={index:rec?.length?new Set(rec):null,reader:source?.readDay||readDay,failed,key:source?.cacheKey};
    // 8 reads at a time: a long period must not fire hundreds of GitHub requests at once.
    const out = [];
    for (let i = 0; i < list.length; i += 8) out.push(...(await Promise.all(list.slice(i, i + 8).map((d) => one(d, today, known)))));
    const issues=out.filter(x=>x.issue).map(({day,issue})=>({day,reason:issue}));
    return { rollups: out, range: { ...(failed||issues.length?{incomplete:true,issues,...(failed?{listing_failed:true}:{})}:{}),from: per.from, to: per.to, days: list.length, ...(!failed && rec && rec.length ? { first_recorded: rec[0] } : {}), ...(per.clamped ? { clamped: true, max_days: maxDays } : {}) } };
  }
  return {
    stats: () => ({ reads, cached: cache.size }),
    period,
    async days(n) { return (await period({ days: n })).rollups; },
  };
}

export const COMPARE_MAX_DAYS = 92;
const CONN_RE = /^[A-Za-z0-9:_.@-]{1,60}$/;
// GET /usage?days=N|all ... &tests=1 &conn=<id> &compare=1 or ?from=YYYY-MM-DD&to=YYYY-MM-DD (X-Runner-Key) -> {range, ...summarise(...)}. Read-only; the Worker's admin page is the only caller.
export function withUsage(httpHandler, reader, keyOk) {
  return async (req, res) => {
    const [p, q = ""] = (req.url || "/").split("?");
    if ((p.replace(/\/+$/, "") || "/") !== "/usage" || req.method !== "GET") return httpHandler(req, res);
    if (!keyOk(req)) { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"unauthorized"}'); return; }
    if (!reader) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ enabled: false, reason: "audit log or USAGE_ROLLUP is off" })); return; }
    const sp = new URLSearchParams(q);
    const query = sp.has("from") || sp.has("to") ? { from: sp.get("from") || undefined, to: sp.get("to") || undefined } : { days: sp.get("days") || "1" };
    let got;
    try { got = reader.period ? await reader.period(query) : { rollups: await reader.days(query.days || 1) }; } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String((e && e.message) || e).slice(0, 200) }));
      return;
    }
    try {
      const c = sp.get("conn");
      const opts = { tests: sp.get("tests") === "1", conn: c && CONN_RE.test(c) ? c : null };
      const view = summarise(got.rollups, opts);
      // usage batch 2: the same number of days just before (periods up to COMPARE_MAX_DAYS; days with no file cost nothing)
      let previous;
      const rg = got.range;
      if(rg?.incomplete){
        if(view.days.length)view.partial_totals=view.totals;
        view.totals=null;
      }
      if (sp.get("compare") === "1" && rg && !rg.incomplete && reader.period && rg.days <= COMPARE_MAX_DAYS) {
        const to = addDays(rg.from, -1), from = addDays(rg.from, -rg.days);
        if (!rg.first_recorded || to >= rg.first_recorded) {
          try {
            const p = await reader.period({ from, to });
            const pv = summarise(p.rollups, opts);
            if(p.range?.incomplete)rg.comparison_incomplete=true;
            else previous = { range: { from, to, days: rg.days }, totals: pv.totals, days_with_data: pv.days.length };
          } catch { rg.comparison_incomplete=true;previous = undefined; }
        } else previous = { range: { from, to, days: rg.days }, totals: { calls: 0, errors: 0, refused: 0, writes: 0, gh: 0 }, days_with_data: 0 }; // before the first record
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ enabled: true, ...(got.range ? { range: got.range } : {}), ...view, ...(previous ? { previous } : {}) }));
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String((e && e.message) || e).slice(0, 200) }));
    }
  };
}

// Settings: USAGE_ROLLUP = on (default) | off; USAGE_DIR = folder (default github-mcp-usage, same rules as AUDIT_LOG_DIR).
export const USAGE_DEFAULTS = { on: true, dir: "github-mcp-usage" };
export function usageSettings(env = process.env) {
  const on = String(env.USAGE_ROLLUP ?? "").trim().toLowerCase() !== "off";
  const d = String(env.USAGE_DIR ?? "").trim().replace(/^\/+|\/+$/g, "");
  const ok = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(d) && !d.split("/").some((x) => x === "." || x === "..");
  return { on, dir: ok ? d : USAGE_DEFAULTS.dir };
}
