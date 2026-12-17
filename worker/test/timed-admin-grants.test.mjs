// Timed access step 3e-2: POST /admin/api/timed-shadow/grants (start | extend | end), shadow only.
// The shadow here is the REAL object core (TimedShadowCore) on node:sqlite, reached through a scripted namespace.
// Pinned: off = an unknown admin route; the same refusals as every admin API; request_id + guards required; an
// identical retry replays; a changed guard = { applied:false, reason:"stale" } with 200; durations per the owner
// answers (default 60 minutes, null = until ended, no maximum); nothing but the listed fields is accepted (no
// profile); an unavailable shadow is a diagnostic of this route only; and a shadow grant changes NO live right: the
// classic MCP answers are byte-identical to a Worker with the mirror off.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings, _timedReconcile } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId, _resetRate } from "../src/profiles.js";
import { TimedShadowCore, TABLES, SEED_TABLES } from "../src/timed-shadow-do.js";
import { TIMED_GRANTS_PATH, TIMED_PREVIEW_PATH, TIMED_STATUS_PATH } from "../src/timed-admin.js";

let DatabaseSync = null;
try { ({ DatabaseSync } = await import("node:sqlite")); } catch { DatabaseSync = null; }
const SKIP = DatabaseSync ? false : "node:sqlite not available in this Node";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const PW = "owner-master-password-1";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const HOST = "https://github-mcp.example.workers.dev";
const UNKNOWN = "/admin/api/no-such-route";
const MIN = 60000;
const TOOLS = [{ name: "get_me", inputSchema: {} }, { name: "commit_files", inputSchema: {} }];

