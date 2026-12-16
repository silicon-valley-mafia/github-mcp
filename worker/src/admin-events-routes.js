// Weekly admin-event history: the WIRING (KV, the admin routes, the cron flush). The rules are in
// admin-events.js (pure) and the GitHub calls in admin-events-io.js; admin.js and index.js only call in here.
//
// KV keys (all in env.STATE, none of them inside the admin doc):
//   admin_events_outbox  { seq, items: [{ at, text, seq }], dropped }   events not yet in the repo (at most 500)
//   events_cfg           { on, repo, branch, identity }                 default: off, nothing set
//   admin_events_flush   { at, ms, by, ok, wrote, left, error }         the last flush try (cron: one per 10 min)
//
// Nothing here may break an admin save: noteEvent / queueEvents never throw, the outbox write runs after the admin
// doc is saved and is not awaited by the save, and a KV problem is logged (console) and dropped.
import { outboxAdd, ack, parseWeek, weekList, validateEventsSettings, PARSE_LIMIT } from "./admin-events.js";
import { resolveIdentity, listWeeks, readWeek, flushOutbox } from "./admin-events-io.js";
import { loadExtra, openToken } from "./extra-tokens.js";
import { appJwtWeb } from "./app-key.js";
import { withNamedLock } from "./auth-guard.js";

export const OUTBOX_KEY = "admin_events_outbox";
export const EVENTS_CFG_KEY = "events_cfg";
export const FLUSH_KEY = "admin_events_flush";
export const FLUSH_GAP_MS = 10 * 60 * 1000; // the cron flushes at most once per 10 minutes
export const EVENTS_LOCK = "admin-events"; // keeps outbox writes in order (never the state lock)
const EMPTY_CFG = { on: false, repo: "", branch: "main", identity: "main" };

const appTokens = new Map(); // App installation tokens for the event files (resolveIdentity keeps them until 5 min before they end)
export function _resetEventsMemory() { appTokens.clear(); pending = new WeakMap(); idle = Promise.resolve(); }

const warn = (what, e) => { try { console.error("admin events:", what, String((e && e.message) || e).slice(0, 160)); } catch {} };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);

// ---------------------------------------------------------------- outbox (KV)

async function readOutbox(env) {
  const o = await env.STATE.get(OUTBOX_KEY, "json");
  return ack(o, []); // a clean { seq, items, dropped } whatever is stored
}
// One read-change-write of the outbox, in order with every other one (lock "admin-events").
async function changeOutbox(env, change) {
  return withNamedLock(env, EVENTS_LOCK, async () => {
    const next = change(await readOutbox(env));
    await env.STATE.put(OUTBOX_KEY, JSON.stringify(next));
    return next;
  }, 15000, 5000);
}

// logEvent -> noteEvent(s, at, what): remember the event next to the admin doc it was logged in (not IN it).
// saveState -> queueEvents(env, s): once that doc is saved, add its events to the outbox, in the background.
// An event of a doc that is never saved is dropped, exactly like its line in s.log.
let pending = new WeakMap();
let idle = Promise.resolve();
export function noteEvent(s, at, what) {
  try {
    if (!s || typeof s !== "object") return;
    const list = pending.get(s) || [];
    list.push({ at, text: what });
    pending.set(s, list);
  } catch {}
}
export function queueEvents(env, s) {
  try {
    const list = s && typeof s === "object" ? pending.get(s) : null;
    if (!list || !list.length) return;
    pending.delete(s);
    if (!env || !env.STATE) return;
    const state = env.__rawState || env.STATE; // the plain KV: this runs after a state lock was given back
    const e2 = { STATE: state, AUTH_GUARD: env.AUTH_GUARD };
    idle = idle.then(() => changeOutbox(e2, (o) => list.reduce((acc, ev) => outboxAdd(acc, ev, { now: Date.now() }), o))).catch((e) => warn("the outbox could not be written", e));
  } catch (e) { warn("the outbox could not be queued", e); }
}
// Resolves when every queued outbox write so far is done (index.js: ctx.waitUntil; tests: await). Never rejects.
export function eventsIdle() { return idle.catch(() => {}); }

// ---------------------------------------------------------------- config (KV)

