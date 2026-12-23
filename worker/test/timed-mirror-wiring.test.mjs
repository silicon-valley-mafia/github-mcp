// Timed access step 3d piece 3b: the lifecycle mirror WIRED into the Worker (index.js / admin.js / cron).
// (a) an OAuth revoke / ended sign-in is picked up by the cron reconcile within ceil(live / batch) x 5 min
// (b) classic answers are the same with TIMED_SHADOW_MIRROR on and off (status, content-type, cache-control, body,
//     stored profiles); only server timestamps are normalised, because the two runs happen at different instants
// (c) the mirror adds no wait: a never-resolving shadow binding delays neither the admin answer nor the cron run
// (d) mirror off (flag missing / not "on") = ZERO touches of the binding, through the whole admin flow and the cron
import test from "node:test";
import assert from "node:assert/strict";
import { connectionRequest } from "./connection-request.mjs";
import worker, { _resetMemory, _resetSettings, _timedReconcile } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId, seedExistingKeys } from "../src/profiles.js";
import { mirrorScope, noteLifecycle, flushMirror } from "../src/timed-mirror.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const KEY2 = "client-key-bbbbbbbbbbbbbbbb";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
const setup = (extra = {}) => { _resetMemory(); _resetSettings(); return { MCP_KEY: [KEY, KEY2].join(","), RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv(), ...extra }; };
globalThis.fetch = async () => new Response(null, { status: 204 });

// A stand-in for the TIMED_SHADOW namespace. Every property read of the namespace is recorded (Proxy), so "zero binding
// calls" means the namespace was not even looked at. The object models the one thing the reconcile relies on: live
// shadow grants (active_connections) that a delete observation ends.
function shadow({ hang = false, sticky = false, refuse = false } = {}) { // sticky: a delete does not end the grant
  const live = new Set(), log = [], touched = [];
  let done = 0, release;
  const barrier = new Promise((r) => { release = r; });
  const stub = {
    async command(c) {
      log.push(c);
      if (hang) await barrier;
      done += 1;
      if (c.type === "active_connections") return { ok: true, ids: [...live] };
      if (c.type === "mirror" && refuse) return { ok: false, receipt: { ok: false, code: "stale" } };
      if (c.type === "mirror" && c.observation && c.observation.kind === "delete" && !sticky) live.delete(c.observation.id);
      return { ok: true };
    },
  };
  const ns = new Proxy({ idFromName: (n) => "id:" + n, get: () => stub }, { get(t, k, r) { touched.push(String(k)); return Reflect.get(t, k, r); } });
  return { ns, live, log, touched, done: () => done, release: () => release() };
}
const ctxOf = () => { const jobs = []; return { jobs, waitUntil: (p) => { jobs.push(Promise.resolve(p)); } }; };
const settle = (ctx) => Promise.allSettled(ctx.jobs);
const within = (p, ms) => Promise.race([p.then((v) => ({ v })), new Promise((r) => setTimeout(() => r({ timeout: true }), ms))]);

async function call(env, ctx, path, { method = "POST", body, headers = {}, cookie } = {}) {
  if (path === "/admin/api/connection") body = await connectionRequest(env, body);
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  return worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
}
async function loggedIn(env, ctx) {
  await call(env, ctx, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await call(env, ctx, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.headers.get("set-cookie") || "").split(";")[0];
}
// server timestamps only (ISO dates and epoch milliseconds); everything else must match byte for byte
const norm = (s) => String(s).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>").replace(/\b1\d{12}\b/g, "<ms>");

// The hooked classic routes: save, emergency Stop, Resume, reset (each answer recorded), then the stored profiles.
async function adminFlow(env) {
  const ctx = ctxOf();
  const cookie = await loggedIn(env, ctx);
  await seedExistingKeys(env, [KEY, KEY2]);
  const a = await keyId(KEY);
  const out = [];
  for (const body of [{ id: a, profile: { tier: "read-only" } }, { action: "stop", confirm: "stop" }, { action: "resume" }, { id: a, reset: true }]) {
    const path = body.id ? "/admin/api/connection" : "/admin/api/stop";
    const r = await call(env, ctx, path, { body, cookie });
    out.push({ path, status: r.status, type: r.headers.get("content-type"), cache: r.headers.get("cache-control"), body: norm(await r.text()) });
  }
  await settle(ctx);
  return { out, profiles: norm(env.STATE.m.get("profiles")), ctx };
}
async function cron(env) {
  const ctx = ctxOf();
  const r = await within(Promise.resolve(worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, env, ctx)), 5000);
  return { r, ctx };
}

