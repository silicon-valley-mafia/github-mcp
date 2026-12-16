// Weekly admin-event files: the wiring (admin-events-routes.js, the queue in the AuthGuard object, the hooks in
// admin.js / index.js). GitHub is an in-memory contents API with real git blob shas; nothing talks to the network.
// Fix round 1 (gaOA01 review of PR #435): B1-B5, S7-S13 each have tests here; the card is in ...-wire-page.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, generateKeyPairSync } from "node:crypto";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex, adminLockFree } from "../src/admin.js";
import { EVENTS_CFG_KEY, FLUSH_GAP_MS, DRAIN_MAX_CALLS, DRAIN_MAX_WEEKS, WEEK_FILE_MAX, queueEvents, eventsIdle, eventsTick, eventsFlush, loadEventsCfg, normEventsCfg, newEventId, _resetEventsMemory, REPLAY_GAP_MS } from "../src/admin-events-routes.js";
import { evApply, evInit, isId, scrubEvent, OUTBOX_MAX } from "../src/admin-events.js";
import { AuthGuard, evCall } from "../src/auth-guard.js";
import { sealToken } from "../src/extra-tokens.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const PAT = "main-pat-value-that-must-never-leak", EXTRA = "extra-pat-value-0123456789", REPO = "owner1/config";
const ctx = { waitUntil() {} };

// KV that counts and can fail: fail(key, op) -> true makes that call throw.
function kv() {
  const m = new Map();
  const k = { m, fail: () => false, puts: [], gets: [],
    async get(key, t) { k.gets.push(key); if (k.fail(key, "get")) throw new Error("KV get failed"); const v = m.get(key); return v === undefined ? null : (t === "json" || (t && t.type === "json") ? JSON.parse(v) : v); },
    async put(key, v) { if (k.fail(key, "put")) throw new Error("KV put failed"); k.puts.push(key); m.set(key, v); },
    async delete(key) { m.delete(key); } };
  return k;
}
// The real AuthGuard class on an in-memory storage. down = true: the object cannot be reached; hang: never answers.
function guard(STATE) {
  const storage = new Map();
  let chain = Promise.resolve();
  const state = { storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { storage.delete(k); }, list: async () => storage },
    blockConcurrencyWhile: (fn) => (chain = chain.then(fn, fn)) };
  const obj = new AuthGuard(state, { STATE });
  const g = { storage, down: false, hang: false, ops: [],
    idFromName: () => "auth",
    get: () => ({ fetch: async (u, init) => { let b = {}; try { b = JSON.parse(init.body); } catch {} g.ops.push(b.op === "ev" ? "ev:" + (b.args && b.args.op) : b.op);
      if (b.op === "ev" && g.hang) await new Promise(() => {}); if (b.op === "ev" && g.down) throw new Error("object down"); return obj.fetch(new Request(u, init)); } }) };
  return g;
}
const queue = (env) => evInit(env.AUTH_GUARD.storage.get("ev"));
const texts = (env) => queue(env).items.map((e) => e.text);
async function raw(env, path, { method = "POST", body, cookie, hdr = true } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; if (hdr) h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await r.clone().text();
  let d = null; try { d = JSON.parse(text); } catch {}
  return { s: r.status, d, text };
}
async function setup({ withGuard = true } = {}) {
  _resetMemory(); _resetEventsMemory();
  const STATE = kv();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE, ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", ...(withGuard ? { AUTH_GUARD: guard(STATE) } : {}) };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  await eventsIdle();
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
const adminOf = (env) => JSON.parse(env.STATE.m.get("admin"));
const cfgOf = (env) => JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY) || "null");
const others = (env) => JSON.stringify([...env.STATE.m.entries()].filter(([k]) => k !== "admin").sort());
const CFG = { action: "config", on: true, repo: REPO, branch: "main", identity: "main" };
const save = (env, cookie, more = {}) => raw(env, "/admin/api/events", { body: { ...CFG, ...more }, cookie });
const flush = (env, cookie) => raw(env, "/admin/api/events", { body: { action: "flush", rev: cfgOf(env).rev }, cookie });
const timer = async (env, cookie, minutes) => { const r = await raw(env, "/admin/api/timer", { body: { minutes }, cookie }); await eventsIdle(); return r; };

// An in-memory GitHub: repos with one branch each, the contents API (list / raw read / PUT with sha, real git
// blob shas and sizes) + App sign-in. Hooks: onPut (before a PUT lands), onRaw (change what a raw read returns).
const blobSha = (buf) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
function github({ repos = [REPO], branch = "main", status = 0, account = "owner1", inst = 77 } = {}) {
  const g = { files: new Map(), calls: [], auth: [], commits: [], bodies: [], status, onPut: null, onRaw: null, putStatus: null, account, inst };
  const res = (code, obj, h = {}) => new Response(obj === null ? null : JSON.stringify(obj), { status: code, headers: { "content-type": "application/json", ...h } });
  g.set = (repo, path, text) => g.files.set(`${repo}:${path}`, Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8"));
  g.text = (repo, path) => { const b = g.files.get(`${repo}:${path}`); return b ? b.toString("utf8") : null; };
  g.paths = (repo) => [...g.files.keys()].filter((k) => k.startsWith(repo + ":")).map((k) => k.slice(repo.length + 1)).sort();
  g.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    const method = init.method || "GET";
    const hdr = new Headers(init.headers || {});
    if (url.hostname !== "api.github.com") return res(404, {});
    g.calls.push(`${method} ${url.pathname}`);
    g.auth.push(hdr.get("authorization") || "");
    if (g.status) return res(g.status, { message: "refused by the test" });
    const p = decodeURIComponent(url.pathname);
    if (p === "/app/installations/" + g.inst + "/access_tokens" && method === "POST") { g.bodies.push(JSON.parse(init.body)); return res(201, { token: "ghs_installationtoken" + g.bodies.length + "x0123456789abcdef", expires_at: new Date(Date.now() + 3600000).toISOString() }); }
    const m = /^\/repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(p);
    if (!m || !repos.includes(m[1])) return res(404, { message: "Not Found" });
    const repo = m[1], rest = m[2] || "";
    if (rest === "installation") return res(200, { id: g.inst, account: { login: g.account } });
    if (rest === `branches/${branch}`) return res(200, { name: branch });
    if (rest === "") return res(200, { full_name: repo });
    if (!rest.startsWith("contents/")) return res(404, { message: "Not Found" });
    const path = rest.slice("contents/".length), k = `${repo}:${path}`;
    if (method === "PUT") {
      const b = JSON.parse(init.body);
      if (g.onPut) { const f = g.onPut; g.onPut = null; await f(path, repo); }
      if (g.putStatus) return res(g.putStatus.code, { message: g.putStatus.message });
      const old = g.files.get(k);
      if (old && b.sha !== blobSha(old)) return res(409, { message: `${path} does not match ${b.sha}` });
      if (!old && b.sha) return res(409, { message: "sha does not match" });
      if (b.branch !== branch) return res(404, { message: "Branch not found" });
      g.files.set(k, Buffer.from(b.content, "base64"));
      g.commits.push(`${repo}: ${b.message}`);
      return res(old ? 200 : 201, { content: { path } });
    }
    if (url.searchParams.get("ref") !== branch) return res(404, { message: "No commit found for the ref" });
    const f = g.files.get(k);
    if (f) {
      if (!/raw/.test(hdr.get("accept") || "")) return res(200, { type: "file", path, sha: blobSha(f), size: f.length });
      const out = g.onRaw ? g.onRaw(path, f) : f;
      return new Response(out, { status: 200 });
    }
    const kids = new Map();
    for (const [fk, v] of g.files) if (fk.startsWith(k + "/")) {
      const tail = fk.slice(k.length + 1), name = tail.split("/")[0];
      kids.set(name, tail.includes("/") ? { type: "dir", name, path: `${path}/${name}` } : { type: "file", name, path: `${path}/${name}`, sha: blobSha(v), size: v.length });
    }
    return kids.size ? res(200, [...kids.values()]) : res(404, { message: "Not Found" });
  };
  return g;
}
const realFetch = globalThis.fetch;
test.beforeEach(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });
const linesOf = (text) => text.replace(/^\ufeff/, "").trim().split("\n").map((l) => JSON.parse(l));
const ev = (i, at) => ({ id: "ev-test-" + String(i).padStart(4, "0"), at: at || new Date(Date.UTC(2026, 11, 16, 10, 0, i)).toISOString(), text: "event " + i });

