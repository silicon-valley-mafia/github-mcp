// Timed access step 1 (gaOA01 2026-12-16-timed-bulk-design.md sections 1 and 8.1): PIN TODAY'S BEHAVIOUR before any
// storage / grant change. Contract + golden tests only: no source change. Where an older test already pins a point it
// is named here and not repeated (admin-status.test.mjs, oauth-restore.test.mjs, review-gc.test.mjs, state-lock.test.mjs).
// #432 lock-free boundary: pinned by the real suite worker/test/state-lock.test.mjs (run by the same worker test glob):
// stalled GitHub I/O, agent sign-in < 1000 ms, closed lock-free table, snapshot queued until after release. Not repeated.
// Only the known loss (server-owned unknown data dropped by a classic save) is a test.todo: reported, never fails CI.
import test from "node:test";
import assert from "node:assert/strict";
import { connectionRequest } from "./connection-request.mjs";
import worker, { _resetMemory, connectionOff } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId, normalizeProfile, profileFor, checkCall, filterTools, loadProfilesForCall, _resetProfilesMemo, _profilesMemo, TIERS, DEFAULT_TIER } from "../src/profiles.js";
import { pushHistory, historyFor, HISTORY_MAX, HISTORY_IDS_MAX, HISTORY_TOTAL_MAX, HISTORY_SHOWN } from "../src/admin-status.js";
import { restoreFor, applyRestore, dismissRestore, resetRow, isRaised, OAUTH_LABEL } from "../src/oauth.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", KEY2 = "client-key-bbbbbbbbbbbbbbbb";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function raw(env, path, { method = "POST", body, cookie } = {}) {
  if (path === "/admin/api/connection" && !body.restore && !body.dismiss_restore && !('page_build' in body)) {
    body = await connectionRequest(env, body);
  }
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { s: r.status, d };
}
async function setup(extraEnv = {}) {
  _resetMemory();
  const env = { MCP_KEY: [KEY, KEY2].join(","), RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", ...extraEnv };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
const stored = (env) => JSON.parse(env.STATE.m.get("profiles") || "{}");
const realFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });

// ---------- golden: the fixed field set normalizeProfile writes (a new field must be added here on purpose) ----------
const PROFILE_KEYS = ["tier", "enabled", "label", "expires_at", "allow_tools", "deny_tools", "repos", "write_branches", "deny_paths", "api_rules",
  "listing", "calls_per_minute", "oauth_idle_days", "workflow_writes", "extra_tokens", "token_choice", "token_access", "full_app", "copy_needs_workflows"];

test("pin: normalizeProfile returns a NEW object with exactly the fixed field set, in this order, and these defaults", () => {
  assert.deepEqual(TIERS, ["read-only", "read-write", "full"]);
  assert.equal(DEFAULT_TIER, "read-only");
  const input = { tier: "full" };
  const p = normalizeProfile(input);
  assert.notEqual(p, input);
  assert.deepEqual(Object.keys(p), PROFILE_KEYS);
  assert.deepEqual(normalizeProfile({}), {
    tier: "read-only", enabled: true, label: "", expires_at: null, allow_tools: [], deny_tools: [], repos: [], write_branches: [], deny_paths: [], api_rules: [],
    listing: "", calls_per_minute: null, oauth_idle_days: null, workflow_writes: "off", extra_tokens: "default", token_choice: "auto", token_access: "default",
    full_app: "off", copy_needs_workflows: false,
  });
  // off = false, numeric 0, any-case string "false"; anything else is on
  for (const v of [false, 0, "false", "FALSE", "False"]) assert.equal(normalizeProfile({ enabled: v }).enabled, false, String(v));
  for (const v of [true, 1, "true", "no", undefined, null, ""]) assert.equal(normalizeProfile({ enabled: v }).enabled, true, String(v));
  assert.equal(normalizeProfile({ tier: "bogus" }, "full").tier, "full", "invalid tier -> fallback");
  assert.deepEqual(normalizeProfile({ repos: " a/b , ,c/d" }).repos, ["a/b", "c/d"], "string = comma list");
  assert.equal("unknown_field" in normalizeProfile({ unknown_field: 1 }), false, "fields it does not know are dropped");
  // profileFor: a missing stored row = the default tier (env DEFAULT_TIER when valid)
  assert.equal(profileFor({ connections: {} }, "x").tier, "read-only");
  assert.equal(profileFor({ connections: {} }, "x", { DEFAULT_TIER: "read-write" }).tier, "read-write");
  assert.equal(profileFor({ connections: {} }, "x", { DEFAULT_TIER: "nope" }).tier, "read-only");
});

// ---------- classic connection save ----------
// Counts KV writes (put/delete, any key) made while fn runs.
async function ops(env, fn) {
  const put = env.STATE.put, del = env.STATE.delete, seen = [];
  env.STATE.put = async (k, v) => { seen.push("put " + k); return put.call(env.STATE, k, v); };
  env.STATE.delete = async (k) => { seen.push("delete " + k); return del.call(env.STATE, k); };
  try { return { r: await fn(), seen }; } finally { env.STATE.put = put; env.STATE.delete = del; }
}
const RESPONSE_KEYS = ["ok", "profile", "snapshot", "warnings"];
// `view` = the expected PUBLIC (classic, normalized) profile. The stored KV row is always checked separately: a later
// storage fix may keep server-owned fields in KV without echoing them in this response.
function assertSaved(s, d, view) {
  assert.equal(s, 200, JSON.stringify(d));
  for (const k of RESPONSE_KEYS) assert.ok(d && k in d, "response key " + k + " (got " + Object.keys(d || {}).join(",") + ")");
  assert.equal(d.ok, true);
  assert.equal(d.snapshot, "off", "PROFILE_SNAPSHOTS=off in this fixture");
  assert.ok(Array.isArray(d.warnings));
  if (view !== undefined) assert.deepEqual(d.profile, view, "public profile, as received = the expected classic view");
}

test("pin: classic save REPLACES the whole stored row with normalizeProfile(profile) (no merge with what was stored); 200 {ok, profile, snapshot, warnings}", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  await raw(env, "/admin/api/state", { method: "GET", cookie });
  let { s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { tier: "read-write", label: "first", repos: ["o/a"], deny_tools: ["x"] } }, cookie });
  assertSaved(s, d, normalizeProfile({ tier: "read-write", label: "first", repos: ["o/a"], deny_tools: ["x"] }));
  assert.deepEqual(stored(env).connections[id], normalizeProfile({ tier: "read-write", label: "first", repos: ["o/a"], deny_tools: ["x"] }));
  assert.deepEqual(stored(env).connections[id].repos, ["o/a"], "first save stored the restriction");
  // second save omits repos/deny_tools -> they are gone (whole-profile replace)
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { label: "second" } }, cookie }));
  const row = stored(env).connections[id];
  assertSaved(s, d, normalizeProfile({ label: "second" }, "read-write"));
  assert.deepEqual(Object.keys(row), PROFILE_KEYS);
  assert.deepEqual(row.repos, [], "restriction removed by the second save");
  assert.deepEqual(row.deny_tools, []);
  // a missing tier keeps the CURRENT effective tier (fallback = profileFor(...).tier), everything else is the default
  assert.deepEqual(row, normalizeProfile({ label: "second" }, "read-write"));
});

