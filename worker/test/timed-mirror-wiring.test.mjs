// Timed access step 3d piece 3b: the lifecycle mirror WIRED into the Worker (index.js / admin.js / cron).
// (a) an OAuth revoke / ended sign-in is picked up by the cron reconcile within ceil(live / batch) x 5 min
// (b) classic answers are the same with TIMED_SHADOW_MIRROR on and off (status, content-type, cache-control, body,
//     stored profiles); only server timestamps are normalised, because the two runs happen at different instants
// (c) the mirror adds no wait: a never-resolving shadow binding delays neither the admin answer nor the cron run
// (d) mirror off (flag missing / not "on") = ZERO touches of the binding, through the whole admin flow and the cron
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings, _timedReconcile } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";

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

test("3b (a): an OAuth revoke / ended sign-in leaves the shadow within ceil(live / batch) cron runs (batch 50 and 2)", async () => {
  const ids = Array.from({ length: 7 }, (_, i) => String(i + 1).repeat(16).slice(0, 16)); // 1111.., 2222.., ...
  for (const batch of [undefined, "2"]) { // undefined = the default (50)
    const s = shadow();
    const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", ...(batch ? { TIMED_SHADOW_RECONCILE_BATCH: batch } : {}) });
    const n = batch ? Number(batch) : 50;
    for (const id of ids) s.live.add(id); // 7 live shadow grants
    // classic still knows the first two (rows); the other 5 were revoked / their sign-ins ended (rows gone)
    env.STATE.m.set("profiles", JSON.stringify({ version: 1, connections: { [ids[0]]: { tier: "read-only" }, [ids[1]]: { tier: "read-only" } } }));
    const revoked = ids.slice(2);
    const bound = Math.ceil(ids.length / n); // ceil(live / batch)
    const needed = Math.ceil(revoked.length / n);
    let now = Date.UTC(2026, 11, 17, 12, 0, 0), runs = 0;
    while (revoked.some((id) => s.live.has(id)) && runs < 20) {
      const r = await _timedReconcile(env, now);
      assert.ok(r && r.deleted <= n, "at most one batch of deletes per run: " + JSON.stringify(r));
      runs += 1; now += 300000; // the 5-minute cron
      if (runs < needed) assert.ok(revoked.some((id) => s.live.has(id)), "not faster than the batch allows");
    }
    assert.equal(runs, needed, `batch ${n}: picked up after ${runs} run(s)`);
    assert.ok(runs <= bound, `batch ${n}: ${runs} run(s) <= ceil(live ${ids.length} / batch ${n}) = ${bound}`);
    assert.ok(s.live.has(ids[0]) && s.live.has(ids[1]), "connections classic still knows are never ended");
    const dels = s.log.filter((c) => c.type === "mirror");
    assert.deepEqual(dels.map((c) => c.observation.id).sort(), revoked.slice().sort(), "one delete per revoked connection");
    assert.ok(dels.every((c) => c.observation.kind === "delete"));
    // client-key connections are known even without a row
    const k = await keyId(KEY2); s.live.add(k);
    await _timedReconcile(env, now);
    assert.equal(s.live.has(k), true, "a client key's connection is not taken for revoked");
  }
  // one sign-in revoked later: picked up by the very next run (live 2 <= batch 50)
  const s = shadow();
  const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
  const [x, y] = ["abcdefabcdefabcd", "0123456789abcdef"];
  s.live.add(x); s.live.add(y);
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, connections: { [x]: { tier: "read-only" }, [y]: { tier: "read-only" } } }));
  await _timedReconcile(env, Date.now());
  assert.deepEqual([s.live.has(x), s.live.has(y)], [true, true], "nothing revoked yet");
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, connections: { [y]: { tier: "read-only" } } })); // the revoke drops x's row
  await _timedReconcile(env, Date.now() + 300000);
  assert.deepEqual([s.live.has(x), s.live.has(y)], [false, true]);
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

test("3b-3 (3): reconcile deletes are idempotent per connection - an object that keeps listing the id gets no second delete", async () => {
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
