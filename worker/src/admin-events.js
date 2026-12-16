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

// Cut at `max` characters without splitting a surrogate pair (an emoji is never cut in half).
function cutText(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function dedupeKey(seq, at) { return `${seq}|${at}`; }

function pad2(n) { return String(n).padStart(2, "0"); }

function weekPath(year, week) { return `${EVENTS_DIR}/${String(year).padStart(4, "0")}/W${pad2(week)}.jsonl`; }

// One stored line -> { at, text, seq } or null. `what` is the name the KV log uses for the text.
function readLine(line) {
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const text = typeof o.text === "string" ? o.text : typeof o.what === "string" ? o.what : null;
  if (text === null || !isSeq(o.seq) || typeof o.at !== "string" || Number.isNaN(toMs(o.at))) return null;
  return { at: o.at, text, seq: o.seq };
}

function splitLines(text) { return typeof text === "string" && text !== "" ? text.split("\n") : []; }

function normOutbox(outbox) {
  const src = Array.isArray(outbox) ? { items: outbox } : outbox && typeof outbox === "object" ? outbox : {};
  const items = [];
  let top = isSeq(src.seq) ? src.seq : 0;
  for (const e of Array.isArray(src.items) ? src.items : []) {
    if (!e || typeof e !== "object" || !isSeq(e.seq)) continue;
    const text = typeof e.text === "string" ? e.text : typeof e.what === "string" ? e.what : "";
    items.push({ at: e.at, text, seq: e.seq });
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
const KEY_VALUE_RE = /([A-Za-z0-9_.-]*(?:password|passcode|secret|token))=(?:"[^"]*"|'[^']*'|\S+)/gi;

// The weekly files are kept forever, so an event text is scrubbed before it enters the outbox:
//   a private-key block (PEM)                         -> [redacted]
//   GitHub tokens ghp_ gho_ ghu_ ghs_ ghr_ github_pat_ -> [redacted]
//   "Bearer xxx"                                      -> "Bearer [redacted]"
//   password= passcode= secret= token= (also at the end of a longer name, such as client_secret=)
//                                                     -> "name=[redacted]" up to the next white space
// A plain 40-hex commit id is NOT touched (event texts name commits). Scrubbing twice changes
// nothing more. Anything that is not text is turned into text first; never throws.
export function scrubEvent(text) {
  let s = "";
  try { s = text === undefined || text === null ? "" : String(text); } catch { return ""; }
  return s
    .replace(PEM_RE, REDACTED)
    .replace(GH_TOKEN_RE, REDACTED)
    .replace(BEARER_RE, `$1 ${REDACTED}`)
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
  const textMax = Number.isInteger(o.textMax) && o.textMax > 0 ? o.textMax : TEXT_MAX;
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
    groups.get(w.path).push({ at, text: e.text, seq: e.seq });
  }
  const plan = [];
  for (const path of [...groups.keys()].sort()) {
    const have = new Set();
    for (const line of splitLines(fileOf(path))) {
      if (line.length < 2) continue;
      const got = readLine(line);
      if (got) { have.add(dedupeKey(got.seq, got.at)); have.add(dedupeKey(got.seq, toIso(got.at))); }
    }
    const items = groups.get(path).sort((a, b) => a.seq - b.seq || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    const append = [];
    const acked = new Set();
    for (const e of items) {
      acked.add(e.seq);
      const key = dedupeKey(e.seq, e.at);
      if (have.has(key)) continue;
      have.add(key);
      append.push(JSON.stringify({ at: e.at, text: e.text, seq: e.seq }));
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
  for (const line of splitLines(text)) {
    if (line.trim() === "") continue;
    const e = readLine(line);
    if (!e) { bad += 1; continue; }
    const key = dedupeKey(e.seq, e.at);
    if (seen.has(key)) continue;
    seen.add(key);
    all.push({ at: e.at, text: e.text, seq: e.seq, ms: toMs(e.at) });
  }
  all.sort((a, b) => b.ms - a.ms || b.seq - a.seq);
  let limit = Number.isFinite(o.limit) ? Math.floor(o.limit) : PARSE_LIMIT;
  limit = Math.min(Math.max(limit, 1), PARSE_LIMIT_MAX);
  const before = o.before;
  let rows = all;
  if (typeof before === "number" && Number.isFinite(before)) rows = all.filter((e) => e.seq < before);
  else if (typeof before === "string" && before !== "") {
    const cut = before.lastIndexOf("|");
    const ms = toMs(cut === -1 ? before : before.slice(0, cut));
    const seq = cut === -1 ? NaN : Number(before.slice(cut + 1));
    if (!Number.isNaN(ms)) rows = all.filter((e) => e.ms < ms || (e.ms === ms && Number.isFinite(seq) && e.seq < seq));
  }
  const page = rows.slice(0, limit);
  const more = rows.length > page.length;
  const last = page[page.length - 1];
  return {
    events: page.map((e) => ({ at: e.at, text: e.text, seq: e.seq })),
    total: all.length,
    bad,
    more,
    next: more && last ? `${last.at}|${last.seq}` : null,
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