// Classic state of OAuth sign-ins as oauth.js writes it: a profile row labelled "OAuth: ...", the index entry
// data.oauth[conn] = { g, at, ... } and the grant in KV (oauth_grant:<g>). A revoke / idle expiry removes the GRANT;
// the row can stay (best-effort cleanup, at worst until the 6-hour sweep). conn = keyId("oauth:<g>").
const GID = (i) => (i + 1).toString(16).repeat(32).slice(0, 32);
async function signIns(env, n, { at = "2026-12-16T12:00:00.000Z" } = {}) {
  const list = [];
  const data = { version: 1, connections: {}, oauth: {} };
  for (let i = 0; i < n; i++) {
    const g = GID(i), conn = await keyId(`oauth:${g}`);
    data.connections[conn] = { tier: "read-only", label: "OAuth: app " + i };
    data.oauth[conn] = { g, at, name: "app " + i, via: "example.com" };
    env.STATE.m.set(`oauth_grant:${g}`, JSON.stringify({ gid: g }));
    list.push({ g, conn });
  }
  env.STATE.m.set("profiles", JSON.stringify(data));
  return list;
}
const endSignIn = (env, x) => env.STATE.m.delete(`oauth_grant:${x.g}`); // the grant only: the profile row is NOT touched

test("3b (a): an OAuth revoke / ended sign-in leaves the shadow within ceil(live / batch) cron runs (batch 50 and 2) - the profile rows stay", async () => {
  for (const batch of [undefined, "2"]) { // undefined = the default (50)
    const s = shadow();
    const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", ...(batch ? { TIMED_SHADOW_RECONCILE_BATCH: batch } : {}) });
    const n = batch ? Number(batch) : 50;
    const all = await signIns(env, 7);
    for (const x of all) s.live.add(x.conn); // 7 live shadow grants
    const profilesBefore = env.STATE.m.get("profiles");
    // the first two sign-ins stay alive; the other 5 are revoked / expired: ONLY their grants go, every row stays
    const revoked = all.slice(2);
    for (const x of revoked) endSignIn(env, x);
    const bound = Math.ceil(all.length / n); // ceil(live / batch)
    const needed = Math.ceil(revoked.length / n);
    let now = Date.UTC(2026, 11, 17, 12, 0, 0), runs = 0;
    while (revoked.some((x) => s.live.has(x.conn)) && runs < 20) {
      const r = await _timedReconcile(env, now);
      assert.ok(r && r.deleted <= n, "at most one batch of deletes per run: " + JSON.stringify(r));
      runs += 1; now += 300000; // the 5-minute cron
      if (runs < needed) assert.ok(revoked.some((x) => s.live.has(x.conn)), "not faster than the batch allows");
    }
    assert.equal(runs, needed, `batch ${n}: picked up after ${runs} run(s)`);
    assert.ok(runs <= bound, `batch ${n}: ${runs} run(s) <= ceil(live ${all.length} / batch ${n}) = ${bound}`);
    assert.ok(s.live.has(all[0].conn) && s.live.has(all[1].conn), "live sign-ins are never ended");
    const dels = s.log.filter((c) => c.type === "mirror");
    assert.deepEqual(dels.map((c) => c.observation.id).sort(), revoked.map((x) => x.conn).sort(), "one delete per revoked connection");
    assert.ok(dels.every((c) => c.observation.kind === "delete"));
    assert.equal(env.STATE.m.get("profiles"), profilesBefore, "classic's rows were never touched: the revoke was seen from the OAuth store alone");
    // client-key connections are known even without a row
    const k = await keyId(KEY2); s.live.add(k);
    await _timedReconcile(env, now);
    assert.equal(s.live.has(k), true, "a client key's connection is not taken for revoked");
  }
  // one sign-in revoked later: picked up by the very next run (live 2 <= batch 50)
  const s = shadow();
  const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
  const [x, y] = await signIns(env, 2);
  s.live.add(x.conn); s.live.add(y.conn);
  const t0 = Date.UTC(2026, 11, 17, 12, 0, 0);
  await _timedReconcile(env, t0);
  assert.deepEqual([s.live.has(x.conn), s.live.has(y.conn)], [true, true], "nothing revoked yet");
  endSignIn(env, x); // the revoke: x's grant goes, its row stays
  const r = await _timedReconcile(env, t0 + 300000);
  assert.equal(r.deleted, 1);
  assert.deepEqual([s.live.has(x.conn), s.live.has(y.conn)], [false, true], "1 tick (5 minutes)");
});