export function normEventsCfg(d) {
  const src = d && typeof d === "object" ? d : {};
  const v = validateEventsSettings(src);
  if (!v.ok) return { ...EMPTY_CFG };
  return { on: src.on === true, ...v.value };
}
export async function loadEventsCfg(env) {
  try { return normEventsCfg(await env.STATE.get(EVENTS_CFG_KEY, "json")); } catch { return { ...EMPTY_CFG }; }
}

// ---------------------------------------------------------------- identity

function helpersFor(env) {
  return {
    cache: appTokens,
    appJwt: appJwtWeb,
    // a token of the token page: { token } for a PAT, { kind: "app", app_id, key } for an App; null when there is none
    loadToken: async (name) => {
      const d = await loadExtra(env);
      const t = d.tokens.find((x) => x && x.name === name);
      if (!t) return null;
      const secret = await openToken(env.RUNNER_KEY, t);
      return t.kind === "app" ? { kind: "app", app_id: t.app_id, key: secret } : { token: secret };
    },
  };
}
const depsFor = (opts) => ({ fetch: (opts && opts.fetch) || ((...a) => fetch(...a)), now: (opts && opts.now) || (() => Date.now()) });

// ---------------------------------------------------------------- flush

const outboxInfo = (o) => ({ count: o.items.length, dropped: o.dropped || 0, oldest: o.items.length ? o.items[0].at : null, newest: o.items.length ? o.items[o.items.length - 1].at : null });

// Write the outbox to the repo and take what was written out of it. Never throws.
// -> { ok, wrote: [paths], left, errors: [{ path, status, error }], stopped } | { error, status }
export async function eventsFlush(env, opts = {}) {
  const deps = depsFor(opts);
  const by = opts.by || "page";
  let out;
  try {
    const cfg = opts.cfg || (await loadEventsCfg(env));
    if (!cfg.repo) return { error: "event files: no repo is set", status: 400 };
    const before = await readOutbox(env);
    if (!before.items.length) out = { ok: true, wrote: [], left: 0, errors: [], stopped: false };
    else {
      const id = await resolveIdentity(env, cfg.identity, cfg.repo, deps, helpersFor(env));
      if (id.error) out = { error: id.error, status: 502 };
      else {
        const r = await flushOutbox(cfg, id, before, deps);
        const left = new Set(r.outbox.items.map((e) => e.seq));
        const done = before.items.filter((e) => !left.has(e.seq)).map((e) => e.seq);
        // only the events that were written leave the outbox; events logged meanwhile stay (the outbox is read again)
        const now = done.length ? await changeOutbox(env, (o) => ack(o, done)) : await readOutbox(env);
        out = { ok: r.errors.length === 0, wrote: r.wrote, left: now.items.length, errors: r.errors, stopped: r.stopped };
      }
    }
  } catch (e) { warn("flush failed", e); out = { error: "event files: the flush failed in the Worker (logged)", status: 500 }; }
  try {
    const ms = deps.now();
    await env.STATE.put(FLUSH_KEY, JSON.stringify({ at: new Date(ms).toISOString(), ms, by, ok: out.ok === true, wrote: out.wrote || [], left: Number.isFinite(out.left) ? out.left : null,
      error: out.error || (out.errors && out.errors[0] && out.errors[0].error) || null }));
  } catch (e) { warn("the flush time could not be stored", e); }
  return out;
}

// The cron (index.js scheduled): flush when the history is on, the last try is 10 minutes old and the outbox is
// not empty. -> "off" | "wait" | "empty" | "flushed" | "error". Never throws.
export async function eventsTick(env, opts = {}) {
  try {
    if (!env || !env.STATE) return "off";
    const cfg = await loadEventsCfg(env);
    if (!cfg.on || !cfg.repo) return "off";
    const now = ((opts && opts.now) || (() => Date.now()))();
    const last = await env.STATE.get(FLUSH_KEY, "json");
    if (last && Number.isFinite(last.ms) && now - last.ms < FLUSH_GAP_MS && now >= last.ms) return "wait";
    if (!(await readOutbox(env)).items.length) return "empty";
    const r = await eventsFlush(env, { ...opts, cfg, by: "cron" });
    return r.ok ? "flushed" : "error";
  } catch (e) { warn("cron flush failed", e); return "error"; }
}

// ---------------------------------------------------------------- routes (admin.js wraps the answer in JSON)

