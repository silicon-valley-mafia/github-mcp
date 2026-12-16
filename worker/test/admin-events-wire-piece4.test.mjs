// Weekly admin-event files, piece 4 (gaOA01 re-review of 8a68bd67, the smaller version).
//   B6  switching the admin page on / off and its timer running out do under the state lock exactly the KV work
//       they do on main; receipts are handed over after the lock, in the background, never waited for. A page that
//       was switched on again is never erased by an expiry that was decided from an older copy.
//   B3  every teardown keeps its receipts under a key of its own (written once, never read-and-rewritten); the cron
//       removes a key only after the queue named all its ids; a loss is counted once per key.
//   B4  a saved preset sends tier + number of repo patterns to the event files, not the text of the repos box.
// Sentinels are inert test values, never real secrets.
import { evInit, evApply } from "../src/admin-events.js";
import { wrapState } from "../src/auth-guard.js";
import { adminCleanupTick } from "../src/admin.js";
import fs from "node:fs";
import { eventsTick, _setEventsTimings } from "../src/admin-events-routes.js";
import { _resetOAuth } from "../src/oauth.js";
import { _resetRate } from "../src/profiles.js";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { EVENTS_CFG_KEY, queueEvents, eventsIdle, _resetEventsMemory } from "../src/admin-events-routes.js";
import { AuthGuard } from "../src/auth-guard.js";
import { scrubEvent, outboxAdd, REDACTED } from "../src/admin-events.js";
import { resolveIdentity, inScope } from "../src/admin-events-io.js";
import { inScope as runnerInScope } from "../../runner/extra-tokens.mjs";
import { sealToken } from "../src/extra-tokens.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const PAT = "main-pat-value-that-must-never-leak", EXTRA = "extra-pat-value-0123456789", REPO = "owner1/config";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function raw(env, path, { method = "POST", body, cookie } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await r.clone().text();
  let d = null; try { d = JSON.parse(text); } catch {}
  return { s: r.status, d, text };
}
async function setup() {
  _resetMemory(); _resetEventsMemory();
  const STATE = kv();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE, AUTH_GUARD: guard(STATE), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  await eventsIdle();
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
// The real AuthGuard class on an in-memory storage: the event queue lives in it (stored value "ev").
function guard(STATE) {
  const storage = new Map();
  let chain = Promise.resolve();
  const state = { storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { storage.delete(k); }, list: async () => storage }, blockConcurrencyWhile: (fn) => (chain = chain.then(fn, fn)) };
  const obj = new AuthGuard(state, { STATE });
  return { storage, idFromName: () => "auth", get: () => ({ fetch: (u, init) => obj.fetch(new Request(u, init)) }) };
}
const QA = (env) => JSON.stringify(env.AUTH_GUARD.storage.get("ev") || { items: [] }); // everything the queue stores
const Q = (env) => JSON.stringify({ items: ((env.AUTH_GUARD.storage.get("ev") || {}).items || []).map((e) => ({ id: e.id, at: e.at, text: e.text, seq: e.seq })) }); // the waiting events
const blobSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex"); // the sha GitHub lists for these bytes
const outboxOf = (env) => JSON.parse(Q(env));
const save = (env, cookie, identity = "main") => raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, branch: "main", identity }, cookie });
const flush = (env, cookie) => raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
const timer = async (env, cookie, minutes) => { await raw(env, "/admin/api/timer", { body: { minutes }, cookie }); await eventsIdle(); };

