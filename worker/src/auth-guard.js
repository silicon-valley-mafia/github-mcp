// G9-G12 step 1 (agent review 2026-12-13, owner yes 2026-12-14): sign-in guards that must not lose a write.
// Before: login lockout counters and OAuth grants were KV read-modify-write, so
//  - 5 wrong logins from ANYONE locked the owner out for 15 minutes (one global counter);
//  - one authorization code could be exchanged twice when both requests ran at once;
//  - two refreshes at once could each rotate the token and the app kept the one that lost -> signed out.
// Now one Durable Object ("AuthGuard", single instance) serializes all of it:
//  - lockout per IP (IPv6 per /64): FAIL_MAX per window; plus a much higher limit for all addresses together;
//  - authorization codes are claimed once (atomic in DO storage);
//  - refresh rotation runs inside blockConcurrencyWhile, with a small set of valid refresh hashes (a retry that
//    lost the race keeps working) and reuse detection: a refresh token that was retired is used again -> the whole
//    sign-in ends (RFC 9700 2.2.2).
// Without the AUTH_GUARD binding (local mode, old deploys) the same logic runs on KV as before (not serialized).

import { evApply } from "./admin-events.js"; // the admin-event queue: pure steps, applied here one at a time

export const FAIL_WINDOW_MS = 15 * 60000;
export const FAIL_MAX = 5; // per address
export const FAIL_MAX_ALL = 50; // all addresses together (a wide attack still stops, but needs 10x more tries)
export const REFRESH_GRACE_MS = 2 * 60000;
const MAX_VALID = 6;
const MAX_RETIRED = 12;

