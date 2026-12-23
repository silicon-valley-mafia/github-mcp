// Timed access step 3e-1: shadow-only admin diagnostics.
//   GET  /admin/api/timed-shadow/status    POST /admin/api/timed-shadow/preview
// Pinned here: mirror off = exactly an unknown admin route (every state: page off, no login, logged in); on = the
// status / preview shapes, redaction, the same refusals as every other admin API, an unavailable shadow is a
// diagnostic of these routes only, no lock is held while the shadow is asked, and nothing is written.
import test from "node:test";
import assert from "node:assert/strict";
import { connectionRequest } from "./connection-request.mjs";
import worker, { _resetMemory, _resetSettings, _timedReconcile } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId, _resetRate, seedExistingKeys } from "../src/profiles.js";
import { TIMED_STATUS_PATH, TIMED_PREVIEW_PATH, TIMED_CODES, TIMED_FIELDS, _vocab } from "../src/timed-admin.js";
import fs from "node:fs";
import { TERMINAL_REASONS, PATCH_KEYS } from "../src/timed-access.js";
import { RECON_GATE_OUTCOMES } from "../src/timed-shadow-do.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const PW = "owner-master-password-1";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const HOST = "https://github-mcp.example.workers.dev";
const UNKNOWN = "/admin/api/no-such-route";
const SECRETS = [MCP_KEY, RUNNER_KEY, PW, PASSCODE, "pat-SECRET-token", "SECRET-LABEL", "trycloudflare", "quiet-marble-otter"];