// One repo, one branch, the contents API + App sign-in (installation 77 on the account "Owner1").
function github() {
  const g = { files: new Map(), calls: [], auth: [], bodies: [], n: 0 };
  const res = (code, obj) => new Response(obj === null ? null : JSON.stringify(obj), { status: code, headers: { "content-type": "application/json" } });
  g.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    const method = init.method || "GET";
    const hdr = new Headers(init.headers || {});
    if (url.hostname !== "api.github.com") return res(404, {});
    g.calls.push(`${method} ${url.pathname}`);
    g.auth.push(hdr.get("authorization") || "");
    const p = decodeURIComponent(url.pathname);
    if (p === `/repos/${REPO}/installation`) return res(200, { id: 77, account: { login: "Owner1" } });
    if (p === "/app/installations/77/access_tokens" && method === "POST") { g.bodies.push(JSON.parse(init.body)); return res(201, { token: `ghs_installationtoken${g.bodies.length}x0123456789abcdef`, expires_at: new Date(Date.now() + 3600000).toISOString() }); }
    if (p === `/repos/${REPO}/branches/main`) return res(200, { name: "main" });
    if (p === `/repos/${REPO}`) return res(200, { full_name: REPO });
    const pre = `/repos/${REPO}/contents/`;
    if (!p.startsWith(pre)) return res(404, { message: "Not Found" });
    const path = p.slice(pre.length);
    if (method === "PUT") {
      const b = JSON.parse(init.body);
      const old = g.files.get(path);
      if ((old && b.sha !== blobSha(old.text)) || (!old && b.sha)) return res(409, { message: "sha does not match" });
      g.files.set(path, { text: Buffer.from(b.content, "base64").toString("utf8"), sha: `sha${++g.n}` });
      return res(old ? 200 : 201, { content: { path } });
    }
    const f = g.files.get(path);
    if (f) return /raw/.test(hdr.get("accept") || "") ? new Response(f.text, { status: 200 }) : res(200, { type: "file", path, sha: blobSha(f.text) });
    const kids = new Map();
    for (const [fp, v] of g.files) if (fp.startsWith(path + "/")) {
      const rest = fp.slice(path.length + 1), name = rest.split("/")[0];
      kids.set(name, rest.includes("/") ? { type: "dir", name, path: `${path}/${name}` } : { type: "file", name, path: fp, sha: blobSha(v.text), size: v.text.length });
    }
    return kids.size ? res(200, [...kids.values()]) : res(404, { message: "Not Found" });
  };
  g.mints = () => g.calls.filter((c) => /access_tokens/.test(c)).length;
  return g;
}
const realFetch = globalThis.fetch;
test.beforeEach(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
// the token page as stored: [{ name, secret, app?, scope?, approved?, use?, added_at? }]
const page = async (list, version = 1) => JSON.stringify({ version, tokens: await Promise.all(list.map(async (t) => ({ name: t.name, ...(t.app ? { kind: "app", app_id: t.app } : {}), ...(await sealToken(RUNNER_KEY, t.secret)),
  ...(t.scope ? { scope: t.scope } : {}), ...(t.approved ? { approved: t.approved } : {}), ...(t.use ? { use: t.use } : {}), added_at: t.added_at || "2026-12-01T00:00:00Z" }))) });

// ---------------------------------------------------------------- B1


const stQ = (env) => evInit(env.AUTH_GUARD.storage.get("ev"));
const adminDoc = (env) => JSON.parse(env.STATE.m.get("admin"));
const control = (env, body) => worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify(body) }), env, ctx);
const obj = (env, body) => env.AUTH_GUARD.get().fetch("https://auth-guard/", { method: "POST", body: JSON.stringify(body) }).then((r) => r.json());
const lockFree = async (env) => { const got = await obj(env, { op: "lock", name: "state", wait_ms: 1 }); if (got && got.token) await obj(env, { op: "unlock", name: "state", token: got.token }); return !!(got && got.token); };
function blockObj(env, pred) { const real = env.AUTH_GUARD.get; env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => (pred(JSON.parse(init.body)) ? Promise.reject(new Error("down")) : s.fetch(u, init)) }; }; return () => { env.AUTH_GUARD.get = real; }; }
const addDown = (env) => blockObj(env, (b) => b.op === "ev" && b.args && b.args.op === "add");
const withList = (env) => { env.STATE.list = async ({ prefix = "" } = {}) => ({ keys: [...env.STATE.m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true }); return env; };
// Every KV operation and every call to the lock object / the queue, in the order they happen.
function watch(env) {
  const log = [], S = env.STATE;
  for (const op of ["get", "put", "delete"]) { const f = S[op]; S[op] = async (k, ...a) => { log.push(`kv ${op} ${k}`); return f.call(S, k, ...a); }; }
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => { const b = JSON.parse(init.body); log.push(b.op === "ev" ? `q ${b.args.op}` : `o ${b.op}${b.name ? " " + b.name : ""}`); return s.fetch(u, init); } }; };
  return log;
}
// the KV operations made while the state lock was held (first lock .. its unlock)
const underLock = (log) => { const a = log.indexOf("o lock state"), b = log.indexOf("o unlock state", a); assert.ok(a >= 0 && b > a, "the request took the state lock"); return log.slice(a + 1, b).filter((x) => x.startsWith("kv ")); };
const fast = () => _setEventsTimings({ add: [0] });
// a page with receipts the queue has not confirmed (the queue's "add" is unreachable while they are made)
async function withPending(n = 2) {
  const { env, cookie } = await setup();
  withList(env);
  await eventsIdle();
  fast();
  const back = addDown(env);
  for (let i = 0; i < n; i += 1) assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 6 + i }, cookie })).s, 200);
  await eventsIdle();
  return { env, cookie, back, ids: adminDoc(env).pending.map((e) => e.id) };
}
async function expire(env) {
  const doc = adminDoc(env);
  doc.expires_at = new Date(Date.now() - 1000).toISOString();
  env.STATE.m.set("admin", JSON.stringify(doc));
  await obj(env, { op: "doc_put", name: "admin", text: JSON.stringify(doc) });
  return doc;
}
const hash = () => sha256hex(SALT + PASSCODE);