// ---------------------------------------------------------------- 1. receipts and the queue (B2, B3, S7)

test("receipt: every log line has an id; the queue takes the same events, in order; an admin save adds no KV write", async () => {
  const { env, cookie } = await setup();
  const log0 = adminOf(env).log;
  assert.ok(log0.some((e) => /^login ok/.test(e.what)) && log0.some((e) => /^enabled by workflow/.test(e.what)), "s.log as before");
  for (const e of log0) { assert.deepEqual(Object.keys(e).sort(), ["at", "id", "what"]); assert.ok(isId(e.id), e.id); }
  assert.equal(new Set(log0.map((e) => e.id)).size, log0.length, "ids are unique");
  const q = queue(env);
  assert.deepEqual(q.items.map((e) => [e.id, e.at, e.text]), [...log0].reverse().map((e) => [e.id, e.at, e.what]), "same events, oldest first, same ids and times");
  assert.deepEqual(q.items.map((e) => e.seq), q.items.map((_, i) => i + 1));
  // S7: one everyday save = exactly the KV writes it made before (the admin doc), and no events key anywhere
  env.STATE.puts.length = 0; env.STATE.gets.length = 0;
  assert.equal((await timer(env, cookie, 60)).s, 200);
  assert.deepEqual(env.STATE.puts, ["admin"], "KV writes of the save");
  assert.equal(env.STATE.gets.filter((k) => /event/.test(k)).length, 0, "no events KV read either");
  assert.deepEqual([...env.STATE.m.keys()].filter((k) => /event|outbox/.test(k)), [], "no events / outbox key in KV");
  assert.match(texts(env).at(-1), /^auto-off timer set/);
  const doc = adminOf(env);
  assert.deepEqual(Object.keys(doc).filter((k) => /outbox|events/i.test(k)), [], "nothing about the queue inside the admin doc");
  assert.ok(doc.log.length <= 50);
  // a save that logs nothing makes no call to the queue at all
  const ops = env.AUTH_GUARD.ops.filter((o) => o === "ev:add").length;
  queueEvents(env, adminOf(env)); await eventsIdle();
  assert.equal(env.AUTH_GUARD.ops.filter((o) => o === "ev:add").length, ops, "nothing new -> no call");
});