test("3d review item 3: an indexed OAuth row WITHOUT an OAuth grant is deleted in 1 tick; client keys, other rows, live and brand-new sign-ins stay; unknown live-ness ends nothing", async () => {
  const t0 = Date.UTC(2026, 11, 17, 12, 0, 0);
  const dels = (s) => s.log.filter((c) => c.type === "mirror").map((c) => c.observation.id);
  { // gaOA01's case: the profile row and its index entry are there, the OAuth grant is not (0 deletes in 4 ticks before)
    const s = shadow();
    const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
    const [x] = await signIns(env, 1);
    endSignIn(env, x);
    s.live.add(x.conn);
    const r = await _timedReconcile(env, t0);
    assert.equal(r.deleted, 1, JSON.stringify(r));
    assert.deepEqual(dels(s), [x.conn]);
    assert.equal(s.live.has(x.conn), false, "within 1 tick");
    assert.ok(JSON.parse(env.STATE.m.get("profiles")).connections[x.conn], "the classic row is still there (the sweep removes it later)");
    assert.equal(s.log.filter((c) => c.type === "seed").flatMap((c) => c.rows.map((q) => q.id)).includes(x.conn), false, "an ended sign-in is not re-read in the run that ends it");
  }
  { // who stays
    const s = shadow();
    const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
    const [liveOne, young, old] = await signIns(env, 3);
    const data = JSON.parse(env.STATE.m.get("profiles"));
    // a sign-in indexed 2 minutes ago whose grant is not listed yet (KV list lag): not judged
    data.oauth[young.conn].at = new Date(t0 - 2 * 60000).toISOString(); endSignIn(env, young);
    // a row from before the index (label only), grant gone: judged
    delete data.oauth[old.conn]; endSignIn(env, old);
    // a client key WITH a row that even carries an OAuth-looking label, and a plain row of some other connection
    const key = await keyId(KEY);
    data.connections[key] = { tier: "read-only", label: "OAuth: not really" };
    const plain = "9".repeat(16);
    data.connections[plain] = { tier: "read-only", label: "Laptop" };
    // a live sign-in with NO row at all
    const rowless = await keyId(`oauth:${"c".repeat(32)}`);
    env.STATE.m.set(`oauth_grant:${"c".repeat(32)}`, JSON.stringify({ gid: "c".repeat(32) }));
    env.STATE.m.set("profiles", JSON.stringify(data));
    for (const id of [liveOne.conn, young.conn, old.conn, key, plain, rowless]) s.live.add(id);
    const r = await _timedReconcile(env, t0);
    assert.deepEqual(dels(s), [old.conn], JSON.stringify(r));
    assert.deepEqual([liveOne.conn, young.conn, key, plain, rowless].map((id) => s.live.has(id)), [true, true, true, true, true]);
    // 10 minutes after its sign-in the young one is judged too
    const r2 = await _timedReconcile(env, t0 + 10 * 60000);
    assert.equal(r2.deleted, 1);
    assert.equal(s.live.has(young.conn), false);
    assert.deepEqual([liveOne.conn, key, plain, rowless].map((id) => s.live.has(id)), [true, true, true, true]);
  }
  { // classic's OAuth store cannot be listed -> live-ness unknown -> no delete at all (fail closed), row or no row
    const s = shadow();
    const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
    const [x] = await signIns(env, 1);
    endSignIn(env, x);
    const rowless = await keyId(`oauth:${"d".repeat(32)}`);
    s.live.add(x.conn); s.live.add(rowless);
    delete env.STATE.list;
    for (let i = 0; i < 4; i++) {
      const r = await _timedReconcile(env, t0 + i * 300000);
      assert.deepEqual([r.deleted, r.skipped], [0, 0]);
    }
    assert.deepEqual(dels(s), []);
    assert.deepEqual([s.live.has(x.conn), s.live.has(rowless)], [true, true]);
  }
});

