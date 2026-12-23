// Weekly admin-event history: the PURE core (no fetch, no env, no clock - time is passed in).
// The Worker keeps events that are not yet in the config repo in an outbox, and appends them to
// one file per ISO week (events/<ISO week-year>/W<ww>.jsonl, UTC, one JSON object per line).
// Files are kept forever and are append-only. Every function here returns new values and never
// changes its arguments; none of them throws on bad input.
//
// Shapes
//   outbox : { seq: <last number given out>, items: [{ at, text, seq }, ...oldest first], dropped: <count> }
//   line   : {"at":"2026-12-16T02:14:37.899Z","text":"...","seq":1234}
//
// How the caller uses it (the wiring lives elsewhere):
//   outbox = outboxAdd(outbox, { at, text })                 // when an event is logged (the text is scrubbed, see scrubEvent)
//   plan   = planFlush(outbox, { [path]: <file text or null> })
//   for each p of plan: if (p.append.length) write mergeFile(old, p.append); then outbox = ack(outbox, p.ackSeqs)
// A step is acked only after its own file was written, so a flush that stops half way is simply
// run again: planFlush drops every line the file already holds (same seq AND same at).

export const OUTBOX_MAX = 500; // default cap of the outbox (it is stored in KV and parsed often, so it stays small)
export const TEXT_MAX = 2000; // an event text is cut at this many characters
export const PARSE_LIMIT = 100; // default page size of parseWeek
export const PARSE_LIMIT_MAX = 5000;
export const EVENTS_DIR = "events";

const DAY_MS = 86400000;
const MS_MAX = 8.64e15; // the largest time a Date can hold

// ---------------------------------------------------------------- small helpers

function toMs(v) {
  let ms = NaN;
  if (typeof v === "number") ms = v;
  else if (v instanceof Date) ms = v.getTime();
  else if (typeof v === "string" && v.trim() !== "") ms = Date.parse(v);
  return Number.isFinite(ms) && Math.abs(ms) <= MS_MAX ? ms : NaN;
}