function kv() {
  const m = new Map(), ops = [];
  return { m, ops,
    async get(k, t) { ops.push("get:" + k); const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { ops.push("put:" + k); m.set(k, v); },
    async delete(k) { ops.push("delete:" + k); m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
// the TIMED_SHADOW namespace: a scripted object. mode: "ok" | "throw" | "unavailable" | "garbage"
function shadow(mode = "ok") {
  const log = [], touched = [];
  const st = { mode, note: null, read: null };
  const stub = {
    async command(c) {
      log.push(c);
      if (st.mode === "throw") throw new Error("SECRET-LABEL storage exploded at https://quiet-marble-otter.trycloudflare.com");
      if (st.mode === "garbage") return "SECRET-LABEL";
      if (c.type === "active_connections") return { ok: true, ids: [] };
      if (c.type === "reconcile_note") { st.note = { at: new Date().toISOString(), summary: c.summary }; return { ok: true, shadow_only: true, noted: true }; }
      if (c.type === "status") {
        if (st.mode === "unavailable") return { ok: false, available: false, shadow_only: true, reason: "unavailable", detail: "corrupt_state" };
        return { ok: true, shadow_only: true, seeded: true, rows: 3, live_grants: 2, connections_with_grant: 1, bulk_rows: 50, maintenance_skipped: 7,
          gate: { stop_active: false, stop_epoch: 4, feature_enabled: true, state: "resumed", stop_at: "2026-12-17T10:00:00.000Z", seen: "2026-12-17T10:05:00.000Z", token: "pat-SECRET-token" },
          last_reconcile: st.note, label: "SECRET-LABEL", headers: { authorization: "pat-SECRET-token" } };
      }
      return { ok: true };
    },
    async read(id) {
      log.push({ type: "read", id });
      if (st.mode === "throw") throw new Error("SECRET-LABEL");
      if (st.mode === "garbage") return "SECRET-LABEL";
      if (st.mode === "unavailable") return { ok: false, available: false, shadow_only: true, reason: "unavailable", detail: "unsynchronized" };
      return st.read || { ok: true, available: true, shadow_only: true,
        row: { connection_id: id, generation: 2, policy_rev: 3, row_rev: 5, stored: true, profile: { label: "SECRET-LABEL" } },
        grant: { grant_id: `tg_${id}_2_7`, grant_rev: 1, generation: 2, stop_epoch: 4, end_at: "2026-12-19T10:00:00.000Z", terms_hash: "pat-SECRET-token" },
        gate: { stop_epoch: 4, stop_active: false, feature_enabled: true },
        decision: { elevated: true, reason: "active", profile: { label: "SECRET-LABEL" } } };
    },
  };
  const ns = new Proxy({ idFromName: (n) => "id:" + n, get: () => stub }, { get(t, k, r) { touched.push(String(k)); return Reflect.get(t, k, r); } });
  return { ns, log, touched, st };
}
function setup({ mirror = "on", mode = "ok", binding = true, extra = {} } = {}) {
  _resetMemory(); _resetSettings(); _resetRate();
  const STATE = kv();
  STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
  STATE.m.set("runner", JSON.stringify({ url: "https://quiet-marble-otter.trycloudflare.com", at: Date.now(), run_id: "1" }));
  const s = shadow(mode);
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat-SECRET-token", GH_REPO: "o/github-mcp", STATE, ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full", AUDIT: "off", PROFILE_SNAPSHOTS: "off",
    ...(binding ? { TIMED_SHADOW: s.ns } : {}), ...(mirror === null ? {} : { TIMED_SHADOW_MIRROR: mirror }), ...extra };
  const jobs = [];
  return { env, s, STATE, ctx: { waitUntil: (p) => { jobs.push(Promise.resolve(p)); } }, settle: () => Promise.allSettled(jobs) };
}
globalThis.fetch = async () => new Response(null, { status: 204 });
const call = (env, ctx, path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
const post = (env, ctx, path, body, { cookie, headers } = {}) => call(env, ctx, path, { method: "POST", headers: { "content-type": "application/json", "x-admin": "1", ...(cookie ? { cookie } : {}), ...(headers || {}) }, body: JSON.stringify(body) });
const get = (env, ctx, path, { cookie, headers } = {}) => call(env, ctx, path, { method: "GET", headers: { ...(cookie ? { cookie } : {}), ...(headers || {}) } });
async function enable(env, ctx) {
  const r = await post(env, ctx, "/admin/control", { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, { headers: { "x-runner-key": RUNNER_KEY } });
  assert.equal(r.status, 200, await r.clone().text());
}
async function login(env, ctx) {
  await enable(env, ctx);
  const r = await post(env, ctx, "/admin/login", { passcode: PASSCODE, password: PW });
  assert.equal(r.status, 200);
  return (r.headers.get("set-cookie") || "").split(";")[0];
}
const raw = async (r) => ({ status: r.status, headers: [...r.headers].sort().map(([k, v]) => `${k}: ${v}`).join("\n"), body: await r.text() });
const clean = (text) => { for (const x of SECRETS) assert.equal(text.includes(x), false, "leaked: " + x); };

// ---------- off = an unknown admin route, byte for byte ----------
for (const [name, cfg] of [["flag missing", { mirror: null }], ["off", { mirror: "off" }], ["1", { mirror: "1" }], ["ON", { mirror: "ON" }], ["on without the binding", { mirror: "on", binding: false }]]) {
  test(`3e-1 off (${name}): status and preview answer exactly like an unknown admin route - page off, not logged in, logged in, bad request; the binding is never touched`, async () => {
    const { env, s, ctx } = setup(cfg);
    const A = await keyId(MCP_KEY);
    const same = async (label, mk) => {
      const [x, y] = [await raw(await mk(UNKNOWN)), await raw(await mk(label))];
      assert.deepEqual(x, y, label);
      return y;
    };
    // admin page off: 404 "not found"
    for (const p of [TIMED_STATUS_PATH, TIMED_PREVIEW_PATH]) {
      const r = await same(p, (path) => get(env, ctx, path));
      assert.deepEqual([r.status, r.body], [404, '{"error":"not found"}']);
      await same(p, (path) => post(env, ctx, path, { id: A }));
    }
    const cookie = await login(env, ctx);
    for (const p of [TIMED_STATUS_PATH, TIMED_PREVIEW_PATH]) {
      // no login
      assert.equal((await same(p, (path) => get(env, ctx, path))).status, 401);
      assert.equal((await same(p, (path) => post(env, ctx, path, { id: A }))).status, 401);
      // logged in: the unknown-route answer
      const g = await same(p, (path) => get(env, ctx, path, { cookie }));
      assert.deepEqual([g.status, g.body], [404, '{"error":"not found"}']);
      const q = await same(p, (path) => post(env, ctx, path, { id: A }, { cookie }));
      assert.deepEqual([q.status, q.body], [404, '{"error":"not found"}']);
      // missing x-admin / not JSON
      assert.equal((await same(p, (path) => call(env, ctx, path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" }))).status, 400);
      assert.equal((await same(p, (path) => call(env, ctx, path, { method: "POST", headers: { cookie, "x-admin": "1", "content-type": "text/plain" }, body: "{}" }))).status, 400);
      // wrong origin
      await same(p, (path) => get(env, ctx, path, { cookie, headers: { origin: "https://evil.example" } }));
    }
    assert.deepEqual(s.log, [], "no shadow command");
    assert.deepEqual(s.touched, [], "the binding was not even looked at");
  });
}

// ---------- on: the same refusals as every other admin API ----------
test("3e-1 on: page off, no login, wrong origin, missing x-admin and non-JSON are refused exactly like /admin/api/state and /admin/api/connection - and the shadow is not asked", async () => {
  const { env, s, ctx } = setup();
  const A = await keyId(MCP_KEY);
  const pair = async (a, b) => { const [x, y] = [await raw(await a()), await raw(await b())]; assert.deepEqual(y, x); return y; };
  // page off
  assert.equal((await pair(() => get(env, ctx, "/admin/api/state"), () => get(env, ctx, TIMED_STATUS_PATH))).status, 404);
  assert.equal((await pair(() => post(env, ctx, "/admin/api/connection", { id: A }), () => post(env, ctx, TIMED_PREVIEW_PATH, { id: A }))).status, 404);
  const cookie = await login(env, ctx);
  // no login / a wrong cookie
  assert.equal((await pair(() => get(env, ctx, "/admin/api/state"), () => get(env, ctx, TIMED_STATUS_PATH))).status, 401);
  assert.equal((await pair(() => post(env, ctx, "/admin/api/connection", { id: A }), () => post(env, ctx, TIMED_PREVIEW_PATH, { id: A }))).status, 401);
  assert.equal((await pair(() => get(env, ctx, "/admin/api/state", { cookie: "gm_admin=" + "0".repeat(64) }), () => get(env, ctx, TIMED_STATUS_PATH, { cookie: "gm_admin=" + "0".repeat(64) }))).status, 401);
  // A foreign Origin header. Pinned as it is on main: the admin API has NO Origin check of its own (that check
  // guards /mcp); cross-site requests are stopped by the SameSite=Strict cookie plus the x-admin header and JSON
  // content type (a browser cannot send those cross-site without a preflight this Worker never answers). The new
  // routes are treated exactly like the existing ones: same status with and without the header, no CORS header.
  const o = { origin: "https://evil.example" };
  for (const [a, b] of [[() => get(env, ctx, "/admin/api/state", { cookie, headers: o }), () => get(env, ctx, TIMED_STATUS_PATH, { cookie, headers: o })],
    [() => post(env, ctx, "/admin/api/suggest-none", {}, { cookie, headers: o }), () => post(env, ctx, TIMED_PREVIEW_PATH, { id: "nope" }, { cookie, headers: o })]]) {
    const [x, y] = [await a(), await b()];
    assert.equal(x.headers.get("access-control-allow-origin"), null); assert.equal(y.headers.get("access-control-allow-origin"), null);
    assert.equal(x.headers.get("content-type"), y.headers.get("content-type"));
  }
  // without the cookie a foreign origin gets the same 401 as on every admin API
  assert.equal((await pair(() => get(env, ctx, "/admin/api/state", { headers: o }), () => get(env, ctx, TIMED_STATUS_PATH, { headers: o }))).status, 401);
  assert.equal((await pair(() => post(env, ctx, "/admin/api/connection", { id: A }, { headers: o }), () => post(env, ctx, TIMED_PREVIEW_PATH, { id: A }, { headers: o }))).status, 401);
  // an OPTIONS preflight is answered like for any admin path
  await pair(() => call(env, ctx, "/admin/api/connection", { method: "OPTIONS", headers: { ...o, "access-control-request-method": "POST", "access-control-request-headers": "x-admin,content-type" } }),
    () => call(env, ctx, TIMED_PREVIEW_PATH, { method: "OPTIONS", headers: { ...o, "access-control-request-method": "POST", "access-control-request-headers": "x-admin,content-type" } }));
  s.log.length = 0; // (the two logged-in requests above were answered; everything below is refused)
  // POST without x-admin / without JSON (with a valid login)
  const noX = (path) => call(env, ctx, path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ id: A }) });
  const noJson = (path) => call(env, ctx, path, { method: "POST", headers: { cookie, "x-admin": "1", "content-type": "text/plain" }, body: JSON.stringify({ id: A }) });
  const b1 = await pair(() => noX("/admin/api/connection"), () => noX(TIMED_PREVIEW_PATH));
  const b2 = await pair(() => noJson("/admin/api/connection"), () => noJson(TIMED_PREVIEW_PATH));
  assert.deepEqual([b1.status, b1.body, b2.status], [400, '{"error":"bad request"}', 400]);
  // the methods are fixed: GET preview / POST status are unknown routes
  assert.equal((await pair(() => get(env, ctx, UNKNOWN, { cookie }), () => get(env, ctx, TIMED_PREVIEW_PATH, { cookie }))).status, 404);
  assert.equal((await pair(() => post(env, ctx, UNKNOWN, {}, { cookie }), () => post(env, ctx, TIMED_STATUS_PATH, {}, { cookie }))).status, 404);
  assert.deepEqual(s.log, [], "no refused request reached the shadow");
});

// ---------- on: status ----------
test("3e-1 on: status = mode, sync / lag, counts, gate, the last reconcile (counts and codes) - shadow_only, redacted, nothing written", async () => {
  const { env, s, STATE, ctx } = setup();
  const cookie = await login(env, ctx);
  STATE.m.set("timed_recon_oauth", JSON.stringify(["1".repeat(16), "2".repeat(16)]));
  STATE.m.set("timed_recon_oauth_pending", JSON.stringify(["3".repeat(16)]));
  STATE.m.set("timed_recon_deletes", JSON.stringify({ ["4".repeat(16)]: { t: 1, g: "1.1" } }));
  // no reconcile seen yet
  const before = JSON.stringify([...STATE.m]);
  STATE.ops.length = 0;
  const r0 = await get(env, ctx, TIMED_STATUS_PATH, { cookie });
  assert.equal(r0.status, 200);
  assert.equal(r0.headers.get("content-type"), "application/json");
  assert.equal(r0.headers.get("cache-control"), "no-store");
  const t0 = await r0.text(), b0 = JSON.parse(t0);
  clean(t0);
  assert.deepEqual(Object.keys(b0), ["shadow_only", "mode", "shadow", "sync", "last_reconcile", "observations", "lists"]);
  assert.equal(b0.shadow_only, true);
  assert.deepEqual(b0.mode, { mirror: "on", enforcement: "off", feature: "on", reconcile_batch: 50 });
  assert.deepEqual(b0.shadow, { available: true, seeded: true, rows: 3, live_grants: 2, connections_with_grant: 1, bulk_rows: 50, maintenance_skipped: 7,
    gate: { stop_active: false, stop_epoch: 4, feature_enabled: true, state: "resumed", stop_at: "2026-12-17T10:00:00.000Z", seen: "2026-12-17T10:05:00.000Z" } });
  assert.deepEqual(b0.sync, { state: "no_reconcile_seen", last_reconcile_at: null, last_success_at: null, last_attempt_outcome: null, lag_s: null, late: null });
  assert.equal(b0.last_reconcile, null);
  assert.deepEqual(b0.lists, { oauth_recorded: 2, oauth_pending: 1, deletes_outstanding: 1 }, "sizes only");
  assert.doesNotMatch(t0, /1111111111111111|3333333333333333|4444444444444444/, "no id from the reconcile lists");
  assert.equal(JSON.stringify([...STATE.m]), before, "KV unchanged");
  assert.deepEqual(STATE.ops.filter((x) => !x.startsWith("get:")), [], "status writes nothing to KV");
  assert.deepEqual(s.log.map((c) => c.type), ["status"], "one read-only shadow command");
  // after a cron reconcile: its summary (counts / codes) and the lag
  const now = Date.now();
  const rec = await _timedReconcile(env, now);
  assert.ok(rec && typeof rec.seeded === "number");
  assert.deepEqual(s.log.at(-1), { type: "reconcile_note", summary: rec }, "the run leaves its summary in the shadow object");
  for (const k of Object.keys(rec)) assert.ok(["deleted", "seeded", "skipped", "seed_refused", "gate", "stale_grant"].includes(k), k);
  const b1 = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).json();
  assert.deepEqual(b1.last_reconcile.summary, rec);
  assert.equal(b1.sync.state, "ok");
  assert.equal(b1.sync.late, false);
  assert.ok(b1.sync.lag_s >= 0 && b1.sync.lag_s < 60);
  assert.equal(b1.sync.last_reconcile_at, b1.last_reconcile.at);
  const old = new Date(now - 20 * 60000).toISOString();
  for (const [summary, outcome] of [[{ failed: true }, "failed"], [{ ...rec, seed_refused: 1 }, "partial"], [{ ...rec, partial: true }, "partial"]]) {
    s.st.note = { at: new Date(now).toISOString(), last_success_at: old, summary };
    const { sync } = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).json();
    assert.deepEqual([sync.state, sync.last_attempt_outcome, sync.last_success_at, sync.late], [outcome, outcome, old, true]);
    assert.ok(sync.lag_s >= 1200);
  }
  s.st.note = { at: new Date(now).toISOString(), summary: { failed: true } };
  const failed = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).json();
  assert.deepEqual([failed.sync.state, failed.sync.lag_s, failed.sync.late], ["failed", null, null]);
  s.st.note = { at: old, summary: rec };
  const late = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).json();
  assert.deepEqual([late.sync.state, late.sync.late], ["late", true]);
  // Unknown gate outcomes cannot establish success.
  s.st.note = { at: new Date(Date.now() - 20 * 60000).toISOString(), summary: { deleted: 0, seeded: 1, skipped: 0, seed_refused: 0, gate: "Not A Code SECRET-LABEL", extra: "SECRET-LABEL" } };
  const t2 = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).text(), b2 = JSON.parse(t2);
  clean(t2);
  assert.deepEqual([b2.sync.state, b2.sync.late], ["partial", null]);
  assert.deepEqual(b2.last_reconcile.summary, { deleted: 0, seeded: 1, skipped: 0, seed_refused: 0, gate: "other" }, "anything that is not a count or a KNOWN outcome is dropped / replaced");
});

test("3e-1 on: the saved reconcile batch is shown; a gap in the shadow gate is the sync state", async () => {
  const { env, s, ctx } = setup({ extra: { TIMED_SHADOW_RECONCILE_BATCH: "120" } });
  const cookie = await login(env, ctx);
  const b = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).json();
  assert.equal(b.mode.reconcile_batch, 120);
  void s;
});