test("pin: 400s - cold store: malformed request = 0 KV writes; bad tier/date = untouched store OR exactly one valid seed-only PUT (first-use exception, not a goal)", async () => {
  for (const [body, seedAllowed] of [
    [(id) => ({ id: "nothex", profile: {} }), false],
    [(id) => ({ id }), false],
    [(id) => ({ id, profile: [] }), false],
    [(id) => ({ id, profile: { tier: "admin", label: "from request" } }), true],
    [(id) => ({ id, profile: { expires_at: "not a date", label: "from request" } }), true],
  ]) {
    const { env, cookie } = await setup(); // fresh, never seeded
    const [a, b] = [await keyId(KEY), await keyId(KEY2)];
    const what = JSON.stringify(body(a));
    assert.equal(env.STATE.m.get("profiles"), undefined, "cold");
    const { r: { s, d }, seen } = await ops(env, () => raw(env, "/admin/api/connection", { body: { ...body(a), base: normalizeProfile({ tier: "full", label: "existing key (seeded)" }) }, cookie }));
    assert.equal(s, 400, what);
    assert.ok(d && typeof d.error === "string");
    if (!seedAllowed || seen.length === 0) {
      assert.deepEqual(seen, [], what);
      assert.equal(env.STATE.m.get("profiles"), undefined, "store untouched: " + what);
      continue;
    }
    // today: seedExistingKeys runs before these validators. The ONLY write allowed is a seed of both configured keys
    // at full - nothing derived from the rejected request.
    assert.deepEqual(seen, ["put profiles"], what);
    const doc = stored(env);
    assert.deepEqual(Object.keys(doc.connections).sort(), [a, b].sort(), "seed holds both configured rows: " + what);
    for (const id of [a, b]) assert.deepEqual(doc.connections[id], normalizeProfile({ tier: "full", label: "existing key (seeded)" }), what);
    assert.ok(Number.isFinite(Date.parse(doc.seeded)), "seed marker");
    assert.equal(doc.history, undefined, what);
    assert.equal(doc.paused, undefined, what);
    assert.equal(JSON.stringify(doc).includes("from request"), false, "no request-derived state: " + what);
  }
});

test("pin: seeded store - every 400 and every stale 409 (save and reset) makes 0 KV writes", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  const cur = (await raw(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((x) => x.id === id).profile; // seeds once
  for (const body of [{ id: "nothex", profile: {} }, { id }, { id, profile: [] }, { id, profile: { tier: "admin" } }, { id, profile: { expires_at: "not a date" } }]) {
    const { r: { s }, seen } = await ops(env, () => raw(env, "/admin/api/connection", { body, cookie }));
    assert.equal(s, 400, JSON.stringify(body));
    assert.deepEqual(seen, [], JSON.stringify(body));
  }
  const stale = { ...cur, label: "not what is stored" };
  for (const body of [{ id, profile: { ...cur, label: "b" }, base: stale }, { id, reset: true, base: stale }]) {
    const { r: { s, d }, seen } = await ops(env, () => raw(env, "/admin/api/connection", { body, cookie }));
    assert.equal(s, 409, JSON.stringify(body));
    assert.equal(d.code, "stale");
    assert.deepEqual(seen, [], "stale: " + JSON.stringify(body));
  }
});

test("pin: base -> 409 {code:'stale', current}; matching base saves; base is compared NORMALIZED; missing base cannot overwrite", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  const cur = (await raw(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((x) => x.id === id).profile;
  // base with extra junk / string forms still matches once normalized
  let { s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { ...cur, label: "a" }, base: { ...cur, junk: 1, repos: cur.repos.join(",") } }, cookie });
  assertSaved(s, d);
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { ...cur, label: "b" }, base: cur }, cookie }));
  assert.equal(s, 409);
  assert.equal(d.code, "stale");
  assert.deepEqual(d.current, profileFor(stored(env), id));
  assert.equal(stored(env).connections[id].label, "a");
  const { page_build } = await connectionRequest(env, { id, base: d.current });
  const missing = await raw(env, "/admin/api/connection", { body: { id, page_build, profile: { ...cur, label: "legacy" } }, cookie });
  assert.ok(missing.s >= 400 && missing.s < 500, JSON.stringify(missing));
  assert.equal(stored(env).connections[id].label, "a");
});

// Unknown-field round trip (design section 1 + 8.1). Setup, save success, the known-field change and the rejection of
// client-authored control fields are ORDINARY assertions; only the known loss (server-owned data dropped) is the todo.
const SERVER_GRANT = { until: "2027-01-01T00:00:00Z", by: "server" };
const OTHER = "9999999999999999";
const SERVER_HISTORY_OTHER = [{ at: "2026-12-01T00:00:00.000Z", reason: "before save", stored: true, profile: normalizeProfile({ tier: "full", label: "other old" }) }];
const SERVER_HISTORY_OWN = [{ at: "2026-12-02T00:00:00.000Z", reason: "before save", stored: true, profile: normalizeProfile({ tier: "read-only", label: "own old" }) }];
// One self-contained fixture: stored server-owned extensions + a client save that tries to author control state.
// Each test calls it, so the todo alone fails on the preservation assertions, never on missing setup.
async function unknownFieldSave() {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  await raw(env, "/admin/api/state", { method: "GET", cookie });
  const data = stored(env);
  const fa = { max_risk: 3, allow: [], deny: [] };
  // top-level extension (server-owned) + unknown nested member of a retained object (full_app) + unrelated history
  data.connections[id] = { ...normalizeProfile({ ...data.connections[id], full_app: fa }), grant: SERVER_GRANT, full_app: { ...fa, future_member: "keep" } };
  data.history = { [OTHER]: SERVER_HISTORY_OTHER, [id]: SERVER_HISTORY_OWN };
  env.STATE.m.set("profiles", JSON.stringify(data));
  const cur = profileFor(data, id);
  assert.deepEqual(cur.full_app, fa, "enforcement view ignores the nested unknown member");
  // the client tries to author control data: its own grant, paused, document history, a nested member
  const client = { ...cur, label: "edited", grant: { until: "2099-01-01T00:00:00Z", by: "client" }, paused: { at: "x", ids: [id] },
    history: { [OTHER]: [], [id]: [{ at: "client", profile: {} }] }, full_app: { ...fa, future_member: "client" } };
  const { s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: client, base: cur }, cookie });
  // the save itself must have happened (no 409, no 200-that-wrote-nothing) - so the todo alone fails only on preservation
  assert.equal(s, 200, JSON.stringify(d));
  assert.equal(stored(env).connections[id].label, "edited", "the save was persisted");
  return { env, id, cur, s, d, doc: stored(env), expectedView: normalizeProfile({ ...cur, label: "edited" }) };
}
test("pin: classic save with stored unknown data - 200, classic view returned, client-authored control state never stored, document history kept", async () => {
  const { id, cur, s, d, doc, expectedView } = await unknownFieldSave();
  assertSaved(s, d, expectedView); // public response: classic fields only, compared on its own
  const row = doc.connections[id]; // stored row: checked separately
  assert.deepEqual(normalizeProfile(row, row.tier), expectedView, "known fields stored as edited");
  assert.equal(row.label, "edited");
  // grant: absent (today's known loss) or EXACTLY the server-owned value - never any client-derived part
  assert.ok(row.grant === undefined || JSON.stringify(row.grant) === JSON.stringify(SERVER_GRANT), "grant: " + JSON.stringify(row.grant));
  // nested sentinel: absent (known loss) or exactly the server value
  assert.ok(row.full_app.future_member === undefined || row.full_app.future_member === "keep", "nested: " + row.full_app.future_member);
  assert.equal("paused" in row || "history" in row, false, "client control fields are not stored on the row");
  assert.equal(doc.paused, undefined, "client paused does not reach the document");
  // document history is the SERVER's: unrelated connection untouched; own list = new entry + the old server entries
  assert.deepEqual(doc.history[OTHER], SERVER_HISTORY_OTHER);
  assert.equal(doc.history[id].length, 2);
  assert.equal(doc.history[id][0].reason, "before save");
  assert.deepEqual(doc.history[id][0].profile, cur, "legitimate new entry = the replaced effective profile");
  assert.deepEqual(doc.history[id].slice(1), SERVER_HISTORY_OWN);
});
test.todo("gap (known loss): server-owned unknown data survives a classic save - top-level grant and nested full_app.future_member", async () => {
  const { id, doc } = await unknownFieldSave();
  assert.deepEqual(doc.connections[id].grant, SERVER_GRANT);
  assert.equal(doc.connections[id].full_app.future_member, "keep");
});

