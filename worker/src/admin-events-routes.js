// Weekly admin-event history: the WIRING (the queue, the admin routes, the cron flush). The rules are in
// admin-events.js (pure) and the GitHub calls in admin-events-io.js; admin.js and index.js only call in here.
//
// Where things live
//   the queue      events not yet in the repository, the claim of the job that is writing and the last result:
//                  ONE stored value inside the AuthGuard Durable Object (auth-guard.js evCall -> evApply). No KV key.
//   the receipt    every event is a line of the admin doc's own log ({ at, what, id }), saved WITH the change it
//                  describes. The queue takes events by id, so the same lines can be sent again and again: after
//                  every save the whole log (at most 50 lines) is offered, in the background, with retries. An event
//                  the queue missed once is picked up by the next save, page load or "Write now".
//   events_cfg     KV: { on, repo, branch, identity, rev }; default off. Written only when the owner saves settings.
//
// KV cost: an admin save adds 0 KV reads and 0 KV writes. A cron run that is off / waiting / empty: 0 reads, 0
// writes (one call to the object). A flush: 1 KV read (the settings), 0 writes. A settings save: 1 write.
// Nothing here may break an admin save: noteEvent / queueEvents never throw and are never awaited by the save.
import { parseWeek, weekList, validateEventsSettings, scrubEvent, isId, isoWeek, PARSE_LIMIT } from "./admin-events.js";
import { resolveIdentity, listWeeks, readWeek, flushOutbox } from "./admin-events-io.js";
import { evCall, _resetEvMemory } from "./auth-guard.js";

export const EVENTS_CFG_KEY = "events_cfg";
// S8: one budget of calls to other servers for a whole cron run. Cloudflare's Free plan allows 50 per run, and
// the other scheduled jobs (schedule watch, re-runs ...) were there first: they run, their calls are counted, and
// the event files get what is left (minus CRON_KEEP_FREE), never more than DRAIN_MAX_CALLS. Fewer than
// CRON_MIN_CALLS left -> nothing is started in this run (and the 10 minutes are not used up).
export const CRON_EXTERNAL_MAX = 50;
export const CRON_KEEP_FREE = 4;
export const CRON_MIN_CALLS = 4;
// Counting: while a cron run is on, the global fetch is a pass-through that counts (KV and the lock object are
// not fetch calls and are not counted). Calls of requests served by the same isolate at that moment are counted
// too - that only makes the event files more careful. Put back when the last run ends.
const cronRuns = new Set();
let cronReal = null, cronWrapped = null;
export function cronBudget() {
  const c = { used: 0 };
  try {
    if (!cronRuns.size) {
      cronReal = globalThis.fetch;
      const real = cronReal;
      cronWrapped = function countedFetch(...a) { for (const x of cronRuns) x.used += 1; return real(...a); };
      globalThis.fetch = cronWrapped;
    }
    cronRuns.add(c);
  } catch (e) { warn("the cron's call counter could not be set up", e); }
  return {
    used: () => c.used,
    left: () => Math.max(0, CRON_EXTERNAL_MAX - CRON_KEEP_FREE - c.used),
    end: () => { cronRuns.delete(c); if (!cronRuns.size && cronWrapped && globalThis.fetch === cronWrapped) globalThis.fetch = cronReal; },
  };
}
export const REPLAY_GAP_MS = 900000; // the cron offers the saved receipts again at most this often
export const FLUSH_GAP_MS = 10 * 60 * 1000; // the cron flushes at most once per 10 minutes
export const DRAIN_MAX_CALLS = 20; // GitHub calls one flush may make at most (a cron run has 50 for ALL its jobs)
export const DRAIN_SOFT_CALLS = 12; // no new week file is started after this many
export const DRAIN_MAX_WEEKS = 4; // week files one flush handles; the rest waits for the next one
export const DRAIN_MAX_MS = 20000;
export const WEEK_FILE_MAX = 2000000; // bytes of one week file this server reads / rewrites in one go
export const LIST_MAX_YEARS = 5; // year folders one listing reads
export const JOIN_WAIT_MS = 20000; // how long "Write now" waits for a write that is already running
const ADD_TRIES_MS = [0, 300, 1500, 4000]; // offering events to the queue: first try, then three more
const ADD_TIMEOUT_MS = 5000;
const EMPTY_CFG = { on: false, repo: "", branch: "main", identity: "main", rev: 0 };

let queued = new Set();
let refused = new Set(); // ids the queue will never take // ids the queue has confirmed (this isolate): a save with nothing new makes no call
let running = new Set(); // background offers that are not finished
// tests: shorter waits between tries (back to the real ones with _resetEventsMemory)
let addTries = ADD_TRIES_MS, parkTries = [0, 500, 2000];
export function _setEventsTimings({ add, park } = {}) { if (Array.isArray(add)) addTries = add; if (Array.isArray(park)) parkTries = park; }
export function _resetEventsMemory() { addTries = ADD_TRIES_MS; parkTries = [0, 500, 2000]; queued = new Set(); refused = new Set(); running = new Set(); _resetEvMemory(); }