test("queue: an event is taken once by its id, scrubbed, built from id / at / text only; cap 500", async () => {
  let st = evInit(null);
  const step = (op) => { const r = evApply(st, { now: 1000, new_id: "claim-" + Math.random().toString(36).slice(2, 10), ...op }); st = r.state; return r; };
  const a = step({ op: "add", events: [{ id: "abcdef-1", at: "2026-12-16T10:00:00Z", text: "token added ghp_abcdefghijklmnopqrstuvwxyz0123456789 password=hunter2 commit 0123456789abcdef0123456789abcdef01234567", extra: "x", seq: 99, cookie: "gm_admin=1" }] });
  assert.equal(a.out.added, 1);
  assert.deepEqual(Object.keys(st.items[0]).sort(), ["at", "id", "seq", "text"], "only the allow-listed fields are stored");
  assert.equal(st.items[0].seq, 1, "the queue gives the number, not the caller");
  assert.doesNotMatch(st.items[0].text, /ghp_|hunter2/);
  assert.match(st.items[0].text, /0123456789abcdef0123456789abcdef01234567/, "a commit id stays");
  const again = step({ op: "add", events: [{ id: "abcdef-1", at: "2026-12-16T10:00:00Z", text: "other text" }] });
  assert.equal(again.out.added, 0); assert.equal(again.changed, false, "the same id again: nothing stored");
  for (const bad of [null, 1, { id: "short" }, { id: "ok-id-123", at: "not a time" }, { at: "2026-12-16T10:00:00Z", text: "no id" }, { id: "bad id !!", at: "2026-12-16T10:00:00Z" }]) assert.equal(step({ op: "add", events: [bad] }).out.added, 0, JSON.stringify(bad));
  // taken out by a flush, offered again later (an older copy of the admin log): still not added
  step({ op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
  const c = step({ op: "claim", rev: 1, by: "page" });
  step({ op: "done", claim: c.out.claim, ids: ["abcdef-1"], result: { ok: true } });
  assert.equal(st.items.length, 0);
  assert.equal(step({ op: "add", events: [{ id: "abcdef-1", at: "2026-12-16T10:00:00Z", text: "x" }] }).out.added, 0, "remembered after it left the queue");
  for (let i = 0; i < OUTBOX_MAX + 5; i += 200) step({ op: "add", events: Array.from({ length: 200 }, (_, j) => ev(i + j)) });
  assert.equal(st.items.length, OUTBOX_MAX);
  assert.equal(st.dropped, 100, "the oldest are dropped and counted");
  assert.equal(st.items.at(-1).seq, st.seq);
});

test("B3: the queue cannot be reached during a save -> the save works, s.log is written, and the events arrive with the next save", async () => {
  const { env, cookie } = await setup();
  const before = queue(env).items.length;
  env.AUTH_GUARD.down = true;
  const r = await raw(env, "/admin/api/timer", { body: { minutes: 30 }, cookie });
  assert.equal(r.s, 200, "the save itself: " + r.text);
  assert.match(adminOf(env).log[0].what, /^auto-off timer set/, "s.log is written");
  assert.ok(adminOf(env).expires_at, "the timer itself was saved");
  const lostId = adminOf(env).log[0].id;
  // the page says so instead of showing "nothing is waiting"
  const g = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(g.s, 200);
  assert.equal(g.d.outbox, null);
  assert.equal(typeof g.d.outbox_error, "string");
  await eventsIdle(); // the background offer tried 4 times and gave up
  assert.equal(queue(env).items.length, before, "not in the queue yet");
  env.AUTH_GUARD.down = false;
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "still logged in");
  // the next save offers the whole log again: the missed event is picked up, once
  assert.equal((await timer(env, cookie, null)).s, 200);
  const ids = queue(env).items.map((e) => e.id);
  assert.ok(ids.includes(lostId), "the event of the failed offer is in the queue now");
  assert.equal(ids.filter((x) => x === lostId).length, 1);
  assert.equal(queue(env).items.length, before + 2);
  // a page load alone picks up a missed event too
  env.AUTH_GUARD.down = true;
  await raw(env, "/admin/api/timer", { body: { minutes: 15 }, cookie });
  await eventsIdle();
  env.AUTH_GUARD.down = false;
  const g2 = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(g2.d.outbox.count, before + 3);
  assert.equal(g2.d.outbox.unqueued, 0);
});

test("B3: a queue that never answers does not hold up the save, and does not block the saves after it", async () => {
  const { env, cookie } = await setup();
  env.AUTH_GUARD.hang = true;
  const t0 = Date.now();
  const r = await raw(env, "/admin/api/timer", { body: { minutes: 30 }, cookie });
  assert.equal(r.s, 200);
  assert.ok(Date.now() - t0 < 2000, "the save did not wait for the queue");
  env.AUTH_GUARD.hang = false;
  const n = queue(env).items.length;
  await raw(env, "/admin/api/timer", { body: { minutes: null }, cookie }); // not chained behind the hanging offer
  for (let i = 0; i < 100 && queue(env).items.length < n + 2; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(queue(env).items.length, n + 2, "both events arrived while the first offer still hangs");
  _resetEventsMemory();
});

test("without the AuthGuard object (local mode): the queue is in memory, the routes work, and nothing is written to KV for it", async () => {
  const { env, cookie } = await setup({ withGuard: false });
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.puts.length = 0;
  await timer(env, cookie, 60);
  assert.deepEqual(env.STATE.puts, ["admin"]);
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const n = (await evCall(env, { op: "info" })).count;
  assert.ok(n >= 4);
  const f = await flush(env, cookie);
  assert.equal(f.s, 200, f.text);
  assert.equal(f.d.left, 0);
  assert.equal(linesOf(g.text(REPO, f.d.wrote[0])).length, n);
  assert.deepEqual([...env.STATE.m.keys()].sort(), [...new Set(["admin", EVENTS_CFG_KEY, ...[...env.STATE.m.keys()].filter((k) => !/event|outbox/.test(k))])].sort(), "events_cfg is the only events key in KV");
});

test("source pins: logEvent writes s.log (LOG_MAX) with an id; saveState saves the doc before the queue is offered", () => {
  const adm = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.ok(adm.includes('function logEvent(s, what) { const e = { at: new Date().toISOString(), what, id: newEventId() }; s.log = [e, ...(s.log || [])].slice(0, LOG_MAX); notePending(s, e); }'));
  assert.ok(adm.includes('async function saveState(env, s) { prunePending(s); await env.STATE.put("admin", JSON.stringify(s)); queueEvents(env, s); }'));
  assert.match(adm, /const LOG_MAX = 50;/);
  assert.ok(isId(newEventId()) && newEventId() !== newEventId());
});

// ---------------------------------------------------------------- 2. settings (S12) and the route contract

test("settings: default is off; a broken stored value reads as off; a READ ERROR is 'unavailable', never 'off'", async () => {
  const env = { STATE: kv() };
  assert.deepEqual(await loadEventsCfg(env), { on: false, repo: "", branch: "main", identity: "main", rev: 0 });
  for (const bad of [null, 1, "x", [], { on: true }, { on: true, repo: "not a repo" }, { on: true, repo: "a/b", branch: "../x" }]) assert.equal(normEventsCfg(bad).on, false, JSON.stringify(bad));
  assert.deepEqual(normEventsCfg({ on: true, repo: "a/b", rev: 3 }), { on: true, repo: "a/b", branch: "main", identity: "main", rev: 3 });
  assert.equal(normEventsCfg({ on: "yes", repo: "a/b" }).on, false, "on must be exactly true");
  // once the queue knows the settings, KV is not asked again (the queue is where they live)
  env.STATE.fail = () => true;
  assert.equal((await loadEventsCfg(env)).unavailable, undefined);
  // a queue that has none + KV that cannot be read: unavailable, never "off"
  const env2 = { STATE: kv() };
  env2.STATE.fail = () => true;
  const c = await loadEventsCfg(env2);
  assert.equal(c.unavailable, true);
});

test("S12: settings that cannot be read -> 503 for GET, save and flush; the stored settings are not replaced by defaults", async () => {
  const { env, cookie } = await setup();
  assert.equal((await save(env, cookie)).s, 200);
  const stored = env.STATE.m.get(EVENTS_CFG_KEY);
  // KV alone unreadable: the settings live in the queue, everything still works from there
  env.STATE.fail = (k, op) => k === EVENTS_CFG_KEY && op === "get";
  const ok = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(ok.s, 200); assert.equal(ok.d.cfg.repo, REPO);
  // the queue does not answer AND KV cannot be read: nothing is known
  env.AUTH_GUARD.down = true;
  const g = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(g.s, 503); assert.equal(g.d.unavailable, true); assert.equal("cfg" in g.d, false, "no default settings are shown");
  for (const body of [{ action: "config", on: false, repo: "" }, { action: "config", on: true, repo: "other/repo" }, { action: "flush", rev: 1 }]) {
    const r = await raw(env, "/admin/api/events", { body, cookie });
    assert.equal(r.s, 503, JSON.stringify(body));
  }
  assert.equal(await eventsTick(env), "unavailable", "cron: it writes nowhere");
  // the queue does not answer, KV can be read: the copy is shown (marked), but nothing can be changed or written
  env.STATE.fail = () => false;
  const copy = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(copy.s, 200); assert.equal(copy.d.cfg.repo, REPO); assert.equal(copy.d.cfg_unconfirmed, true); assert.equal(copy.d.outbox, null);
  for (const body of [{ action: "config", on: false, repo: "" }, { action: "config", on: true, repo: "other/repo" }, { action: "flush", rev: 1 }]) {
    const r = await raw(env, "/admin/api/events", { body, cookie });
    assert.equal(r.s, 503, JSON.stringify(body));
  }
  assert.equal(env.STATE.m.get(EVENTS_CFG_KEY), stored, "the good settings are still there");
  env.AUTH_GUARD.down = false;
  assert.ok(queue(env).items.length > 0 && queue(env).claim === null, "nothing claimed, nothing lost");
  assert.equal(queue(env).cfg.repo, REPO); assert.equal(queue(env).cfg.rev, 1);
});

test("contract: /admin/api/events needs a session (401), POST needs x-admin + JSON (400), page off -> 404", async () => {
  const { env, cookie } = await setup();
  assert.equal((await raw(env, "/admin/api/events", { method: "GET" })).s, 401);
  assert.equal((await raw(env, "/admin/api/events", { body: CFG })).s, 401);
  assert.equal((await raw(env, "/admin/api/events", { body: CFG, cookie, hdr: false })).s, 400);
  assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false);
  _resetMemory();
  const off = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", STATE: kv() };
  assert.equal((await raw(off, "/admin/api/events", { method: "GET" })).s, 404);
  assert.equal((await raw(off, "/admin/api/events", { body: CFG })).s, 404);
});

test("contract: POST with a missing or wrong field -> 400 {error}; nothing stored changes; a wrong name is never repeated", async () => {
  const { env, cookie } = await setup();
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const before = others(env), log = adminOf(env).log.length, q = JSON.stringify(queue(env));
  const SENT = "sentinel-name-zzz";
  const bad = [{}, { action: "__nope__" }, { on: true, repo: REPO }, { action: "config" }, { action: "config", repo: REPO }, { action: "config", on: true },
    { action: "config", on: "true", repo: REPO }, { action: "config", on: true, repo: "" }, { action: "config", on: true, repo: "   " }, { action: "config", on: true, repo: "no-slash" },
    { action: "config", on: true, repo: ["a/b"] }, { action: "config", on: true, repo: REPO, branch: "../evil" }, { action: "config", on: true, repo: REPO, branch: 5 },
    { action: "config", on: true, repo: REPO, identity: "no such token!" }, { action: "config", on: true, repo: REPO, identity: SENT }, { action: ["flush"] }, [],
    { action: "flush", rev: "1" }, { action: "flush", rev: -1 }, { action: "flush", rev: 99 }];
  for (const b of bad) {
    const r = await raw(env, "/admin/api/events", { body: b, cookie });
    assert.equal(r.s, 400, JSON.stringify(b) + " -> " + r.text);
    assert.equal(typeof r.d.error, "string");
    assert.equal(r.text.includes(SENT), false, "B4: the answer does not repeat what was sent");
  }
  await eventsIdle();
  assert.equal(others(env), before, "settings and every other key unchanged");
  assert.equal(adminOf(env).log.length, log, "no event logged for a refused request");
  assert.equal(JSON.stringify(queue(env)), q, "the queue is untouched (no claim, nothing taken out)");
  assert.deepEqual(cfgOf(env), { on: true, repo: REPO, branch: "main", identity: "main", rev: 1 });
});

test("settings: save, defaults, off, clear; rev counts changes; an unchanged save writes nothing and logs nothing (S7)", async () => {
  const { env, cookie } = await setup();
  const g0 = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(g0.s, 200);
  for (const k of ["cfg", "outbox", "last", "identities", "weeks", "limits"]) assert.ok(k in g0.d, "GET key " + k);
  assert.deepEqual(g0.d.cfg, { on: false, repo: "", branch: "main", identity: "main", rev: 0 });
  assert.deepEqual(g0.d.weeks, []);
  assert.deepEqual(g0.d.identities, ["main"]);
  assert.equal(g0.d.outbox.count, queue(env).items.length);
  assert.equal(g0.d.outbox.unqueued, 0);
  const r = await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: ` ${REPO} `, branch: "refs/heads/history" }, cookie });
  assert.equal(r.s, 200, r.text);
  assert.deepEqual(r.d, { ok: true, cfg: { on: true, repo: REPO, branch: "history", identity: "main", rev: 1 } });
  assert.match(adminOf(env).log[0].what, /^event files: ON, repo owner1\/config, branch history, identity main$/);
  await eventsIdle();
  env.STATE.puts.length = 0;
  const logN = adminOf(env).log.length;
  const same = await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, branch: "history", identity: "main" }, cookie });
  assert.equal(same.s, 200); assert.equal(same.d.unchanged, true); assert.equal(same.d.cfg.rev, 1);
  assert.deepEqual(env.STATE.puts, [], "an unchanged save: no KV write at all");
  assert.equal(adminOf(env).log.length, logN, "and no log line");
  const off = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: REPO }, cookie });
  assert.deepEqual(off.d.cfg, { on: false, repo: REPO, branch: "main", identity: "main", rev: 2 });
  assert.match(adminOf(env).log[0].what, /\(was owner1\/config, branch history; waiting events go to the new place\)$/);
  const clear = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: "" }, cookie });
  assert.deepEqual(clear.d.cfg, { on: false, repo: "", branch: "main", identity: "main", rev: 3 });
  assert.match(adminOf(env).log[0].what, /^event files: OFF$/);
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "no new login asked");
});