function toIso(v) {
  const ms = toMs(v);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function isSeq(n) { return Number.isSafeInteger(n) && n >= 0; }

// Keep ordinary event limits. Only a bounded, typed rescue report may carry 240 IDs.
export function eventLimit(text) {
  return typeof text==='string' && text.length>TEXT_MAX && text.length<=15000 &&
    /^Log writes overflow: \d{1,16} oldest dropped; log_ids: \d{16}-[a-f0-9-]{36}(?::\d{1,6})?(?:, \d{16}-[a-f0-9-]{36}(?::\d{1,6})?){0,239}$/.test(text)
    ? text.length : TEXT_MAX;
}
// Cut at `max` characters without splitting a surrogate pair (an emoji is never cut in half).
function cutText(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function dedupeKey(seq, at) { return `${seq}|${at}`; }
// A line with an id is the same event as another one only when id AND time are the same: our own lines always
// are (both are given once, when the event is logged). A file from somewhere else that happens to repeat an "id"
// on lines with different times keeps all its lines.
function idKey(id, at) { return `id:${id}|${toIso(at) || at}`; }

function pad2(n) { return String(n).padStart(2, "0"); }

function weekPath(year, week) { return `${EVENTS_DIR}/${String(year).padStart(4, "0")}/W${pad2(week)}.jsonl`; }

// One stored line -> { at, text, seq } or null. `what` is the name the KV log uses for the text.
function readLine(line) {
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const text = typeof o.text === "string" ? o.text : typeof o.what === "string" ? o.what : null;
  if (text === null || !isSeq(o.seq) || typeof o.at !== "string" || Number.isNaN(toMs(o.at))) return null;
  return isId(o.id) ? { at: o.at, text, seq: o.seq, id: o.id } : { at: o.at, text, seq: o.seq };
}
// An event id: given once when the event is logged, never changed, never reused (see evApply).
export function isId(v) { return typeof v === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(v); }
// One leading byte-order mark is not part of the first line (the bytes of the file are never changed).
function noBom(line, i) { return i === 0 && line.charCodeAt(0) === 0xfeff ? line.slice(1) : line; }

function splitLines(text) { return typeof text === "string" && text !== "" ? text.split("\n") : []; }

function normOutbox(outbox) {
  const src = Array.isArray(outbox) ? { items: outbox } : outbox && typeof outbox === "object" ? outbox : {};
  const items = [];
  let top = isSeq(src.seq) ? src.seq : 0;
  for (const e of Array.isArray(src.items) ? src.items : []) {
    if (!e || typeof e !== "object" || !isSeq(e.seq)) continue;
    const text = typeof e.text === "string" ? e.text : typeof e.what === "string" ? e.what : "";
    items.push(isId(e.id) ? { at: e.at, text, seq: e.seq, id: e.id } : { at: e.at, text, seq: e.seq });
    if (e.seq > top) top = e.seq;
  }
  const out = { seq: top, items, dropped: isSeq(src.dropped) ? src.dropped : 0 };
  if (isSeq(src.rejected) && src.rejected) out.rejected = src.rejected;
  return out;
}

// ---------------------------------------------------------------- scrubEvent

export const REDACTED = "[redacted]";
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const GH_TOKEN_RE = /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+\/=-]+/gi;
const KEY_VALUE_RE = /\b([A-Za-z0-9_.-]*(?:password|passcode|secret|token|key))=(?:"[^"]*"|'[^']*'|\S+)/gi;
const MCP_TOKEN_RE = /\bgm[acrqk]\.[A-Za-z0-9._-]+/gi;
const MCP_HEADER_RE = /\b(x-(?:runner|mcp)-key)\s*:\s*(?:"[^"]*"|'[^']*'|\S+)/gi;
// a runner's quick-tunnel address (whoever knows it can reach the runner) - any path after it goes too
const TUNNEL_URL_RE = /(?:\bhttps?:\/\/)?\b(?:[a-z0-9-]{1,63}\.){1,8}(?:trycloudflare\.com|cfargotunnel\.com|ngrok\.(?:io|app|dev)|ngrok-free\.(?:app|dev)|loca\.lt|localtunnel\.me|devtunnels\.ms)\b[^\s"'<>),;]*/gi;
// session cookies: the admin cookie by name, and whatever follows "cookie:" / "set-cookie:" up to the end of the line
const COOKIE_PAIR_RE = /\b(gm_admin|__Host-[A-Za-z0-9_-]+|__Secure-[A-Za-z0-9_-]+|session(?:id|_id)?|sid)=[^;\s"',]+/gi;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie)[ \t]*:[ \t]*[^\r\n]+/gi;
// a credential in a JSON (or JS object) field: "token": "...", 'client_secret': '...', pass_hash: "..."
const CRED_NAMES = "(?:[A-Za-z0-9_.-]*(?:password|passcode|passwd|secret|token|credential|private_key|privatekey|api_?key|pass_hash|authorization|cookie|salt|pem)|key|auth|jwt)";
// the value: a string, a one-level object or list, or a bare value (number, true, null, a word) up to , } ] or space
const CRED_VALUE = "(?:\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|\\{[^{}]*\\}|\\[[^\\[\\]]*\\]|[^\\s,}\\]\"']+)";
// the field name is in quotes ("token": "..."), or stands right after { or , (an object written without quotes).
// Plain words such as: extra token: "reserve" prefers this   are left alone.
const JSON_CRED_RE = new RegExp("([\"'])(" + CRED_NAMES + ")\\1(\\s*:\\s*)" + CRED_VALUE, "gi");
// without quotes round the name (a JS-style object) a bare word is not taken for a value: "..., password : colon"
// is plain talk. Strings, objects, lists, numbers and true/false/null are.
const OBJ_VALUE = "(?:\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|\\{[^{}]*\\}|\\[[^\\[\\]]*\\]|-?\\d[\\w.+-]*|true\\b|false\\b|null\\b)";
const OBJ_CRED_RE = new RegExp("([{,]\\s*)(" + CRED_NAMES + ")(\\s*:\\s*)" + OBJ_VALUE, "gi");
// "Basic <base64>" in any case. After "authorization" every value goes; on its own the value must look like
// base64 (16+ characters with a digit or = in it), so plain words after "basic" stay.
const AUTH_BASIC_RE = /\b(authorization\s*[:=]\s*basic)\s+[A-Za-z0-9+\/=_-]+/gi;
const BASIC_RE = /\b(basic)\s+(?=[A-Za-z0-9+\/]*[0-9=])[A-Za-z0-9+\/]{14,}={0,2}/gi;
// user:password@ inside a URL
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/@:]+:[^\s\/@]+@/gi;

// The weekly files are kept forever, so an event text is scrubbed before it enters the outbox:
//   a private-key block (PEM)                         -> [redacted]
//   GitHub tokens ghp_ gho_ ghu_ ghs_ ghr_ github_pat_ -> [redacted]
//   "Bearer xxx"                                      -> "Bearer [redacted]"
//   password= passcode= secret= token= (also at the end of a longer name, such as client_secret=)
//                                                     -> "name=[redacted]" up to the next white space
//   a runner tunnel address (https://x-y-z.trycloudflare.com/...) -> [redacted]
//   a session cookie (gm_admin=..., "cookie: ...")     -> name=[redacted] / "cookie: [redacted]"
//   a credential in a JSON field ("token":"...", "client_secret":"...", "key":"...") -> "name":"[redacted]"
//   "Basic xxx", user:password@ in a URL               -> [redacted]
// A plain 40-hex commit id is NOT touched (event texts name commits). Scrubbing twice changes
// nothing more. Anything that is not text is turned into text first; never throws.
// A credential field whose value is an object or a list: the WHOLE value goes, however deep it is nested
// ({"secret":{"a":{"b":["x"]}}} -> {"secret":"[redacted]"}). Brackets are counted outside of strings; a value
// that never closes is cut to the end of the text.
const NEST_KEY_RE = new RegExp("(?:([\"'])" + CRED_NAMES + "\\1|[{,]\\s*" + CRED_NAMES + ")\\s*:\\s*(?=[\\[{])", "gi");
function scrubNested(s) {
  if (s.indexOf("{") === -1 && s.indexOf("[") === -1) return s;
  let out = "", i = 0, m;
  NEST_KEY_RE.lastIndex = 0;
  while ((m = NEST_KEY_RE.exec(s))) {
    const start = m.index + m[0].length;
    let depth = 0, j = start, q = null;
    for (; j < s.length; j += 1) {
      const c = s[j];
      if (q) { if (c === "\\") j += 1; else if (c === q) q = null; continue; }
      if (c === '"' || c === "'") q = c;
      else if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") { depth -= 1; if (depth === 0) { j += 1; break; } }
    }
    out += s.slice(i, start) + '"' + REDACTED + '"';
    i = Math.min(j, s.length);
    NEST_KEY_RE.lastIndex = i;
  }
  return out + s.slice(i);
}
export function scrubEvent(text) {
  let s = "";
  try { s = text === undefined || text === null ? "" : String(text); } catch { return ""; }
  return scrubNested(s)
    .replace(PEM_RE, REDACTED)
    .replace(GH_TOKEN_RE, REDACTED)
    .replace(BEARER_RE, `$1 ${REDACTED}`)
    .replace(AUTH_BASIC_RE, `$1 ${REDACTED}`)
    .replace(BASIC_RE, `$1 ${REDACTED}`)
    .replace(COOKIE_HEADER_RE, `$1: ${REDACTED}`)
    .replace(COOKIE_PAIR_RE, `$1=${REDACTED}`)
    .replace(JSON_CRED_RE, `$1$2$1$3"${REDACTED}"`)
    .replace(OBJ_CRED_RE, `$1$2$3"${REDACTED}"`)
    .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
    .replace(TUNNEL_URL_RE, REDACTED)
    .replace(MCP_HEADER_RE, `$1: ${REDACTED}`)
    .replace(MCP_TOKEN_RE, REDACTED)
    .replace(KEY_VALUE_RE, `$1=${REDACTED}`);
}

// ---------------------------------------------------------------- 1. isoWeek

// ISO-8601 week of a time (milliseconds, a Date or an ISO string), in UTC.
// -> { year, week, key: "2026-W51", path: "events/2026/W51.jsonl" }, or null for a time that is not valid.
// `year` is the ISO week-year: 2027-01-01 is in 2026-W53.
export function isoWeek(ms) {
  const t = toMs(ms);
  if (Number.isNaN(t)) return null;
  const day = Math.floor(t / DAY_MS); // whole days since 1970-01-01 (a Thursday)
  const dow = (((day + 3) % 7) + 7) % 7; // 0 = Monday ... 6 = Sunday
  const thursday = day - dow + 3; // the Thursday of this week decides the year
  const year = new Date(thursday * DAY_MS).getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) return null;
  const jan1 = Math.floor(new Date(0).setUTCFullYear(year, 0, 1) / DAY_MS);
  const week = Math.floor((thursday - jan1) / 7) + 1;
  return { year, week, key: `${String(year).padStart(4, "0")}-W${pad2(week)}`, path: weekPath(year, week) };
}

// ---------------------------------------------------------------- 2. outboxAdd

// Add one event to the outbox. event: { at, text } (`what` is accepted for text; `at` may be an ISO
// string, milliseconds or a Date; when it is missing or not valid, opts.now is used).
// The event gets seq = last seq + 1 (never reused, also after acks and drops).
// The text goes through scrubEvent here as well, so a caller cannot forget it.
// Over `max` (default 500) the OLDEST are removed and counted in `dropped`.
// An event with no usable time (no valid `at` and no opts.now) is not added; `rejected` counts those.
export function outboxAdd(outbox, event, opts = {}) {
  const out = normOutbox(outbox);
  const o = opts && typeof opts === "object" ? opts : {};
  const ev = event && typeof event === "object" ? event : {};
  const at = toIso(ev.at) || toIso(o.now);
  if (!at) { out.rejected = (out.rejected || 0) + 1; return out; }
  const raw = ev.text !== undefined && ev.text !== null ? ev.text : ev.what;
  let text = "";
  try { text = raw === undefined || raw === null ? "" : String(raw); } catch { text = ""; }
  const textMax = Number.isInteger(o.textMax) && o.textMax > 0 ? o.textMax : eventLimit(text);
  const max = Number.isInteger(o.max) && o.max > 0 ? o.max : OUTBOX_MAX;
  out.seq += 1;
  out.items.push({ at, text: cutText(scrubEvent(text), textMax), seq: out.seq });
  if (out.items.length > max) {
    out.dropped += out.items.length - max;
    out.items = out.items.slice(out.items.length - max);
  }
  return out;
}

// ---------------------------------------------------------------- 3. planFlush

// What has to be written. existingByPath: { [path]: file text } (or a Map); a missing, null or
// empty entry means "no such file yet".
// -> [{ path, append: [line, ...], ackSeqs: [seq, ...] }] - one entry per ISO week of the events'
//    own time (an event of Sunday 23:59 flushed on Monday still goes to Sunday's file), weeks oldest
//    first, lines in seq order. A line the file already holds (same seq and same at) is left out of
//    `append` but its seq is still in `ackSeqs`, so `append` can be empty: then nothing is written
//    and the step is only acked. Outbox items without a valid time are left alone (never acked).
export function planFlush(outbox, existingByPath) {
  const o = normOutbox(outbox);
  const fileOf = (path) => {
    if (!existingByPath || typeof existingByPath !== "object") return "";
    const v = existingByPath instanceof Map ? existingByPath.get(path) : Object.prototype.hasOwnProperty.call(existingByPath, path) ? existingByPath[path] : "";
    return typeof v === "string" ? v : "";
  };
  const groups = new Map();
  for (const e of o.items) {
    const at = toIso(e.at);
    const w = at ? isoWeek(at) : null;
    if (!w) continue;
    if (!groups.has(w.path)) groups.set(w.path, []);
    groups.get(w.path).push({ at, text: e.text, seq: e.seq, id: e.id });
  }
  const plan = [];
  for (const path of [...groups.keys()].sort()) {
    const have = new Set();
    splitLines(fileOf(path)).forEach((raw, i) => {
      const line = noBom(raw, i);
      if (line.length < 2) return;
      const got = readLine(line);
      if (got) { have.add(dedupeKey(got.seq, got.at)); have.add(dedupeKey(got.seq, toIso(got.at))); if (got.id) have.add(idKey(got.id, got.at)); }
    });
    const items = groups.get(path).sort((a, b) => a.seq - b.seq || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    const append = [];
    const acked = new Set();
    for (const e of items) {
      acked.add(e.seq);
      // an event with an id is the same event only by that id (a queue that started again may reuse a seq);
      // one without is known by seq + time, as before
      const key = e.id ? idKey(e.id, e.at) : dedupeKey(e.seq, e.at);
      if (have.has(key)) continue;
      have.add(key);
      // the text is scrubbed HERE, right before it becomes a line of the file: an event that was queued by an
      // older version (with fewer rules) is written with today's rules. Files already written are never rewritten.
      const text = cutText(scrubEvent(e.text), eventLimit(e.text));
      append.push(JSON.stringify(e.id ? { at: e.at, text, seq: e.seq, id: e.id } : { at: e.at, text, seq: e.seq }));
    }
    plan.push({ path, append, ackSeqs: [...acked] });
  }
  return plan;
}

// ---------------------------------------------------------------- 4. mergeFile

// New file text = the old text exactly as it is, a "\n" when it does not end with one, then the
// lines, each followed by "\n". With no lines the old text comes back unchanged (nothing to write).
export function mergeFile(oldText, lines) {
  const old = typeof oldText === "string" ? oldText : "";
  const add = (Array.isArray(lines) ? lines : []).filter((l) => typeof l === "string" && l !== "" && !/[\r\n]/.test(l));
  if (!add.length) return old;
  return old + (old === "" || old.endsWith("\n") ? "" : "\n") + add.join("\n") + "\n";
}

// ---------------------------------------------------------------- 5. ack

// The outbox without the items whose seq is in ackSeqs. The counter and `dropped` stay.
export function ack(outbox, ackSeqs) {
  const out = normOutbox(outbox);
  const gone = new Set((Array.isArray(ackSeqs) ? ackSeqs : ackSeqs instanceof Set ? [...ackSeqs] : []).filter(isSeq));
  out.items = out.items.filter((e) => !gone.has(e.seq));
  return out;
}

// ---------------------------------------------------------------- 6. parseWeek

// One week file -> events for display, newest first (by time, then by seq).
// opts.limit : page size (default 100, at most 5000).
// opts.before: only events older than this - the `next` value of the page before (a string
//              "<at>|<seq>"), a plain ISO time, or a number (seq below it).
// -> { events: [{ at, text, seq }], total, bad, more, next }
//    total = good events in the file (repeats of the same seq+at counted once), bad = lines that
//    are not a valid event (skipped), more = older events are left, next = the `before` for them.
export function parseWeek(text, opts = {}) {
  const o = opts && typeof opts === "object" ? opts : {};
  const all = [];
  const seen = new Set();
  let bad = 0;
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i += 1) {
    const line = noBom(lines[i], i);
    if (line.trim() === "") continue;
    const e = readLine(line);
    if (!e) { bad += 1; continue; }
    const key = e.id ? idKey(e.id, e.at) : dedupeKey(e.seq, e.at);
    if (seen.has(key)) continue;
    seen.add(key);
    // the time is given back in ONE form (what Date prints), never as the text the file holds: a date may carry
    // anything Date.parse puts up with. With opts.canonical the same goes for the page cursor.
    const ms = toMs(e.at);
    all.push({ at: o.canonical ? new Date(ms).toISOString() : e.at, text: e.text, seq: e.seq, ms, id: e.id || "" });
  }
  // newest first: time, then seq, then id - a full order, so two events with the same time and seq are both
  // reachable, each on exactly one page
  const byId = (a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  all.sort((a, b) => b.ms - a.ms || b.seq - a.seq || byId(a, b));
  let limit = Number.isFinite(o.limit) ? Math.floor(o.limit) : PARSE_LIMIT;
  limit = Math.min(Math.max(limit, 1), PARSE_LIMIT_MAX);
  const before = o.before;
  let rows = all;
  if (typeof before === "number" && Number.isFinite(before)) rows = all.filter((e) => e.seq < before);
  else if (typeof before === "string" && before !== "") {
    // "<at>", "<at>|<seq>" or "<at>|<seq>|<id>" (the id part only when the last event of the page before had one)
    const parts = before.split("|");
    const ms = toMs(parts[0]);
    const seq = parts.length > 1 ? Number(parts[1]) : NaN;
    const id = parts.length > 2 ? parts[2] : null;
    if (!Number.isNaN(ms)) rows = all.filter((e) => e.ms < ms || (e.ms === ms && Number.isFinite(seq) && (e.seq < seq || (e.seq === seq && id !== null && e.id < id))));
  }
  // opts.tail = N: only the N OLDEST events (a position counted from the old end stays right when new events are
  // appended to the file). Used by the page's cursor, which then holds nothing that came out of the file.
  if (Number.isInteger(o.tail) && o.tail >= 0) rows = all.slice(Math.max(0, all.length - o.tail));
  const page = rows.slice(0, limit);
  const more = rows.length > page.length;
  const last = page[page.length - 1];
  return {
    events: page.map((e) => ({ at: e.at, text: e.text, seq: e.seq })),
    total: all.length,
    bad,
    more,
    next: more && last ? `${last.at}|${last.seq}${last.id ? "|" + last.id : ""}` : null,
    ...(o.canonical ? { left: rows.length - page.length } : {}),
  };
}

// ---------------------------------------------------------------- 7. weekList

// A repo listing (paths, or objects with .path) -> [{ key, path }] newest week first.
// Only events/YYYY/Www.jsonl (week 01-53) counts; everything else is ignored; repeats are dropped.
export function weekList(paths) {
  const found = new Map();
  for (const p of Array.isArray(paths) ? paths : []) {
    const s = typeof p === "string" ? p : p && typeof p.path === "string" ? p.path : "";
    const m = /^\/?events\/(\d{4})\/W(\d{2})\.jsonl$/.exec(s);
    if (!m) continue;
    const week = Number(m[2]);
    if (week < 1 || week > 53) continue;
    const key = `${m[1]}-W${m[2]}`;
    if (!found.has(key)) found.set(key, { key, path: `${EVENTS_DIR}/${m[1]}/W${m[2]}.jsonl` });
  }
  return [...found.values()].sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
}

// ---------------------------------------------------------------- 8. validateEventsSettings

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._\/-]{1,200}$/;
const IDENTITY_RE = /^[A-Za-z0-9_.-]{1,40}$/;

// Admin-page settings: where the weekly files live and which identity writes them.
// -> { ok: true, value: { repo, branch, identity } } or { error: "..." }
// repo "owner/name" (required); branch a safe git branch name (default "main"); identity "main"
// (the main token, the default) or the name of an extra / App token.
export function validateEventsSettings(input) {
  const src = input && typeof input === "object" ? input : {};
  const str = (v) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : null);
  const repo = str(src.repo);
  let branch = str(src.branch);
  const identity = str(src.identity);
  if (repo === null || branch === null || identity === null) return { error: "repo, branch and identity must be text" };
  if (!repo) return { error: "repo is required (owner/name)" };
  const parts = repo.split("/");
  if (parts.length !== 2 || !OWNER_RE.test(parts[0]) || !REPO_NAME_RE.test(parts[1]) || parts[1] === "." || parts[1] === "..") return { error: "repo must look like owner/name" };
  if (branch.startsWith("refs/heads/")) branch = branch.slice("refs/heads/".length);
  if (!branch) branch = "main";
  const branchBad = !BRANCH_RE.test(branch) || branch.startsWith("/") || branch.endsWith("/") || branch.startsWith("-") || branch.endsWith(".") || branch.includes("..") || branch.includes("//")
    || branch.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"));
  if (branchBad) return { error: "branch is not a safe git branch name (letters, digits, . _ - /; no '..', no leading '-' or '.', no '.lock' ending)" };
  const who = identity || "main";
  if (!IDENTITY_RE.test(who)) return { error: "identity must be \"main\" or a token name (letters, digits, _ . -; at most 40)" };
  return { ok: true, value: { repo, branch, identity: who } };
}