const warn = (what, e) => { try { console.error("admin events:", what, scrubEvent(String((e && e.message) || e || "")).slice(0, 160)); } catch {} };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// what leaves this module towards the page is scrubbed once more (a week file can hold anything; so can an error)
const clean = (v, max = 300) => scrubEvent(v).slice(0, max);

// ---------------------------------------------------------------- receipts -> queue

// A new id for an event line (admin.js logEvent). Random; never reused.
export function newEventId() {
  const a = new Uint8Array(9);
  crypto.getRandomValues(a);
  return Date.now().toString(36) + "-" + [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Receipts: every logged event is ALSO kept in the admin doc's own list `pending` ({ id, at, what }), saved with
// the change it describes (the same KV write). That list has nothing to do with the 50 lines shown on the page: an
// entry stays until the queue has said it took it (then the next save leaves it out). The cron offers the list
// again now and then, so nobody has to open the page. Bounded so the admin doc stays small: over the limit the
// OLDEST receipt goes and is counted in `pending_dropped` (a save is never refused for it).
export const PENDING_MAX = 300;
export const PENDING_CHARS = 150000;
export function notePending(s, entry) {
  try {
    if (!s || !entry || !isId(entry.id)) return;
    prunePending(s); // confirmed receipts go first, so the limit below only ever cuts receipts that are really still waiting
    // a doc from before this list existed: start it from the log lines that carry an id (the new line is among them)
    const list = Array.isArray(s.pending) ? s.pending.concat([{ id: entry.id, at: entry.at, what: String(entry.what || "").slice(0, 2000), ...(typeof entry.arch === "string" ? { arch: entry.arch.slice(0, 2000) } : {}) }])
      : (Array.isArray(s.log) ? s.log : []).filter((e) => e && isId(e.id) && typeof e.at === "string").map((e) => ({ id: e.id, at: e.at, what: String(e.what || "").slice(0, 2000) })).reverse();
    let chars = 0;
    for (const e of list) chars += e.what.length;
    let cut = 0;
    while (list.length - cut > PENDING_MAX || (chars > PENDING_CHARS && list.length - cut > 1)) { chars -= list[cut].what.length; cut += 1; }
    if (cut) s.pending_dropped = (Number(s.pending_dropped) || 0) + cut;
    s.pending = cut ? list.slice(cut) : list;
  } catch (e) { warn("a receipt could not be noted", e); }
}
// Before the admin doc is saved: leave out the receipts the queue has confirmed (known in this isolate).
// A receipt the queue REFUSED for good (no valid id or time) also leaves the list, and is counted as lost.
export function prunePending(s) {
  try {
    if (!s || !Array.isArray(s.pending) || !s.pending.length) return;
    let lost = 0;
    s.pending = s.pending.filter((e) => { if (!e) return false; if (refused.has(e.id)) { lost += 1; return false; } return !queued.has(e.id); });
    if (lost) s.pending_dropped = (Number(s.pending_dropped) || 0) + lost;
  } catch {}
}
// The admin doc is deleted (page switched off, timer ran out): its receipts that the queue has not confirmed
// must not go with it. handOver() is called with the doc as it was; it returns AT ONCE and does its work in the
// background (index.js waits for it with ctx.waitUntil), so the caller - which may hold the sign-in lock - never
// waits for it and does no KV work for it:
//   1. offer them to the queue (the usual tries). All taken -> done, no KV at all.
//   2. what is left is kept aside in a KV key of ITS OWN, "admin_events_pending:<new id>" - ids, times and texts
//      only (no session, no passcode). A key is written once and never read-and-rewritten, so nothing that is
//      already kept aside can be overwritten, and a failed read can never be taken for "empty".
//   3. the cron lists those keys and offers each one; a key is deleted only after the queue named all its ids, and
//      because every set has its own key that delete can never remove a newer set.
// Losses (receipts cut by the limit, or refused for good) are told to the queue once per key ("lost").
export const PARKED_PREFIX = "admin_events_pending:";
const unsettledOf = (s) => (s && Array.isArray(s.pending) ? s.pending : []).filter((e) => e && typeof e.id === "string" && typeof e.at === "string" && !settled(e.id))
  .map((e) => ({ id: e.id, at: e.at, what: String(e.what || "").slice(0, 2000), ...(typeof e.arch === "string" ? { arch: e.arch.slice(0, 2000) } : {}) }));
export function handOver(env, s) {
  try {
    if (!env || !env.STATE || !s) return;
    const all = Array.isArray(s.pending) ? { pending: s.pending.slice() } : { log: (s.log || []).slice() };
    const lost0 = Number(s.pending_dropped) || 0;
    if (!receiptsOf(all).length && !lost0) return;
    const raw = env.__rawState || env.STATE;
    const e2 = { STATE: raw, AUTH_GUARD: env.AUTH_GUARD };
    const gen = newEventId();
    const p = (async () => {
      await offer(e2, all).catch(() => null);
      const src = Array.isArray(all.pending) ? all : { pending: receiptsOf(all).map((e) => ({ id: e.id, at: e.at, what: e.text })) };
      const left = unsettledOf(src);
      const lost = lost0 + src.pending.filter((e) => e && refused.has(e.id)).length;
      if (!left.length) {
        if (!lost) return;
        const told = await evCall(e2, { op: "lost", n: lost, key: gen }).catch(() => null);
        if (told && told.ok) return;
      }
      for (const wait of parkTries) {
        if (wait) await sleep(wait);
        try { await raw.put(PARKED_PREFIX + gen, JSON.stringify({ pending: left, dropped: lost })); return; } catch (e) { warn("receipts could not be kept aside (trying again)", e); }
      }
      // KV did not take them and the queue did not either: they are gone, and that is counted when the queue answers
      const told = await evCall(e2, { op: "lost", n: left.length + lost, key: gen }).catch(() => null);
      warn(`receipts lost: ${left.length} (KV and the queue could not be reached)${told && told.ok ? "; counted" : "; NOT counted"}`);
    })().catch((e) => warn("receipts could not be handed over", e)).finally(() => running.delete(p));
    running.add(p);
  } catch (e) { warn("receipts could not be handed over", e); }
}
// The page is switched on again while an admin doc is still there: the new doc `s` keeps that doc's unconfirmed
// receipts and its loss count. No KV work, nothing awaited (the caller read `old` anyway, as it always did).
export function carryReceipts(s, old) {
  try {
    const list = unsettledOf(old);
    if (list.length) s.pending = list;
    const lost = Number(old && old.pending_dropped) || 0;
    if (lost) s.pending_dropped = lost;
  } catch (e) { warn("receipts could not be carried over", e); }
}
// The cron: offer the kept-aside sets (at most PARKED_PER_TICK a run). -> the queue's count after it, or null.
export const PARKED_PER_TICK = 3;
async function replayParked(env, e2, raw, t) {
  if (typeof raw.list !== "function") return null;
  let count = null;
  const l = await raw.list({ prefix: PARKED_PREFIX, limit: 20 });
  for (const k of (l && Array.isArray(l.keys) ? l.keys : []).slice(0, PARKED_PER_TICK)) {
    const name = k && k.name;
    if (typeof name !== "string" || !name.startsWith(PARKED_PREFIX)) continue;
    const key = name.slice(PARKED_PREFIX.length);
    let set;
    try { set = await raw.get(name, "json"); } catch { continue; } // not readable now: it stays, the next run tries again
    if (!set || typeof set !== "object") continue; // not there (any more), or not ours: never deleted on a guess
    const r = await offer(e2, set, { tries: [0] });
    if (!r) continue; // not every receipt is settled: the key stays
    if (r.added && Number.isFinite(r.count)) count = r.count;
    const lost = (Number(set.dropped) || 0) + (Array.isArray(set.pending) ? set.pending.filter((e) => e && refused.has(e.id)).length : 0);
    if (lost) { const told = isId(key) ? await evCall(env, { op: "lost", n: lost, key }, t) : null; if (!told || !told.ok) continue; } // counted once per key, also when this run is repeated
    try { await raw.delete(name); } catch (e) { warn("a handed-over set could not be removed (the next run does)", e); }
  }
  return count;
}
// The text that goes to the event files for one receipt: its own typed summary when the line has one (`arch`),
// else the line. An older line of a saved preset (it listed what was typed into the repos box) is shortened.
const OLD_PRESET_RE = /^(preset "[^"]*" saved: [a-z-]+), repos [\s\S]*$/;
const archText = (e) => (typeof e.arch === "string" && e.arch ? e.arch : typeof e.what === "string" ? e.what.replace(OLD_PRESET_RE, "$1 (repo patterns not copied)") : "");
// The archive record of one receipt: built from these three fields only, whatever else the entry holds.
const receiptsOf = (s) => (s && Array.isArray(s.pending) ? s.pending
  : (s && Array.isArray(s.log) ? s.log : []).slice().reverse()) // a doc without the list: its log lines, oldest first
  .filter((e) => e && typeof e.id === "string" && typeof e.at === "string").map((e) => ({ id: e.id, at: e.at, text: archText(e) }));
const settled = (id) => queued.has(id) || refused.has(id);

// Offer the doc's receipts to the queue, OFFER_CHUNK at a time. A receipt counts as handed over only when the
// queue's answer names its id (taken now or earlier); one it refuses for good is remembered as refused.
// -> { ok: true, added, count? } when every receipt is settled, or null when some are not (queue not reached).
export const OFFER_CHUNK = 100;
async function offer(env, s, { tries = addTries } = {}) {
  let added = 0, last = null;
  if (!receiptsOf(s).some((e) => !settled(e.id))) return { ok: true, added: 0, skipped: true };
  for (const wait of tries) {
    if (wait) await sleep(wait);
    for (;;) {
      const events = receiptsOf(s).filter((e) => !settled(e.id)).slice(0, OFFER_CHUNK);
      if (!events.length) return { ok: true, added, ...(last ? { count: last.count } : {}) };
      let r = null;
      let timer = null; // cleared when the queue answers, so no timer is left running after the save
      try { r = await Promise.race([evCall(env, { op: "add", events }), new Promise((res) => { timer = setTimeout(() => res(null), ADD_TIMEOUT_MS); })]); } catch { r = null; }
      clearTimeout(timer);
      if (!r || !r.ok || !Array.isArray(r.known)) break; // not reached: the next try
      const before = queued.size + refused.size;
      for (const id of r.known) if (typeof id === "string") queued.add(id);
      for (const id of Array.isArray(r.rejected) ? r.rejected : []) if (typeof id === "string") refused.add(id);
      added += Number(r.added) || 0; last = r;
      if (queued.size > 4000) queued = new Set([...queued].slice(-2000));
      if (refused.size > 2000) refused = new Set([...refused].slice(-1000));
      if (queued.size + refused.size === before && events.every((e) => !settled(e.id))) break; // an answer that settles nothing: do not spin
    }
  }
  return null;
}
// admin.js: logEvent -> noteEvent (kept for callers; the line itself, with its id, is the receipt)
export function noteEvent() {}
// admin.js: saveState -> queueEvents(env, s), AFTER the admin doc is saved. Never throws, never awaited by the save.
export function queueEvents(env, s) {
  try {
    if (!env || !env.STATE || !receiptsOf(s).length) return;
    const e2 = { STATE: env.__rawState || env.STATE, AUTH_GUARD: env.AUTH_GUARD };
    const copy = Array.isArray(s.pending) ? { pending: s.pending.slice() } : { log: (s.log || []).slice() };
    const p = offer(e2, copy).then((r) => { if (!r) warn("the queue could not be reached; the events stay in the admin log and are offered again with the next save"); })
      .catch((e) => warn("the queue could not be reached", e)).finally(() => running.delete(p));
    running.add(p);
  } catch (e) { warn("the events could not be offered", e); }
}
// Resolves when every background offer so far is done (index.js: ctx.waitUntil; tests: await). Never rejects.
export function eventsIdle() { return Promise.allSettled([...running]).then(() => {}); }

// ---------------------------------------------------------------- config (KV)

export function normEventsCfg(d) {
  const src = d && typeof d === "object" ? d : {};
  const v = validateEventsSettings(src);
  const rev = Number.isSafeInteger(src.rev) && src.rev >= 0 ? src.rev : 0;
  if (!v.ok) return { ...EMPTY_CFG, rev };
  return { on: src.on === true, ...v.value, rev };
}
// -> the settings. They live in the queue object (it gives out the revision, which only goes up); KV
// "events_cfg" is a copy, read only when the object has none yet (first run) and then handed to it - never the
// other way round for an older copy.
//   unavailable: true   they could not be READ at all (not the same as "off": callers must not show or save
//                       defaults over settings they could not see)
//   copy_only: true     the object did not answer; this is the KV copy, good for showing, not for changing or writing
export async function loadEventsCfg(env, testNow) {
  const got = await evCall(env, { op: "cfg_get" }, testNow).catch(() => null);
  if (got && got.cfg) return normEventsCfg(got.cfg);
  let kv;
  try { kv = normEventsCfg(await env.STATE.get(EVENTS_CFG_KEY, "json")); } catch { return { ...EMPTY_CFG, unavailable: true }; }
  if (!got) return { ...kv, copy_only: true };
  const seeded = await evCall(env, { op: "cfg", cfg: { on: kv.on, repo: kv.repo, branch: kv.branch, identity: kv.identity, rev: kv.rev } }, testNow).catch(() => null);
  return seeded && seeded.cfg ? normEventsCfg(seeded.cfg) : { ...kv, copy_only: true };
}

// ---------------------------------------------------------------- identity

// In this version the event files are written and read with the MAIN token only (the Worker's own MCP_GH_PAT).
// Tokens and Apps of the token page are not used here at all, so nothing in this file reads the token page.
const MAIN_ONLY = 'event files: this version writes with the main token only; set "Written with" to the main token and save';
// deps for one request / one flush: a clock and a fetch that counts (and stops at `max` calls)
function depsFor(opts, max = 0) {
  const f = (opts && opts.fetch) || ((...a) => fetch(...a));
  const d = { now: (opts && opts.now) || (() => Date.now()), calls: 0, maxBytes: WEEK_FILE_MAX, bindSha: true, strict: true };
  d.fetch = (...a) => { if (max && d.calls >= Math.max(0, max)) throw new Error("call budget used up"); d.calls += 1; return f(...a); };
  return d;
}
const identityError = (id) => ({ error: clean(id.error), status: id.policy ? 403 : 502 });
// The result of the last write as the page gets it: built from known fields only, each of a known form.
const WEEK_PATH_RE = /^events\/\d{4}\/W\d{2}\.jsonl$/;
function lastResult(l) {
  if (!l || typeof l !== "object") return null;
  const ms = typeof l.at === "string" ? Date.parse(l.at) : NaN;
  return {
    at: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
    by: l.by === "cron" ? "cron" : "page",
    ok: l.ok === true,
    wrote: (Array.isArray(l.wrote) ? l.wrote : []).filter((p) => typeof p === "string" && WEEK_PATH_RE.test(p)).slice(0, 60),
    error: typeof l.error === "string" && l.error ? clean(l.error) : null,
    ...(l.superseded === true ? { superseded: true } : {}), ...(l.expired === true ? { expired: true } : {}),
  };
}
// The page cursor of the viewer: "o<number>" = how many older events are left. It is made here and holds nothing
// that came out of the file. -> that number, or null when it is not one.
function cursor(v) {
  const m = /^o(\d{1,7})$/.exec(String(v));
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------- flush

// Write waiting events to the repository. ONE job at a time: the queue hands out a claim that is bound to the saved
// destination and settings revision; events leave the queue only by id, only through that claim, only after their
// week file was written (checkpoint after every file). Never throws.
// -> { ok, wrote, left, errors, stopped, more } | { skipped: "wait"|"busy" } | { joined: true, ... } | { error, status }
export async function eventsFlush(env, opts = {}) {
  const by = opts.by === "cron" ? "cron" : "page";
  const t = opts.testNow; // tests: the queue's clock
  // opts.maxCalls: what the cron run has left (S8). No new week is started with fewer than 3 calls to go.
  const max = Number.isFinite(opts.maxCalls) ? Math.max(0, Math.min(DRAIN_MAX_CALLS, Math.floor(opts.maxCalls))) : DRAIN_MAX_CALLS;
  const soft = Math.min(DRAIN_SOFT_CALLS, Math.max(0, max - 3));
  const deps = depsFor(opts, max || -1);
  const started = deps.now();
  let claim = null;
  const done = [];
  const out = { ok: false, wrote: [], left: null, errors: [], stopped: false, more: false, blocked: [] };
  try {
    // The job is made for the settings the QUEUE holds (they come back with the claim); a caller's own copy of
    // the settings is never used and never handed to the queue here. opts.rev = the revision the owner saw.
    const ask = { op: "claim", by, max_weeks: DRAIN_MAX_WEEKS, ...(Number.isSafeInteger(opts.rev) ? { rev: opts.rev } : {}), ...(by === "cron" ? { gap: FLUSH_GAP_MS } : {}) };
    let c = await evCall(env, ask, t);
    if (c && c.nocfg) { // the queue has never been told any settings (first run): it takes them from KV, once
      const first = await loadEventsCfg(env, t);
      if (first.unavailable || first.copy_only) return { error: "event files: the settings could not be read just now; nothing was written", status: 503 };
      c = await evCall(env, ask, t);
    }
    if (!c || c.error || c.nocfg) return { error: "event files: the queue could not be reached just now; nothing was written", status: 503 };
    if (c.stale) return { error: "The saved settings changed since this page loaded them. Nothing was written; reload and check where the events go.", status: 400, rev: c.rev };
    if (c.norepo) return { error: "event files: no repository is set", status: 400 };
    if (c.off) return { skipped: "off" };
    if (c.wait) return { skipped: "wait" };
    if (c.empty) return { ok: true, wrote: [], left: 0, errors: [], stopped: false, more: false };
    if (c.busy) {
      if (by === "cron") return { skipped: "busy" };
      // a write is already running: join THAT job (no second writer, no error) and report what that job did -
      // never the result of another one
      const until = Date.now() + (Number.isFinite(opts.joinMs) ? opts.joinMs : JOIN_WAIT_MS);
      let info = null;
      do { await sleep(Number.isFinite(opts.pollMs) ? opts.pollMs : 500); info = await evCall(env, { op: "info", job: c.job }, t); } while (info && info.job && info.job.state === "running" && Date.now() < until);
      if (!info || !info.job) return { error: "event files: the queue could not be reached just now", status: 503 };
      if (info.job.state === "running") return { ok: true, joined: true, running: true, job: c.job, wrote: [], left: info.count, errors: [], stopped: false, more: info.count > 0 };
      if (info.job.state !== "done") return { ok: false, joined: true, job: c.job, wrote: [], left: info.count, stopped: true, more: info.count > 0,
        errors: [{ path: null, status: 0, error: "event files: the write that was running did not finish; the events it had not confirmed are still waiting - try again" }] };
      const l = lastResult(info.job.result);
      return { ok: l.ok === true, joined: true, job: c.job, wrote: l.wrote, left: info.count, errors: l.error ? [{ path: null, status: 0, error: l.error }] : [], stopped: !l.ok, more: info.count > 0 };
    }
    claim = c.claim;
    out.job = c.job;
    out.left = c.total;
    const cfg = normEventsCfg(c.cfg);
    // Asked right before every write: is this still the job that may write (same job, settings not changed since,
    // lease not run out, only its own events)? Also for the main token. null = yes.
    const jobGuard = (ids) => async () => {
      const ok = await evCall(env, { op: "check", claim, ids }, t).catch(() => null);
      if (ok && ok.ok) return null;
      out.superseded = !!(ok && ok.why === "superseded");
      return { status: 409, error: ok && ok.why === "superseded" ? "event files: the settings were changed while this write ran; writing stopped, the events stay waiting for the saved settings"
        : ok && ok.why === "expired" ? "event files: this write took too long and was given up; writing stopped, the events stay waiting"
        : "event files: this write could not be confirmed with the queue; writing stopped, the events stay waiting" };
    };
    const id = cfg.identity === "main" ? await resolveIdentity(env, "main", cfg.repo, deps, { permission: "write" }) : { error: MAIN_ONLY, policy: true };
    if (id.error) { const e = identityError(id); out.errors.push({ path: null, status: e.status, error: e.error }); out.stopped = true; out.identity = e; }
    else {
      const weeks = new Map(); // oldest week first (the queue is in time order of logging; group by the event's own week)
      for (const e of c.items) { const w = isoWeek(e.at); if (!w) continue; if (!weeks.has(w.path)) weeks.set(w.path, []); weeks.get(w.path).push(e); }
      for (const path of [...weeks.keys()].sort()) {
        if (deps.calls >= soft || deps.now() - started > DRAIN_MAX_MS) { out.more = true; break; }
        const items = weeks.get(path);
        const jg = jobGuard(items.map((e) => e.id));
        // B5: ONE question to the queue (job, lease, settings revision and batch are checked together, in one
        // step inside the object) and it is the LAST thing waited for before the request to GitHub is sent:
        // flushOutbox calls deps.guard and then builds and sends the PUT without waiting for anything else.
        deps.guard = jg;
        const r = await flushOutbox(cfg, id, { seq: 0, items, dropped: 0 }, deps);
        const left = new Set(r.outbox.items.map((e) => e.id));
        const ids = items.filter((e) => !left.has(e.id)).map((e) => e.id);
        for (const p of r.wrote) out.wrote.push(p);
        for (const e of r.errors) out.errors.push({ path: e.path, status: e.status, error: clean(e.error), ...(e.too_big ? { too_big: true } : {}) });
        if (ids.length) {
          const pr = await evCall(env, { op: "progress", claim, ids }, t); // checkpoint: these are in their file
          if (!pr || pr.stale) { // written, but not taken out of the queue: the lines are in the file, a later job finds them there (by id) and does not write them twice
            out.stopped = true; out.superseded = !!(pr && pr.revoked);
            out.errors.push({ path, status: 409, error: pr && pr.why === "expired" ? "event files: this write took too long and was given up; the events stay waiting" : pr && pr.revoked ? "event files: the settings were changed while this write ran; the events stay waiting for the saved settings" : "event files: the queue could not confirm this write; the events stay waiting" });
            break;
          }
          done.push(...ids);
          out.left = pr.left;
        }
        if (r.errors.length && r.errors.every((e) => e.too_big)) { out.blocked.push(path); continue; } // S9: that week waits; the next ones go on
        if (r.stopped) { out.stopped = true; break; }
      }
      if (!out.more && c.items.length < c.total) out.more = true;
    }
    out.ok = out.errors.length === 0 && !out.stopped;
  } catch (e) { warn("flush failed", e); out.errors.push({ path: null, status: 500, error: "event files: the flush failed in the Worker (logged)" }); out.stopped = true; out.ok = false; }
  if (claim) {
    const fin = await evCall(env, { op: "done", claim, ids: [], result: { ok: out.ok, wrote: out.wrote, error: out.errors[0] ? out.errors[0].error : null } }, t).catch(() => null);
    if (fin && Number.isFinite(fin.left)) out.left = fin.left;
    if (fin && fin.revoked) { out.ok = false; out.superseded = true; }
    if (!fin || fin.stale) out.ok = false; // not confirmed by the queue: not reported as done
  }
  out.calls = deps.calls;
  return out;
}

// The cron (index.js scheduled). ONE call to the queue decides: off / not yet (10 minutes) / nothing waiting cost no
// KV read and no write. -> "off" | "wait" | "empty" | "busy" | "flushed" | "error" | "unavailable". Never throws.
export async function eventsTick(env, opts = {}) {
  try {
    if (!env || !env.STATE) return "off";
    const t = opts.testNow;
    let d = await evCall(env, { op: "due", gap: FLUSH_GAP_MS, replay_gap: REPLAY_GAP_MS }, t);
    if (!d) return "unavailable";
    if (d.replay) { // B3: every 15 minutes, one KV read: receipts saved with the admin doc that never reached the queue
      try {
        const raw = env.__rawState || env.STATE;
        const e2 = { STATE: raw, AUTH_GUARD: env.AUTH_GUARD };
        const doc = await raw.get("admin", "json");
        const r = doc ? await offer(e2, doc, { tries: [0] }) : null;
        if (r && r.added && Number.isFinite(r.count)) d.count = r.count;
        const c = await replayParked(env, e2, raw, t); // sets kept aside when an admin doc went (one KV list; reads only when there are any)
        if (Number.isFinite(c)) d.count = c;
      } catch (e) { warn("receipts could not be offered again", e); }
    }
    if (!d.known) { // the queue has never been told the settings (first run after a deploy): one KV read, once
      const cfg = await loadEventsCfg(env, t);
      if (cfg.unavailable || cfg.copy_only) return "unavailable";
      d = await evCall(env, { op: "due", gap: FLUSH_GAP_MS }, t);
      if (!d) return "unavailable";
    }
    if (!d.on) return "off";
    if (!d.due) return "wait";
    if (!d.count) return "empty";
    if (d.busy) return "busy";
    if (Number.isFinite(opts.maxCalls) && opts.maxCalls < CRON_MIN_CALLS) return "budget"; // S8: the other cron jobs used the calls of this run; next run
    const r = await eventsFlush(env, { ...opts, by: "cron" }); // the settings come from the queue: no KV read
    if (r.skipped) return r.skipped;
    return r.ok ? "flushed" : "error";
  } catch (e) { warn("cron flush failed", e); return "error"; }
}

// ---------------------------------------------------------------- routes (admin.js wraps the answer in JSON)

// GET /admin/api/events                                   -> settings, queue numbers, last write, the week files
// GET /admin/api/events?path=events/2026/W51.jsonl[&before=...&limit=...] -> one week, newest first, paged
// GET /admin/api/events?years_before=2024                 -> the week list of older years
// No KV write. opts.s = the admin doc of this request: its log lines are offered to the queue first, so the numbers
// are current and an event the queue missed is caught here. -> { status, body }
export async function eventsGet(env, url, opts = {}) {
  const deps = depsFor(opts, DRAIN_MAX_CALLS);
  const sp = new URL(url).searchParams;
  const cfg = await loadEventsCfg(env);
  if (cfg.unavailable) return { status: 503, body: { error: "The settings of the event files could not be read just now. Nothing was changed; try again.", unavailable: true } };
  if (sp.has("path")) {
    const path = sp.get("path") || "";
    const week = weekList([path])[0];
    if (!week || week.path !== path) return { status: 400, body: { error: "path must look like events/YYYY/Www.jsonl" } };
    if (!cfg.repo) return { status: 400, body: { error: "event files: no repository is set" } };
    let limit = PARSE_LIMIT;
    if (sp.has("limit")) { limit = Number(sp.get("limit")); if (!Number.isInteger(limit) || limit < 1) return { status: 400, body: { error: "limit must be a whole number, 1 or more" } }; }
    let before;
    if (sp.has("before") && sp.get("before") !== "") { before = cursor(sp.get("before")); if (before === null) return { status: 400, body: { error: "before must be the `next` value of the page before" } }; }
    if (cfg.identity !== "main") return { status: 403, body: { error: MAIN_ONLY } };
    const id = await resolveIdentity(env, "main", cfg.repo, deps, { permission: "read" });
    if (id.error) { const e = identityError(id); return { status: e.status, body: { error: e.error } }; }
    let r = await readWeek(cfg, id, path, deps);
    if (r.changed) r = await readWeek(cfg, id, path, deps); // the file moved on between listing and reading: once more
    if (r.changed) return { status: 502, body: { error: `read ${path}: the file is being changed right now; try again` } };
    if (r.error) return { status: 502, body: { error: clean(r.error), ...(r.too_big ? { too_big: true, size: r.size, max: WEEK_FILE_MAX } : {}) } };
    if (r.missing) return { status: 404, body: { error: `no such week file: ${path}` } };
    const page = parseWeek(r.text, { limit, canonical: true, ...(before === undefined ? {} : { tail: before }) });
    page.next = page.more ? `o${page.left}` : null; // a position (how many older events are left), nothing from the file
    delete page.left;
    return { status: 200, body: { path, key: week.key, size: r.size, rev: cfg.rev, ...page, events: page.events.map((e) => ({ at: e.at, text: clean(e.text, 4000), seq: e.seq })) } };
  }
  if (sp.has("years_before") && !/^\d{4}$/.test(sp.get("years_before") || "")) return { status: 400, body: { error: "years_before must be a year (YYYY)" } };
  const s = opts.s || null;
  const offered = s ? await offer(env, s, { tries: [0] }) : { ok: true };
  const info = await evCall(env, { op: "info", ids: receiptsOf(s).map((e) => e.id) }).catch(() => null);
  const body = { cfg: { on: cfg.on, repo: cfg.repo, branch: cfg.branch, identity: cfg.identity, rev: cfg.rev },
    // outbox null = the numbers are not known right now (NOT "nothing is waiting"); unqueued = saved in the admin log
    // but not yet taken by the queue
    outbox: info ? { count: info.count, dropped: info.dropped, oldest: info.oldest, newest: info.newest, unqueued: offered ? info.unknown : receiptsOf(s).length, busy: !!info.busy } : null,
    // receipts: kept with the admin doc until the queue confirmed them; dropped = lost because more than the limit waited there
    receipts: { kept: receiptsOf(s).length, dropped: Number(s && s.pending_dropped) || 0, max: PENDING_MAX },
    last: info ? lastResult(info.last) : null,
    identities: ["main"],
    weeks: [], limits: { week_file_bytes: WEEK_FILE_MAX, waiting_max: 500 } };
  if (cfg.copy_only) body.cfg_unconfirmed = true; // the queue did not answer: this is the stored copy; saving and writing are refused until it does
  if (!info) body.outbox_error = "The number of waiting events is not known just now (the queue did not answer).";
  if (cfg.repo) {
    const id = cfg.identity === "main" ? await resolveIdentity(env, "main", cfg.repo, deps, { permission: "read" }) : { error: MAIN_ONLY, policy: true };
    const r = id.error ? identityError(id) : await listWeeks(cfg, id, deps, { maxYears: LIST_MAX_YEARS, beforeYear: sp.get("years_before") || undefined });
    if (r.error) body.weeks_error = clean(r.error); else { body.weeks = r.weeks; if (r.more_before) body.weeks_more = r.more_before; }
  }
  return { status: 200, body };
}

// POST /admin/api/events { action: "config", on, repo, branch?, identity? }
//                        { action: "flush", rev? }    rev = the settings revision the owner saw (checked when given)
// A body that leaves out action, on or repo is refused (400) and changes nothing.
// -> { status, body, log? }  (log: the line for Recent admin events; admin.js writes it)
export async function eventsPost(env, b, opts = {}) {
  const body = b && typeof b === "object" && !Array.isArray(b) ? b : {};
  if (body.action !== "config" && body.action !== "flush") return { status: 400, body: { error: 'action must be "config" or "flush"' } };
  // rev (optional for now): the settings revision the page showed; when given it must be the saved one
  if (has(body, "rev") && !(Number.isSafeInteger(body.rev) && body.rev >= 0)) return { status: 400, body: { error: "rev must be the settings revision shown on the page (a whole number)" } };
  if (body.action === "config") {
    if (typeof body.on !== "boolean") return { status: 400, body: { error: "on is required: true or false" } };
    if (!has(body, "repo") || typeof body.repo !== "string") return { status: 400, body: { error: 'repo is required: "owner/name" ("" only with on: false)' } };
  }
  if (body.action === "flush") {
    if (opts.s) await offer(env, opts.s, { tries: [0] });
    const r = await eventsFlush(env, { ...opts, by: "page", ...(has(body, "rev") ? { rev: body.rev } : {}) });
    if (r.error) return { status: r.status || 502, body: { error: clean(r.error), ...(Number.isSafeInteger(r.rev) ? { rev: r.rev } : {}) } };
    const answer = { wrote: r.wrote, left: r.left, more: !!r.more, ...(r.blocked && r.blocked.length ? { blocked: r.blocked } : {}), ...(Number.isFinite(r.job) ? { job: r.job } : {}), ...(r.joined ? { joined: true } : {}), ...(r.running ? { running: true } : {}) };
    if (!r.ok) return { status: r.identity && r.identity.status === 403 ? 403 : 502, body: { error: (r.errors[0] && r.errors[0].error) || "event files: the write did not finish", ...answer, errors: r.errors, stopped: r.stopped, ...(r.superseded ? { superseded: true } : {}) } };
    return { status: 200, body: { ok: true, ...answer } };
  }

  const old = await loadEventsCfg(env);
  if (old.unavailable || old.copy_only) return { status: 503, body: { error: "The settings of the event files could not be read just now. Nothing was changed; try again.", unavailable: true } };
  let cfg;
  if (!body.repo.trim()) {
    if (body.on) return { status: 400, body: { error: "repo is required (owner/name) to turn the event files on" } };
    cfg = { on: false, repo: "", branch: "main", identity: "main" };
  } else {
    const v = validateEventsSettings(body);
    if (!v.ok) return { status: 400, body: { error: v.error } };
    cfg = { on: body.on, ...v.value };
  }
  // S12: rev = the settings revision the page showed. Another one is saved by now -> nothing is changed.
  if (has(body, "rev") && body.rev !== old.rev) return { status: 400, body: { error: "The saved settings changed since this page loaded them. Nothing was changed. Check what is saved now and save again.", rev: old.rev, changed: true } };
  // the name that was sent is never repeated in the answer
  if (cfg.identity !== "main") return { status: 400, body: { error: 'identity: only "main" (the main token) can be chosen in this version' } };
  const same = old.on === cfg.on && old.repo === cfg.repo && old.branch === cfg.branch && old.identity === cfg.identity;
  if (same) return { status: 200, body: { ok: true, unchanged: true, cfg: { ...cfg, rev: old.rev } } }; // nothing to store: no KV write, no log line
  // The queue object takes the change first and gives it its revision (one higher than before). Only then is it
  // saved: a job made for the settings before can no longer write or take events out of the queue. If the object
  // does not take it, nothing is changed anywhere.
  const m = await evCall(env, { op: "cfg_set", cfg: { on: cfg.on, repo: cfg.repo, branch: cfg.branch, identity: cfg.identity }, base: old.rev }).catch(() => null);
  if (!m || !m.ok || !m.cfg) return { status: 503, body: { error: m && m.conflict ? "The settings of the event files were changed by another save just now. Nothing was changed; reload and try again." : "The settings of the event files could not be saved just now. Nothing was changed; try again.", unavailable: true } };
  cfg.rev = m.cfg.rev;
  let copied = true;
  try { await env.STATE.put(EVENTS_CFG_KEY, JSON.stringify(cfg)); } catch (e) { copied = false; warn("settings copy to KV failed (the queue has them)", e); }
  const moved = old.repo && cfg.repo && (old.repo !== cfg.repo || old.branch !== cfg.branch);
  return { status: 200, body: { ok: true, cfg, ...(copied ? {} : { copy_pending: true }), ...(m && m.revoked ? { may_start: m.may_start ? 1 : 0, note: m.may_start
      ? "A write to the old place was still running, and one file had already been cleared for writing: at most 1 more write to the old place may still start. Nothing after that. What it wrote stays there; the waiting events go to the new place."
      : "A write to the old place was still running. It starts no further write. What it wrote stays there; the waiting events go to the new place." } : {}) },
    log: `event files: ${cfg.on ? "ON" : "OFF"}${cfg.repo ? `, repo ${cfg.repo}, branch ${cfg.branch}, identity ${cfg.identity}` : ""}${moved ? ` (was ${old.repo}, branch ${old.branch}; waiting events go to the new place)` : ""}` };
}