test("3b (b): classic answers of the hooked admin routes are identical with the mirror on and off", async () => {
  const off = await adminFlow(setup({ TIMED_SHADOW: shadow().ns }));
  const s = shadow();
  const on = await adminFlow(setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" }));
  assert.deepEqual(on.out.map((x) => x.status), [200, 200, 200, 200], JSON.stringify(on.out));
  assert.deepEqual(on.out, off.out, "status, content-type, cache-control and body");
  assert.equal(on.profiles, off.profiles, "the stored permissions");
  // and the mirror really ran in the ON run: Stop, Resume (of THAT Stop), reset - in commit order
  const m = s.log.filter((c) => c.type === "mirror").map((c) => c.observation);
  assert.deepEqual(m.map((o) => o.kind), ["stop", "resume", "reset"], JSON.stringify(m));
  assert.equal(m[0].stop_at, m[1].stop_at, "the Resume names the Stop it lifted");
  assert.deepEqual([m[2].id, m[2].live], [await keyId(KEY), false]);
});

test("3b (c): the mirror adds no wait - a never-resolving shadow binding delays neither the admin answer nor the cron", async () => {
  const s = shadow({ hang: true });
  const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
  const ctx = ctxOf();
  const cookie = await loggedIn(env, ctx);
  const t0 = Date.now();
  const res = await within(call(env, ctx, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie }), 2000);
  assert.ok(!res.timeout, "the classic answer came while the shadow call still hangs");
  assert.equal(res.v.status, 200);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(s.log.filter((c) => c.type === "mirror").length, 1, "the mirror call was started (in the background)");
  assert.equal(s.done(), 0, "... and is still hanging after the answer was returned");
  // the cron: the reconcile is handed to waitUntil and never awaited by scheduled()
  const c = await cron(env);
  assert.ok(!c.r.timeout, "scheduled() returned while the reconcile hangs");
  // the reconcile reads the profiles and hashes the client keys before its first binding call: wait for it (bounded)
  const until = Date.now() + 2000;
  while (!s.log.some((x) => x.type === "active_connections") && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  assert.ok(s.log.some((x) => x.type === "active_connections"), "the reconcile started in the background");
  assert.equal(s.done(), 0, "... and hangs, while scheduled() has long returned");
  s.release();
  await settle(ctx); await settle(c.ctx);
  assert.ok(s.done() >= 2, "released: the background work finished");
});

test("3b (d): mirror off (flag missing / '1' / 'off' / 'ON') = zero touches of the binding through the admin flow and the cron", async () => {
  for (const flag of [undefined, "1", "off", "ON"]) {
    const s = shadow();
    const env = setup({ TIMED_SHADOW: s.ns, ...(flag === undefined ? {} : { TIMED_SHADOW_MIRROR: flag }) });
    const f = await adminFlow(env);
    assert.deepEqual(f.out.map((x) => x.status), [200, 200, 200, 200], JSON.stringify(f.out));
    const c = await cron(env);
    assert.ok(!c.r.timeout);
    await settle(c.ctx);
    assert.equal(await _timedReconcile(env), null);
    assert.deepEqual(s.touched, [], `flag ${flag}: the namespace was not even read`);
    assert.deepEqual(s.log, [], `flag ${flag}: no command`);
  }
  // "on" without a binding: nothing to call, and classic still answers
  const env = setup({ TIMED_SHADOW_MIRROR: "on" });
  const f = await adminFlow(env);
  assert.deepEqual(f.out.map((x) => x.status), [200, 200, 200, 200]);
  assert.equal(await _timedReconcile(env), null);
});

test("3b-3 (1): two overlapping admin requests on ONE shared env (no AUTH_GUARD, no saved settings) both get their observations mirrored", async () => {
  const s = shadow();
  const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
  assert.equal(env.AUTH_GUARD, undefined);
  const ctx = ctxOf();
  const cookie = await loggedIn(env, ctx);
  await seedExistingKeys(env, [KEY, KEY2]);
  const [a, b] = [await keyId(KEY), await keyId(KEY2)];
  // hold request A after its reset is committed AND noted: at its session write ("admin") that follows the "profiles" write
  const put = env.STATE.put.bind(env.STATE);
  let armed = true, committed = false, held = false, release;
  const gate = new Promise((r) => { release = r; });
  env.STATE.put = async (k, v, o) => {
    if (armed && committed && k === "admin") { armed = false; held = true; await gate; }
    await put(k, v, o);
    if (armed && k === "profiles") committed = true;
  };
  const pA = call(env, ctx, "/admin/api/connection", { body: { id: a, reset: true }, cookie });
  const until = Date.now() + 3000;
  while (!held && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  assert.ok(held, "request A is held after its commit");
  const rB = await call(env, ctx, "/admin/api/connection", { body: { id: b, reset: true }, cookie }); // B starts, notes, flushes
  assert.equal(rB.status, 200);
  release();
  assert.equal((await pA).status, 200);
  await settle(ctx);
  const m = s.log.filter((c) => c.type === "mirror").map((c) => c.observation);
  assert.deepEqual(m.map((o) => o.kind + ":" + o.id).sort(), ["reset:" + a, "reset:" + b].sort(), JSON.stringify(m));
  assert.deepEqual(Object.getOwnPropertySymbols(env), [], "no per-request state on the shared env");
});

test("3b-3 (2): a live OAuth sign-in WITHOUT a profile row keeps its shadow grant; a revoked one is removed; an unlistable store ends nothing", async () => {
  const s = shadow();
  const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
  const [g1, g2] = ["a".repeat(32), "b".repeat(32)];
  const liveConn = await keyId(`oauth:${g1}`), revokedConn = await keyId(`oauth:${g2}`);
  env.STATE.m.set(`oauth_grant:${g1}`, JSON.stringify({ gid: g1 })); // g1 alive in classic's OAuth store, no row at all
  s.live.add(liveConn); s.live.add(revokedConn);
  const r = await _timedReconcile(env, Date.now());
  assert.deepEqual([s.live.has(liveConn), s.live.has(revokedConn)], [true, false]);
  assert.equal(r.deleted, 1);
  assert.equal(env.STATE.m.has("profiles"), false, "classic rows untouched (still none)");
  // the sign-in is revoked later (grant key gone): the next run removes it
  env.STATE.m.delete(`oauth_grant:${g1}`);
  await _timedReconcile(env, Date.now() + 300000);
  assert.equal(s.live.has(liveConn), false);
  // classic's OAuth store cannot be listed -> live-ness unknown -> no delete at all
  const s2 = shadow();
  const env2 = setup({ TIMED_SHADOW: s2.ns, TIMED_SHADOW_MIRROR: "on" });
  delete env2.STATE.list;
  s2.live.add(revokedConn);
  await _timedReconcile(env2, Date.now());
  assert.equal(s2.live.has(revokedConn), true);
  assert.equal(s2.log.filter((c) => c.type === "mirror").length, 0);
});

test("3b-3 (3): suppress confirmed deletes but retry unconfirmed refusals on every listing", async () => {
  for (const mode of ["sticky", "refused"]) {
    const s = shadow({ sticky: true, refuse: mode === "refused" });
    const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
    const id = "c".repeat(16);
    s.live.add(id);
    const dels = () => s.log.filter((c) => c.type === "mirror" && c.observation.id === id).length;
    const t0 = Date.UTC(2026, 11, 17, 12);
    await _timedReconcile(env, t0);
    assert.equal(dels(), 1, mode + ": first run sends the delete");
    const r2 = await _timedReconcile(env, t0 + 300000);
    if (mode === "refused") {
      assert.equal(dels(),2);
      assert.equal(r2.skipped,0);
      assert.equal(r2.partial,true);
      await _timedReconcile(env,t0+600000);
      assert.equal(dels(),3);
      continue;
    }
    assert.equal(dels(), 1, mode + ": second run sends no new delete");
    assert.equal(r2.skipped, 1);
    await _timedReconcile(env, t0 + 600000);
    assert.equal(dels(), 1, mode + ": nor the third");
    // still listed a day later: one bounded retry, then quiet again
    await _timedReconcile(env, t0 + 86400000 + 1);
    assert.equal(dels(), 2);
    await _timedReconcile(env, t0 + 86400000 + 300001);
    assert.equal(dels(), 2);
  }
});

test("3d stamps (re-review 5b / 6): Stop, Resume and reset are observed AT the committed document's updated_at even when the write is acknowledged late; mirror off = same answers and document", async () => {
  const DELAY = 25; // ms between the document's stamp and the acknowledgement of its write (the hook runs after it)
  const flow = async (env) => {
    const ctx = ctxOf();
    const cookie = await loggedIn(env, ctx);
    await seedExistingKeys(env, [KEY, KEY2]);
    const put = env.STATE.put.bind(env.STATE);
    env.STATE.put = async (k, v, o) => { await put(k, v, o); if (k === "profiles") await new Promise((r) => setTimeout(r, DELAY)); };
    const a = await keyId(KEY);
    const out = [], docs = [];
    for (const [path, body] of [["/admin/api/connection", { id: a, profile: { tier: "read-only" } }], ["/admin/api/stop", { action: "stop", confirm: "stop" }], ["/admin/api/stop", { action: "resume" }], ["/admin/api/connection", { id: a, reset: true }]]) {
      const r = await call(env, ctx, path, { body, cookie });
      out.push({ status: r.status, type: r.headers.get("content-type"), cache: r.headers.get("cache-control"), body: norm(await r.text()) });
      docs.push({ updated_at: JSON.parse(env.STATE.m.get("profiles")).updated_at, answered: Date.now() });
    }
    await settle(ctx);
    return { out, docs, raw: env.STATE.m.get("profiles") };
  };
  const s = shadow();
  const on = await flow(setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" }));
  const sOff = shadow();
  const off = await flow(setup({ TIMED_SHADOW: sOff.ns }));
  assert.deepEqual(on.out.map((x) => x.status), [200, 200, 200, 200], JSON.stringify(on.out));
  assert.deepEqual(on.out, off.out, "status, content-type, cache-control and body");
  assert.equal(norm(on.raw), norm(off.raw), "the stored permissions document");
  assert.deepEqual([sOff.touched, sOff.log], [[], []], "mirror off: the binding is not even read");
  const m = s.log.filter((c) => c.type === "mirror").map((c) => c.observation);
  assert.deepEqual(m.map((o) => o.kind), ["stop", "resume", "reset"], JSON.stringify(m));
  for (const [i, o] of m.entries()) {
    const doc = on.docs[i + 1]; // docs[0] is the plain save (not mirrored)
    assert.ok(Number.isFinite(Date.parse(doc.updated_at)));
    assert.equal(o.observed_at, doc.updated_at, `${o.kind}: the observation time IS the committed document's version`);
    // deterministic: the hook ran at least DELAY ms after that stamp, so its own clock could never have matched it
    assert.ok(doc.answered - Date.parse(o.observed_at) >= DELAY - 5, `${o.kind}: observed ${doc.answered - Date.parse(o.observed_at)} ms before the answer`);
  }
  assert.ok(Date.parse(m[0].stop_at) <= Date.parse(m[0].observed_at));
  assert.deepEqual(Object.keys(m[0]).sort(), ["kind", "observed_at", "stop_at"]);
  assert.deepEqual(Object.keys(m[2]).sort(), ["id", "kind", "live", "observed_at"], "the stamp is not an extra field");
  // the hook itself: an unreadable or future stamp, or one before the Stop it belongs to, falls back to the clock
  const s2 = shadow();
  const scope = mirrorScope(setup({ TIMED_SHADOW: s2.ns, TIMED_SHADOW_MIRROR: "on" }));
  const id = "a".repeat(16), t0 = Date.now(), OLD = "2026-12-01T00:00:00.000Z";
  noteLifecycle(scope, { kind: "reset", id, live: false, at: OLD });
  noteLifecycle(scope, { kind: "stop", stop_at: OLD, at: "2026-12-01T00:00:00.005Z" });
  noteLifecycle(scope, { kind: "resume", stop_at: OLD, at: "2026-12-01T00:10:00.000Z" });
  noteLifecycle(scope, { kind: "reset", id, live: false, at: "yesterday" });
  noteLifecycle(scope, { kind: "reset", id, live: false, at: new Date(t0 + 3600000).toISOString() });
  noteLifecycle(scope, { kind: "reset", id, live: false });
  noteLifecycle(scope, { kind: "stop", stop_at: OLD, at: "2026-11-30T23:59:59.000Z" });
  const ctx = ctxOf();
  flushMirror(scope, ctx); await settle(ctx);
  const got = s2.log.filter((c) => c.type === "mirror").map((c) => c.observation);
  assert.equal(got.length, 7);
  assert.deepEqual(got.slice(0, 3).map((o) => o.observed_at), [OLD, "2026-12-01T00:00:00.005Z", "2026-12-01T00:10:00.000Z"]);
  for (const o of got.slice(3)) assert.ok(Date.parse(o.observed_at) >= t0 && Date.parse(o.observed_at) <= Date.now(), JSON.stringify(o));
  assert.ok(got.every((o) => !Object.hasOwn(o, "at")));
});