test("lock-free: POST /admin/api/events skips the state lock (admin-slow lock); it is in the one pinned list", async () => {
  const rq = (path, body, h = {}, method = "POST") => new Request("https://x" + path, { method, headers: { "content-type": "application/json", "x-admin": "1", ...h }, body: method === "GET" ? undefined : JSON.stringify(body) });
  assert.equal(await adminLockFree(rq("/admin/api/events", { action: "flush", rev: 1 }), "/admin/api/events"), true);
  assert.equal(await adminLockFree(rq("/admin/api/events", CFG), "/admin/api/events"), true);
  assert.equal(await adminLockFree(rq("/admin/api/events", CFG, { "x-admin": "" }), "/admin/api/events"), false, "no page header -> locked path (which refuses it)");
  assert.equal(await adminLockFree(rq("/admin/api/events", null, {}, "GET"), "/admin/api/events"), false);
  assert.equal(await adminLockFree(rq("/admin/api/eventsx", CFG), "/admin/api/eventsx"), false);
  const adm = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(adm, /const LOCK_FREE_PATHS = new Set\(\["\/admin\/api\/listed", "\/admin\/api\/runner-settings", "\/admin\/api\/repos", "\/admin\/api\/wake", "\/admin\/api\/events"\]\);/, "the ONE lock-free list");
  assert.doesNotMatch(adm, /LOCK_FREE_EVENTS/);
  const body = adm.slice(adm.indexOf('path === "/admin/api/events" && request.method === "POST"'), adm.indexOf("// #135 status panel"));
  assert.ok(body.length > 50 && body.length < 600);
  assert.match(body, /await logLocked\(env, r\.log\)/, "its event line takes the state lock only for its own write");
  assert.doesNotMatch(body, /saveState\(env, s\)/, "never saves the admin doc it read without the lock");
});

// ---------------------------------------------------------------- 3. writing and reading

test("flush: writes the waiting events to the week file (lines carry the id), takes them out by id, no KV write; GET lists and reads", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await raw(env, "/admin/api/events", { body: { action: "flush", rev: 0 }, cookie })).s, 400, "no repository set yet");
  assert.equal(g.calls.length, 0);
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const waiting = queue(env).items;
  assert.ok(waiting.length >= 3);
  env.STATE.puts.length = 0;
  const r = await flush(env, cookie);
  assert.equal(r.s, 200, r.text);
  assert.deepEqual(Object.keys(r.d).sort(), ["job", "left", "more", "ok", "wrote"]);
  assert.equal(r.d.left, 0);
  assert.equal(r.d.wrote.length, 1);
  assert.deepEqual(env.STATE.puts, [], "S7: a flush writes nothing to KV");
  const path = r.d.wrote[0];
  assert.match(path, /^events\/\d{4}\/W\d{2}\.jsonl$/);
  assert.deepEqual(linesOf(g.text(REPO, path)), waiting.map((e) => ({ at: e.at, text: e.text, seq: e.seq, id: e.id })), "one JSON line per event: at, text, seq, id");
  assert.match(g.commits[0], /^owner1\/config: admin events \d{4}-W\d{2}$/);
  assert.ok(g.auth.every((a) => a === `Bearer ${PAT}`), "the main token is used");
  const q = queue(env);
  assert.equal(q.items.length, 0);
  assert.equal(q.claim, null, "the claim is given back");
  assert.equal(q.seq, waiting.at(-1).seq, "the counter is kept");
  assert.equal(q.last.ok, true); assert.equal(q.last.by, "page"); assert.deepEqual(q.last.wrote, [path]); assert.equal(q.last.dest, REPO + "@main");
  // again: nothing to write, no GitHub call
  const n = g.calls.length;
  const again = await flush(env, cookie);
  assert.deepEqual(again.d, { ok: true, wrote: [], left: 0, more: false });
  assert.equal(g.calls.length, n);
  // list
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(list.s, 200);
  assert.deepEqual(list.d.weeks.map((w) => w.path), [path]);
  assert.equal(list.d.cfg.on, true);
  assert.equal(list.d.last.ok, true);
  assert.equal(list.d.outbox.count, 0);
  // one week, newest first, paged
  const p1 = await raw(env, `/admin/api/events?path=${encodeURIComponent(path)}&limit=2`, { method: "GET", cookie });
  assert.equal(p1.s, 200, p1.text);
  assert.equal(p1.d.path, path);
  assert.equal(p1.d.rev, 1);
  assert.equal(p1.d.total, waiting.length);
  assert.equal(p1.d.events.length, 2);
  assert.deepEqual(Object.keys(p1.d.events[0]).sort(), ["at", "seq", "text"]);
  assert.equal(p1.d.events[0].seq, waiting.at(-1).seq, "newest first");
  assert.equal(p1.d.more, true);
  const p2 = await raw(env, `/admin/api/events?path=${encodeURIComponent(path)}&limit=2&before=${encodeURIComponent(p1.d.next)}`, { method: "GET", cookie });
  assert.equal(p2.d.events[0].seq, waiting.at(-3).seq, "the next page goes on where the first ended");
  for (const bad of ["events/2026/W99.jsonl", "../admin", "events/2026/W51.jsonl/x", "", "/events/2026/W51.jsonl"]) assert.equal((await raw(env, `/admin/api/events?path=${encodeURIComponent(bad)}`, { method: "GET", cookie })).s, 400, bad);
  assert.equal((await raw(env, `/admin/api/events?path=${encodeURIComponent(path)}&limit=0`, { method: "GET", cookie })).s, 400);
  assert.equal((await raw(env, "/admin/api/events?path=events/1999/W01.jsonl", { method: "GET", cookie })).s, 404);
  assert.equal((await raw(env, "/admin/api/events?years_before=abc", { method: "GET", cookie })).s, 400);
});