// IPv4 as is; IPv6 by its /64 (one home / phone usually gets a whole /64).
export function ipKey(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (!s.includes(":")) return s.slice(0, 45);
  const parts = s.split("::");
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
  const full = parts.length > 1 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

// ---- lockout (pure, on a tiny async store {get, put, delete}) ----
async function counter(store, key, now) {
  const c = (await store.get(key)) || { n: 0, since: now };
  if (now - c.since > FAIL_WINDOW_MS) return { n: 0, since: now };
  return c;
}
export async function failCheck(store, kind, ip, now = Date.now()) {
  const a = await counter(store, `fail:${kind}:ip:${ipKey(ip)}`, now);
  const all = await counter(store, `fail:${kind}:all`, now);
  if (a.n >= FAIL_MAX) return { locked: true, retry_ms: a.since + FAIL_WINDOW_MS - now, left: 0 };
  if (all.n >= FAIL_MAX_ALL) return { locked: true, retry_ms: all.since + FAIL_WINDOW_MS - now, left: 0, all: true };
  return { locked: false, left: FAIL_MAX - a.n };
}
export async function failAdd(store, kind, ip, now = Date.now()) {
  const k = `fail:${kind}:ip:${ipKey(ip)}`, ka = `fail:${kind}:all`;
  const a = await counter(store, k, now), all = await counter(store, ka, now);
  a.n += 1; all.n += 1;
  await store.put(k, a); await store.put(ka, all);
  return { left: Math.max(0, FAIL_MAX - a.n) };
}
// A right password: this address's misses are forgiven; the all-addresses count too (the owner is in).
export async function failClear(store, kind, ip) {
  await store.delete(`fail:${kind}:ip:${ipKey(ip)}`);
  await store.delete(`fail:${kind}:all`);
}

// ---- single-use authorization codes ----
export async function claimCode(store, g, exp, now = Date.now()) {
  const k = `code:${g}`;
  if (await store.get(k)) return false;
  await store.put(k, { exp: Math.max(exp || 0, now + 60000) });
  return true;
}

// ---- refresh rotation (pure; mutates grant) ----
// grant.hashes = [{h, until}] (until 0 = valid while the sign-in lives), grant.retired = [h]. Old grants with
// refresh_hash / prev_hash / prev_until are read too.
export function rotate(grant, presented, next, now = Date.now()) {
  let hs = Array.isArray(grant.hashes) ? grant.hashes.slice() : [];
  if (!hs.length && grant.refresh_hash) {
    hs.push({ h: grant.refresh_hash, until: 0 });
    if (grant.prev_hash && grant.prev_until > now) hs.push({ h: grant.prev_hash, until: grant.prev_until });
  }
  let retired = Array.isArray(grant.retired) ? grant.retired.slice() : [];
  if (grant.prev_hash && !(grant.prev_until > now) && !retired.includes(grant.prev_hash)) retired.push(grant.prev_hash);
  for (const e of hs) if (e.until && e.until < now) retired.push(e.h);
  hs = hs.filter((e) => !(e.until && e.until < now));
  const done = () => { grant.hashes = hs; grant.retired = retired.slice(-MAX_RETIRED); grant.refresh_hash = next; delete grant.prev_hash; delete grant.prev_until; };
  const e = hs.find((x) => x.h === presented);
  if (!e) return retired.includes(presented) ? { reuse: true } : { ok: false };
  if (e.until === 0) {
    // the token in use: it and any other current one get the grace period, the new one becomes current
    for (const x of hs) if (x.until === 0) x.until = now + REFRESH_GRACE_MS;
  }
  // else: a retry with a token still in its grace period - the current one(s) stay valid (the race loser keeps working)
  hs.push({ h: next, until: 0 });
  while (hs.length > MAX_VALID) retired.push(hs.shift().h);
  done();
  return { ok: true };
}
export function hashValid(grant, h, now = Date.now()) {
  if (Array.isArray(grant.hashes) && grant.hashes.length) return grant.hashes.some((e) => e.h === h && (e.until === 0 || e.until >= now));
  return h === grant.refresh_hash || (h === grant.prev_hash && now < grant.prev_until);
}

// ---- the Durable Object ----
const memStore = (storage) => ({ get: (k) => storage.get(k), put: (k, v) => storage.put(k, v), delete: (k) => storage.delete(k) });
// G9-G12 step 2: one named lock at a time per holder, waiters served in order, a holder that never releases loses the
// lock after ttl_ms (the next waiter gets it). In memory: the object lives while it is used; a lost lock = free.
export class Locks {
  constructor() { this.m = new Map(); }
  acquire(name, ttl = LOCK_TTL_MS, wait = LOCK_WAIT_MS) {
    const l = this.m.get(name);
    if (!l) return Promise.resolve(this.grant(name, { q: [] }, ttl));
    return new Promise((res) => {
      const w = { res, ttl };
      w.t = setTimeout(() => { l.q = l.q.filter((x) => x !== w); res({ token: null, timeout: true }); }, wait);
      l.q.push(w);
    });
  }
  grant(name, l, ttl) {
    l.token = crypto.randomUUID();
    clearTimeout(l.timer);
    l.timer = setTimeout(() => this.release(name, l.token), ttl);
    this.m.set(name, l);
    return { token: l.token };
  }
  release(name, token) {
    const l = this.m.get(name);
    if (!l || l.token !== token) return false;
    clearTimeout(l.timer);
    const next = l.q.shift();
    if (next) { clearTimeout(next.t); next.res(this.grant(name, l, next.ttl)); } else this.m.delete(name);
    return true;
  }
}
export const LOCK_TTL_MS = 15000; // a save sequence (a few KV reads + writes) takes well under a second
export const LOCK_WAIT_MS = 12000;
// KV keys that are loaded, changed and saved again. "extra_tokens" (the token page) joined them 2026-12-16: an
// approval or a token taken away must count at once, not when KV has caught up (see freshDoc).
export const DOC_KEYS = ["profiles", "admin", "extra_tokens"];
// Of those, the ones that carry a version number ("version", raised by every save). For them the object's record
// is written FIRST and must succeed: a save is only reported as done when the newest version is known here.
export const DOC_VERSIONED = ["extra_tokens"];
export function docUnconfirmed(text) { try { const d = typeof text === "string" ? JSON.parse(text) : text; return !!(d && typeof d === "object" && d.unconfirmed); } catch { return false; } }
export function docVersion(text) { try { const v = Number(JSON.parse(text).version); return Number.isFinite(v) && v >= 0 ? v : 0; } catch { return 0; } }
export const DOC_FRESH_MS = 120000; // KV is consistent everywhere after ~60 s; the object's copy is only used before that
const DOC_MAX = 1500000; // SQLite object values may be 2 MB

export class AuthGuard {
  constructor(state, env) { this.state = state; this.env = env; this.store = memStore(state.storage); this.locks = new Locks(); }
  async fetch(request) {
    let b = {};
    try { b = await request.json(); } catch {}
    const now = Date.now();
    const kind = b.kind === "admin" ? "admin" : "oauth";
    if (b.op === "fail_check") return Response.json(await failCheck(this.store, kind, b.ip, now));
    if (b.op === "fail_add") return Response.json(await failAdd(this.store, kind, b.ip, now));
    if (b.op === "fail_clear") { await failClear(this.store, kind, b.ip); return Response.json({ ok: true }); }
    if (b.op === "claim_code") {
      const ok = await claimCode(this.store, String(b.g || ""), Number(b.exp) || 0, now);
      if (Math.random() < 0.05) await this.sweep(now);
      return Response.json({ ok });
    }
    if (b.op === "refresh") {
      // KV is outside the object: hold every other request until this rotation is written
      let out = { ok: false };
      await this.state.blockConcurrencyWhile(async () => { out = await refreshKV(this.env, b, now, this.store); });
      return Response.json(out);
    }
    if (b.op === "revoke") {
      // The object's own copy is the newest: KV read at the caller's edge can still show the grant from before the
      // last refresh, so the newest refresh token would not match there (seen live 2026-12-14, e2e-oauth).
      let out = { ok: false };
      await this.state.blockConcurrencyWhile(async () => { out = await revokeKV(this.env, b, this.store); });
      return Response.json(out);
    }
    if (b.op === "lock") return Response.json(await this.locks.acquire(String(b.name || ""), Math.min(Number(b.ttl_ms) || LOCK_TTL_MS, 60000), Math.min(Number(b.wait_ms) || LOCK_WAIT_MS, 25000)));
    if (b.op === "unlock") return Response.json({ ok: this.locks.release(String(b.name || ""), b.token) });
    if (b.op === "doc_get" && DOC_KEYS.includes(b.name)) {
      const d = await this.state.storage.get(`doc:${b.name}`);
      return Response.json(d && now - d.at < DOC_FRESH_MS && (d.gone || typeof d.text === "string") ? { has: true, gone: !!d.gone, text: d.text } : { has: false });
    }
    // A document with a version number of its own (the token page): what is recorded here never goes back to an
    // older version, and the record is kept for good (not only for DOC_FRESH_MS), so a reader can always tell
    // whether the KV copy it holds is at least as new. See the STATE view below for the order of the writes.
    if (b.op === "doc_now" && DOC_VERSIONED.includes(b.name)) {
      const d = await this.state.storage.get(`doc:${b.name}`);
      if (!d) return Response.json({ known: false });
      return Response.json({ known: true, ver: Number.isFinite(d.ver) ? d.ver : 0, gone: !!d.gone, age: now - d.at, ...(typeof d.text === "string" ? { text: d.text } : {}) });
    }
    if (b.op === "doc_put" && DOC_VERSIONED.includes(b.name)) {
      const key = `doc:${b.name}`;
      const old = await this.state.storage.get(key);
      const prev = old && Number.isFinite(old.ver) ? old.ver : null;
      // the KV write that should have followed did not happen: forget the text; KV counts when it shows `ver`
      if (b.revert) { await this.state.storage.put(key, { at: now, ver: Number.isFinite(b.ver) ? b.ver : 0 }); return Response.json({ ok: true }); }
      if (b.gone) { await this.state.storage.put(key, { gone: true, at: now, ver: 0 }); return Response.json({ ok: true, ver: 0, prev }); }
      if (typeof b.text !== "string") return Response.json({ ok: false, error: "no text" });
      const ver = docVersion(b.text);
      // a writer that does not hold the state lock and comes with an OLDER version started from an old copy:
      // refused, nothing is stored (a writer under the lock always started from the newest copy)
      if (!b.locked && prev !== null && ver < prev) return Response.json({ ok: false, stale: true, ver: prev });
      await this.state.storage.put(key, b.text.length <= DOC_MAX ? { text: b.text, at: now, ver } : { at: now, ver }); // too big: the version only
      return Response.json({ ok: true, ver, prev });
    }
    if (b.op === "doc_put" && DOC_KEYS.includes(b.name)) {
      if (b.gone) await this.state.storage.put(`doc:${b.name}`, { gone: true, at: now });
      else if (typeof b.text === "string" && b.text.length <= DOC_MAX) await this.state.storage.put(`doc:${b.name}`, { text: b.text, at: now });
      else await this.state.storage.delete(`doc:${b.name}`); // too big / unknown: KV only
      return Response.json({ ok: true });
    }
    // Weekly admin-event files: the queue of events not yet in the repository lives HERE (one stored value, "ev"),
    // so adding, handing a batch to a writer and taking written events out can never work from different copies.
    // The steps themselves are evApply (admin-events.js); the time and new ids are given here, not by the caller.
    if (b.op === "ev") {
      let out = { error: "bad op" };
      await this.state.blockConcurrencyWhile(async () => {
        const args = b.args && typeof b.args === "object" ? b.args : {};
        const r = evApply(await this.state.storage.get("ev"), { ...args, now: Number.isFinite(b.test_now) ? b.test_now : now, new_id: crypto.randomUUID() });
        if (r.changed) await this.state.storage.put("ev", r.state);
        out = r.out;
      });
      return Response.json(out);
    }
    return Response.json({ error: "bad op" }, { status: 400 });
  }
  async sweep(now) {
    const list = await this.state.storage.list({ prefix: "code:", limit: 200 });
    for (const [k, v] of list) if (!v || v.exp < now) await this.state.storage.delete(k);
    const gl = await this.state.storage.list({ prefix: "grant:", limit: 200 });
    for (const [k, v] of gl) if (String(k).startsWith("grant:") && (!v || (v.exp_at && v.exp_at < now))) await this.state.storage.delete(k);
  }
}

// The KV part of a refresh (inside the object, or directly without it). b = {gid, client, presented, next, ttl_s}.
// store = the object's storage: it keeps its own copy of each grant it rotated ("grant:<gid>", {grant, exp_at}),
// read before KV, because KV is eventually consistent and may still return an older grant.
async function loadGrant(env, gid, store, now) {
  if (store) {
    const c = await store.get(`grant:${gid}`);
    if (c && c.gone) return null;
    if (c && c.grant && !(c.exp_at && c.exp_at < now)) return c.grant;
  }
  return env.STATE.get(`oauth_grant:${gid}`, "json");
}
async function dropGrant(env, gid, store, now) {
  await env.STATE.delete(`oauth_grant:${gid}`);
  if (store) await store.put(`grant:${gid}`, { gone: true, exp_at: now + 30 * 86400000 });
}
export async function refreshKV(env, b, now = Date.now(), store = null) {
  const key = `oauth_grant:${b.gid}`;
  const grant = await loadGrant(env, b.gid, store, now);
  if (!grant || grant.client_id !== b.client) return { ok: false };
  const r = rotate(grant, b.presented, b.next, now);
  if (r.reuse) { await dropGrant(env, b.gid, store, now); return { ok: false, reuse: true }; }
  if (!r.ok) return { ok: false };
  grant.last_used = new Date(now).toISOString();
  if (b.idle_days !== undefined) grant.idle_days = b.idle_days;
  await env.STATE.put(key, JSON.stringify(grant), b.ttl_s > 0 ? { expirationTtl: b.ttl_s } : {});
  if (store) await store.put(`grant:${b.gid}`, { grant, exp_at: b.ttl_s > 0 ? now + b.ttl_s * 1000 : 0 });
  return { ok: true, grant };
}

// Revoke by refresh token: b = {gid, client, hash}. Checked against the newest copy, then removed everywhere.
export async function revokeKV(env, b, store = null, now = Date.now()) {
  const grant = await loadGrant(env, b.gid, store, now);
  if (!grant || grant.client_id !== b.client || !hashValid(grant, b.hash, now)) return { ok: false };
  await dropGrant(env, b.gid, store, now);
  return { ok: true };
}

// ---- callers (fall back to KV when the binding is missing) ----
function stub(env) {
  try { return env.AUTH_GUARD ? env.AUTH_GUARD.get(env.AUTH_GUARD.idFromName("auth")) : null; } catch { return null; }
}
async function call(env, body) {
  const s = stub(env);
  if (!s) return null;
  try {
    const r = await s.fetch("https://auth-guard/", { method: "POST", body: JSON.stringify(body) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
const kvStore = (env) => ({
  get: (k) => env.STATE.get(`guard:${k}`, "json"),
  put: (k, v) => env.STATE.put(`guard:${k}`, JSON.stringify(v), { expirationTtl: 3600 }),
  delete: (k) => env.STATE.delete(`guard:${k}`),
});
export const guard = {
  async check(env, kind, ip) { return (await call(env, { op: "fail_check", kind, ip })) || failCheck(kvStore(env), kind, ip); },
  async fail(env, kind, ip) { return (await call(env, { op: "fail_add", kind, ip })) || failAdd(kvStore(env), kind, ip); },
  async clear(env, kind, ip) { if (!(await call(env, { op: "fail_clear", kind, ip }))) await failClear(kvStore(env), kind, ip); },
  async claim(env, g, exp) { const r = await call(env, { op: "claim_code", g, exp }); return r ? !!r.ok : claimCode(kvStore(env), g, exp); },
  async refresh(env, b) { return (await call(env, { op: "refresh", ...b })) || refreshKV(env, b); },
  async revoke(env, b) { return (await call(env, { op: "revoke", ...b })) || revokeKV(env, b); },
};

// ---- G9-G12 step 2: the state lock ----
// Every write of "profiles" / "admin" also goes to the object (wrapState, set up once per request in index.js), and
// inside withStateLock reads of those keys come from the object's copy while it is fresher than KV can be. So two saves
// never interleave, and a save can't be undone by a later save that started from an older KV copy.
function view(env, raw, locked, notes = []) {
  const typed = (text, o) => {
    if (text === null || text === undefined) return null;
    const t = typeof o === "string" ? o : o && o.type;
    return t === "json" ? JSON.parse(text) : text;
  };
  return new Proxy(raw, {
    get(t, p) {
      if (p === "get") return async (k, o) => {
        if (locked && DOC_VERSIONED.includes(k)) {
          // the newer of the object's copy and KV (KV is newer after a save the object could not record)
          const d = await call(env, { op: "doc_get", name: k });
          if (d && d.has && d.gone) return null;
          const kvText = await t.get(k);
          if (d && d.has && typeof d.text === "string") {
            const kv = typeof kvText === "string" ? docVersion(kvText) : -1, ob = docVersion(d.text);
            if (!(kv > ob || (kv === ob && docUnconfirmed(kvText)))) return typed(d.text, o);
          }
          return typed(kvText, o);
        }
        if (locked && DOC_KEYS.includes(k)) {
          const d = await call(env, { op: "doc_get", name: k });
          if (d && d.has) return d.gone ? null : typed(d.text, o);
        }
        return t.get(k, o);
      };
      if (p === "put") return async (k, v, o) => {
        if (DOC_VERSIONED.includes(k)) {
          // B1 (re-review of PR #435): first the object, then KV: "saved" normally means the object knows this
          // version. If KV then fails, the object is told to forget the text again.
          const r = await call(env, { op: "doc_put", name: k, text: typeof v === "string" ? v : null, locked: !!locked });
          if (r && r.ok) {
            try { await t.put(k, v, o); } catch (e) { await call(env, { op: "doc_put", name: k, revert: true, ver: r.prev === null || r.prev === undefined ? 0 : r.prev }); throw e; }
            return;
          }
          // The object did not take it (it cannot be reached, or it holds a newer version). The save is NOT
          // refused - it goes to KV as it always did - but the document is marked "unconfirmed" inside itself
          // (no extra KV key). Readers that decide about credentials for the event files use no token of the
          // token page while that mark is there and the object does not know this version (tokenPageNow in
          // admin-events-routes.js); the next save that reaches the object writes the document without the mark.
          let text = v;
          try { const d = JSON.parse(v); if (d && typeof d === "object" && !Array.isArray(d)) { d.unconfirmed = { at: new Date().toISOString(), why: r && r.stale ? "older" : "unreachable" }; text = JSON.stringify(d); } } catch {}
          await t.put(k, text, o);
          if (!notes.includes(k)) notes.push(k);
          return;
        }
        await t.put(k, v, o);
        if (DOC_KEYS.includes(k)) await call(env, { op: "doc_put", name: k, text: typeof v === "string" ? v : null });
      };
      if (p === "delete") return async (k) => {
        if (DOC_VERSIONED.includes(k)) {
          await call(env, { op: "doc_put", name: k, gone: true, locked: !!locked }); // not reached: the delete still happens, as before
          await t.delete(k);
          return;
        }
        await t.delete(k);
        if (DOC_KEYS.includes(k)) await call(env, { op: "doc_put", name: k, gone: true });
      };
      const v = t[p];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}
function derive(env, raw, locked) {
  const e = Object.create(env); // bindings, secrets and settings stay on the prototype
  e.__docNotes = Array.isArray(env.__docNotes) ? env.__docNotes : []; // per request: documents saved "unconfirmed" (see the put below)
  e.STATE = view(env, raw, locked, e.__docNotes);
  e.__rawState = raw;
  e.__stateLocked = locked;
  return e;
}
export function wrapState(env) {
  if (!env || !env.STATE || !env.AUTH_GUARD || env.__rawState) return env;
  return derive(env, env.STATE, false);
}
export async function withStateLock(env, fn) {
  if (!env || !env.STATE || !env.AUTH_GUARD || env.__stateLocked) return fn(env); // no object, or already held
  const raw = env.__rawState || env.STATE;
  const got = await call(env, { op: "lock", name: "state" });
  const token = got && got.token;
  try { return await fn(derive(env, raw, true)); } // a timed-out wait runs anyway (as before step 2), reads still fresh
  finally { if (token) await call(env, { op: "unlock", name: "state", token }); }
}
// Phase 0b (gaAA01 review S3): a named lock OTHER than "state" (agent sign-ins never wait on it). Used to keep the
// admin page's slow saves (GitHub variables, runner calls) in order with each other.
export async function withNamedLock(env, name, fn, ttl_ms = 60000, wait_ms = 25000) {
  if (!env || !env.AUTH_GUARD || name === "state") return fn(env);
  const got = await call(env, { op: "lock", name, ttl_ms, wait_ms });
  const token = got && got.token;
  try { return await fn(env); }
  finally { if (token) await call(env, { op: "unlock", name, token }); }
}
export const clientIp = (request) => request.headers.get("cf-connecting-ip") || "unknown";

// What the object knows about a DOC_VERSIONED document, read WITHOUT the state lock (one call to the object).
// -> { known: false }                         never written through the object
//    { known: true, ver, gone, age, text? }   the newest version it recorded (text is missing when the document
//                                             was too big to keep, or when the KV write after it failed)
//    { local: true }                          no AUTH_GUARD binding (local mode): there is only KV
//    null                                     the object did not answer: nobody can tell what the newest version
//                                             is (callers that decide about credentials must refuse)
export async function freshDoc(env, name) {
  if (!env || !env.AUTH_GUARD) return { local: true };
  const d = await call(env, { op: "doc_now", name });
  return d && typeof d.known === "boolean" ? d : null;
}

// A document that was saved "unconfirmed" (the object could not record it): hand it to the object now, without
// the mark. -> true when the object then knows this version (it refuses an older one than it has).
export async function confirmDoc(env, name, doc) {
  if (!env || !env.AUTH_GUARD || !DOC_VERSIONED.includes(name) || !doc || typeof doc !== "object") return false;
  const { unconfirmed, ...rest } = doc;
  const r = await call(env, { op: "doc_put", name, text: JSON.stringify(rest) });
  return !!(r && r.ok);
}

// ---- weekly admin-event files: the queue ----
// evCall(env, args) -> the step's answer, or null when the queue could not be reached (the caller tries again
// later; nothing is taken as done). With the AUTH_GUARD binding every step runs inside the object. Without it
// (local mode, tests) the same steps run on a copy in this isolate's memory: no KV key, not kept across restarts.
let evMem = new WeakMap();
export function _resetEvMemory() { evMem = new WeakMap(); }
export async function evCall(env, args, testNow) {
  if (!env) return null;
  if (env.AUTH_GUARD) return call(env, { op: "ev", args, ...(Number.isFinite(testNow) ? { test_now: testNow } : {}) });
  const key = env.__rawState || env.STATE;
  if (!key || typeof key !== "object") return null;
  try {
    const r = evApply(evMem.get(key), { ...args, now: Number.isFinite(testNow) ? testNow : Date.now(), new_id: crypto.randomUUID() });
    if (r.changed) evMem.set(key, r.state);
    return JSON.parse(JSON.stringify(r.out));
  } catch { return null; }
}