// ---------------------------------------------------------------- 1. B6 / B3: the lifecycle under the lock

const between = (log) => { const a = log.indexOf("o lock state"), b = log.indexOf("o unlock state", a); return log.slice(a + 1, b); };
const forceReplay = (env) => { const st = env.AUTH_GUARD.storage.get("ev"); st.start.replay = 0; };

test("B6 / B3: ENABLE, DISABLE and expiry do main's KV work under the state lock; unconfirmed receipts stay in the admin key in that same step; no call to the queue or GitHub under the lock", async () => {
  // ---- ENABLE over an existing page with unconfirmed receipts (as on main: three KV calls)
  let x = await withPending();
  let log = watch(x.env);
  assert.equal((await control(x.env, { action: "enable", pass_hash: await hash(), salt: SALT })).status, 200);
  assert.deepEqual(underLock(log), ["kv delete admin_cleanup", "kv put admin", "kv delete admin_fail"]);
  await eventsIdle();
  assert.deepEqual(adminDoc(x.env).pending.map((e) => e.id).slice(0, x.ids.length), x.ids, "the old doc's unconfirmed receipts are in the new doc");
  assert.deepEqual(adminDoc(x.env).sessions, []);
  x.back();
  // ---- DISABLE, nothing unconfirmed: exactly main's three deletes
  let y = await setup();
  await eventsIdle();
  log = watch(y.env);
  assert.equal((await control(y.env, { action: "disable" })).status, 200);
  assert.deepEqual(underLock(log), ["kv delete admin", "kv delete admin_fail", "kv delete admin_cleanup"]);
  assert.equal(between(log).some((l) => l.startsWith("q ")), false, "no call to the queue under the lock");
  assert.equal(y.env.STATE.m.has("admin"), false);
  // ---- DISABLE with unconfirmed receipts: the first delete is a write of what must be kept - same key, same step
  x = await withPending();
  log = watch(x.env);
  let n = 0;
  globalThis.fetch = async () => { n += 1; return new Response("{}", { status: 404 }); };
  assert.equal((await control(x.env, { action: "disable" })).status, 200);
  assert.deepEqual(underLock(log), ["kv put admin", "kv delete admin_fail", "kv delete admin_cleanup"]);
  assert.equal(between(log).some((l) => l.startsWith("q ")), false, "no call to the queue under the lock");
  assert.equal(n, 0, "no call to another server");
  assert.equal(log.indexOf("kv get admin") === -1 || log.indexOf("kv get admin") > log.indexOf("o lock state"), true, "nothing is read before the lock");
  let rec = adminDoc(x.env);
  assert.deepEqual(Object.keys(rec).sort(), ["enabled", "off_at", "pending", "tomb"], "only the receipts: no passcode, no session, no log");
  assert.equal(rec.enabled, false);
  assert.deepEqual(rec.pending.map((e) => e.id), x.ids);
  assert.doesNotMatch(JSON.stringify(rec), /pass_hash|salt|sessions|"log"/);
  x.back();
  // ---- expiry seen by a POST (under the lock): main's two KV writes, the first one keeps the receipts
  x = await withPending();
  await expire(x.env);
  globalThis.fetch = async () => new Response(null, { status: 204 });
  log = watch(x.env);
  assert.equal((await raw(x.env, "/admin/api/timer", { body: { minutes: 5 }, cookie: x.cookie })).s, 404);
  assert.deepEqual(underLock(log), ["kv put admin", "kv put admin_cleanup"]);
  assert.equal(between(log).some((l) => l.startsWith("q ")), false);
  rec = adminDoc(x.env);
  assert.equal(rec.enabled, false); assert.deepEqual(rec.pending.map((e) => e.id), x.ids);
  x.back();
  y = await setup();
  await eventsIdle();
  await expire(y.env);
  log = watch(y.env);
  assert.equal((await raw(y.env, "/admin/api/timer", { body: { minutes: 5 }, cookie: y.cookie })).s, 404);
  assert.deepEqual(underLock(log), ["kv delete admin", "kv put admin_cleanup"], "nothing unconfirmed: as on main");
  // ---- /admin/control: the runner key is checked first, the body is read once (as on main)
  x = await withPending();
  log = watch(x.env);
  const no = await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": "wrong" }, body: JSON.stringify({ action: "disable" }) }), x.env, ctx);
  assert.equal(no.status, 401);
  assert.equal(log.some((l) => l.startsWith("kv ")), false, "nothing read or written for a wrong key");
  assert.equal(adminDoc(x.env).enabled, true);
  x.back();
  const src = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.equal(src.includes("docBeforeDisable"), false, "no read of the body or of the doc before the lock");
  const ctl = src.slice(src.indexOf("async function control("), src.indexOf('if (b.action === "disable")'));
  assert.match(ctl, /^async function control\([^)]*\) \{\n  if \(!\(await runnerKeyOk\(request, env\)\)\) return j\(\{ error: "unauthorized" \}, 401\);\n  const b = await readBody\(request\);\n\s*$/, "key first, then ONE capped read of the body");
  const ha = src.slice(src.indexOf("export async function handleAdmin("), src.indexOf("async function handleAdminLocked("));
  assert.equal(/clone\(\)|\.text\(\)|\.json\(\)/.test(ha.slice(ha.indexOf("const e2 = Object.create(env)"))), false, "the locked path does not touch the body before control() does");
});