// ---------------------------------------------------------------- 9. the queue (one authoritative place)

// The events that are not yet in the repository, with everything that decides who may write them. ONE place
// applies these steps one at a time (the AuthGuard Durable Object; see evCall in auth-guard.js), so two saves,
// a cron run and a "Write now" can never work from different copies.
//   state: { v, seq, dropped, items: [{ id, at, text, seq }], seen: [ids], claim, last, start: { cron }, cfg }
//   evApply(state, op) -> { state, out, changed }      pure: time and new ids come in with the op
// op.op:
//   "add"      { events: [{ id, at, text }] }  an event is taken once (by id; `seen` remembers the last 600 ids, so
//              sending the same events again - a retry, an older copy of the admin log - adds nothing). Text is
//              scrubbed and cut. Only id, at and text are kept (nothing else from the caller is stored).
//   "cfg_set"  { cfg, base }                   a save of the settings { on, repo, branch, identity }: the revision
//              goes up by one HERE (base = the revision the save started from; another one is refused). A job made
//              for an older revision is marked: it may not write any more and takes nothing out of the queue.
//   "cfg"      { cfg }                         settings read from KV, taken only when their rev is HIGHER than the
//              one here (first run). A lower or equal one changes nothing: old settings never come back.
//   "cfg_get"  {}                              the settings
//   "check"    { claim, ids? }                 before every write: same job, not superseded, same settings
//              revision, lease not run out, only events of its own batch. progress / done check the same.
//   "due"      { gap }                         for the cron: one call, no KV read
//   "claim"    { rev?, by, lease, gap?, max_weeks?, new_id }   hand the oldest events to ONE writer, for the
//              settings kept here (the answer carries them; rev, when given, must be their revision). While a claim is alive nobody else gets one ({ busy }).
//   "progress" { claim, ids, lease }           these events are in their file: take them out, keep the claim
//   "done"     { claim, ids, result }          the writer is finished (result: { ok, wrote, error })
//   "info"     { ids? }                        numbers for the page; `unknown` = how many of `ids` were never seen
export const EV_SEEN_MAX = 600;
export const EV_LOST_KEYS = 100; // keys of counted losses remembered
export const EV_ADD_MAX = 200; // events looked at in one "add"
export const EV_TEXT_BUDGET = 600000; // characters of event text kept in the queue (the queue is one stored value)
export const EV_LEASE_MS = 120000;
export const EV_LEASE_MAX_MS = 300000;