test("GET never writes: listing and reading change no KV key and write nothing to GitHub", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await save(env, cookie);
  await flush(env, cookie);
  await eventsIdle();
  const path = g.paths(REPO)[0];
  const before = JSON.stringify([...env.STATE.m.entries()].sort()), puts = env.STATE.puts.length;
  const writes = () => g.calls.filter((c) => /^(PUT|POST|PATCH|DELETE) /.test(c)).length, w0 = writes(), c0 = g.calls.length;
  for (const q of ["", `?path=${path}`, "?path=events/1999/W01.jsonl", "?path=nope", "?years_before=2030"]) await raw(env, "/admin/api/events" + q, { method: "GET", cookie });
  await eventsIdle();
  assert.equal(JSON.stringify([...env.STATE.m.entries()].sort()), before);
  assert.equal(env.STATE.puts.length, puts);
  assert.equal(writes(), w0, "no write to GitHub from a GET");
  assert.ok(g.calls.length > c0, "and the GETs did reach GitHub");
});

test("B2: an event logged while GitHub is being written stays in the queue; only the written ids leave it", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await save(env, cookie);
  await eventsIdle();
  const n = queue(env).items.length;
  g.onPut = async () => { await evCall(env, { op: "add", events: [{ id: "during-flush-1", at: new Date().toISOString(), text: "logged during the flush" }] }); };
  const r = await flush(env, cookie);
  assert.equal(r.s, 200, r.text);
  assert.equal(r.d.left, 1);
  assert.deepEqual(queue(env).items.map((e) => [e.id, e.text, e.seq]), [["during-flush-1", "logged during the flush", n + 1]]);
  assert.equal(linesOf(g.text(REPO, r.d.wrote[0])).length, n);
});

test("flush: GitHub refuses -> 502 {error}, every event stays, no token in the answer or in what is stored", async () => {
  const { env, cookie } = await setup();
  const g = github({ status: 403 });
  globalThis.fetch = g.fetch;
  await save(env, cookie);
  await eventsIdle();
  const before = JSON.stringify(queue(env).items);
  const r = await flush(env, cookie);
  assert.equal(r.s, 502, r.text);
  assert.equal(typeof r.d.error, "string");
  assert.equal(r.d.stopped, true);
  assert.equal(JSON.stringify(queue(env).items), before, "every event still queued");
  assert.equal(queue(env).claim, null, "the claim is given back after a failure too");
  assert.equal(queue(env).last.ok, false);
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(list.s, 200, "the page still gets settings and numbers");
  assert.equal(typeof list.d.weeks_error, "string");
  assert.deepEqual(list.d.weeks, []);
  const all = r.text + list.text + JSON.stringify(queue(env)) + [...env.STATE.m.entries()].filter(([k]) => k !== "extra_tokens").map(([, v]) => v).join("\n");
  assert.equal(all.includes(PAT), false, "the token value is nowhere");
  globalThis.fetch = async () => { throw new Error("network down " + PAT); };
  const down = await flush(env, cookie);
  assert.equal(down.s, 502);
  assert.equal(down.text.includes(PAT), false);
  assert.equal(JSON.stringify(queue(env).items), before);
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "still logged in");
});

// ---------------------------------------------------------------- 4. identity (B1)

const tokens = async (list) => JSON.stringify({ version: 1, tokens: await Promise.all(list.map(async (t) => ({ name: t.name, ...(t.app ? { kind: "app", app_id: t.app } : {}), ...(await sealToken(RUNNER_KEY, t.secret)), ...(t.scope ? { scope: t.scope } : {}), ...(t.approved ? { approved: t.approved } : {}), added_at: t.added_at || "2026-12-01T00:00:00Z" }))) });
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });

test("B1: a token limited to other repositories on the token page is refused (403), nothing is written or read with it", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", await tokens([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*"] }]));
  assert.equal((await save(env, cookie, { identity: "cfgbot" })).s, 200, "the name exists: the settings can be saved");
  await eventsIdle();
  const n = queue(env).items.length;
  const f = await flush(env, cookie);
  assert.equal(f.s, 403, f.text);
  assert.match(f.d.error, /limited to other repositories/);
  assert.equal(queue(env).items.length, n, "every event stays");
  assert.equal(g.calls.length, 0, "GitHub was not called with that token");
  const view = await raw(env, "/admin/api/events?path=events/2026/W51.jsonl", { method: "GET", cookie });
  assert.equal(view.s, 403);
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).d.weeks_error.includes("limited to other repositories"), true);
  assert.equal(g.calls.length, 0);
  assert.equal(g.auth.some((a) => a === `Bearer ${PAT}`), false, "never falls back to the main token");
  // the owner widens the scope: now it works, with that token
  env.STATE.m.set("extra_tokens", await tokens([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*", "owner1/config"] }]));
  const ok = await flush(env, cookie);
  assert.equal(ok.s, 200, ok.text);
  assert.ok(g.auth.length > 0 && g.auth.every((a) => a === `Bearer ${EXTRA}`));
  // a scope by owner only, and "use: off" (no default connections) do not stop a token that is named here
  env.STATE.m.set("extra_tokens", JSON.stringify({ ...JSON.parse(await tokens([{ name: "cfgbot", secret: EXTRA, scope: ["owner1"] }])), tokens: JSON.parse(await tokens([{ name: "cfgbot", secret: EXTRA, scope: ["owner1"] }])).tokens.map((t) => ({ ...t, use: "off" })) }));
  await timer(env, cookie, 5);
  assert.equal((await flush(env, cookie)).s, 200);
});

test("B1: an App writes only through an installation the owner approved (id AND account); the viewer asks for read only", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const seen = [];
  const say = (r) => { seen.push(r.text); return r; };
  env.STATE.m.set("extra_tokens", await tokens([{ name: "histapp", app: "12345", secret: PEM }]));
  assert.equal(say(await save(env, cookie, { identity: "histapp" })).s, 200);
  await eventsIdle();
  const n = queue(env).items.length;
  const none = say(await flush(env, cookie));
  assert.equal(none.s, 403, none.text);
  assert.match(none.d.error, /no approved installation/);
  assert.equal(g.calls.length, 0, "not even the installation is looked up");
  // approved for another account, or another installation id: refused before any token is made
  for (const approved of [{ 77: { account: "someone-else" } }, { 78: { account: "owner1" } }]) {
    env.STATE.m.set("extra_tokens", await tokens([{ name: "histapp", app: "12345", secret: PEM, approved }]));
    const r = say(await flush(env, cookie));
    assert.equal(r.s, 403, JSON.stringify(approved));
    assert.match(r.d.error, /is not approved on the admin page/);
  }
  assert.equal(g.calls.filter((c) => /access_tokens/.test(c)).length, 0, "no installation token was made");
  assert.equal(queue(env).items.length, n);
  // approved (the account is compared without case)
  env.STATE.m.set("extra_tokens", await tokens([{ name: "histapp", app: "12345", secret: PEM, approved: { 77: { account: "Owner1" } } }]));
  const ok = say(await flush(env, cookie));
  assert.equal(ok.s, 200, ok.text);
  assert.deepEqual(g.bodies.at(-1), { repositories: ["config"], permissions: { contents: "write" } }, "a token for this repository only");
  assert.ok(g.auth.some((a) => /^Bearer ghs_installationtoken1x/.test(a)));
  assert.equal(g.auth.some((a) => a === `Bearer ${PAT}`), false);
  // reading: a separate read-only token, cached on its own
  const list = say(await raw(env, "/admin/api/events", { method: "GET", cookie }));
  assert.deepEqual(list.d.identities, ["main", "histapp"]);
  assert.deepEqual(g.bodies.at(-1).permissions, { contents: "read" }, "the viewer uses read permission");
  const mints = () => g.calls.filter((c) => /access_tokens/.test(c)).length;
  assert.equal(mints(), 2);
  say(await raw(env, "/admin/api/events", { method: "GET", cookie }));
  await timer(env, cookie, 7);
  assert.equal(say(await flush(env, cookie)).s, 200);
  assert.equal(mints(), 2, "both tokens come from the cache");
  // approval taken back: refused at once, although a cached token is at hand
  env.STATE.m.set("extra_tokens", JSON.stringify({ ...JSON.parse(await tokens([{ name: "histapp", app: "12345", secret: PEM }])), version: 2 }));
  await timer(env, cookie, 8);
  const revoked = say(await flush(env, cookie));
  assert.equal(revoked.s, 403);
  assert.equal(say(await raw(env, "/admin/api/events?path=events/2026/W51.jsonl", { method: "GET", cookie })).s, 403);
  assert.equal(mints(), 2);
  // the App is replaced by another one of the same name: the old cached token is not used
  env.STATE.m.set("extra_tokens", JSON.stringify({ ...JSON.parse(await tokens([{ name: "histapp", app: "99999", secret: PEM, approved: { 77: { account: "owner1" } }, added_at: "2026-12-16T12:00:00Z" }])), version: 3 }));
  const replaced = say(await flush(env, cookie));
  assert.equal(replaced.s, 200, replaced.text);
  assert.equal(mints(), 3, "a new token for the new App");
  const text = seen.join("\n") + JSON.stringify(queue(env)) + env.STATE.m.get("admin") + env.STATE.m.get(EVENTS_CFG_KEY);
  for (const secret of [PAT, "ghs_installationtoken", "PRIVATE KEY"]) assert.equal(text.includes(secret), false, secret);
});