function kv() {
  const m = new Map(), ops = [];
  return { m, ops,
    async get(k, t) { ops.push("get:" + k); const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { ops.push("put:" + k); m.set(k, v); },
    async delete(k) { ops.push("delete:" + k); m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
function sqliteStorage() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(q, ...args) {
    const st = db.prepare(q);
    if (/^SELECT/.test(q)) { const rows = st.all(...args).map((r) => ({ ...r })); return { toArray: () => rows, one: () => rows[0] }; }
    st.run(...args); return { toArray: () => [], one: () => undefined };
  } };
  return { sql, db,
    transactionSync(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
    dump: () => JSON.stringify([...TABLES, ...SEED_TABLES].map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }))])) };
}
// the TIMED_SHADOW namespace around the real core
function shadow(clock) {
  const storage = DatabaseSync ? sqliteStorage() : null;
  const core = storage ? new TimedShadowCore({ storage }, {}, { now: () => clock.t }) : null;
  const log = [], touched = [], st = { down: false };
  const stub = {
    async command(c) { log.push(c); if (st.down) throw new Error("SECRET storage exploded"); return core.command(c); },
    async read(id) { log.push({ type: "read", id }); if (st.down) throw new Error("SECRET storage exploded"); return core.read(id); },
  };
  const ns = new Proxy({ idFromName: (n) => "id:" + n, get: () => stub }, { get(t, k, r) { touched.push(String(k)); return Reflect.get(t, k, r); } });
  return { ns, log, touched, st, core, storage };
}
function setup({ mirror = "on", binding = true } = {}) {
  _resetMemory(); _resetSettings(); _resetRate();
  const STATE = kv();
  STATE.m.set("tools", JSON.stringify({ hash: "h", tools: TOOLS, at: 1 }));
  STATE.m.set("runner", JSON.stringify({ url: "https://quiet-marble-otter.trycloudflare.com", at: Date.now(), run_id: "1" }));
  const clock = { t: Date.now() };
  const s = shadow(clock);
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE, ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full", AUDIT: "off", PROFILE_SNAPSHOTS: "off",
    ...(binding ? { TIMED_SHADOW: s.ns } : {}), ...(mirror === null ? {} : { TIMED_SHADOW_MIRROR: mirror }) };
  const jobs = [];
  return { env, s, STATE, clock, ctx: { waitUntil: (p) => { jobs.push(Promise.resolve(p)); } }, settle: () => Promise.allSettled(jobs) };
}
let forwarded = 0;
globalThis.fetch = async () => { forwarded += 1; return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran" }] } }), { headers: { "content-type": "application/json" } }); };
const call = (env, ctx, path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
const post = (env, ctx, path, body, { cookie, headers } = {}) => call(env, ctx, path, { method: "POST", headers: { "content-type": "application/json", "x-admin": "1", ...(cookie ? { cookie } : {}), ...(headers || {}) }, body: JSON.stringify(body) });
const get = (env, ctx, path, { cookie } = {}) => call(env, ctx, path, { method: "GET", headers: { ...(cookie ? { cookie } : {}) } });
async function login(env, ctx) {
  const e = await post(env, ctx, "/admin/control", { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, { headers: { "x-runner-key": RUNNER_KEY } });
  assert.equal(e.status, 200);
  const r = await post(env, ctx, "/admin/login", { passcode: PASSCODE, password: PW });
  assert.equal(r.status, 200);
  return (r.headers.get("set-cookie") || "").split(";")[0];
}
const raw = async (r) => ({ status: r.status, headers: [...r.headers].sort().map(([k, v]) => `${k}: ${v}`).join("\n"), body: await r.text() });
const mcp = (env, ctx, method, params) => call(env, ctx, "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + MCP_KEY }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

// logged in, connection A saved read-only in classic, seeded into the shadow by a real reconcile run, the shadow's
// feature switch on (test set-up: no admin route switches it yet)
async function world(opts) {
  const w = setup(opts);
  const cookie = await login(w.env, w.ctx);
  const A = await keyId(MCP_KEY);
  const sv = await post(w.env, w.ctx, "/admin/api/connection", { id: A, profile: { tier: "read-only", enabled: true } }, { cookie });
  assert.equal(sv.status, 200, await sv.clone().text());
  await w.settle();
  if (w.env.TIMED_SHADOW_MIRROR === "on" && w.s.core) {
    const rec = await _timedReconcile(w.env, w.clock.t);
    assert.ok(rec && rec.seeded >= 1, JSON.stringify(rec));
    assert.equal(w.s.core.command({ type: "enable_feature", request_id: "test-enable", expected_epoch: 0 }).ok, true);
  }
  const guards = async () => {
    const p = await (await post(w.env, w.ctx, TIMED_PREVIEW_PATH, { id: A }, { cookie })).json();
    assert.equal(p.model.available, true, JSON.stringify(p.model));
    return { id: A, generation: p.model.generation, base_rev: p.model.policy_rev, stop_epoch: p.model.gate.stop_epoch, grant: p.model.grant };
  };
  const grants = (body) => post(w.env, w.ctx, TIMED_GRANTS_PATH, body, { cookie });
  return { ...w, cookie, A, guards, grants };
}

// ---------- off = an unknown admin route ----------
for (const [name, cfg] of [["flag missing", { mirror: null }], ["off", { mirror: "off" }], ["1", { mirror: "1" }], ["ON", { mirror: "ON" }], ["on without the binding", { mirror: "on", binding: false }]]) {
  test(`3e-2 off (${name}): the grants route answers exactly like an unknown admin route; the binding is never touched`, async () => {
    const { env, s, ctx } = setup(cfg);
    const A = await keyId(MCP_KEY);
    const body = { action: "start", request_id: "req-00000001", id: A, generation: 1, base_rev: 1, stop_epoch: 1, patch: { tier: "read-write" } };
    const same = async (mk) => { const [x, y] = [await raw(await mk(UNKNOWN)), await raw(await mk(TIMED_GRANTS_PATH))]; assert.deepEqual(y, x); return y; };
    assert.equal((await same((p) => post(env, ctx, p, body))).status, 404); // page off
    const cookie = await login(env, ctx);
    assert.equal((await same((p) => post(env, ctx, p, body))).status, 401);
    const q = await same((p) => post(env, ctx, p, body, { cookie }));
    assert.deepEqual([q.status, q.body], [404, '{"error":"not found"}']);
    assert.equal((await same((p) => get(env, ctx, p, { cookie }))).status, 404);
    assert.equal((await same((p) => call(env, ctx, p, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }))).status, 400);
    assert.deepEqual(s.log, []);
    assert.deepEqual(s.touched, []);
  });
}

// ---------- on: refused like every admin API ----------
test("3e-2 on: page off, no login, missing x-admin and non-JSON are refused exactly like /admin/api/connection; GET is an unknown route; the shadow is not asked", { skip: SKIP }, async () => {
  const { env, s, ctx } = setup();
  const A = await keyId(MCP_KEY);
  const body = { action: "start", request_id: "req-00000001", id: A, generation: 1, base_rev: 1, stop_epoch: 1, patch: { tier: "read-write" } };
  const pair = async (mk) => { const [x, y] = [await raw(await mk("/admin/api/connection")), await raw(await mk(TIMED_GRANTS_PATH))]; assert.deepEqual(y, x); return y; };
  assert.equal((await pair((p) => post(env, ctx, p, body))).status, 404);
  const cookie = await login(env, ctx);
  assert.equal((await pair((p) => post(env, ctx, p, body))).status, 401);
  assert.equal((await pair((p) => post(env, ctx, p, body, { cookie: "gm_admin=" + "0".repeat(64) }))).status, 401);
  const b1 = await pair((p) => call(env, ctx, p, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }));
  assert.deepEqual([b1.status, b1.body], [400, '{"error":"bad request"}']);
  assert.equal((await pair((p) => call(env, ctx, p, { method: "POST", headers: { cookie, "x-admin": "1", "content-type": "text/plain" }, body: JSON.stringify(body) }))).status, 400);
  const g = await raw(await get(env, ctx, TIMED_GRANTS_PATH, { cookie })), u = await raw(await get(env, ctx, UNKNOWN, { cookie }));
  assert.deepEqual(g, u);
  assert.deepEqual(s.log, []);
});

// ---------- on: bad bodies are refused here; nothing but the listed fields is accepted ----------
test("3e-2 on: request_id and every guard are required; unknown fields (profile, effective profile, actor, type) are refused; the shadow is not asked", { skip: SKIP }, async () => {
  const w = await world();
  const g = await w.guards();
  w.s.log.length = 0;
  const ok = { action: "start", request_id: "req-00000001", id: g.id, generation: g.generation, base_rev: g.base_rev, stop_epoch: g.stop_epoch, patch: { tier: "read-write" } };
  const without = (k) => { const o = { ...ok }; delete o[k]; return o; };
  const cases = [
    [[], undefined], ["x", undefined], [{}, "action"], [{ ...ok, action: "stop" }, "action"], [{ ...ok, action: "enable_feature" }, "action"], [{ ...ok, action: "permanent_edit" }, "action"],
    [without("request_id"), "request_id"], [{ ...ok, request_id: "short" }, "request_id"], [{ ...ok, request_id: "mirror:reset:x:1" }, "request_id"], [{ ...ok, request_id: 12345678 }, "request_id"],
    [without("generation"), "generation"], [without("base_rev"), "base_rev"], [without("stop_epoch"), "stop_epoch"], [without("patch"), "patch"], [without("id"), "id"],
    [{ ...ok, generation: "1" }, "generation"], [{ ...ok, generation: 0 }, "generation"], [{ ...ok, base_rev: 1.5 }, "base_rev"], [{ ...ok, stop_epoch: -1 }, "stop_epoch"], [{ ...ok, id: "nope" }, "id"],
    [{ ...ok, patch: "tier" }, "patch"], [{ ...ok, patch: null }, "patch"], [{ ...ok, duration_minutes: 0 }, "duration_minutes"], [{ ...ok, duration_minutes: "60" }, "duration_minutes"], [{ ...ok, duration_minutes: 1.5 }, "duration_minutes"],
    // no route accepts a profile / an effective profile / who is acting / another command type
    [{ ...ok, profile: { tier: "full" } }, "profile"], [{ ...ok, effective_profile: { tier: "full" } }, "effective_profile"], [{ ...ok, actor_ref: "system/cron" }, "actor_ref"], [{ ...ok, type: "stop" }, "type"],
    [{ ...ok, grant_id: `tg_${g.id}_1_1` }, "grant_id"], [{ ...ok, add_minutes: 5 }, "add_minutes"],
    [{ action: "extend", request_id: "req-00000002", id: g.id, generation: 1, grant_id: `tg_${g.id}_1_1`, grant_rev: 1, base_rev: 1, stop_epoch: 1 }, "add_minutes"],
    [{ action: "extend", request_id: "req-00000002", id: g.id, generation: 1, grant_id: `tg_${"9".repeat(16)}_1_1`, grant_rev: 1, base_rev: 1, stop_epoch: 1, add_minutes: 5 }, "grant_id"],
    [{ action: "end", request_id: "req-00000003", id: g.id, generation: 1, grant_id: "tg_x", grant_rev: 1 }, "grant_id"],
    [{ action: "end", request_id: "req-00000003", id: g.id, generation: 1, grant_id: `tg_${g.id}_1_1` }, "grant_rev"],
    [{ action: "end", request_id: "req-00000003", id: g.id, generation: 1, grant_id: `tg_${g.id}_1_1`, grant_rev: 1, patch: {} }, "patch"],
  ];
  for (const [body, field] of cases) {
    const r = await w.grants(body);
    const b = await r.json();
    assert.deepEqual([r.status, b.shadow_only, b.applied, b.reason, b.field], [400, true, false, "bad_request", field], JSON.stringify(body));
  }
  assert.deepEqual(w.s.log, [], "no bad request reached the shadow");
  // a patch that is not a raise the model allows is refused BY THE MODEL (200, applied:false), nothing granted
  for (const patch of [{ enabled: true }, { label: "x" }, { nope: 1 }, {}]) {
    const r = await w.grants({ ...ok, request_id: "req-patch-" + Object.keys(patch).join("") + "-0001", patch });
    const b = await r.json();
    assert.deepEqual([r.status, b.shadow_only, b.applied], [200, true, false], JSON.stringify([patch, b]));
    assert.match(b.reason, /^[a-z_]+$/);
  }
  assert.equal((await (await get(w.env, w.ctx, TIMED_STATUS_PATH, { cookie: w.cookie })).json()).shadow.live_grants, 0);
});

// ---------- on: start / extend / end, retry, stale ----------
test("3e-2 on: start (default 60 minutes), identical retry replays, a reused request_id is refused, stale guards answer applied:false reason:stale with 200, extend and end", { skip: SKIP }, async () => {
  const w = await world();
  const g = await w.guards();
  assert.equal(g.grant, null);
  const puts0 = w.STATE.ops.filter((o) => o === "put:profiles").length, profiles0 = w.STATE.m.get("profiles");
  const start = { action: "start", request_id: "req-start-0001", id: g.id, generation: g.generation, base_rev: g.base_rev, stop_epoch: g.stop_epoch, patch: { tier: "read-write" } };
  // stale guards first: 200, applied:false, reason "stale", the detail and the current value; nothing written
  const before = w.s.storage.dump();
  for (const [body, detail, cur] of [
    [{ ...start, request_id: "req-stale-0001", base_rev: g.base_rev + 1 }, "stale_policy", { policy_rev: g.base_rev }],
    [{ ...start, request_id: "req-stale-0002", stop_epoch: g.stop_epoch + 1 }, "stale_stop", { stop_epoch: g.stop_epoch }],
    [{ ...start, request_id: "req-stale-0003", generation: g.generation + 1 }, "stale_generation", { generation: g.generation }],
  ]) {
    const r = await w.grants(body);
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.deepEqual([b.shadow_only, b.applied, b.reason, b.detail], [true, false, "stale", detail], JSON.stringify(b));
    for (const [k, v] of Object.entries(cur)) assert.equal(b.current[k], v, JSON.stringify(b));
    assert.equal(b.error, undefined, "no error text");
  }
  assert.equal((await (await get(w.env, w.ctx, TIMED_STATUS_PATH, { cookie: w.cookie })).json()).shadow.live_grants, 0);
  void before;
  // start: acknowledged after the commit - the grant is in the object when the answer arrives
  const t0 = w.clock.t;
  const r1 = await w.grants(start);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("cache-control"), "no-store");
  const t1 = await r1.text(), b1 = JSON.parse(t1);
  assert.deepEqual(Object.keys(b1), ["shadow_only", "action", "request_id", "applied", "result"]);
  assert.deepEqual([b1.shadow_only, b1.action, b1.request_id, b1.applied], [true, "start", "req-start-0001", true]);
  assert.match(b1.result.grant_id, new RegExp(`^tg_${g.id}_${g.generation}_\\d+$`));
  assert.equal(b1.result.grant_rev, 1);
  assert.equal(Date.parse(b1.result.end_at) - Date.parse(b1.result.start_at), 60 * MIN, "default duration: 1 hour");
  assert.equal(Date.parse(b1.result.start_at), t0);
  assert.equal(w.s.core.read(g.id).grant.grant_id, b1.result.grant_id, "committed before the answer");
  const after = await w.guards();
  assert.deepEqual([after.grant.grant_id, after.grant.grant_rev], [b1.result.grant_id, 1]);
  // identical retry (a minute later): the same answer, no second grant, nothing written
  w.clock.t += MIN;
  const snap = w.s.storage.dump();
  const r2 = await w.grants(start);
  assert.equal(await r2.text(), t1, "the recorded result is replayed byte for byte");
  assert.equal(w.s.storage.dump(), snap, "the retry wrote nothing");
  // the same request_id with other content: refused, nothing changed
  const r3 = await (await w.grants({ ...start, patch: { tier: "full" } })).json();
  assert.deepEqual([r3.applied, r3.reason], [false, "request_id_reused"]);
  // a second start while one is active: refused by the model, with the active grant named
  const r4 = await (await w.grants({ ...start, request_id: "req-start-0002" })).json();
  assert.deepEqual([r4.applied, r4.reason, r4.current.grant_id], [false, "active_grant", b1.result.grant_id]);
  assert.equal((await (await get(w.env, w.ctx, TIMED_STATUS_PATH, { cookie: w.cookie })).json()).shadow.live_grants, 1, "still exactly one grant");
  // extend: stale grant revision -> stale; right revision -> applied, revision 2
  const ext = { action: "extend", request_id: "req-extend-0001", id: g.id, generation: g.generation, grant_id: b1.result.grant_id, grant_rev: 1, base_rev: g.base_rev, stop_epoch: g.stop_epoch, add_minutes: 30 };
  const e0 = await (await w.grants({ ...ext, request_id: "req-extend-0000", grant_rev: 2 })).json();
  assert.deepEqual([e0.applied, e0.reason, e0.detail, e0.current.grant_rev], [false, "stale", "stale_grant", 1]);
  const e1 = await (await w.grants(ext)).json();
  assert.deepEqual([e1.applied, e1.result.changed, e1.result.grant_rev], [true, true, 2]);
  assert.equal(Date.parse(e1.result.end_at) - Date.parse(e1.result.old_end_at), 30 * MIN);
  assert.deepEqual(await (await w.grants(ext)).json(), e1, "extend retry replays");
  // extend with add_minutes null = until ended (no maximum)
  const e2 = await (await w.grants({ ...ext, request_id: "req-extend-0002", grant_rev: 2, add_minutes: null })).json();
  assert.deepEqual([e2.applied, e2.result.end_at, e2.result.grant_rev], [true, null, 3], JSON.stringify(e2));
  // end: stale revision -> stale; right revision -> ended; again -> the recorded answer; a new request -> not_active
  const end = { action: "end", request_id: "req-end-0001", id: g.id, generation: g.generation, grant_id: b1.result.grant_id, grant_rev: 3 };
  const x0 = await (await w.grants({ ...end, request_id: "req-end-0000", grant_rev: 1 })).json();
  assert.deepEqual([x0.applied, x0.reason, x0.detail], [false, "stale", "stale_grant"]);
  const x1 = await (await w.grants(end)).json();
  assert.deepEqual([x1.applied, x1.result.grant_id, x1.result.reason], [true, b1.result.grant_id, "owner_ended"]);
  assert.deepEqual(await (await w.grants(end)).json(), x1);
  const x2 = await (await w.grants({ ...end, request_id: "req-end-0002" })).json();
  assert.deepEqual([x2.applied, x2.reason], [false, "not_active"]);
  assert.equal((await w.guards()).grant, null);
  // durations per the owner answers: null = until ended; a very long one is accepted (no maximum)
  const g2 = await w.guards();
  const s2 = await (await w.grants({ ...start, request_id: "req-start-0003", base_rev: g2.base_rev, stop_epoch: g2.stop_epoch, duration_minutes: null })).json();
  assert.deepEqual([s2.applied, s2.result.end_at], [true, null], JSON.stringify(s2));
  const x3 = await (await w.grants({ ...end, request_id: "req-end-0003", grant_id: s2.result.grant_id, grant_rev: 1 })).json();
  assert.equal(x3.applied, true);
  const s3 = await (await w.grants({ ...start, request_id: "req-start-0004", duration_minutes: 10 * 365 * 24 * 60 })).json();
  assert.equal(s3.applied, true, JSON.stringify(s3));
  assert.equal(Date.parse(s3.result.end_at) - Date.parse(s3.result.start_at), 10 * 365 * 24 * 60 * MIN);
  // every answer said shadow_only; classic's stored permissions were never written by this route
  assert.equal(w.STATE.ops.filter((o) => o === "put:profiles").length, puts0, "the grants route never wrote the permissions document");
  assert.equal(w.STATE.m.get("profiles"), profiles0);
});

// ---------- the proof: a shadow grant changes no live right ----------
test("3e-2: after a shadow start that raises the tier, the classic MCP answers (denied write call, allowed call, tools/list) are byte-identical to a Worker with the mirror off", { skip: SKIP }, async () => {
  const on = await world();
  const off = await world({ mirror: "off" });
  const g = await on.guards();
  const s = await (await on.grants({ action: "start", request_id: "req-proof-0001", id: g.id, generation: g.generation, base_rev: g.base_rev, stop_epoch: g.stop_epoch, patch: { tier: "full" }, duration_minutes: null })).json();
  assert.equal(s.applied, true, JSON.stringify(s));
  const rd = on.s.core.read(g.id);
  assert.deepEqual([rd.ok, rd.decision.elevated, rd.decision.reason], [true, true, "active"], "the MODEL would elevate this connection");
  const calls = [
    ["tools/call", { name: "commit_files", arguments: { owner: "o", repo: "r", branch: "main", message: "m", files: [{ path: "a", text: "b" }] } }],
    ["tools/call", { name: "get_me", arguments: {} }],
    ["tools/list", {}],
  ];
  for (const [method, params] of calls) {
    forwarded = 0;
    const a = await raw(await mcp(on.env, on.ctx, method, params));
    const fa = forwarded; forwarded = 0;
    const b = await raw(await mcp(off.env, off.ctx, method, params));
    assert.deepEqual(a, b, method + " " + (params.name || ""));
    assert.equal(fa, forwarded, "the same number of runner calls");
    if (params.name === "commit_files") {
      assert.equal(fa, 0, "the write call was not forwarded");
      assert.match(a.body, /"error"|isError/, "classic still denies the write: " + a.body.slice(0, 200));
      assert.doesNotMatch(a.body, /"text":"ran"/);
    }
  }
  // classic's own view of the connection is unchanged too
  const norm = (x) => String(x).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>").replace(/\b1\d{12}\b/g, "<ms>");
  const st = async (w) => norm(await (await get(w.env, w.ctx, "/admin/api/state", { cookie: w.cookie })).text());
  assert.equal(await st(on), await st(off), "the admin page's state (connections, tiers) is the same");
  assert.equal(JSON.parse(on.STATE.m.get("profiles")).connections[on.A].tier, "read-only");
  assert.deepEqual(JSON.parse(on.STATE.m.get("profiles")).connections[on.A], JSON.parse(off.STATE.m.get("profiles")).connections[off.A]);
});

// ---------- shadow unavailable: a diagnostic of this route only ----------
test("3e-2 on, shadow unavailable: the grants route answers 503 applied:false reason:unavailable without the error text; a save, a login failure and an MCP call answer as before", { skip: SKIP }, async () => {
  const w = await world();
  const g = await w.guards();
  const healthy = await world();
  w.s.st.down = true;
  const r = await w.grants({ action: "start", request_id: "req-down-0001", id: g.id, generation: g.generation, base_rev: g.base_rev, stop_epoch: g.stop_epoch, patch: { tier: "read-write" } });
  const t = await r.text(), b = JSON.parse(t);
  assert.equal(r.status, 503);
  assert.deepEqual(b, { shadow_only: true, action: "start", request_id: "req-down-0001", applied: false, reason: "unavailable", detail: "rpc_failed", error: "shadow unavailable" });
  assert.doesNotMatch(t, /SECRET|exploded/);
  const norm = (x) => String(x).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>").replace(/\b1\d{12}\b/g, "<ms>");
  const both = async (f) => { const [x, y] = [await raw(await f(w)), await raw(await f(healthy))]; assert.deepEqual({ ...x, body: norm(x.body) }, { ...y, body: norm(y.body) }); return x; };
  assert.equal((await both((v) => post(v.env, v.ctx, "/admin/api/connection", { id: v.A, profile: { tier: "read-only" } }, { cookie: v.cookie }))).status, 200);
  assert.equal((await both((v) => post(v.env, v.ctx, "/admin/login", { passcode: PASSCODE, password: "wrong" }))).status, 401);
  assert.equal((await both((v) => mcp(v.env, v.ctx, "tools/call", { name: "get_me", arguments: {} }))).status, 200);
  assert.equal((await both((v) => get(v.env, v.ctx, UNKNOWN, { cookie: v.cookie }))).status, 404);
  // back up: the SAME request id now goes through (the failed attempt recorded nothing)
  w.s.st.down = false;
  const again = await (await w.grants({ action: "start", request_id: "req-down-0001", id: g.id, generation: g.generation, base_rev: g.base_rev, stop_epoch: g.stop_epoch, patch: { tier: "read-write" } })).json();
  assert.equal(again.applied, true, JSON.stringify(again));
});

// ---------- no lock while the object works ----------
test("3e-2 on: a grants request waiting on the shadow holds no lock - a save, a slow save, a login and an MCP call finish meanwhile", { skip: SKIP }, async () => {
  const w = await world();
  const g = await w.guards();
  let release;
  const barrier = new Promise((r) => { release = r; });
  const stub = w.s.ns.get("x");
  const c0 = stub.command;
  stub.command = async (c) => { if (c.type === "start") await barrier; return c0(c); };
  const hung = w.grants({ action: "start", request_id: "req-hang-0001", id: g.id, generation: g.generation, base_rev: g.base_rev, stop_epoch: g.stop_epoch, patch: { tier: "read-write" } });
  const within = (p, ms) => Promise.race([p.then((v) => ({ v })), new Promise((r) => setTimeout(() => r({ timeout: true }), ms))]);
  await new Promise((r) => setTimeout(r, 20));
  const U = "9".repeat(16);
  for (const [what, p] of [["save", post(w.env, w.ctx, "/admin/api/connection", { id: U, profile: { tier: "read-only" } }, { cookie: w.cookie })],
    ["slow save", post(w.env, w.ctx, "/admin/api/listed", { value: "none" }, { cookie: w.cookie })],
    ["login", post(w.env, w.ctx, "/admin/login", { passcode: PASSCODE, password: PW })],
    ["mcp", mcp(w.env, w.ctx, "tools/call", { name: "get_me", arguments: {} })]]) {
    const x = await within(p, 2000);
    assert.equal(x.timeout, undefined, what + " is not blocked");
    assert.equal(x.v.status, 200, what);
  }
  assert.equal((await within(hung, 30)).timeout, true, "the grants request is still waiting: no answer before the commit");
  release();
  const b = await (await hung).json();
  assert.equal(b.applied, true, JSON.stringify(b));
});