// ---------- history push / load ----------
test("pin: history caps 500 / 200 ids / 3000 total; entry shape {at, reason<=80, stored, profile}; equal profiles skipped", () => {
  assert.deepEqual([HISTORY_MAX, HISTORY_IDS_MAX, HISTORY_TOTAL_MAX, HISTORY_SHOWN], [500, 200, 3000, 5]);
  const d = {};
  assert.equal(pushHistory(d, "a", { tier: "full" }, { tier: "full" }), false);
  assert.equal(d.history, undefined, "no entry and no history object for an equal profile");
  assert.equal(pushHistory(d, "a", { tier: "full" }, { tier: "read-only" }, { reason: "r".repeat(100), stored: 0, at: "2026-12-16T00:00:00.000Z" }), true);
  assert.deepEqual(d.history.a, [{ at: "2026-12-16T00:00:00.000Z", reason: "r".repeat(80), stored: false, profile: { tier: "full" } }]);
  assert.deepEqual(Object.keys(d.history.a[0]), ["at", "reason", "stored", "profile"]);
  // equality is JSON.stringify (key order matters) - pinned as-is
  assert.equal(pushHistory(d, "a", { a: 1, b: 2 }, { b: 2, a: 1 }), true);
  assert.equal(historyFor({ history: { a: [null, { at: "x" }, { at: "y", profile: { tier: "full" } }] } }, "a").length, 1, "entries without a profile are hidden");
  // cap / eviction loops: admin-status.test.mjs "pushHistory: ..." (two tests). The Load button (fills the form,
  // writes nothing until Save) is pinned by worker/test-browser/admin-page.mjs with one and two versions. NOT pinned
  // anywhere: the page's own "5 shown" literal in the admin.js renderer (the 5/6 visibility boundary).
});

test("pin: save / reset / from_history push the replaced EFFECTIVE profile with their reason; a successful unchanged save adds nothing", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  await raw(env, "/admin/api/state", { method: "GET", cookie });
  const seeded = profileFor(stored(env), id);
  assert.equal(seeded.tier, "full", "existing keys are seeded once at full");
  let { s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { ...seeded, label: "one" } }, cookie });
  assertSaved(s, d);
  let h = stored(env).history[id];
  assert.equal(h.length, 1);
  assert.equal(h[0].reason, "before save");
  assert.equal(h[0].stored, true);
  assert.deepEqual(h[0].profile, seeded);
  assert.ok(Number.isFinite(Date.parse(h[0].at)));
  // same profile again: the save SUCCEEDS, the row and the history are unchanged
  const rowBefore = stored(env).connections[id], histBefore = JSON.stringify(stored(env).history);
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: profileFor(stored(env), id) }, cookie }));
  assertSaved(s, d, rowBefore);
  assert.deepEqual(stored(env).connections[id], rowBefore);
  assert.equal(JSON.stringify(stored(env).history), histBefore);
  // from_history reason (24 chars of the version id)
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { ...seeded }, from_history: "2026-12-16T00:00:00.000Z-extra" }, cookie }));
  assertSaved(s, d);
  h = stored(env).history[id];
  assert.equal(h[0].reason, "before loading the version of 2026-12-16T00:00:00.000Z");
  // reset of a non-OAuth row deletes the stored override; the entry records the replaced profile
  await raw(env, "/admin/api/connection", { body: { id, profile: { ...seeded, label: "before reset" } }, cookie });
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id, reset: true }, cookie }));
  assertSaved(s, d, null);
  const after = stored(env);
  assert.equal(after.connections[id], undefined, "reset removes the stored row");
  assert.equal(after.history[id][0].reason, "before reset");
  assert.equal(after.history[id][0].profile.label, "before reset");
  // a later save of a row that was NOT stored records stored:false
  await raw(env, "/admin/api/connection", { body: { id, profile: { tier: "read-write" } }, cookie });
  assert.equal(stored(env).history[id][0].stored, false);
  // GET state lists the history and never writes
  const { r: { d: st }, seen } = await ops(env, () => raw(env, "/admin/api/state", { method: "GET", cookie }));
  assert.equal(st.rows.find((x) => x.id === id).history.length, stored(env).history[id].length);
  assert.deepEqual(seen.filter((x) => x.endsWith(" profiles")), []);
});

// ---------- OAuth restore / reset ----------
const T = "cccccccccccccccc", LIVE_OLD = "aaaaaaaaaaaaaaaa", LIVE_NEW = "dddddddddddddddd", ENDED = "eeeeeeeeeeeeeeee";
const oauthData = () => ({
  version: 1, seeded: "x",
  connections: {
    [LIVE_OLD]: normalizeProfile({ tier: "read-write", label: OAUTH_LABEL + "Claude", repos: ["o/old"] }),
    [LIVE_NEW]: normalizeProfile({ tier: "full", label: OAUTH_LABEL + "CLAUDE", repos: ["o/new"], deny_tools: ["delete_*"] }),
    [T]: normalizeProfile({ tier: "read-only", label: OAUTH_LABEL + "claude" }),
  },
  oauth: {
    [LIVE_OLD]: { name: "Claude", at: "2026-12-01T00:00:00Z", via: "claude.ai" },
    [LIVE_NEW]: { name: "CLAUDE", at: "2026-12-05T00:00:00Z", via: "claude.ai/new" },
    [T]: { name: "claude", at: "2026-12-10T00:00:00Z", via: "claude.ai" },
  },
  oauth_prev: { claude: { profile: { tier: "read-write", repos: ["o/ended"] }, from: ENDED, name: "Claude", via: "ended.example", ended: "2026-12-08T00:00:00Z" } },
});
const perms = (p) => { const { label, ...rest } = p; return rest; };