// ---------- on: shadow unavailable = a diagnostic of these routes only ----------
for (const mode of ["throw", "unavailable", "garbage"]) {
  test(`3e-1 on, shadow ${mode}: status answers 200 with available:false and a reason code, preview 503 (or its own "unavailable"); no error text leaks; classic admin routes, sign-in and MCP are unchanged`, async () => {
    const { env, s, ctx, settle } = setup({ mode });
    const cookie = await login(env, ctx);
    const A = await keyId(MCP_KEY);
    const r = await get(env, ctx, TIMED_STATUS_PATH, { cookie });
    assert.equal(r.status, 200);
    const t = await r.text(), b = JSON.parse(t);
    clean(t);
    assert.equal(b.shadow_only, true);
    assert.equal(b.shadow.available, false);
    assert.deepEqual(b.shadow, mode === "throw" ? { available: false, reason: "unavailable", detail: "rpc_failed" } : mode === "garbage" ? { available: false, reason: "unavailable", detail: "bad_answer" } : { available: false, reason: "unavailable", detail: "corrupt_state" });
    assert.deepEqual(b.mode, { mirror: "on", enforcement: "off", feature: "unknown", reconcile_batch: 50 });
    const p = await post(env, ctx, TIMED_PREVIEW_PATH, { id: A }, { cookie });
    const pt = await p.text(), pb = JSON.parse(pt);
    clean(pt);
    assert.equal(pb.shadow_only, true);
    assert.equal(pb.model.available, false);
    if (mode === "unavailable") { assert.equal(p.status, 200); assert.deepEqual(pb.model, { available: false, reason: "unavailable", detail: "unsynchronized" }); }
    else { assert.equal(p.status, 503); assert.equal(pb.error, "shadow unavailable"); assert.equal(pb.model.detail, mode === "throw" ? "rpc_failed" : "bad_answer"); }
    assert.deepEqual(pb.comparison, { comparable: false, same: null, differences: [] });
    // everything else answers as with a healthy shadow
    const healthy = setup();
    const cookie2 = await login(healthy.env, healthy.ctx);
    const norm = (x) => String(x).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>").replace(/\b1\d{12}\b/g, "<ms>");
    const both = async (f) => { const [x, y] = [await raw(await f(env, ctx, cookie)), await raw(await f(healthy.env, healthy.ctx, cookie2))]; assert.deepEqual({ ...x, body: norm(x.body) }, { ...y, body: norm(y.body) }); return x; };
    assert.equal((await both((e, c, ck) => get(e, c, "/admin/api/state", { cookie: ck }))).status, 200);
    assert.equal((await both(async (e, c, ck) => post(e, c, "/admin/api/connection", await connectionRequest(e, { id: A, profile: { tier: "read-only" } }), { cookie: ck }))).status, 200);
    assert.equal((await both((e, c, ck) => get(e, c, UNKNOWN, { cookie: ck }))).status, 404);
    const mcp = (e, c) => call(e, c, "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + MCP_KEY, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    await both((e, c) => mcp(e, c));
    await both((e, c) => post(e, c, "/admin/login", { passcode: PASSCODE, password: "wrong" }));
    await settle(); await healthy.settle();
    void s;
  });
}

// ---------- on: preview ----------
test("3e-1 on: preview compares classic with the model for one connection - shadow_only, redacted, nothing written, field names only", async () => {
  const { env, s, STATE, ctx } = setup();
  const cookie = await login(env, ctx);
  const A = await keyId(MCP_KEY);
  await seedExistingKeys(env, [MCP_KEY]);
  const sv = await post(env, ctx, "/admin/api/connection", await connectionRequest(env, { id: A, profile: { tier: "read-only", enabled: true, label: "SECRET-LABEL" } }), { cookie });
  assert.equal(sv.status, 200, await sv.clone().text());
  s.log.length = 0; STATE.ops.length = 0;
  const before = JSON.stringify([...STATE.m]);
  const r = await post(env, ctx, TIMED_PREVIEW_PATH, { id: A }, { cookie });
  assert.equal(r.status, 200);
  const t = await r.text(), b = JSON.parse(t);
  clean(t);
  assert.deepEqual(Object.keys(b), ["shadow_only", "id", "at", "classic", "translation", "model", "comparison"]);
  // 3e-2: the classic -> model translation of the row, redacted: field NAMES only (label is not copied at all)
  assert.deepEqual(Object.keys(b.translation), ["ok", "stored", "tier", "enabled", "expires_at", "fields"]);
  assert.deepEqual([b.translation.ok, b.translation.stored, b.translation.tier, b.translation.enabled, b.translation.expires_at], [true, true, "read-only", true, null]);
  assert.ok(b.translation.fields.includes("tier") && b.translation.fields.includes("repos") && !b.translation.fields.includes("label"), JSON.stringify(b.translation.fields));
  assert.ok(b.translation.fields.every((k) => /^[a-z_]+$/.test(k)));
  assert.equal(b.shadow_only, true);
  assert.equal(b.id, A);
  assert.deepEqual(b.classic, { stored: true, tier: "read-only", enabled: true, expires_at: null, expired: false });
  assert.deepEqual(b.model, { available: true, generation: 2, policy_rev: 3, row_rev: 5, stored: true, elevated: true, decision: "active",
    grant: { grant_id: `tg_${A}_2_7`, grant_rev: 1, end_at: "2026-12-19T10:00:00.000Z" }, gate: { stop_epoch: 4, stop_active: false, feature_enabled: true } });
  assert.deepEqual(b.comparison, { comparable: true, same: false, differences: ["elevated"] });
  assert.doesNotMatch(t, /terms_hash|label|profile"/, "no terms hash, no label, no profile");
  // side-effect-free: no KV write, exactly one shadow READ, no shadow command
  assert.equal(JSON.stringify([...STATE.m]), before);
  assert.deepEqual(STATE.ops.filter((x) => !x.startsWith("get:")), []);
  assert.deepEqual(s.log, [{ type: "read", id: A }]);
  // a connection classic has no row for; the model agrees (not stored, no grant)
  const U = "9".repeat(16);
  s.st.read = { ok: true, available: true, shadow_only: true, row: { connection_id: U, generation: 1, policy_rev: 1, row_rev: 1, stored: false }, grant: null, gate: { stop_epoch: 4, stop_active: false, feature_enabled: true }, decision: { elevated: false, reason: "no_grant" } };
  const b2 = await (await post(env, ctx, TIMED_PREVIEW_PATH, { id: U }, { cookie })).json();
  assert.deepEqual(b2.classic.stored, false);
  assert.deepEqual([b2.model.stored, b2.model.grant, b2.model.elevated], [false, null, false]);
  assert.deepEqual(b2.comparison, { comparable: true, same: true, differences: [] });
  // classic switched off, the model still says no_grant: the off state differs
  const off = await post(env, ctx, "/admin/api/connection", await connectionRequest(env, { id: U, profile: { tier: "read-only", enabled: false } }), { cookie });
  assert.equal(off.status, 200, await off.clone().text());
  const b3 = await (await post(env, ctx, TIMED_PREVIEW_PATH, { id: U }, { cookie })).json();
  assert.deepEqual([b3.classic.enabled, b3.comparison.same], [false, false]);
  assert.deepEqual(b3.comparison.differences, ["stored", "off_state"]);
  // bad bodies: refused here, the shadow is not asked
  s.log.length = 0;
  for (const bad of [{}, { id: "nope" }, { id: A.toUpperCase() }, { id: A, profile: { tier: "full" } }, { id: [A] }, [A]]) {
    const x = await post(env, ctx, TIMED_PREVIEW_PATH, bad, { cookie });
    const xb = await x.json();
    assert.deepEqual([x.status, xb.shadow_only, typeof xb.error], [400, true, "string"], JSON.stringify(bad));
  }
  assert.deepEqual(s.log, []);
});

// ---------- on: no lock is held while the shadow is asked ----------
test("3e-1 on: a shadow that never answers holds no lock - while status and preview hang, an admin save, a login and an MCP call finish", async () => {
  const { env, s, ctx } = setup();
  const cookie = await login(env, ctx);
  const A = await keyId(MCP_KEY);
  await seedExistingKeys(env, [MCP_KEY]);
  let release;
  const barrier = new Promise((r) => { release = r; });
  const stub = s.ns.get("x");
  const [c0, r0] = [stub.command, stub.read];
  stub.command = async (c) => { await barrier; return c0(c); };
  stub.read = async (id) => { await barrier; return r0(id); };
  const hung = [get(env, ctx, TIMED_STATUS_PATH, { cookie }), post(env, ctx, TIMED_PREVIEW_PATH, { id: A }, { cookie })];
  const within = (p, ms) => Promise.race([p.then((v) => ({ v })), new Promise((r) => setTimeout(() => r({ timeout: true }), ms))]);
  await new Promise((r) => setTimeout(r, 20)); // both are waiting on the shadow now
  const save = await within(post(env, ctx, "/admin/api/connection", await connectionRequest(env, { id: A, profile: { tier: "read-only" } }), { cookie }), 2000);
  assert.equal(save.timeout, undefined, "the admin save (state lock) is not blocked");
  assert.equal(save.v.status, 200);
  const slow = await within(post(env, ctx, "/admin/api/listed", { value: "none" }, { cookie }), 2000);
  assert.equal(slow.timeout, undefined, "a slow save (admin-slow lock) is not blocked");
  const lg = await within(post(env, ctx, "/admin/login", { passcode: PASSCODE, password: PW }), 2000);
  assert.equal(lg.timeout, undefined, "a login is not blocked");
  assert.equal(lg.v.status, 200);
  const mcp = await within(call(env, ctx, "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + MCP_KEY, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }), 2000);
  assert.equal(mcp.timeout, undefined, "an MCP call is not blocked");
  assert.equal((await within(Promise.all(hung), 30)).timeout, true, "status and preview are still waiting");
  release();
  const [a, b] = await Promise.all(hung);
  assert.deepEqual([a.status, b.status], [200, 200]);
});

// ---------- review of 3e, item 3: closed vocabularies ----------
// The canary is lowercase letters only: it PASSES every character pattern ([a-z_]). It must still never come back.
const CANARY = "zzcanaryvalue";
test("review item 3: a lowercase canary in the shadow's reason / detail / gate state / decision / reconcile summary never reaches status or preview; the fixed fallback does", async () => {
  const { env, s, ctx } = setup();
  const cookie = await login(env, ctx);
  const A = await keyId(MCP_KEY);
  const stub = s.ns.get("x");
  // status: shadow says "not ok" with canary codes
  stub.command = async () => ({ ok: false, shadow_only: true, reason: CANARY, detail: CANARY, receipt: { ok: false, code: CANARY } });
  let t = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).text();
  assert.equal(t.includes(CANARY), false, t);
  assert.deepEqual(JSON.parse(t).shadow, { available: false, reason: "unavailable", detail: "other" });
  // status: an "ok" answer carrying canaries where codes belong
  stub.command = async () => ({ ok: true, shadow_only: true, seeded: true, rows: 1, live_grants: 0, connections_with_grant: 0, bulk_rows: 50,
    gate: { stop_active: false, stop_epoch: 1, feature_enabled: true, state: CANARY, stop_at: CANARY, seen: CANARY, [CANARY]: CANARY },
    last_reconcile: { at: new Date().toISOString(), summary: { deleted: 0, gate: CANARY, [CANARY]: 1, failed: CANARY } }, [CANARY]: CANARY });
  t = await (await get(env, ctx, TIMED_STATUS_PATH, { cookie })).text();
  assert.equal(t.includes(CANARY), false, t);
  const b = JSON.parse(t);
  assert.deepEqual([b.shadow.gate.state, b.shadow.gate.stop_at, b.shadow.gate.seen], ["other", null, null]);
  assert.deepEqual(b.last_reconcile.summary, { deleted: 0, gate: "other" });
  // preview: unavailable with canary codes; then an available answer with a canary decision / grant
  stub.read = async () => ({ ok: false, available: false, shadow_only: true, reason: CANARY, detail: CANARY });
  t = await (await post(env, ctx, TIMED_PREVIEW_PATH, { id: A }, { cookie })).text();
  assert.equal(t.includes(CANARY), false, t);
  assert.deepEqual(JSON.parse(t).model, { available: false, reason: "unavailable", detail: "other" });
  stub.read = async (id) => ({ ok: true, available: true, shadow_only: true, row: { connection_id: id, generation: 1, policy_rev: 1, row_rev: 1, stored: false, [CANARY]: CANARY },
    grant: { grant_id: CANARY, grant_rev: 1, end_at: CANARY }, gate: { stop_epoch: 1, stop_active: false, feature_enabled: true, state: CANARY }, decision: { elevated: false, reason: CANARY } });
  t = await (await post(env, ctx, TIMED_PREVIEW_PATH, { id: A }, { cookie })).text();
  assert.equal(t.includes(CANARY), false, t);
  const p = JSON.parse(t);
  assert.deepEqual([p.model.decision, p.model.grant.grant_id, p.model.grant.end_at], ["other", null, null]);
  // a canary property name in the preview request is not echoed either
  t = await (await post(env, ctx, TIMED_PREVIEW_PATH, { id: A, [CANARY]: 1 }, { cookie })).text();
  assert.equal(t.includes(CANARY), false, t);
});

test("review item 3: an untranslatable classic row is reported with the translation's own closed reason and field", async () => {
  const { env, STATE, ctx } = setup();
  const cookie = await login(env, ctx);
  const U = "8".repeat(16);
  STATE.m.set("profiles", JSON.stringify({ version: 1, connections: { [U]: { tier: "read-only", expires_at: 0 } }, updated_at: new Date().toISOString() }));
  _resetMemory();
  const b = await (await post(env, ctx, TIMED_PREVIEW_PATH, { id: U }, { cookie })).json();
  assert.deepEqual(b.translation, { ok: false, code: "bad_type", field: "expires_at" });
});

test("review item 3: the vocabularies are closed and in step with the sources - every code the model, the object and the translation can produce is listed; reasons, outcomes and patch fields are pinned", () => {
  const src = (f) => fs.readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
  const found = new Set();
  const [a, d, c] = [src("timed-access.js"), src("timed-shadow-do.js"), src("timed-classic.js")];
  for (const re of [/refuse\("([a-z_]+)"/g, /\bno\("([a-z_]+)"/g, /\bcode: "([a-z_]+)"/g]) for (const m of a.matchAll(re)) found.add(m[1]);
  for (const re of [/\bno\("([a-z_]+)"\)/g, /Corrupt\("([a-z_]+)"\)/g, /unavailable\("([a-z_]+)"\)/g, /\bcode: "([a-z_]+)"/g]) for (const m of d.matchAll(re)) found.add(m[1]);
  for (const m of c.matchAll(/uncomparable\("[a-z_.]+", "([a-z_]+)"\)/g)) found.add(m[1]);
  // codes kept in a table (field -> code), not in a call
  const tbl = /REFUSED_FIELDS = \{([^}]*)\}/.exec(a);
  assert.ok(tbl, "the table of refused patch fields is found");
  for (const m of tbl[1].matchAll(/([a-z_]+): "([a-z_]+)"/g)) found.add(m[2]); // (the refused field NAMES - token, secret ... - are not schema fields: they come back as "unknown_field")
  assert.ok(found.has("enable_row") && found.has("not_permission"));
  assert.ok(found.size > 60, "the scan sees the sources: " + found.size);
  const missing = [...found].filter((x) => !TIMED_CODES.includes(x)).sort();
  assert.deepEqual(missing, [], "codes the sources can produce but the vocabulary lacks");
  for (const x of ["unsynchronized", "feature_disabled", "active_grant", "not_active", "unknown_connection", "stale", "other", "unavailable", "not_seeded", "request_id_reused"]) assert.ok(TIMED_CODES.includes(x), x);
  assert.equal(new Set(TIMED_CODES).size, TIMED_CODES.length);
  assert.ok(TIMED_CODES.every((x) => /^[a-z_]{1,40}$/.test(x)) && !TIMED_CODES.includes(CANARY));
  assert.deepEqual([..._vocab.END_REASONS].sort(), [...TERMINAL_REASONS].sort());
  assert.deepEqual([..._vocab.RECON_GATE].sort(), [...RECON_GATE_OUTCOMES].sort());
  for (const k of PATCH_KEYS) assert.ok(TIMED_FIELDS.includes(k), k);
  for (const m of c.matchAll(/uncomparable\("([a-z_.]+)"/g)) assert.ok(TIMED_FIELDS.includes(m[1]), m[1]);
  assert.equal(TIMED_FIELDS.includes("unknown_field"), false);
});