// GET /admin/api/events                                   -> config, outbox numbers, last flush, the week files
// GET /admin/api/events?path=events/2026/W51.jsonl[&before=...&limit=...] -> one week, newest first, paged
// Reads only: no KV write. -> { status, body }
export async function eventsGet(env, url, opts = {}) {
  const deps = depsFor(opts);
  const sp = new URL(url).searchParams;
  const cfg = await loadEventsCfg(env);
  if (sp.has("path")) {
    const path = sp.get("path") || "";
    const week = weekList([path])[0];
    if (!week || week.path !== path) return { status: 400, body: { error: "path must look like events/YYYY/Www.jsonl" } };
    if (!cfg.repo) return { status: 400, body: { error: "event files: no repo is set" } };
    let limit = PARSE_LIMIT;
    if (sp.has("limit")) { limit = Number(sp.get("limit")); if (!Number.isInteger(limit) || limit < 1) return { status: 400, body: { error: "limit must be a whole number, 1 or more" } }; }
    const id = await resolveIdentity(env, cfg.identity, cfg.repo, deps, helpersFor(env));
    if (id.error) return { status: 502, body: { error: id.error } };
    const r = await readWeek(cfg, id, path, deps);
    if (r.error) return { status: 502, body: { error: r.error } };
    if (r.missing) return { status: 404, body: { error: `no such week file: ${path}` } };
    return { status: 200, body: { path, key: week.key, size: r.size, ...parseWeek(r.text, { limit, before: sp.get("before") || undefined }) } };
  }
  const [outbox, last, extra] = await Promise.all([readOutbox(env).catch(() => ack(null, [])), env.STATE.get(FLUSH_KEY, "json").catch(() => null), loadExtra(env).catch(() => ({ tokens: [] }))]);
  const body = { cfg, outbox: outboxInfo(outbox), last: last || null, identities: ["main", ...extra.tokens.map((t) => t && t.name).filter((n) => typeof n === "string")], weeks: [] };
  if (cfg.repo) {
    const id = await resolveIdentity(env, cfg.identity, cfg.repo, deps, helpersFor(env));
    const r = id.error ? id : await listWeeks(cfg, id, deps);
    if (r.error) body.weeks_error = r.error; else body.weeks = r.weeks;
  }
  return { status: 200, body };
}

// POST /admin/api/events { action: "config", on, repo, branch?, identity? } | { action: "flush" }
// A body that leaves out action, on or repo is refused (400) and changes nothing.
// -> { status, body, log? }  (log: the line for Recent admin events; admin.js writes it)
export async function eventsPost(env, b, opts = {}) {
  const body = b && typeof b === "object" && !Array.isArray(b) ? b : {};
  if (body.action === "flush") {
    const r = await eventsFlush(env, { ...opts, by: "page" });
    if (r.error) return { status: r.status || 502, body: { error: r.error } };
    if (!r.ok) return { status: 502, body: { error: (r.errors[0] && r.errors[0].error) || "event files: the flush did not finish", wrote: r.wrote, left: r.left, errors: r.errors, stopped: r.stopped } };
    return { status: 200, body: { ok: true, wrote: r.wrote, left: r.left } };
  }
  if (body.action !== "config") return { status: 400, body: { error: 'action must be "config" or "flush"' } };
  if (typeof body.on !== "boolean") return { status: 400, body: { error: "on is required: true or false" } };
  if (!has(body, "repo") || typeof body.repo !== "string") return { status: 400, body: { error: 'repo is required: "owner/name" ("" only with on: false)' } };
  let cfg;
  if (!body.repo.trim()) {
    if (body.on) return { status: 400, body: { error: "repo is required (owner/name) to turn the event files on" } };
    cfg = { ...EMPTY_CFG };
  } else {
    const v = validateEventsSettings(body);
    if (!v.ok) return { status: 400, body: { error: v.error } };
    cfg = { on: body.on, ...v.value };
  }
  if (cfg.identity !== "main") {
    const extra = await loadExtra(env);
    if (!extra.tokens.some((t) => t && t.name === cfg.identity)) return { status: 400, body: { error: `identity: no token named "${cfg.identity}" on the token page (use "main" for the main token)` } };
  }
  await env.STATE.put(EVENTS_CFG_KEY, JSON.stringify(cfg));
  return { status: 200, body: { ok: true, cfg }, log: `event files: ${cfg.on ? "ON" : "OFF"}${cfg.repo ? `, repo ${cfg.repo}, branch ${cfg.branch}, identity ${cfg.identity}` : ""}` };
}