test("pin: restore precedence - newest raised LIVE same-app row wins over an older live one AND over oauth_prev; ended record only when no live one qualifies", () => {
  const d = oauthData();
  assert.equal(restoreFor(d, LIVE_NEW), null, "a raised row is never offered anything");
  const r = restoreFor(d, T);
  assert.deepEqual(r, { profile: perms(d.connections[LIVE_NEW]), from: LIVE_NEW, from_label: OAUTH_LABEL + "CLAUDE", via: "claude.ai/new", live: true });
  const a = applyRestore(d, T);
  assert.equal(a.restored.from, LIVE_NEW);
  assert.deepEqual(d.connections[T], { ...d.connections[LIVE_NEW], label: OAUTH_LABEL + "claude" }, "permissions copied, own label kept");
  assert.equal(restoreFor(d, T), null, "after restore it is raised -> no offer");
  // live candidates gone (or no longer raised) -> fallback to the ended record
  const e = oauthData();
  e.connections[LIVE_NEW] = normalizeProfile({ label: OAUTH_LABEL + "CLAUDE" }); // still listed but not raised
  delete e.connections[LIVE_OLD];
  assert.deepEqual(restoreFor(e, T), { profile: { tier: "read-write", repos: ["o/ended"] }, from: ENDED, from_label: OAUTH_LABEL + "Claude", via: "ended.example", ended: "2026-12-08T00:00:00Z", live: false });
  applyRestore(e, T);
  assert.deepEqual(e.connections[T], normalizeProfile({ tier: "read-write", repos: ["o/ended"], label: OAUTH_LABEL + "claude" }));
  // dismiss stops the offer; non-OAuth rows never get one; nothing -> error object
  const f = oauthData();
  assert.deepEqual(dismissRestore(f, T), { dismissed: true });
  assert.equal(restoreFor(f, T), null);
  assert.deepEqual(applyRestore(f, T), { error: "nothing to restore for this connection" });
  assert.deepEqual(dismissRestore(f, "ffffffffffffffff"), { error: "unknown connection" });
  assert.equal(restoreFor({ connections: { x: normalizeProfile({ label: "plain" }) } }, "x"), null);
  // more cases: oauth-restore.test.mjs (8 tests)
});

test("pin: resetRow -> null (delete) for non-OAuth or ended sign-ins; a live OAuth row keeps its label at the default tier", async () => {
  const d = oauthData();
  assert.equal(await resetRow({}, { connections: { x: normalizeProfile({ label: "plain" }) } }, "x"), null);
  assert.deepEqual(await resetRow({}, d, LIVE_OLD), normalizeProfile({ tier: "read-only", label: OAUTH_LABEL + "Claude" }));
  assert.deepEqual(await resetRow({ DEFAULT_TIER: "read-write" }, d, LIVE_OLD), normalizeProfile({ tier: "read-write", label: OAUTH_LABEL + "Claude" }));
  // indexed grant that no longer exists in KV = ended -> delete
  d.oauth[LIVE_OLD].g = "gone";
  assert.equal(await resetRow({ STATE: kv() }, d, LIVE_OLD), null);
  const live = kv(); live.m.set("oauth_grant:gone", "{}");
  assert.equal((await resetRow({ STATE: live }, d, LIVE_OLD)).label, OAUTH_LABEL + "Claude");
});

test("pin: POST connection {restore} runs BEFORE the base check (a stale base does not block it); nothing to restore = 409", async () => {
  const { env, cookie } = await setup();
  env.STATE.m.set("profiles", JSON.stringify(oauthData()));
  const stale = normalizeProfile({ tier: "full", label: "something else" });
  let { s, d } = await raw(env, "/admin/api/connection", { body: { id: T, restore: true, base: stale }, cookie });
  assert.equal(s, 200, JSON.stringify(d));
  assert.equal(d.profile.tier, "full");
  assert.deepEqual(d.profile.repos, ["o/new"]);
  assert.equal(d.profile.label, OAUTH_LABEL + "claude");
  const h = stored(env).history[T];
  assert.equal(h[0].reason, "before restore");
  assert.equal(h[0].profile.tier, "read-only");
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id: T, restore: true }, cookie }));
  assert.equal(s, 409);
  assert.equal(d.error, "nothing to restore for this connection");
});