test("B3: a save that lands right before DISABLE takes the lock is not lost - its receipt is in the record DISABLE writes", async () => {
  const x = await withPending(1);
  const { env, cookie } = x;
  // the moment DISABLE asks for the lock, another request saves first (it gets the lock before DISABLE does)
  let did = null;
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => {
    const b = JSON.parse(init.body);
    if (b.op === "lock" && b.name === "state" && did === null) { did = false; const r = await raw(env, "/admin/api/timer", { body: { minutes: 9 }, cookie }); did = r.s === 200; }
    return s.fetch(u, init);
  } }; };
  const before = adminDoc(env).pending.map((e) => e.id);
  assert.equal((await control(env, { action: "disable" })).status, 200);
  assert.equal(did, true, "the save went through first");
  env.AUTH_GUARD.get = real;
  const rec = adminDoc(env);
  assert.equal(rec.enabled, false);
  assert.equal(rec.pending.length, before.length + 1, "the receipt of that last save is kept too");
  const last = rec.pending.at(-1);
  assert.match(last.what, /auto-off|timer|minutes/i);
  // the queue comes back; the cron hands them over and only then removes the record
  x.back();
  forceReplay(env);
  await eventsTick(env);
  const got = new Set(stQ(env).items.map((e) => e.id));
  for (const e of rec.pending) assert.ok(got.has(e.id), "in the queue: " + e.id);
  assert.equal(env.STATE.m.has("admin"), false, "the record is gone once the queue has everything");
});

