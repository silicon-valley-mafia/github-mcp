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
// KV cost: an admin save adds 0 KV reads and 0 KV writes. The cron: 0 KV writes; ONE KV read every 15 minutes
// (the admin doc, to offer its receipts again) = 96 reads a day, also while the feature is off and nothing waits;
// every other run that is off / waiting / empty reads nothing (one call to the object, which stores its clock on
// those 96 runs). A flush: 0 KV reads (the settings come from the object), 0 writes. A settings save: 1 write.
// Nothing here may break an admin save: noteEvent / queueEvents never throw and are never awaited by the save.
import { parseWeek, weekList, validateEventsSettings, scrubEvent, eventLimit, isId, isoWeek, PARSE_LIMIT, EV_PERMIT_USE_MS } from "./admin-events.js";
import { resolveIdentity, listWeeks, readWeek, flushOutbox } from "./admin-events-io.js";
import { evCall, _resetEvMemory } from "./auth-guard.js";

export const EVENTS_CFG_KEY = "events_cfg";
// S8: one budget of calls to other servers for a whole cron run. Cloudflare's Free plan allows 50 per run, and
// the other scheduled jobs (schedule watch, re-runs ...) were there first: they run, their calls are counted, and
// the event files get what is left (minus CRON_KEEP_FREE), never more than DRAIN_MAX_CALLS. Fewer than
// CRON_MIN_CALLS left -> nothing is started in this run (and the 10 minutes are not used up).
// Counting: scheduled() makes ONE counter per run (cronCalls) and hands its fetch to each job as a parameter.
// Nothing global is touched and no request served by the same isolate is counted. The older jobs' requests are
// sent exactly as before (also their automatic redirects). The platform charges every redirect hop, and a call
// that ended without an answer may have made any number of them - so what is left is NOT KNOWN (left() = null)
// as soon as one answer says it was redirected or one call threw; the same holds for a job that does not take
// the parameter. Then only the event files are skipped in that run (eventsTick: maxCalls null ->
// "budget_unknown"); the other jobs are not touched.
// The event files' own requests never follow a redirect (admin-events-io.js gh: redirect "manual"): one call is
// one request; a 3xx answer is a failed call, the events stay queued for the next run.
export const CRON_EXTERNAL_MAX = 50;
export const CRON_KEEP_FREE = 4;
export const CRON_MIN_CALLS = 4;
export function cronCalls() {
  let used = 0, unknown = false;
  const counted = (...a) => {
    used += 1;
    let p;
    try { p = fetch(...a); } catch (e) { unknown = true; throw e; }
    // the caller gets the very same answer or the very same error; this only looks
    return Promise.resolve(p).then((res) => { try { if (res && res.redirected === true) unknown = true; } catch { unknown = true; } return res; }, (e) => { unknown = true; throw e; });
  };
  return { fetch: counted, used: () => used, known: () => !unknown, left: () => (unknown ? null : Math.max(0, CRON_EXTERNAL_MAX - CRON_KEEP_FREE - used)) };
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
let addTries = ADD_TRIES_MS;
export function _setEventsTimings({ add } = {}) { if (Array.isArray(add)) addTries = add; }
export function _resetEventsMemory() { addTries = ADD_TRIES_MS; queued = new Set(); refused = new Set(); running = new Set(); _resetEvMemory(); }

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
    const list = Array.isArray(s.pending) ? s.pending.concat([{ id: entry.id, at: entry.at, what: String(entry.what || "").slice(0, eventLimit(entry.what)), ...(typeof entry.arch === "string" ? { arch: entry.arch.slice(0, 2000) } : {}) }])
      : (Array.isArray(s.log) ? s.log : []).filter((e) => e && isId(e.id) && typeof e.at === "string").map((e) => ({ id: e.id, at: e.at, what: String(e.what || "").slice(0, eventLimit(e.what)) })).reverse();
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
    s.pending = s.pending.filter((e) => { if (!e || !isId(e.id) || refused.has(e.id)) { lost += 1; return false; } return !queued.has(e.id); });
    if (lost) s.pending_dropped = (Number(s.pending_dropped) || 0) + lost;
  } catch {}
}
// The page goes off (switched off, timer ran out): the admin doc is deleted, exactly as before the event files
// existed - no extra read, no write, nothing kept in its place. In this version receipts are NOT kept across
// that: a receipt the queue had not taken when the page went off is gone. (Keeping them needs a place of their
// own that does not depend on the page's key; that is on the list for the full version.)
// Best effort only, for the timer running out, where the caller has the doc in hand anyway: lastOffer() offers
// that copy to the queue once more. It returns at once; the work runs in the background (no KV call, nothing
// under any lock waits for it). What the queue did not take is told to it as dropped; if the queue cannot be
// told either, it is only logged.
const unsettledOf = (s) => (s && Array.isArray(s.pending) ? s.pending : []).filter((e) => e && isId(e.id) && typeof e.at === "string" && !settled(e.id))
  .map((e) => ({ id: e.id, at: e.at, what: String(e.what || "").slice(0, eventLimit(e.what)), ...(typeof e.arch === "string" ? { arch: e.arch.slice(0, 2000) } : {}) }));