// B5: a permit = the queue's "yes" to ONE write. It is kept in a list of its own, not on the claim, so a claim
// that ran out or was replaced does not make it forgotten. It stays until its writer reports (progress / done), the
// same writer asks for the next one, or EV_PERMIT_MS passed. The writer only uses a "yes" that arrived within
// EV_PERMIT_USE_MS of asking (admin-events-routes.js), so after EV_PERMIT_MS that write can no longer start.
// While another writer's permit is open no new one is given.
export const EV_PERMIT_MS = 30000;
export const EV_PERMIT_USE_MS = 10000;
// S9: a week file that is full is set aside for a while, so the weeks that can be written always come first.
export const EV_FULL_RETRY_MS = 21600000; // the cron tries a full week again after 6 hours
// One marker per week that still has events queued. The queue holds at most OUTBOX_MAX events, so there can never
// be more such weeks than that: no full week is ever left without its marker. A marker belongs to the place
// (repo@branch) the file was full in; for another place it means nothing and is dropped.
export const EV_FULL_MAX = OUTBOX_MAX;
// S12: what became of one "Write now" click, by the id the page sent with it (the last EV_OPS_MAX are kept)
export const EV_OPS_MAX = 64;
const WEEK_PATH = /^events\/\d{4}\/W\d{2}\.jsonl$/;
function evFull(v) {
  const out = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const k of Object.keys(v).filter((p) => WEEK_PATH.test(p)).slice(0, EV_FULL_MAX)) {
    const x = v[k];
    if (x && typeof x === "object" && Number.isFinite(x.at) && typeof x.dest === "string" && x.dest.length <= 520) out[k] = { at: x.at, until: Number.isFinite(x.until) ? x.until : x.at, n: Number.isSafeInteger(x.n) && x.n > 0 ? x.n : 1, dest: x.dest };
  }
  return out;
}
export const EV_JOBS_MAX = 8; // results of the last jobs kept (for the page and for callers that joined one)
// The settings as the queue keeps them: all five fields, each of its own form, or null.
function evCfg(v) {
  if (!v || typeof v !== "object" || typeof v.repo !== "string" || typeof v.branch !== "string" || typeof v.identity !== "string") return null;
  if (!Number.isSafeInteger(v.rev) || v.rev < 0) return null;
  if (v.repo.length > 200 || v.branch.length > 300 || v.identity.length > 100) return null;
  return { on: v.on === true, repo: v.repo, branch: v.branch, identity: v.identity, rev: v.rev };
}
export function evInit(state) {
  const s = state && typeof state === "object" && !Array.isArray(state) ? state : {};
  const o = normOutbox({ seq: s.seq, items: Array.isArray(s.items) ? s.items.filter((e) => e && isId(e.id)) : [], dropped: s.dropped });
  const c = s.claim && typeof s.claim === "object" && isId(s.claim.id) ? s.claim : null;
  return {
    v: 1, seq: o.seq, dropped: o.dropped, items: o.items,
    seen: Array.isArray(s.seen) ? s.seen.filter(isId).slice(-EV_SEEN_MAX) : [],
    claim: c ? { id: c.id, job: Number(c.job) || 0, dest: String(c.dest || ""), rev: Number(c.rev) || 0, by: String(c.by || ""), at: Number(c.at) || 0, until: Number(c.until) || 0,
      ids: Array.isArray(c.ids) ? c.ids.filter(isId) : [], ...(c.revoked ? { revoked: true } : {}) } : null,
    permits: (Array.isArray(s.permits) ? s.permits : []).filter((p) => p && typeof p === "object" && isId(p.claim) && Number.isFinite(p.until)).slice(-4)
      .map((p) => ({ claim: p.claim, job: Number(p.job) || 0, at: Number(p.at) || 0, until: p.until })),
    full: evFull(s.full),
    jobseq: Number.isSafeInteger(s.jobseq) && s.jobseq > 0 ? s.jobseq : 0,
    jobs: Array.isArray(s.jobs) ? s.jobs.filter((x) => x && typeof x === "object" && Number.isFinite(x.job)).slice(-EV_JOBS_MAX) : [],
    last: s.last && typeof s.last === "object" ? s.last : null,
    start: { cron: Number(s.start && s.start.cron) || 0, replay: Number(s.start && s.start.replay) || 0 },
    lost: Array.isArray(s.lost) ? s.lost.filter(isId).slice(-EV_LOST_KEYS) : [],
    ops: (Array.isArray(s.ops) ? s.ops : []).filter((x) => x && typeof x === "object" && isId(x.op)).slice(-EV_OPS_MAX)
      .map((x) => ({ op: x.op, job: Number.isSafeInteger(x.job) && x.job > 0 ? x.job : null, kind: x.kind === "joined" ? "joined" : x.kind === "nothing" ? "nothing" : "job", at: Number(x.at) || 0 })),
    cfg: evCfg(s.cfg),
  };
}
const fullHere = (st) => (st.cfg ? Object.keys(st.full).filter((p) => st.full[p].dest === `${st.cfg.repo}@${st.cfg.branch}`).sort() : []);
const evNumbers = (st) => ({ ...(fullHere(st).length ? { full: fullHere(st) } : {}), count: st.items.length, dropped: st.dropped, oldest: st.items.length ? st.items[0].at : null, newest: st.items.length ? st.items[st.items.length - 1].at : null });
function evTrim(st) {
  let cut = Math.max(0, st.items.length - OUTBOX_MAX);
  let chars = 0;
  for (let i = cut; i < st.items.length; i += 1) chars += st.items[i].text.length;
  while (cut < st.items.length - 1 && chars > EV_TEXT_BUDGET) { chars -= st.items[cut].text.length; cut += 1; }
  if (cut) { st.dropped += cut; st.items = st.items.slice(cut); }
}