test("B3: the record of a page that is off is not a page; ENABLE carries its receipts on; a second DISABLE keeps it", async () => {
  const x = await withPending();
  const { env, cookie } = x;
  assert.equal((await control(env, { action: "disable" })).status, 200);
  const rec = adminDoc(env);
  assert.equal((await raw(env, "/admin", { method: "GET" })).s, 404);
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 404);
  assert.equal((await raw(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } })).s, 404);
  assert.equal(await adminCleanupTick(wrapState(env)), "none");
  assert.deepEqual(adminDoc(env), rec, "none of that changed it");
  assert.equal((await control(env, { action: "disable" })).status, 200);
  assert.equal(adminDoc(env).tomb, rec.tomb); assert.deepEqual(adminDoc(env).pending, rec.pending);
  // work that logs "if there is an admin doc" does not write into the record
  const set = await control(env, { action: "settings", values: {}, source: "deploy" });
  assert.equal(set.status, 200);
  assert.deepEqual(adminDoc(env).pending, rec.pending); assert.equal("log" in adminDoc(env), false);
  // ENABLE: a fresh page with the receipts carried over
  assert.equal((await control(env, { action: "enable", pass_hash: await hash(), salt: SALT })).status, 200);
  const doc = adminDoc(env);
  assert.equal(doc.enabled, true); assert.equal("tomb" in doc, false); assert.equal("off_at" in doc, false);
  assert.deepEqual(doc.pending.map((e) => e.id).slice(0, x.ids.length), x.ids);
  assert.equal(doc.log.length, 1, "the log starts new, as after a delete");
  assert.equal(doc.mode, null);
  x.back();
});

test("B3: the cron hands a record's receipts over and removes it only when the queue has them all; losses are counted once; a page switched on meanwhile is never touched", async () => {
  // ---- queue down: the record stays
  let x = await withPending();
  assert.equal((await control(x.env, { action: "disable" })).status, 200);
  let rec = adminDoc(x.env);
  forceReplay(x.env);
  await eventsTick(x.env);
  assert.deepEqual(adminDoc(x.env), rec, "queue not reached: nothing removed");
  // ---- a KV read that fails is not "nothing there"
  x.back();
  const get = x.env.STATE.get; x.env.STATE.get = async (k, t) => { if (k === "admin") throw new Error("KV read failed"); return get.call(x.env.STATE, k, t); };
  forceReplay(x.env);
  await eventsTick(x.env);
  x.env.STATE.get = get;
  assert.deepEqual(adminDoc(x.env), rec);
  // ---- queue up: handed over, then removed under the lock (get + delete, no queue call inside)
  const log = watch(x.env);
  forceReplay(x.env);
  await eventsTick(x.env);
  assert.equal(x.env.STATE.m.has("admin"), false);
  assert.deepEqual(underLock(log).filter((l) => l !== "kv get admin"), ["kv delete admin"]);
  assert.equal(between(log).some((l) => l.startsWith("q ")), false);
  assert.ok(log.indexOf("q add") < log.indexOf("o lock state"), "offered before the lock was taken");
  const got = new Set(stQ(x.env).items.map((e) => e.id));
  for (const id of x.ids) assert.ok(got.has(id));
  // ---- losses: counted once, also when the delete fails the first time
  x = await withPending();
  const d0 = adminDoc(x.env); d0.pending_dropped = 3;
  x.env.STATE.m.set("admin", JSON.stringify(d0));
  await obj(x.env, { op: "doc_put", name: "admin", text: JSON.stringify(d0) });
  assert.equal((await control(x.env, { action: "disable" })).status, 200);
  rec = adminDoc(x.env);
  assert.equal(rec.pending_dropped, 3);
  x.back();
  const dropped0 = stQ(x.env).dropped;
  const del = x.env.STATE.delete; let failed = 0;
  x.env.STATE.delete = async (k) => { if (k === "admin" && !failed) { failed = 1; throw new Error("KV delete failed"); } return del.call(x.env.STATE, k); };
  forceReplay(x.env);
  await eventsTick(x.env);
  assert.equal(failed, 1);
  assert.equal(adminDoc(x.env).tomb, rec.tomb, "still there after the failed delete");
  assert.equal(stQ(x.env).dropped, dropped0 + 3);
  forceReplay(x.env);
  await eventsTick(x.env);
  assert.equal(x.env.STATE.m.has("admin"), false);
  assert.equal(stQ(x.env).dropped, dropped0 + 3, "the same loss is not counted twice");
  // ---- the page is switched on between the hand-over and the delete: the new page stays
  x = await withPending();
  assert.equal((await control(x.env, { action: "disable" })).status, 200);
  x.back();
  let did = false;
  const real = x.env.AUTH_GUARD.get;
  x.env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => {
    const b = JSON.parse(init.body);
    if (b.op === "lock" && b.name === "state" && !did) { did = true; assert.equal((await control(x.env, { action: "enable", pass_hash: await hash(), salt: SALT })).status, 200); }
    return s.fetch(u, init);
  } }; };
  forceReplay(x.env);
  await eventsTick(x.env);
  x.env.AUTH_GUARD.get = real;
  assert.equal(did, true);
  assert.equal(adminDoc(x.env).enabled, true, "the page that was switched on is still there");
  await eventsIdle();
});