export function lastOffer(env, s) {
  try {
    if (!env || !env.STATE || !s) return;
    const copy = Array.isArray(s.pending) ? { pending: s.pending.slice() } : { log: (s.log || []).slice() };
    const lost0 = Number(s.pending_dropped) || 0;
    if (!receiptsOf(copy).length && !lost0) return;
    const e2 = { STATE: env.__rawState || env.STATE, AUTH_GUARD: env.AUTH_GUARD };
    const key = newEventId();
    const p = (async () => {
      await offer(e2, copy).catch(() => null);
      const lost = lost0 + receiptsOf(copy).filter((e) => !queued.has(e.id)).length;
      if (!lost) return;
      const told = await evCall(e2, { op: "lost", n: lost, key }).catch(() => null);
      warn(`${lost} event(s) of the page that went off did not reach the event files${told && told.ok ? " (counted as dropped)" : " (the queue could not be told: not counted)"}`);
    })().catch((e) => warn("the last offer failed", e)).finally(() => running.delete(p));
    running.add(p);
  } catch (e) { warn("the last offer failed", e); }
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
// The text that goes to the event files for one receipt: its own typed summary when the line has one (`arch`),
// else the line. An older line of a saved preset (it listed what was typed into the repos box) is shortened.
const OLD_PRESET_RE = /^(preset "[^"]*" saved: [a-z-]+), repos [\s\S]*$/;
const archText = (e) => (typeof e.arch === "string" && e.arch ? e.arch : typeof e.what === "string" ? e.what.replace(OLD_PRESET_RE, "$1 (repo patterns not copied)") : "");
// The archive record of one receipt: built from these three fields only, whatever else the entry holds.
const receiptsOf = (s) => (s && Array.isArray(s.pending) ? s.pending
  : (s && Array.isArray(s.log) ? s.log : []).slice().reverse()) // a doc without the list: its log lines, oldest first
  .filter((e) => e && isId(e.id) && typeof e.at === "string").map((e) => ({ id: e.id, at: e.at, text: archText(e) }));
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
  d.fetch = (...a) => { if (max && d.calls >= Math.max(0, max)) throw Object.assign(new Error("call budget used up"),{budget:true}); d.calls += 1; return f(...a); };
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
    const ask = { op: "claim", by, max_weeks: DRAIN_MAX_WEEKS, ...(by === "page" ? { retry_full: true } : {}), ...(isId(opts.op) ? { click: opts.op } : {}), ...(Number.isSafeInteger(opts.rev) ? { rev: opts.rev } : {}), ...(by === "cron" ? { gap: FLUSH_GAP_MS } : {}) };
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
    if (c.full_only) return { skipped: "full" }; // S9: only full weeks are waiting and it is not yet time to try them again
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
      const asked = Date.now();
      const ok = await evCall(env, { op: "check", claim, ids }, t).catch(() => null);
      // B5: the queue keeps this permit open for EV_PERMIT_MS. A "yes" that took longer than EV_PERMIT_USE_MS to
      // arrive is not used: so once the queue has let a permit run out, the write it was for cannot start any more.
      if (ok && ok.ok && Date.now() - asked > (Number.isFinite(opts.permitUseMs) ? opts.permitUseMs : EV_PERMIT_USE_MS)) return { status: 409, error: "event files: the queue's go-ahead for this write arrived too late to be used; writing stopped, the events stay waiting" };
      if (ok && ok.ok) return null;
      if (ok && ok.why === "permit") return { status: 409, error: "event files: an earlier write may still be sending its last file; writing stopped, the events stay waiting - try again in half a minute" };
      out.superseded = !!(ok && ok.why === "superseded");
      return { status: 409, error: ok && ok.why === "superseded" ? "event files: the settings were changed while this write ran; writing stopped, the events stay waiting for the saved settings"
        : ok && ok.why === "expired" ? "event files: this write took too long and was given up; writing stopped, the events stay waiting"
        : "event files: this write could not be confirmed with the queue; writing stopped, the events stay waiting" };
    };
    const id = cfg.identity === "main" ? await resolveIdentity(env, "main", cfg.repo, deps, { permission: "write" }) : { error: MAIN_ONLY, policy: true };
    if (id.error) { const e = identityError(id); out.errors.push({ path: null, status: e.status, error: e.error }); out.stopped = true; out.identity = e; }
    else {
      const weeks = new Map(); // group by the event's own week
      for (const e of c.items) { const w = isoWeek(e.at); if (!w) continue; if (!weeks.has(w.path)) weeks.set(w.path, []); weeks.get(w.path).push(e); }
      // S9: in the order the QUEUE chose (weeks that can be written first, full ones after them). It is not sorted
      // again here, so when the calls run out it is a full week's retry that waits, never a writable week.
      const order = (Array.isArray(c.order) ? c.order : []).filter((p) => weeks.has(p));
      for (const p of weeks.keys()) if (!order.includes(p)) order.push(p);
      for (const path of order) {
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
        if (r.errors.length && r.errors.every((e) => e.too_big)) { // S9: that week is set aside in the queue (the cron tries it again in 6 hours, "Write now" every time - after the weeks that can be written); the next ones go on
          out.blocked.push(path);
          const pr = await evCall(env, { op: "progress", claim, ids: [], full: [path] }, t);
          if (!pr || pr.stale) { out.stopped = true; out.superseded = !!(pr && pr.revoked); break; }
          continue;
        }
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
// KV write. Every 15 minutes the run also reads the admin doc once from KV (96 reads a day, on or off) to offer its
// receipts again; the other runs read nothing.
// -> "off" | "wait" | "empty" | "full" | "busy" | "budget" | "budget_unknown" | "flushed" | "error" | "unavailable". Never throws.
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
        const r = doc && doc.enabled ? await offer(e2, doc, { tries: [0] }) : null;
        if (r && r.added && Number.isFinite(r.count)) d.count = r.count;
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
    if (has(opts, "maxCalls") && !Number.isFinite(opts.maxCalls)) return "budget_unknown"; // S8: how many calls this run has left is not known: nothing is written from the cron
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
  if (sp.has("op")) { // S12: what did THIS "Write now" click lead to? Answered by the queue alone (no KV, no GitHub).
    const op = sp.get("op") || "";
    if (!isId(op)) return { status: 400, body: { error: "op must be the id that was sent with the write" } };
    const info = await evCall(env, { op: "info", for: op }).catch(() => null);
    if (!info || !info.click) return { status: 503, body: { op, error: "The queue could not be asked just now, so what became of that write is not known.", unavailable: true } };
    const k = info.click;
    //   none     the queue has NO RECORD of this id. That is not proof of anything: the click may not have
    //            arrived yet (it can still start a write), or its record is no longer kept (the last EV_OPS_MAX
    //            are). The outcome is unknown - `known: false`.
    //   nothing  nothing was waiting: nothing was written
    //   running  the write it started (or joined) has not finished
    //   done     finished: `result` (of the job it started or joined)
    //   unknown  it started or joined a write, but that job's result is no longer kept / the job never reported
    const state = k.state === "none" || k.state === "nothing" || k.state === "running" || k.state === "done" ? k.state : "unknown";
    // known: true only for a record that settles it (nothing / running / done)
    return { status: 200, body: { op, state, known: state === "nothing" || state === "running" || state === "done", ...(k.joined ? { joined: true } : {}), ...(state === "done" ? { result: lastResult(k.result) } : {}) } };
  }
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
    const page = parseWeek(r.text, { limit: Math.min(limit, PARSE_LIMIT), canonical: true, ...(before === undefined ? {} : { tail: before }) });
    page.next = page.more ? `o${page.left}` : null; // a position (how many older events are left), nothing from the file
    delete page.left;
    return { status: 200, body: { path, key: week.key, size: r.size, rev: cfg.rev, ...page, events: page.events.map((e) => ({ at: e.at, text: clean(e.text, 4000), seq: e.seq })) } };
  }
  if (sp.has("years_before") && !/^\d{4}$/.test(sp.get("years_before") || "")) return { status: 400, body: { error: "years_before must be a year (YYYY)" } };
  const s = opts.s || null;
  // A lost add reply may still have queued the events. Ask about exactly
  // these IDs; never add all local receipts to the queue's own count.
  const ids = receiptsOf(s).map(e => e.id);
  if (s) await offer(env, s, { tries: [0] });
  const answer = await evCall(env, { op: 'info', ids }).catch(() => null);
  const info = Number.isSafeInteger(answer?.count) && answer.count >= 0 &&
    Number.isSafeInteger(answer.unknown) && answer.unknown >= 0 && answer.unknown <= ids.length ? answer : null;
  const body = { cfg: { on: cfg.on, repo: cfg.repo, branch: cfg.branch, identity: cfg.identity, rev: cfg.rev },
    // outbox null = the numbers are not known right now (NOT "nothing is waiting"); unqueued = saved in the admin log
    // but not yet taken by the queue
    outbox: info ? { count: info.count, dropped: info.dropped, oldest: info.oldest, newest: info.newest, unqueued: info.unknown, busy: !!info.busy, ...(Array.isArray(info.full) && info.full.length ? { full: info.full.filter((p) => WEEK_PATH_RE.test(p)) } : {}) } : null,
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
    // op (optional): an id the page makes for this click. What the click led to is kept under it in the queue
    // (no KV write), so the page can ask afterwards when the answer to this request got lost (GET ?op=).
    if (has(body, "op") && !isId(body.op)) return { status: 400, body: { error: "op must be an id made by the page (6 to 64 letters, digits, - or _)" } };
    const r = await eventsFlush(env, { ...opts, by: "page", ...(has(body, "rev") ? { rev: body.rev } : {}), ...(has(body, "op") ? { op: body.op } : {}) });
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
  if (cfg.on) {
    if(typeof opts.repoWritable!=='function')return {status:503,body:{error:'Cannot verify a private repository. Nothing was changed.'}};
    const why = await opts.repoWritable(env,cfg.repo,true);
    if (why) return {status:400,body:{error:clean(why)}};
  }
  const same = old.on === cfg.on && old.repo === cfg.repo && old.branch === cfg.branch && old.identity === cfg.identity;
  if (same) return { status: 200, body: { ok: true, unchanged: true, cfg: { ...cfg, rev: old.rev } } }; // nothing to store: no KV write, no log line
  // The queue object takes the change first and gives it its revision (one higher than before). Only then is it
  // saved: a job made for the settings before can no longer write or take events out of the queue. If the object
  // does not take it, nothing is changed anywhere.
  let m = await evCall(env, { op: "cfg_set", cfg: { on: cfg.on, repo: cfg.repo, branch: cfg.branch, identity: cfg.identity }, base: old.rev }).catch(() => null);
  // An explicit refusal: the queue said no. Only this may say "nothing was changed".
  if (m && !m.ok) return { status: 503, body: { error: m.conflict ? "The settings of the event files were changed by another save just now. Nothing was changed by this one; reload and try again." : "The queue did not take these settings. Nothing was changed; try again.", unavailable: true } };
  let ackLost = false;
  if (!m || !m.cfg) {
    // S12 (piece 8c / 8d): NO answer is not a refusal - the queue may have taken the save and only its answer was
    // lost, or the save may still be on its way to it. The settings are read back from the queue (never sent
    // again): one revision higher with exactly these values = saved. Anything else is UNKNOWN - also the old
    // revision: that only says the save had not arrived at that moment, not that it never will.
    const back = await evCall(env, { op: "cfg_get" }).catch(() => null);
    const b = back && back.cfg ? normEventsCfg(back.cfg) : null;
    if (b && b.rev === old.rev + 1 && b.on === cfg.on && b.repo === cfg.repo && b.branch === cfg.branch && b.identity === cfg.identity) { m = { ok: true, cfg: b }; ackLost = true; }
    else {
      const still = back && (b ? b.rev === old.rev : old.rev === 0);
      return { status: 503, body: { error: still
        ? `Outcome unknown: the queue did not answer. At the last read the settings were still at revision ${old.rev}, but the save may still arrive. Reload in a moment to see the saved state before you save again.`
        : "Outcome unknown: the queue did not answer, so the settings may or may not be saved. Reload to see the saved state before you save again.", unavailable: true, unknown: true } };
    }
  }
  cfg.rev = m.cfg.rev;
  let copied = true;
  try { await env.STATE.put(EVENTS_CFG_KEY, JSON.stringify(cfg)); } catch (e) { copied = false; warn("settings copy to KV failed (the queue has them)", e); }
  const moved = old.repo && cfg.repo && (old.repo !== cfg.repo || old.branch !== cfg.branch);
  if (ackLost) return { status: 200, body: { ok: true, cfg, ack_lost: true, ...(copied ? {} : { copy_pending: true }),
      note: "Saved. The queue's first answer was lost, so the settings were read back from it: they are saved. Whether a write to the place before was still running at that moment is not known: whether 0 or 1 file had already been cleared for writing there is unknown; at most 1 more write there can still start, nothing after that." },
    log: `event files: ${cfg.on ? "ON" : "OFF"}${cfg.repo ? `, repo ${cfg.repo}, branch ${cfg.branch}, identity ${cfg.identity}` : ""} (the queue's answer was lost; read back)` };
  return { status: 200, body: { ok: true, cfg, ...(copied ? {} : { copy_pending: true }), ...(m && (m.revoked || m.may_start) ? { may_start: Number(m.may_start) || 0, note: m.may_start
      ? `${m.revoked ? "A write to the old place was still running" : "An earlier write to the old place may not be over"}, and ${m.may_start === 1 ? "one file" : m.may_start + " files"} had already been cleared for writing: at most ${m.may_start} more write${m.may_start === 1 ? "" : "s"} to the old place may still start. Nothing after that. What it wrote stays there; the waiting events go to the new place.`
      : "A write to the old place was still running. It starts no further write. What it wrote stays there; the waiting events go to the new place." } : {}) },
    log: `event files: ${cfg.on ? "ON" : "OFF"}${cfg.repo ? `, repo ${cfg.repo}, branch ${cfg.branch}, identity ${cfg.identity}` : ""}${moved ? ` (was ${old.repo}, branch ${old.branch}; waiting events go to the new place)` : ""}` };
}