// ---------- Stop / Resume ----------
test('offline AuthGuard: emergency Stop succeeds, records one warning and a cold reader sees the KV stop',async()=>{
  const {env,cookie}=await setup();
  const id=await keyId(KEY);
  env.STATE.m.set('profiles',JSON.stringify({seeded:true,version:1,connections:{[id]:{enabled:true,tier:'full'}}}));
  env.AUTH_GUARD={idFromName:k=>k,get(){throw Error('guard offline')}};
  const {r,seen}=await ops(env,()=>raw(env,'/admin/api/stop',{cookie,body:{action:'stop',confirm:'stop'}}));
  const warning='guard not confirmed: some isolates may serve the previous profile for up to 120 s';
  assert.equal(r.s,200);
  assert.equal(r.d.ok,true);
  assert.equal(r.d.note,warning);
  assert.equal(r.d.warning,warning);
  assert.equal(stored(env).connections[id].enabled,false);
  assert.deepEqual(seen,['put profiles','put admin','put profiles_snapshot','delete profiles_snapshot']);
  assert.equal(JSON.parse(env.STATE.m.get('admin')).log.filter(e=>e.what===warning).length,1);
  const {wrapState}=await import('../src/auth-guard.js');
  let reads=0;
  const reader=wrapState({...env,STATE:{get(k,o){if(k==='profiles')reads++;return env.STATE.get(k,o)}}});
  for(let i=0;i<2;i++)assert.equal((await loadProfilesForCall(reader,id)).connections[id].enabled,false);
  assert.equal(reads,2);
});
test("pin: stop writes paused = {at, ids} only; a restricted, dated row keeps EVERYTHING but enabled through stop, a paused edit and resume", async () => {
  const { env, cookie } = await setup();
  const [a, b] = [await keyId(KEY), await keyId(KEY2)];
  const OFF = "ffffffffffffffff";
  assert.equal((await raw(env, "/admin/api/stop", { body: { action: "resume" }, cookie })).s, 409, "resume without a stop");
  const future = new Date(Date.now() + 86400000).toISOString();
  const policy = { tier: "read-write", label: "restricted", expires_at: future, repos: ["o/a"], deny_tools: ["delete_*"], write_branches: ["agent/*"], calls_per_minute: 7, workflow_writes: "on", full_app: { max_risk: 2, allow: [], deny: [] } };
  await raw(env, "/admin/api/state", { method: "GET", cookie });
  { const r0 = await raw(env, "/admin/api/connection", { body: { id: a, profile: policy }, cookie }); assertSaved(r0.s, r0.d); }
  // an expired but enabled row is still stopped (stop filters on .enabled, not on expiry)
  await raw(env, "/admin/api/connection", { body: { id: b, profile: { tier: "full", expires_at: "2020-01-01T00:00:00Z" } }, cookie });
  // a row that was already off before the stop stays off after resume
  await raw(env, "/admin/api/connection", { body: { id: OFF, profile: { tier: "full", enabled: false, label: "was off" } }, cookie });
  const beforeStop = stored(env).connections[a];
  assert.deepEqual(beforeStop, normalizeProfile(policy), "row before Stop = the saved restricted, dated policy");
  const t0 = Date.now();
  let { s, d } = await raw(env, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie });
  assert.equal(s, 200, JSON.stringify(d));
  const p = stored(env).paused;
  assert.deepEqual(Object.keys(p), ["at", "ids"]);
  assert.deepEqual(p.ids.sort(), [a, b].sort());
  assert.ok(Date.parse(p.at) >= t0 - 1000 && Date.parse(p.at) <= Date.now() + 1000);
  assert.deepEqual(stored(env).connections[a], { ...beforeStop, enabled: false }, "stop only flips enabled");
  assert.equal(stored(env).connections[b].expires_at, "2020-01-01T00:00:00Z");
  ({ s, d } = await raw(env, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie }));
  assert.equal(s, 409);
  assert.match(d.error, /already stopped since /);
  // edit a known field while paused (still off)
  const paused = profileFor(stored(env), a);
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id: a, profile: { ...paused, label: "edited while paused", repos: ["o/a", "o/b"] }, base: paused }, cookie }));
  const intended = { ...normalizeProfile(policy), enabled: false, label: "edited while paused", repos: ["o/a", "o/b"] };
  assertSaved(s, d, intended);
  const edited = stored(env).connections[a];
  assert.deepEqual(edited, intended, "the paused edit is STORED before Resume (label + repos; deadline and restrictions unchanged)");
  // a paused row that is reset (stored row deleted) is not switched back on by resume
  await raw(env, "/admin/api/connection", { body: { id: b, reset: true }, cookie });
  ({ s, d } = await raw(env, "/admin/api/stop", { body: { action: "resume" }, cookie }));
  assert.equal(s, 200);
  assert.deepEqual(d.resumed, [a]);
  assert.deepEqual(stored(env).connections[a], { ...intended, enabled: true }, "resume flips ONLY enabled, from the then-current policy");
  assert.equal(stored(env).connections[a].expires_at, future);
  assert.equal(stored(env).connections[OFF].enabled, false, "previously disabled stays off");
  assert.equal(stored(env).connections[b], undefined);
  assert.equal(stored(env).paused, undefined);
  assert.equal((await raw(env, "/admin/api/stop", { body: { action: "resume" }, cookie })).s, 409);
  assert.equal((await raw(env, "/admin/api/stop", { body: { action: "stop" }, cookie })).s, 400, "stop without confirm");
  // admin-status.test.mjs "emergency stop ..." pins one-write, page off/on and default rows
});

// ---------- profiles KV parse memo ----------
test("pin: loadProfilesForCall reuses the parse only for the same KV binding AND identical text; strips history without touching the stored value", async () => {
  _resetProfilesMemo();
  const text = JSON.stringify({ version: 1, connections: { abc: { tier: "full" } }, history: { abc: [{ at: "t", profile: {} }] } });
  const k1 = kv(); k1.m.set("profiles", text);
  const k2 = kv(); k2.m.set("profiles", text);
  const a = await loadProfilesForCall({ STATE: k1 });
  assert.equal(a.history, undefined);
  assert.equal(await loadProfilesForCall({ STATE: k1 }), a, "same binding + same text = same object");
  assert.equal(_profilesMemo().text, text);
  assert.ok(JSON.parse(k1.m.get("profiles")).history, "the stored value keeps its history");
  const b = await loadProfilesForCall({ STATE: k2 });
  assert.notEqual(b, a, "another binding with identical text is parsed again");
  k2.m.set("profiles", text + " ");
  assert.notEqual(await loadProfilesForCall({ STATE: k2 }), b, "any text change = new parse");
  k2.m.set("profiles", "{not json");
  assert.deepEqual(await loadProfilesForCall({ STATE: k2 }), { version: 1, connections: {} });
  // parse counting / change seen on the next call: review-gc.test.mjs "G17: ..." (2 tests)
});

// ---------- expiry boundary ----------
test("pin: expires_at == now is EXPIRED (checkCall, filterTools, connectionOff); 1 ms before is not; unparseable = expired", () => {
  const at = "2026-12-16T12:00:00.000Z", now = Date.parse(at);
  const p = normalizeProfile({ tier: "full", expires_at: at });
  const tools = [{ name: "get_me" }];
  assert.equal(checkCall(p, "get_me", {}, now).code, "connection_expired");
  assert.deepEqual(filterTools(p, tools, now), []);
  assert.equal(connectionOff(p, now), true);
  assert.equal(checkCall(p, "get_me", {}, now - 1).ok, true);
  assert.equal(filterTools(p, tools, now - 1).length, 1);
  assert.equal(connectionOff(p, now - 1), false);
  const bad = normalizeProfile({ tier: "full", expires_at: "garbage" });
  assert.equal(checkCall(bad, "get_me", {}, now).code, "connection_expired");
  assert.deepEqual(filterTools(bad, tools, now), []);
  assert.equal(connectionOff(bad, now), true);
  // off wins over expired
  assert.equal(checkCall(normalizeProfile({ tier: "full", enabled: false, expires_at: at }), "get_me", {}, now).code, "connection_disabled");
  assert.equal(connectionOff(null), false);
});