test("B1: a token removed from the token page -> refused, events kept; the name is not needed to be 'main' silently", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", await tokens([{ name: "cfgbot", secret: EXTRA }]));
  await save(env, cookie, { identity: "cfgbot" });
  await eventsIdle();
  env.STATE.m.set("extra_tokens", JSON.stringify({ version: 2, tokens: [] }));
  const gone = await flush(env, cookie);
  assert.equal(gone.s, 502);
  assert.ok(queue(env).items.length > 0, "the events stay queued");
  assert.equal(g.calls.length, 0, "the main token is not used instead");
});

// ---------------------------------------------------------------- 5. one writer at a time, bound to the destination (B5)

test("B5: the queue steps - one claim at a time, bound to the settings revision; events leave only by id through that claim", () => {
  let st = evInit(null), n = 0;
  const step = (op) => { const r = evApply(st, { now: 1000, new_id: "claim-id-" + (++n), ...op }); st = r.state; return r.out; };
  const A = { on: true, repo: "a/b", branch: "main", identity: "main" }, NEW = { on: true, repo: "new/place", branch: "main", identity: "main" };
  step({ op: "add", events: [ev(1), ev(2), ev(3)] });
  assert.equal(step({ op: "claim", by: "page" }).nocfg, true, "the queue has not been told any settings");
  assert.equal(step({ op: "cfg_set", cfg: A, base: 0 }).cfg.rev, 1);
  assert.equal(step({ op: "claim", rev: 2, by: "page" }).stale, true, "another revision than the caller saw");
  const c1 = step({ op: "claim", rev: 1, by: "cron", gap: 500 });
  assert.equal(c1.items.length, 3);
  assert.deepEqual(c1.cfg, { ...A, rev: 1 }, "the claim carries the settings it is for");
  assert.equal(st.start.cron, 1000, "the cron start time is taken with the claim, before any I/O");
  assert.equal(step({ op: "claim", by: "page" }).busy, true, "a second writer gets nothing");
  assert.equal(step({ op: "claim", by: "page" }).job, c1.job, "... but the number of the job that is running");
  assert.equal(step({ op: "progress", claim: "not-the-claim", ids: [ev(1).id] }).stale, true);
  assert.equal(st.items.length, 3, "an ack without the claim removes nothing");
  assert.equal(step({ op: "progress", claim: c1.claim, ids: [ev(1).id] }).left, 2);
  step({ op: "add", events: [ev(4)] });
  assert.equal(step({ op: "progress", claim: c1.claim, ids: [ev(4).id] }).why, "batch", "an event that was not handed to this job cannot be acked by it");
  assert.equal(step({ op: "check", claim: c1.claim, ids: [ev(4).id] }).why, "batch");
  assert.equal(st.items.length, 3);
  assert.equal(step({ op: "done", claim: c1.claim, ids: [ev(2).id], result: { ok: true, wrote: ["events/2026/W51.jsonl"] } }).left, 2);
  assert.deepEqual(st.items.map((e) => e.id), [ev(3).id, ev(4).id]);
  assert.equal(st.claim, null);
  assert.equal(st.last.ok, true); assert.equal(st.last.dest, "a/b@main"); assert.equal(st.last.by, "cron"); assert.equal(st.last.job, c1.job);
  assert.equal(step({ op: "done", claim: c1.claim, ids: [ev(3).id], result: { ok: true } }).stale, true, "a finished claim cannot ack again");
  assert.equal(st.items.length, 2);
  // the cron's 10 minutes count from the claimed start; a page write is not held back by them
  assert.equal(step({ op: "claim", by: "cron", gap: 600000, now: 1000 + 599999 }).wait, true);
  const c2 = step({ op: "claim", by: "page", now: 2000 });
  assert.ok(c2.claim);
  // the settings change while c2 writes: it may not write any more, and what it acks is NOT taken out
  assert.equal(step({ op: "cfg_set", cfg: NEW, base: 1, now: 2500 }).revoked, true);
  assert.equal(step({ op: "check", claim: c2.claim, ids: [ev(3).id], now: 2550 }).why, "superseded");
  assert.equal(step({ op: "progress", claim: c2.claim, ids: [ev(3).id], now: 2600 }).stale, true);
  const fin = step({ op: "done", claim: c2.claim, ids: [ev(3).id, ev(4).id], result: { ok: true, wrote: ["events/2026/W51.jsonl"] }, now: 2700 });
  assert.equal(fin.revoked, true);
  assert.equal(st.items.length, 2, "both events are kept for the new settings");
  assert.equal(st.last.ok, false); assert.equal(st.last.superseded, true); assert.equal(st.last.dest, "a/b@main", "the write to the old place is named");
  assert.deepEqual(st.last.wrote, ["events/2026/W51.jsonl"]);
  // a writer that died: its claim ends by itself and the next one gets the events
  const c3 = step({ op: "claim", by: "page", lease: 1000, now: 3000 });
  assert.equal(step({ op: "claim", by: "page", now: 3999 }).busy, true);
  const c4 = step({ op: "claim", by: "page", now: 4001 });
  assert.ok(c4.claim && c4.claim !== c3.claim);
  assert.equal(step({ op: "done", claim: c3.claim, ids: [ev(3).id], result: { ok: true }, now: 4100 }).stale, true, "the dead writer's late ack is refused");
  assert.equal(st.items.length, 2);
  // at most max_weeks week files per claim, oldest events first
  step({ op: "done", claim: c4.claim, ids: [], result: { ok: true }, now: 4200 });
  step({ op: "add", events: [1, 2, 3, 4, 5, 6].map((w) => ev(100 + w, new Date(Date.UTC(2026, 0, 5 + 7 * w)).toISOString())) });
  const c5 = step({ op: "claim", by: "page", max_weeks: 2, now: 5000 });
  assert.equal(c5.items.length, 3, "two weeks: the first January one (1 event) and the December one (2 events)");
  assert.equal(c5.total, 8);
});