test("B6: switching off, the timer running out and switching on never wait for the queue - an /oauth/token exchange goes through while the queue does not answer at all", async () => {
  _resetOAuth(); _resetRate();
  const x = await withPending();
  const { env } = x;
  x.back();
  const HOST = "https://github-mcp.example.workers.dev", CB = "https://claude.ai/api/mcp/auth_callback";
  env.OAUTH = "on"; env.TOOL_LISTING = "full"; env.WAKE_WAIT_MS = "0"; env.WAKE_POLL_MS = "1";
  env.STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
  const call = (path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
  const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
  const VERIFIER = "verifier-" + "x".repeat(50);
  const challenge = Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).toString("base64url");
  const reg = await (await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB] }) })).json();
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "st-123", resource: `${HOST}/mcp`, scope: "mcp" });
  const html = await (await call(`/oauth/authorize?${q}`)).text();
  const ap = await call("/oauth/authorize", form({ req: /name="req" value="([^"]+)"/.exec(html)[1], password: MASTER, decision: "approve" }));
  const code = new URL(ap.headers.get("location")).searchParams.get("code");
  // from here on the queue never answers
  let asked = 0, release; const hold = new Promise((r) => { release = r; });
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => { if (JSON.parse(init.body).op === "ev") { asked += 1; await hold; } return s.fetch(u, init); } }; };
  let t0 = Date.now();
  assert.equal((await control(env, { action: "disable" })).status, 200);
  assert.ok(Date.now() - t0 < 2000, "DISABLE did not wait");
  assert.equal(adminDoc(env).enabled, false, "and the receipts are kept already");
  assert.equal(await lockFree(env), true, "the sign-in lock is free");
  t0 = Date.now();
  const t = await call("/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: reg.client_id, code_verifier: VERIFIER }));
  assert.equal(t.status, 200);
  assert.equal(typeof (await t.json()).access_token, "string");
  assert.ok(Date.now() - t0 < 2000, "the exchange did not wait");
  t0 = Date.now();
  assert.equal((await control(env, { action: "enable", pass_hash: await hash(), salt: SALT })).status, 200);
  assert.ok(Date.now() - t0 < 2000, "ENABLE did not wait");
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  const cookie = (lg.headers.get("set-cookie") || "").split(";")[0];
  await expire(env);
  globalThis.fetch = async () => new Response(null, { status: 204 });
  t0 = Date.now();
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 5 }, cookie })).s, 404);
  assert.ok(Date.now() - t0 < 2000, "the request that found the timer run out did not wait");
  assert.equal(adminDoc(env).enabled, false);
  assert.ok(adminDoc(env).pending.length >= x.ids.length, "nothing was lost on the way");
  assert.equal(await lockFree(env), true);
  env.AUTH_GUARD.get = real;
  release();
  await eventsIdle();
});