import { readdirSync, readFileSync } from 'node:fs';
test('pin: one guarded profiles put, 13 classic writer groups and both private Book routes including reconcile', () => {
  const root = new URL('../src/', import.meta.url);
  const puts = [], writers = [];
  for (const file of readdirSync(root,{recursive:true}).filter(name => /\.[cm]?js$/.test(name))) {
    const source = readFileSync(new URL(file,root),'utf8');
    for (const _ of source.matchAll(/(?:\.\s*(?:put|delete)|\[\s*['"`](?:put|delete)['"`]\s*\])\s*\(\s*['"`]profiles['"`]/g)) puts.push(file);
    for (const m of source.matchAll(/await policyTxn\(env, "([a-z-]+)", data\)/g)) writers.push(m[1]);
    assert.doesNotMatch(source,/await saveProfiles\(/);
  }
  // Reviewed second Book put: reconcile requires confirmation, Book mode, no markers,
  // and a matching pending revision and reviewed digests. It rejects stopped, paused or
  // previously published live versions, archives both documents and rechecks live bytes.
  assert.deepEqual(puts,['auth-guard.js']);
  const guard=readFileSync(new URL('auth-guard.js',root),'utf8');
  assert.match(guard,/export async function putProfiles\([^}]+await retireProfile\(env\)[^}]+await raw\.put\('profiles',text,options\)/);
  const pub=readFileSync(new URL('policy-publisher.js',root),'utf8');
  assert.equal(pub.match(/this\.#publishKV\(head\.text\)/g)?.length,2);
  assert.match(pub,/putProfiles\(\{STATE:this\.#kv,AUTH_GUARD:this\.#guard\}/);
  assert.match(readFileSync(new URL('policy-book-entry.js',root),'utf8'),/new PolicyPublisher\(ctx, env.STATE, env.AUTH_GUARD\)/);
  assert.deepEqual(writers.sort(),['seed','import','reconnect','connection','app','presets','guard','stop','resume','backup','sign-in','revoke','sweep'].sort());
});

// 4.0: byte-level extensions to the route contracts above. The three OAuth
// sign-in / revoke / sweep traces live with the existing oauth.test fixtures.
import { createHash } from 'node:crypto';
import { policyDigests } from '../src/policy-digest.js';
import { enabledLegacy, proofDocument, tracePolicy, stamp } from './policy-proof.mjs';
import { seedExistingKeys } from '../src/profiles.js';
import { presetFields } from '../src/admin-status.js';
import { restoreState } from '../src/backups.js';

test('pin: digest uses original UTF-8 spans including order, escapes, nested delimiters and number spelling', async () => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  const row = String.raw`{ "z":1.0, "a":["雪", "\u0041", {"q":"\"},"}] }`;
  const text = ` {"history":{"connections":{}}, "connections": { "${T}" : ${row} } }\n`;
  const proof = await policyDigests(text,[T,ENDED]);
  assert.deepEqual(proof,{sha256:sha(text), connections:{
    [T]:{stored:true,sha256:sha(row)}, [ENDED]:{stored:false,sha256:null}
  }});
  assert.deepEqual(await policyDigests(text,[ENDED]),proof);
  for (const other of [JSON.stringify(JSON.parse(row)),row.replace('1.0','1'),row.replace('雪','雲')]) {
    const changed = await policyDigests(text.replace(row,other));
    assert.notEqual(changed.connections[T].sha256,proof.connections[T].sha256);
  }
  await assert.rejects(policyDigests('{"connections":{"a":{},"a":{}}}'));
  await assert.rejects(policyDigests('{"connections":[]}'));
});

import { publisher as createPublisher, bookOptions as requiresSql } from './book-fixture.mjs';
import { forgetSignIn, oauthSweep as sweepRefused } from '../src/oauth.js';
for(const kind of ['seed','revoke','sweep'])test(`B4 refused ${kind}: no partial policy or sweep stamp`,async()=>{
  const doc=proofDocument();delete doc.seeded;
  doc.connections[T]={label:'OAuth: fixture'};doc.oauth={[T]:{at:'2020-01-01T00:00:00Z',g:'expired'}};
  const state=kv();state.m.set('profiles',JSON.stringify(doc));const before=[...state.m];let tries=0;
  const env=writerScope({STATE:state,OAUTH:'on'},()=>({writerRead:async()=>({mode:'book',text:JSON.stringify(doc),digest:'a'.repeat(64)}),
    commit:async()=>{tries++;return {committed:false,code:'fenced'};}}));
  const run=kind==='seed'?()=>seedExistingKeys(env,[KEY]):kind==='revoke'?()=>forgetSignIn(env,T):()=>sweepRefused(env);
  await assert.rejects(run,/live copy differs/);assert.equal(tries,1);assert.deepEqual([...state.m],before);
});
test('F1 missing classic token still stops; F3 configured inherited key returns on Resume',requiresSql,async t=>{
  const {env,cookie}=await setup({MCP_KEY:KEY});
  const id=await keyId(KEY),doc=proofDocument();assert.equal(doc.connections[id],undefined);
  const original=JSON.stringify(doc);env.STATE.m.set('profiles',original);
  const {book}=createPublisher(t,env.STATE);const seed=await book.seed(original);
  const classic=writerScope(env,()=>({writerRead:async()=>({mode:'kv',epoch:0}),beginClassic:async()=>null}));
  const stop=await raw(classic,'/admin/api/stop',{cookie,body:{action:'stop',confirm:'stop'}});
  assert.equal(stop.s,200);const marked=stored(env);
  assert.ok(marked.policy_stop);assert.equal(marked.policy_stop,marked.paused.at);
  assert.ok(marked.paused.ids.includes(id));assert.equal(marked.connections[id].enabled,false);
  const resume=await raw(env,'/admin/api/stop',{cookie,body:{action:'resume'}});
  assert.equal(resume.s,200);assert.ok(!stored(env).policy_stop);
  env.STATE.m.set('profiles',original);assert.ok((await book.setMode('book',seed.digest)).ok);
  const offline=writerScope(env,()=>{throw Error('offline');});
  assert.equal((await raw(offline,'/admin/api/stop',{cookie,body:{action:'stop',confirm:'stop'}})).s,200);
  const live=writerScope(env,()=>book);
  const back=await raw(live,'/admin/api/stop',{cookie,body:{action:'resume'}});
  assert.equal(back.s,200);assert.ok(back.d.resumed.includes(id));
  assert.equal(stored(env).connections[id].enabled,true);assert.ok(!stored(env).policy_stop);
});
test('F2 marker limit permits saves, stale comparison cannot clear, confirmed clear permits flip',requiresSql,async t=>{
  const {env,cookie}=await setup({MCP_KEY:KEY});const doc=proofDocument();
  const text=JSON.stringify(doc);env.STATE.m.set('profiles',text);
  const {book}=createPublisher(t,env.STATE);const seeded=await book.seed(text);
  env.POLICY_BOOK={idFromName:v=>v,get:()=>book};env.POLICY_COPY=env.POLICY_FOLLOW='on';
  const post=(path,body)=>raw(env,'/admin/api/policy/'+path,{body,cookie});
  const status=async()=> (await raw(env,'/admin/api/policy/status',{method:'GET',cookie})).d;
  const clear=d=>({confirm:'clear',from:'kv',digest:d.kv_digest,prior:d.digest,generation:d.marker_generation,count:d.outstanding_markers});
  for(let i=0;i<32;i++) assert.ok(await book.beginClassic(0));
  const old=await status();assert.equal(old.outstanding_markers,32);
  assert.ok(Number.isSafeInteger(old.oldest_marker_age_ms) && old.oldest_marker_age_ms>=0);
  assert.equal((await book.setMode('book',seeded.digest)).code,'writer_busy');
  const extra=await book.beginClassic(0);assert.ok(extra);assert.equal((await status()).outstanding_markers,33);
  assert.ok(await book.endClassic(extra));assert.equal((await post('clear',clear(old))).s,409);
  const save=await raw(env,'/admin/api/connection',{cookie,body:{id:await keyId(KEY),profile:{tier:'read-only'}}});
  assert.equal(save.s,200);const current=env.STATE.m.get('profiles');assert.notEqual(current,text);
  await book.seed(current);const proof=await status();assert.equal(proof.outstanding_markers,32);
  assert.equal((await post('clear',{...clear(proof),confirm:''})).s,409);
  const r=await post('clear',clear(proof));assert.equal(r.s,200);assert.equal(r.d.cleared,32);
  assert.equal(JSON.parse(env.STATE.m.get('admin')).log[0].what,`policy clear revision ${proof.revision}`);
  assert.equal((await status()).oldest_marker_age_ms,null);
  assert.equal((await status()).outstanding_markers,0);assert.equal(env.STATE.m.get('profiles'),current);
  assert.ok((await book.setMode('book',proof.digest)).ok);
});
test('B2 authenticated flip, pending Save response and panel, retry and guarded rollback',requiresSql,async t=>{
  const {env,cookie}=await setup({MCP_KEY:KEY});const id=await keyId(KEY);
  const original=JSON.stringify(proofDocument());env.STATE.m.set('profiles',original);
  const {book}=createPublisher(t,env.STATE);await book.seed(original);
  env.POLICY_BOOK={idFromName:v=>v,get:()=>book};env.POLICY_COPY='on';
  const post=(path,body)=>raw(env,'/admin/api/policy/'+path,{body,cookie});
  const read=async(path='digests')=>(await raw(env,'/admin/api/policy/'+path,{method:'GET',cookie})).d;
  assert.equal((await post('mode',{})).s,404);env.POLICY_FOLLOW='on';
  const command=(d,mode)=>({confirm:'mode',mode,from:d.mode,prior:d.digest,digest:d.kv_digest});
  const first=await read();assert.equal(first.mode,'kv');assert.ok(first.identical);
  assert.equal((await post('mode',{...command(first,'book'),digest:'0'.repeat(64)})).s,409);
  assert.equal((await post('mode',command(first,'book'))).s,200);
  const put=env.STATE.put;
  env.STATE.put=async(k,v)=>{if(k==='profiles')throw Error('offline');return put(k,v);};
  const save=await raw(env,'/admin/api/connection',{cookie,body:{id,profile:{tier:'read-only',enabled:false}}});
  assert.equal(save.s,200);assert.equal(save.d.publish_pending,true);assert.equal(save.d.warning,'saved, not yet in force (publishing)');
  assert.equal(env.STATE.m.get('profiles'),original);
  const pending=await read('status');assert.equal(pending.warning,save.d.warning);
  assert.equal((await post('mode',command(pending,'kv'))).s,409);
  env.STATE.put=put;assert.equal((await post('retry',{confirm:'retry'})).s,200);
  const current=await read();assert.equal(current.identical,true);assert.equal(current.mode,'book');
  assert.equal(stored(env).connections[id].enabled,false);
  env.STATE.m.set('profiles',original);assert.equal((await read('status')).warning,'live copy behind the store');
  await book.seed(original,true);assert.equal((await post('mode',command(current,'kv'))).s,200);
  assert.equal(await book.mode(),'kv');
});
test('4.5a unavailable writer refuses Save, permits marked Stop and refuses Resume',async()=>{
  const {env:rawEnv,cookie}=await setup({MCP_KEY:KEY});
  const env=writerScope(rawEnv,()=>{throw Error('offline');});
  const id=await keyId(KEY), before=JSON.stringify(proofDocument());
  env.STATE.m.set('profiles',before);
  const refused=await raw(env,'/admin/api/connection',{cookie,body:{id,profile:{tier:'full'}}});
  assert.equal(refused.s,503);assert.equal(refused.d.error,'policy storage unavailable, nothing changed');
  assert.equal(env.STATE.m.get('profiles'),before);
  const stop=await raw(env,'/admin/api/stop',{cookie,body:{action:'stop',confirm:'stop'}});
  assert.equal(stop.s,200);const d=stored(env);assert.equal(d.policy_stop,d.paused.at);
  assert.ok(Object.values(d.connections).every(x=>x.enabled===false));
  assert.equal((await raw(env,'/admin/api/stop',{cookie,body:{action:'resume'}})).s,503);
  assert.deepEqual(stored(env),d);
});
test('4.5a three retries exhausted: 409, no history, admin log or snapshot persisted',async()=>{
  const {env:rawEnv,cookie}=await setup({MCP_KEY:KEY});let attempts=0;
  const env=writerScope(rawEnv,()=>({writerRead:async()=>({mode:'book',digest:'a'.repeat(64),text:JSON.stringify(proofDocument())}),
    commit:async()=>{attempts++;return {committed:false,code:'base_changed'};}}));
  const before=[...env.STATE.m];
  const id = await keyId(KEY);
  const r=await raw(env,'/admin/api/connection',{cookie,body:{id,base:profileFor(proofDocument(),id,env),profile:{tier:'full'}}});
  assert.equal(r.s,409);assert.equal(r.d.error,'changed meanwhile, nothing saved');
  assert.equal(attempts,4);assert.deepEqual([...env.STATE.m],before);
});
import { modes, arrange } from './book-fixture.mjs';
import { writerScope } from '../src/policy-writer.js';

test('6h: slow Stop conflicts share one five-second deadline across admin attempts', async t=>{
  const {env:base,cookie}=await setup({MCP_KEY:KEY});
  const doc=proofDocument();
  base.STATE.m.set('profiles',JSON.stringify(doc));
  const start=Date.now();
  let now=start,commits=0,reads=0;
  t.mock.method(Date,'now',()=>now);
  const env=writerScope(base,()=>({
    writerRead:async()=>{
      reads++;
      now+=1000;
      return {mode:'book',digest:'a'.repeat(64),text:JSON.stringify(doc)};
    },
    commit:async()=>{commits++;now+=1000;return {committed:false,code:'base_changed'}}
  }));
  const r=await raw(env,'/admin/api/stop',{body:{action:'stop',confirm:'stop'},cookie});
  assert.equal(r.s,200,JSON.stringify(r.d));
  assert.equal(now-start,5000);
  assert.equal(reads,3);
  assert.equal(commits,2);
  assert.ok(stored(env).policy_stop);
});
for (const mode of modes) test(`pin [${mode}]: seed adds only missing keys; repeat leaves whole document byte-identical`, async t => {
  const doc = proofDocument();
  delete doc.seeded;
  const a = await keyId(KEY), b = await keyId(KEY2);
  doc.connections[a] = {repos:'o/a,o/b', x:42};
  const env = await arrange(t,mode,{STATE:kv()},doc);
  const verify = tracePolicy(env,doc);
  await seedExistingKeys(env,[KEY,KEY2]);
  await verify([b],(d,v)=>{
    d.connections[b] = normalizeProfile({tier:'full',label:'existing key (seeded)'});
    d.seeded = stamp(v.seeded);
  });
  const original = env.STATE.m.get('profiles');
  assert.deepEqual((await ops(env,()=>seedExistingKeys(env,[KEY,KEY2]))).seen,[]);
  assert.equal(env.STATE.m.get('profiles'),original);
});

for (const mode of [...modes,'refused']) for (const kind of ['import','backup','restore','dismiss','save','reset','history','app','preset-save','preset-delete','lock','unlock','set','stop','resume']) {
  test(mode==='refused'?(kind==='stop'?'F1 Stop survives four CAS refusals':`B4 refused ${kind}: no partial effects`):`pin [${mode}]: ${kind} exact profiles write and unchanged bystander digests`, async t => {
    const { env:original,cookie } = await setup({MCP_KEY:KEY});
    const doc = proofDocument(), id = await keyId(KEY);
    const profile = {tier:'read-write',repos:['o/new']};
    doc.connections[id] = normalizeProfile({tier:'read-only',label:'before',enabled:kind!=='resume'});
    let path = 'connection', body = {id,profile}, targets = [id];
    let edit;
    function replace(next,reason,who=id) {
      return (d,v) => {
        const previous = d.connections[who];
        if (next) d.connections[who] = next; else delete d.connections[who];
        d.history[who] = [{at:stamp(v.history[who][0].at),reason,stored:true,profile:previous}];
      };
    }
    switch (kind) {
      case 'import': case 'backup': {
        doc.paused = {at:'2026-01-02T00:00:00.000Z',ids:[]};
        const change = replace(normalizeProfile({...profile,enabled:false}),kind==='import'?'before PROFILES_CONFIG import':'before restore (latest)');
        const field = kind==='import'?'imported_at':'restored_at';
        edit = (d,v) => { d.paused.ids.push(id); change(d,v); d[field]=stamp(v[field]); };
        break;
      }
      case 'restore': case 'dismiss': {
        const source = oauthData();
        Object.assign(doc.connections,source.connections); doc.oauth = source.oauth;
        body = kind==='restore'?{id:T,restore:true}:{id:T,dismiss_restore:true};
        targets = kind==='restore'?[T]:[];
        edit = kind==='restore'?replace({...source.connections[LIVE_NEW],label:source.connections[T].label},'before restore',T)
          :(d,v)=>{d.oauth_nores={[T]:stamp(v.oauth_nores[T])};};
        break;
      }
      case 'save': edit=replace(normalizeProfile(profile),'before save'); break;
      case 'reset': body={id,reset:true}; edit=replace(null,'before reset'); break;
      case 'history': body.from_history='2026-01-01'; edit=replace(normalizeProfile(profile),'before loading the version of 2026-01-01'); break;
      case 'app':
        path='fullapp'; body={action:'policy',id,full_app:'off'};
        doc.connections[id]=normalizeProfile({tier:'full',full_app:'3'});
        assert.notEqual(doc.connections[id].full_app,'off');
        edit=replace(normalizeProfile({tier:'full'}),'before App commands change'); break;
      case 'preset-save': case 'preset-delete':
        targets=[]; path='presets'; body={action:kind.slice(7),name:'pin',fields:profile};
        doc.presets={pin:{fields:{tier:'full'}}};
        edit=(d,v)=>{ if (body.action==='delete') delete d.presets.pin;
          else d.presets.pin={fields:presetFields(normalizeProfile(profile)),saved_at:stamp(v.presets.pin.saved_at)}; };
        break;
      case 'lock': case 'unlock': case 'set':
        targets=[]; path='codeguard'; body={action:kind,spec:'off',confirm:'off'};
        if (kind==='unlock') doc.code_guard={lock:true,since:'2026-01-01'};
        edit=(d,v)=>{ if (kind==='unlock') delete d.code_guard;
          else d.code_guard=kind==='lock'?{lock:true,since:stamp(v.code_guard.since)}:{spec:'off'}; };
        break;
      case 'stop': case 'resume':
        path='stop'; body={action:kind,confirm:'stop'};
        if (kind==='stop') targets = [enabledLegacy,id];
        if (kind==='resume') doc.paused={at:'2026-01-01T00:00:00.000Z',ids:[id]};
        edit=(d,v)=>{ d.connections[id].enabled=kind==='resume';
          if (kind==='resume') delete d.paused;
          else {
            d.connections[enabledLegacy] = normalizeProfile({tier:'read-write',enabled:false,repos:['a/b','c/d']});
            d.paused={at:stamp(v.paused.at),ids:[enabledLegacy,id]};
          }
        };
        break;
    }
    if (path === 'connection' && !body.restore && !body.dismiss_restore) body.base = profileFor(doc, id, original);
    if (mode==='refused') {
      let attempts=0;
      original.STATE.m.set('profiles',JSON.stringify(doc));
      const before=[...original.STATE.m];
      const env=writerScope(original,()=>({writerRead:async()=>({mode:'book',digest:'a'.repeat(64),text:JSON.stringify(doc)}),
        commit:async()=>{attempts++;return {committed:false,code:'base_changed'};}}));
      if (kind==='backup' || kind==='import') {
        const config={connections:{[id]:profile}};
        const payload=kind==='import'?{action:'import_profiles',config}:{action:'restore_state',from:'latest',parts:'profiles',profiles:config};
        const r=await worker.fetch(new Request('https://x.workers.dev/admin/control',{method:'POST',headers:{'content-type':'application/json','x-runner-key':RUNNER_KEY},body:JSON.stringify(payload)}),env,ctx);
        assert.equal(r.status,409,await r.text());
      } else {
        const r=await raw(env,'/admin/api/'+path,{body,cookie});
        if (kind==='stop') {
          assert.equal(attempts,4);assert.equal(r.s,200,JSON.stringify(r.d));
          const saved=stored(env);assert.ok(saved.policy_stop);
          assert.equal(saved.policy_stop,saved.paused.at);
          assert.ok(Object.values(saved.connections).every(row=>row.enabled===false));
          return;
        }
        assert.equal(r.s,409,JSON.stringify(r.d));assert.equal(r.d.error,'changed meanwhile, nothing saved');
      }
      assert.equal(attempts,4);assert.deepEqual([...original.STATE.m],before);return;
    }
    const env = await arrange(t,mode,original,doc);
    const verify = tracePolicy(env,doc);
    const config = {connections:{[id]:profile}};
    if (kind==='backup') {
      const restored = await restoreState(env,{from:'latest',parts:'profiles',profiles:config},{});
      assert.equal(restored.done.profiles.connections,1);
    } else if (kind==='import') {
      const r = await worker.fetch(new Request('https://x.workers.dev/admin/control',{
        method:'POST',headers:{'content-type':'application/json','x-runner-key':RUNNER_KEY},
        body:JSON.stringify({action:'import_profiles',config})}),env,ctx);
      assert.equal(r.status,200);
    } else {
      const r = await raw(env,'/admin/api/'+path,{body,cookie});
      assert.equal(r.s,200,JSON.stringify(r.d));
    }
    await verify(targets,edit);
  });
}