test("B5: two 'Write now' at once are one write (the second joins, no 409, no error); each event is in the file once", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await save(env, cookie);
  await eventsIdle();
  const n = queue(env).items.length;
  let release; const stalled = new Promise((r) => { release = r; });
  g.onPut = () => stalled; // the first write hangs on GitHub
  const first = flush(env, cookie);
  for (let i = 0; i < 100 && !queue(env).claim; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(queue(env).claim, "the first write holds the claim");
  const second = eventsFlush(env, { by: "page", pollMs: 10, joinMs: 3000 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(await eventsTick(env), "busy", "the cron does not start a second writer either");
  release();
  const [a, b] = [await first, await second];
  assert.equal(a.s, 200, a.text);
  assert.equal(b.ok, true); assert.equal(b.joined, true);
  assert.deepEqual(b.wrote, a.d.wrote, "the joined call reports the same write");
  assert.equal(g.calls.filter((c) => c.startsWith("PUT ")).length, 1, "one PUT");
  assert.equal(linesOf(g.text(REPO, a.d.wrote[0])).length, n);
  assert.equal(queue(env).items.length, 0);
  // through the route a joined call is a plain 200
  g.onPut = () => new Promise((r) => setTimeout(r, 60));
  await timer(env, cookie, 9);
  const [x, y] = await Promise.all([flush(env, cookie), flush(env, cookie)]);
  assert.deepEqual([x.s, y.s], [200, 200]);
  assert.equal(linesOf(g.text(REPO, a.d.wrote[0])).length, n + 1, "the new event once");
});

test("B5: the destination is changed while a write runs - the events are kept and go to the new place; the old write is named", async () => {
  const { env, cookie } = await setup();
  const g = github({ repos: [REPO, "owner1/second"] });
  globalThis.fetch = g.fetch;
  await save(env, cookie);
  await eventsIdle();
  const ids = queue(env).items.map((e) => e.id);
  let moved = null;
  g.onPut = async () => { moved = await raw(env, "/admin/api/events", { body: { ...CFG, repo: "owner1/second" }, cookie }); await eventsIdle(); };
  const f = await flush(env, cookie);
  assert.equal(moved.s, 200, moved.text);
  assert.match(moved.d.note, /A write to the old place was still running/);
  assert.equal(f.s, 502, "the write that was overtaken says so: " + f.text);
  assert.equal(f.d.superseded, true);
  const q = queue(env);
  assert.deepEqual(q.items.map((e) => e.id).slice(0, ids.length), ids, "every event is still waiting (none was taken out by the old write)");
  assert.equal(q.last.superseded, true); assert.equal(q.last.dest, REPO + "@main"); assert.equal(q.last.wrote.length, 1, "what was written to the old place is on record");
  const f2 = await flush(env, cookie);
  assert.equal(f2.s, 200, f2.text);
  assert.equal(queue(env).items.length, 0);
  const got = linesOf(g.text("owner1/second", f2.d.wrote[0])).map((e) => e.id);
  for (const id of ids) assert.ok(got.includes(id), "in the new repository: " + id);
  assert.equal(new Set(got).size, got.length);
});

// ---------------------------------------------------------------- 6. cron (S7)

test("cron: off / waiting / empty cost no KV read and no KV write (one call to the queue); it flushes at most once per 10 minutes", async () => {
  _resetMemory(); _resetEventsMemory();
  const STATE = kv();
  const env = { MCP_GH_PAT: PAT, RUNNER_KEY, STATE, AUTH_GUARD: guard(STATE) };
  const g = github();
  let now = Date.parse("2026-12-16T10:00:00Z");
  const opts = () => ({ fetch: g.fetch, now: () => now, testNow: now });
  const add = (i) => evCall(env, { op: "add", events: [ev(i, new Date(now).toISOString())] }, now);
  const cost = async (want, label) => { STATE.gets.length = 0; STATE.puts.length = 0; env.AUTH_GUARD.ops.length = 0; const calls = g.calls.length; const r = await eventsTick(env, opts());
    assert.equal(r, want, label); return { admin: STATE.gets.filter((k) => k === "admin").length, gets: STATE.gets.filter((k) => k !== "admin"), puts: STATE.puts.slice(), ops: env.AUTH_GUARD.ops.slice(), gh: g.calls.length - calls }; };
  await add(1);
  // first run ever: the queue does not know the settings -> one KV read, once
  let c = await cost("off", "no settings saved");
  assert.deepEqual(c.gets, [EVENTS_CFG_KEY]); assert.deepEqual(c.puts, []);
  assert.equal(c.admin, 1, "the saved receipts are looked at (one read of the admin doc), at most every 15 minutes");
  c = await cost("off", "off again");
  assert.equal(c.admin, 0);
  assert.deepEqual([c.gets, c.puts, c.ops, c.gh], [[], [], ["ev:due"], 0], "off: 0 KV reads, 0 KV writes, 1 call to the queue, 0 GitHub calls");
  assert.equal(queue(env).items.length, 1, "off: the event is kept");
  STATE.m.set(EVENTS_CFG_KEY, JSON.stringify({ on: true, repo: REPO, branch: "main", identity: "main", rev: 1 }));
  await evCall(env, { op: "cfg_set", cfg: { on: true, repo: REPO, branch: "main", identity: "main" }, base: 0 }, now); // what a settings save does
  c = await cost("flushed", "on, due, one event");
  assert.deepEqual(c.gets, [], "a flush takes the settings from the queue: no KV read");
  assert.deepEqual(c.puts, [], "and writes nothing to KV");
  assert.equal(g.commits.length, 1);
  assert.equal(queue(env).last.by, "cron");
  await add(2);
  now += FLUSH_GAP_MS - 1000;
  c = await cost("wait", "within 10 minutes");
  assert.deepEqual([c.gets, c.puts, c.ops, c.gh], [[], [], ["ev:due"], 0]);
  assert.equal(queue(env).items.length, 1);
  now += 1000;
  c = await cost("flushed", "10 minutes later");
  assert.equal(g.commits.length, 2);
  now += FLUSH_GAP_MS;
  c = await cost("empty", "nothing waiting");
  assert.deepEqual([c.gets, c.puts, c.ops, c.gh], [[], [], ["ev:due"], 0]);
  assert.equal(c.admin, 1, "20 minutes after the first look: once more"); assert.ok(REPLAY_GAP_MS >= FLUSH_GAP_MS);
  // a failed try also counts for the 10 minutes; the events stay
  await add(3);
  g.status = 500;
  c = await cost("error", "GitHub fails");
  assert.deepEqual(c.puts, []);
  now += 60000;
  c = await cost("wait", "one minute after a failed try");
  assert.equal(c.gh, 0);
  g.status = 0; now += FLUSH_GAP_MS;
  c = await cost("flushed", "the next try");
  assert.equal(queue(env).items.length, 0);
  assert.equal(linesOf(g.text(REPO, g.paths(REPO)[0])).length, 3, "all three events are in the file, each once");
  // the queue cannot be reached: nothing is done, nothing is read or written
  env.AUTH_GUARD.down = true;
  c = await cost("unavailable", "queue down");
  assert.deepEqual([c.gets, c.puts, c.gh], [[], [], 0]);
});

test("cron: eventsTick / eventsFlush never throw; scheduled() runs the flush and a failing flush leaves the other jobs alone", async () => {
  _resetMemory(); _resetEventsMemory();
  assert.equal(await eventsTick(null), "off");
  assert.equal(await eventsTick({}), "off");
  const STATE = kv();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE, AUDIT: "off", AUTH_GUARD: guard(STATE) };
  STATE.m.set(EVENTS_CFG_KEY, JSON.stringify({ on: true, repo: REPO, branch: "main", identity: "main", rev: 1 }));
  await evCall(env, { op: "add", events: [{ id: "cron-test-1", at: "2026-12-16T10:00:00Z", text: "from the cron test" }] });
  const run = async () => { const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); return { jobs, done: await Promise.allSettled(jobs) }; };
  const g = github();
  globalThis.fetch = g.fetch;
  const a = await run();
  assert.ok(a.done.every((d) => d.status === "fulfilled"));
  assert.equal(g.text(REPO, "events/2026/W51.jsonl"), '{"at":"2026-12-16T10:00:00.000Z","text":"from the cron test","seq":1,"id":"cron-test-1"}\n');
  assert.equal(queue(env).items.length, 0);
  await evCall(env, { op: "add", events: [{ id: "cron-test-2", at: "2026-12-16T11:00:00Z", text: "second" }] });
  const st = env.AUTH_GUARD.storage.get("ev"); st.start.cron = 0; // as if 10 minutes had passed
  globalThis.fetch = async () => { throw new Error("network down"); };
  const b = await run();
  assert.equal(b.jobs.length, a.jobs.length);
  assert.ok(b.done.every((d) => d.status === "fulfilled"));
  assert.equal(queue(env).items.length, 1, "kept for the next try");
  assert.equal(queue(env).claim, null);
  STATE.fail = (k) => k === EVENTS_CFG_KEY; env.AUTH_GUARD.down = true;
  const c = await run();
  assert.ok(c.done.every((d) => d.status === "fulfilled"));
  const r = await eventsFlush(env, { cfg: { on: true, repo: REPO, branch: "main", identity: "main", rev: 1 } });
  assert.equal(r.status, 503);
  const idx = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(idx, /ctx\.waitUntil\(eventsTick\(env\)\.catch\(\(\) => \{\}\)\);/, "own waitUntil, own catch");
  assert.match(idx, /try \{ ctx\.waitUntil\(eventsIdle\(\)\); \} catch \{\}/);
});