export function evApply(state, op) {
  const st = evInit(state);
  const o = op && typeof op === "object" ? op : {};
  const now = Number.isFinite(o.now) ? o.now : 0;
  const alive = st.claim && st.claim.until > now ? st.claim : null;
  const leaseOf = (v) => Math.min(Math.max(Number(v) || EV_LEASE_MS, 1000), EV_LEASE_MAX_MS);
  const idList = (v) => new Set((Array.isArray(v) ? v : []).filter(isId));
  const keep = (out, changed = true) => ({ state: st, out, changed });

  if (o.op === "add") {
    const known = new Set(st.seen);
    let added = 0;
    // The answer names every id: `known` = in the queue now or taken earlier (the caller may forget its copy of
    // exactly these), `rejected` = can never be taken (no valid id or time). An event beyond EV_ADD_MAX in one
    // call is in neither list: it was not looked at and must be offered again.
    const took = [], rejected = [];
    for (const ev of Array.isArray(o.events) ? o.events.slice(0, EV_ADD_MAX) : []) {
      if (!ev || typeof ev !== "object" || !isId(ev.id)) { if (ev && typeof ev === "object" && typeof ev.id === "string") rejected.push(ev.id.slice(0, 64)); continue; }
      if (known.has(ev.id)) { took.push(ev.id); continue; }
      const at = toIso(ev.at);
      if (!at) { rejected.push(ev.id); continue; }
      took.push(ev.id);
      const next = outboxAdd({ seq: st.seq, items: [], dropped: 0 }, { at, text: ev.text }, { max: 1 });
      st.seq = next.seq;
      st.items.push({ id: ev.id, at, text: next.items[0].text, seq: next.seq });
      st.seen.push(ev.id); known.add(ev.id);
      added += 1;
    }
    if (!added) return keep({ ok: true, added: 0, known: took, rejected, ...evNumbers(st) }, false);
    st.seen = st.seen.slice(-EV_SEEN_MAX);
    evTrim(st);
    return keep({ ok: true, added, known: took, rejected, ...evNumbers(st) });
  }
  // "lost" { n, key }: receipts that were lost before they could be offered (counted by the caller) join the
  // count here - ONCE per key (the name of the kept-aside set they belong to): asking again with the same key
  // changes nothing, so a retry after a failed clean-up cannot count them twice.
  if (o.op === "lost") {
    const n = Number.isSafeInteger(o.n) && o.n > 0 ? Math.min(o.n, 1000000) : 0;
    if (!isId(o.key)) return keep({ error: "bad key" }, false);
    if (!n || st.lost.includes(o.key)) return keep({ ok: true, dropped: st.dropped, again: st.lost.includes(o.key) }, false);
    st.dropped += n;
    st.lost = [...st.lost, o.key].slice(-EV_LOST_KEYS);
    return keep({ ok: true, dropped: st.dropped });
  }

  // The settings live HERE ({ on, repo, branch, identity, rev }); KV "events_cfg" is a copy for reading back when
  // this object has none. rev only ever goes up: a caller with an older copy cannot bring old settings back.
  const destOf = (c) => `${c.repo}@${c.branch}`;
  const openPermits = () => st.permits.filter((p) => p.until > now);
  const settle = (claim) => { const n = st.permits.length; st.permits = st.permits.filter((p) => p.claim !== claim && p.until > now); return st.permits.length !== n; };
  const supersede = () => { if (st.claim && st.cfg && st.claim.rev !== st.cfg.rev) st.claim.revoked = true; };
  // "cfg" { cfg }: take settings read from KV, only when they are NEWER than what is here (first run, lost storage)
  if (o.op === "cfg") {
    const c = evCfg(o.cfg);
    if (!c) return keep({ error: "bad cfg", cfg: st.cfg }, false);
    if (st.cfg && c.rev <= st.cfg.rev) return keep({ ok: false, stale: true, cfg: st.cfg }, false);
    if (!st.cfg || destOf(st.cfg) !== destOf(c)) st.full = {}; // another place: "full" was said about the files there
    st.cfg = c;
    supersede();
    return keep({ ok: true, cfg: st.cfg });
  }
  // "cfg_set" { cfg, base }: a save from the page. base = the revision the save started from; another one -> refused.
  if (o.op === "cfg_set") {
    const c = evCfg({ ...(o.cfg && typeof o.cfg === "object" ? o.cfg : {}), rev: 0 });
    if (!c) return keep({ error: "bad cfg", cfg: st.cfg }, false);
    const base = Number.isSafeInteger(o.base) && o.base >= 0 ? o.base : 0;
    if (st.cfg && st.cfg.rev !== base) return keep({ ok: false, conflict: true, cfg: st.cfg }, false);
    if (!st.cfg || destOf(st.cfg) !== destOf(c)) st.full = {}; // another place: "full" was said about the files there
    st.cfg = { ...c, rev: (st.cfg ? st.cfg.rev : base) + 1 };
    const running = !!alive && !alive.revoked;
    // B5: every permit that is still open is a write to the old place that may still start - whichever job it
    // was given to, also one whose time ran out or that was replaced since.
    const mayStart = openPermits().length;
    supersede();
    return keep({ ok: true, cfg: st.cfg, revoked: running, may_start: mayStart });
  }
  if (o.op === "cfg_get") return keep({ cfg: st.cfg }, false);

  if (o.op === "due") {
    const gap = Number(o.gap) || 0;
    // replay_gap: now and then the cron reads the receipts saved with the admin doc and offers them again (events
    // of saves whose offer never reached this queue). The time of the last such read is kept here.
    const rg = Number(o.replay_gap) || 0;
    const replay = rg > 0 && (now - st.start.replay >= rg || now < st.start.replay);
    if (replay) st.start.replay = now;
    return keep({ replay, known: !!st.cfg, on: !!(st.cfg && st.cfg.on && st.cfg.repo), rev: st.cfg ? st.cfg.rev : 0,
      count: st.items.length, due: now - st.start.cron >= gap || now < st.start.cron, busy: !!alive }, replay);
  }

  // One finished (or given up) job, kept for the page and for callers that joined it.
  const jobDone = (c, r) => {
    const rec = { job: c.job, at: new Date(now).toISOString(), ms: now, by: c.by, dest: c.dest, rev: c.rev, ok: r.ok === true,
      wrote: (Array.isArray(r.wrote) ? r.wrote : []).filter((x) => typeof x === "string").slice(0, 60), left: st.items.length,
      error: r.error ? cutText(scrubEvent(r.error), 300) : null, ...(r.superseded ? { superseded: true } : {}), ...(r.expired ? { expired: true } : {}) };
    st.jobs = [...st.jobs, rec].slice(-EV_JOBS_MAX);
    st.last = rec;
  };
  // Is this claim still the one that may write and take events out? -> null (yes) or the reason it may not.
  //   the same job id · not marked superseded · the settings revision it was made for · its lease not run out ·
  //   only events of its own batch
  const refuse = (c, ids) => {
    if (!c) return "gone";
    if (c.revoked || !st.cfg || st.cfg.rev !== c.rev) return "superseded";
    if (!(now < c.until)) return "expired";
    if (ids) { const mine = new Set(c.ids); for (const id of ids) if (!mine.has(id)) return "batch"; }
    return null;
  };

  if (o.op === "claim") {
    if (!st.cfg) return keep({ nocfg: true }, false);
    if (o.rev !== undefined && o.rev !== null && Number(o.rev) !== st.cfg.rev) return keep({ stale: true, rev: st.cfg.rev }, false);
    if (!st.cfg.repo) return keep({ norepo: true }, false);
    if (o.by === "cron" && !st.cfg.on) return keep({ off: true }, false);
    // S12: the page sends an id with every click (o.click); what the click led to is noted under it (see "info" { for })
    const noteOp = (kind, job) => { if (!isId(o.click)) return false; st.ops = [...st.ops, { op: o.click, job: job || null, kind, at: now }].slice(-EV_OPS_MAX); return true; };
    if (alive) return keep({ busy: true, by: alive.by, at: alive.at, job: alive.job }, noteOp("joined", alive.job));
    if (o.by === "cron" && Number(o.gap) > 0 && now - st.start.cron < Number(o.gap) && now >= st.start.cron) return keep({ wait: true }, false);
    let changed = false;
    if (st.claim) { // a job whose lease ran out without a word: it is over, and it is recorded as not finished
      jobDone(st.claim, { ok: false, expired: true, error: "the write did not finish in time; the events it had not confirmed are still waiting" });
      st.claim = null; changed = true;
    }
    if (!st.items.length) return keep({ empty: true }, noteOp("nothing") || changed);
    if (!isId(o.new_id)) return keep({ error: "bad claim id" }, changed);
    const max = Number.isInteger(o.max_weeks) && o.max_weeks > 0 ? o.max_weeks : 4;
    // S9: which weeks this job gets. First the weeks that are not set aside as full, oldest first; only then,
    // if there is room, full weeks whose waiting time is over (o.retry_full: all of them - the owner asked), the
    // one tried longest ago first. So a full week can never keep a writable one from being written.
    const order = [], seenW = new Set();
    for (const e of st.items) { const w = isoWeek(e.at); if (w && !seenW.has(w.path)) { seenW.add(w.path); order.push(w.path); } }
    const here = destOf(st.cfg);
    for (const p of Object.keys(st.full)) if (!seenW.has(p) || st.full[p].dest !== here) { delete st.full[p]; changed = true; } // nothing waits for that week any more, or it was full somewhere else
    const open = order.filter((p) => !st.full[p]);
    const again = order.filter((p) => st.full[p] && (o.retry_full === true || st.full[p].until <= now || now < st.full[p].at)).sort((a, b) => st.full[a].at - st.full[b].at);
    const picked = [...open, ...again].slice(0, max); // in THIS order the writer works: what can be written first
    const weeks = new Set(picked);
    if (!weeks.size) return keep({ full_only: true, full: Object.keys(st.full).length, total: st.items.length }, noteOp("nothing") || changed);
    const items = st.items.filter((e) => { const w = isoWeek(e.at); return !!w && weeks.has(w.path); });
    st.jobseq += 1;
    st.claim = { id: o.new_id, job: st.jobseq, dest: destOf(st.cfg), rev: st.cfg.rev, by: o.by === "cron" ? "cron" : "page", at: now, until: now + leaseOf(o.lease), ids: items.map((e) => e.id) };
    if (o.by === "cron") st.start.cron = now;
    noteOp("job", st.claim.job);
    return keep({ claim: st.claim.id, job: st.claim.job, items, order: picked, total: st.items.length, cfg: st.cfg });
  }

  // "check" { claim, ids? }: asked right before every write to GitHub
  if (o.op === "check") {
    const mine = st.claim && st.claim.id === o.claim ? st.claim : null;
    const why = refuse(mine, [...idList(o.ids)]);
    if (why) return keep({ stale: true, why }, false);
    // B5: "yes" is a PERMIT for one write, and it is written down here before the writer hears it. A change of the
    // settings that comes after this cannot take it back (the writer may already be sending); it is told that one
    // more write to the old place may still start. The permit is kept apart from the claim (see EV_PERMIT_MS).
    if (openPermits().some((p) => p.claim !== mine.id)) return keep({ stale: true, why: "permit" }, false); // an earlier writer's permit is still open: no second one
    st.permits = [{ claim: mine.id, job: mine.job, at: now, until: now + EV_PERMIT_MS }]; // (its own earlier one is over: a writer does one file at a time)
    return keep({ ok: true });
  }

  if (o.op === "progress" || o.op === "done") {
    const mine = st.claim && st.claim.id === o.claim ? st.claim : null;
    const settled = isId(o.claim) ? settle(o.claim) : false; // B5: this writer's write is over, whatever became of its claim
    if (!mine) return keep({ stale: true, why: "gone" }, settled);
    const gone = idList(o.ids);
    const why = refuse(mine, [...gone]);
    if (o.op === "progress") {
      if (why) return keep({ stale: true, why, ...(why === "superseded" ? { revoked: true } : {}) }, settled);
      if (gone.size) st.items = st.items.filter((e) => !gone.has(e.id));
      mine.until = now + leaseOf(o.lease);
      // S9: weeks the writer found full are set aside (their events stay)
      for (const p of (Array.isArray(o.full) ? o.full : []).filter((x) => typeof x === "string" && WEEK_PATH.test(x)).slice(0, 8)) {
        st.full[p] = { at: now, until: now + EV_FULL_RETRY_MS, n: (st.full[p] ? st.full[p].n : 0) + 1, dest: mine.dest };
      }
      return keep({ ok: true, left: st.items.length });
    }
    if (!why && gone.size) st.items = st.items.filter((e) => !gone.has(e.id));
    const r = o.result && typeof o.result === "object" ? o.result : {};
    const text = why === "superseded" ? "the settings were changed while this write ran; what it wrote stays where it was written, and the events are kept for the saved settings"
      : why === "expired" ? "the write took too long and was given up; the events it had not confirmed are still waiting" : why ? "the write was not confirmed; the events are still waiting" : null;
    jobDone(mine, { ok: r.ok === true && !why, wrote: r.wrote, error: r.error || text, superseded: why === "superseded", expired: why === "expired" });
    st.claim = null;
    return keep({ ok: true, left: st.items.length, ...(why ? { stale: true, why } : {}), ...(why === "superseded" ? { revoked: true } : {}) });
  }

  if (o.op === "info") {
    const known = new Set(st.seen);
    let unknown = 0;
    for (const id of idList(o.ids)) if (!known.has(id)) unknown += 1;
    const out = { ...evNumbers(st), unknown, last: st.last, busy: !!alive, cfg: st.cfg };
    if (o.job !== undefined) { // one job, for a caller that joined it
      const j = Number(o.job);
      const rec = st.jobs.find((x) => x.job === j) || null;
      out.job = rec ? { state: "done", result: rec } : st.claim && st.claim.job === j ? { state: alive ? "running" : "expired" } : { state: "unknown" };
    }
    if (o.for !== undefined) { // S12: what one click led to. "none" = this queue never saw that id: it started nothing.
      const e = isId(o.for) ? [...st.ops].reverse().find((x) => x.op === o.for) : null;
      const rec = e && e.job ? st.jobs.find((x) => x.job === e.job) || null : null;
      out.click = !e ? { state: "none" } : e.kind === "nothing" ? { state: "nothing" }
        : rec ? { state: "done", result: rec, ...(e.kind === "joined" ? { joined: true } : {}) }
          : st.claim && st.claim.job === e.job ? { state: alive ? "running" : "expired" } : { state: "unknown" };
    }
    return keep(out, false);
  }
  return keep({ error: "bad op" }, false);
}