test("B6: a page switched on again while its expiry is being handled is never erased (cron and GET); a really expired page still goes", async () => {
  // ---- the cron read the expired doc; before it deletes, ENABLE saves a fresh page
  const a = await setup();
  await eventsIdle();
  await expire(a.env);
  let dispatches = 0;
  globalThis.fetch = async (u) => { if (/\/dispatches$/.test(String(u))) dispatches += 1; return new Response(null, { status: 204 }); };
  let did = false;
  const get = a.env.STATE.get;
  a.env.STATE.get = async (k, t) => {
    const v = await get.call(a.env.STATE, k, t);
    if (k === "admin" && !did) { did = true; assert.equal((await control(a.env, { action: "enable", pass_hash: await hash(), salt: SALT })).status, 200); }
    return v; // the cron goes on with the OLD, expired copy
  };
  const r = await adminCleanupTick(wrapState(a.env));
  assert.equal(did, true);
  assert.equal(a.env.STATE.m.has("admin"), true, "the renewed page is still there");
  assert.equal(adminDoc(a.env).expires_at, null);
  assert.equal(adminDoc(a.env).enabled, true);
  assert.equal(a.env.STATE.m.has("admin_cleanup"), false, "no clean-up was started for it");
  assert.equal(r, "none"); assert.equal(dispatches, 0);
  // ---- a GET that reads an old, expired KV copy while the newest doc (timer extended) is not expired
  const b = await setup();
  await eventsIdle();
  const fresh = adminDoc(b.env);
  const old = { ...fresh, expires_at: new Date(Date.now() - 1000).toISOString() };
  b.env.STATE.m.set("admin", JSON.stringify(old)); // this edge's KV lags
  await obj(b.env, { op: "doc_put", name: "admin", text: JSON.stringify({ ...fresh, expires_at: new Date(Date.now() + 600000).toISOString() }) });
  const g = await raw(b.env, "/admin/api/state", { method: "GET", cookie: b.cookie });
  assert.equal(g.s, 200, "the page is on: the request is served from the newest doc");
  assert.equal(b.env.STATE.m.has("admin"), true, "and nothing was deleted");
  assert.equal(b.env.STATE.m.has("admin_cleanup"), false);
  // ---- really expired (KV and the newest doc agree): deleted, clean-up started, as before
  const c = await setup();
  await eventsIdle();
  await expire(c.env);
  dispatches = 0;
  assert.equal(await adminCleanupTick(wrapState(c.env)), "dispatched");
  assert.equal(c.env.STATE.m.has("admin"), false); assert.equal(dispatches, 1);
  const d = await setup();
  await eventsIdle();
  await expire(d.env);
  assert.equal((await raw(d.env, "/admin/api/state", { method: "GET", cookie: d.cookie })).s, 404);
  assert.equal(d.env.STATE.m.has("admin"), false);
});

test("B4: saving a preset sends the tier and the NUMBER of repo patterns to the event files, not what was typed; Recent admin events reads as before", async () => {
  const { env, cookie } = await setup();
  await eventsIdle();
  const SENT = "harmless words typed-into-the-box-7e21";
  const r = await raw(env, "/admin/api/presets", { body: { action: "save", name: "p1", fields: { tier: "read-write", repos: SENT } }, cookie });
  assert.equal(r.s, 200, r.text);
  const n = r.d.presets.p1.fields.repos.length;
  assert.ok(n >= 1);
  await eventsIdle();
  const line = adminDoc(env).log[0];
  assert.match(line.what, /^preset "p1" saved: read-write, repos /, "the line on the page is the one it always was");
  const rec = adminDoc(env).pending.find((e) => e.id === line.id) || null;
  const item = stQ(env).items.find((e) => e.id === line.id);
  assert.equal(item.text, `preset "p1" saved: read-write, ${n} repo pattern(s)`);
  assert.equal(Q(env).includes("typed-into-the-box"), false, "nothing that was typed is in the queue");
  if (rec) assert.equal(rec.arch, item.text);
  // a preset without repos, and what an older version left behind (a line without its own summary): shortened on the way to the queue
  assert.equal((await raw(env, "/admin/api/presets", { body: { action: "save", name: "p2", fields: { tier: "read-only" } }, cookie })).s, 200);
  await eventsIdle();
  assert.equal(stQ(env).items.at(-1).text, 'preset "p2" saved: read-only, 0 repo pattern(s)');
  queueEvents(env, { pending: [{ id: "evt_oldpreset_1", at: "2026-12-16T10:00:00.000Z", what: `preset "old one" saved: read-write, repos ${SENT}` }] });
  queueEvents(env, { log: [{ id: "evt_oldpreset_2", at: "2026-12-16T10:00:01.000Z", what: `preset "old two" saved: read-write, repos ${SENT}` }] });
  await eventsIdle();
  assert.equal(stQ(env).items.find((e) => e.id === "evt_oldpreset_1").text, 'preset "old one" saved: read-write (repo patterns not copied)');
  assert.equal(stQ(env).items.find((e) => e.id === "evt_oldpreset_2").text, 'preset "old two" saved: read-write (repo patterns not copied)');
  assert.equal(Q(env).includes("typed-into-the-box"), false);
});