// ---------------------------------------------------------------- 7. options the flush now uses (S8, S9, S10, S13)

test("S8: one flush makes at most DRAIN_MAX_CALLS GitHub calls and handles at most DRAIN_MAX_WEEKS week files; the rest waits, checkpointed per file", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await save(env, cookie);
  await eventsIdle();
  await flush(env, cookie);
  await evCall(env, { op: "add", events: Array.from({ length: 9 }, (_, w) => ev(200 + w, new Date(Date.UTC(2026, 0, 5 + 7 * w)).toISOString())) });
  const c0 = g.calls.length;
  const r = await flush(env, cookie);
  assert.equal(r.s, 200, r.text);
  assert.equal(r.d.wrote.length, DRAIN_MAX_WEEKS);
  assert.equal(r.d.left, 9 - DRAIN_MAX_WEEKS);
  assert.equal(r.d.more, true);
  assert.ok(g.calls.length - c0 <= DRAIN_MAX_CALLS, `calls: ${g.calls.length - c0}`);
  assert.deepEqual(r.d.wrote, [...r.d.wrote].sort(), "oldest weeks first");
  // a failure in the 2nd file: the 1st is already taken out of the queue (checkpoint), the rest stays
  let puts = 0;
  const real = g.fetch;
  globalThis.fetch = async (u, init = {}) => { if ((init.method || "GET") === "PUT" && ++puts === 2) return new Response(JSON.stringify({ message: "boom" }), { status: 500 }); return real(u, init); };
  const r2 = await flush(env, cookie);
  assert.equal(r2.s, 502);
  assert.equal(r2.d.wrote.length, 1);
  assert.equal(queue(env).items.length, 9 - DRAIN_MAX_WEEKS - 1);
  globalThis.fetch = real;
  let guardN = 0;
  while (queue(env).items.length && guardN++ < 5) assert.equal((await flush(env, cookie)).s, 200);
  assert.equal(queue(env).items.length, 0);
  assert.equal(g.paths(REPO).length, 10, "this week's file + 9 older weeks, each written once");
});

test("S9 / S10 / S13: a file over the size limit is not fetched; changed bytes are a race; a non-sha 422 is not retried; a BOM does not hide line 1", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await save(env, cookie);
  await eventsIdle();
  const week = "events/" + new Date().toISOString().slice(0, 4);
  const first = await flush(env, cookie);
  const path = first.d.wrote[0];
  const good = g.text(REPO, path);
  // S13: the file gets a BOM (an editor saved it): the first event is still seen, and offering it again writes nothing
  g.set(REPO, path, "\ufeff" + good);
  const view = await raw(env, `/admin/api/events?path=${path}`, { method: "GET", cookie });
  assert.equal(view.d.bad, 0); assert.equal(view.d.total, linesOf(good).length, "the first line counts");
  const st = env.AUTH_GUARD.storage.get("ev"); st.seen = []; // the queue forgot: the same events are offered again
  queueEvents(env, { log: adminOf(env).log.map((e) => ({ ...e })) }); _resetEventsMemory(); await evCall(env, { op: "add", events: linesOf(good).map((e) => ({ id: e.id, at: e.at, text: e.text })) });
  const puts = () => g.calls.filter((c) => c.startsWith("PUT ")).length, p0 = puts();
  const again = await flush(env, cookie);
  assert.equal(again.s, 200, again.text);
  assert.equal(puts(), p0, "every line is already in the file (by id): no PUT");
  assert.equal(g.text(REPO, path), "\ufeff" + good, "the bytes are untouched, BOM included");
  // S10: the raw read returns other bytes than the listed version -> treated as a race, never merged into a PUT
  await timer(env, cookie, 11);
  g.onRaw = (p, f) => Buffer.concat([f, Buffer.from('{"at":"2026-12-16T00:00:00.000Z","text":"from another version","seq":999}\n')]);
  const race = await flush(env, cookie);
  assert.equal(race.s, 502);
  assert.match(race.d.error, /kept changing/);
  assert.equal(puts(), p0, "no PUT was built from bytes that do not match the listed sha");
  assert.equal(queue(env).items.length, 1, "the event waits");
  g.onRaw = null;
  // S10: a 422 that is not about the sha is not a race: one try, the event stays
  g.putStatus = { code: 422, message: "Validation Failed: content is flagged" };
  const v = await flush(env, cookie);
  assert.equal(v.s, 502);
  assert.equal(puts(), p0 + 1, "tried once, not four times");
  assert.equal(queue(env).items.length, 1);
  g.putStatus = null;
  assert.equal((await flush(env, cookie)).s, 200);
  // S9: a week file over the limit is not fetched; writing stops, the events stay, the viewer says why
  g.set(REPO, path, Buffer.alloc(WEEK_FILE_MAX + 1, 0x20));
  await timer(env, cookie, 12);
  const raws = () => g.calls.filter((c) => c === `GET /repos/${REPO}/contents/${path}`).length, r0 = raws();
  const big = await flush(env, cookie);
  assert.equal(big.s, 502);
  assert.match(big.d.error, /more than this server reads in one go/);
  assert.equal(queue(env).items.length, 1, "kept");
  const bigView = await raw(env, `/admin/api/events?path=${path}`, { method: "GET", cookie });
  assert.equal(bigView.s, 502); assert.equal(bigView.d.too_big, true);
  assert.equal(raws(), r0, "the big file was never downloaded");
  assert.ok(week.length > 0);
});
