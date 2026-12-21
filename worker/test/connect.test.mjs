import test from "node:test";
import assert from "node:assert/strict";
import { saveConnectStatus, loadConnectStatus, runnerConnect, connectView, connectAdmin, CONNECT_KV } from "../src/connect.js";

const kv = () => { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const envOf = () => ({ STATE: kv() });
const now = () => new Date("2026-12-11T03:00:00Z");

test("status: only well-formed installations are kept; no unknown fields", async () => {
  const env = envOf();
  const r = await saveConnectStatus(env, { installations: [
    { id: 22, account: "Alice", type: "User", repository_selection: "selected", repos: 3, permissions: { contents: "write", evil: "x", "Bad Key": "read" }, suspended: false, token: "ghs_secret" },
    { id: "abc", account: "x" }, { id: 5, account: "bad login!" }, null,
  ] }, now);
  assert.equal(r.saved, 1);
  const st = await loadConnectStatus(env);
  assert.deepEqual(Object.keys(st.installations[0]).sort(), ["account", "created_at", "id", "permissions", "reason", "repos", "repository_selection", "suspended", "type"]);
  assert.equal(st.installations[0].account, "alice");
  assert.deepEqual(st.installations[0].permissions, { contents: "write" });
  assert.ok(!JSON.stringify(st).includes("ghs_secret"));
  assert.equal((await saveConnectStatus(env, { installations: "no" })).status, 400);
});

test("approve takes the account from the runner's report; revoke removes it; runner sees the list", async () => {
  const env = envOf();
  await saveConnectStatus(env, { installations: [{ id: 22, account: "alice" }, { id: 33, account: "stranger" }] }, now);
  assert.deepEqual((await runnerConnect(env)).approved, []);
  assert.equal((await connectAdmin(env, { action: "approve", id: "99" }, now)).status, 404, "unknown installation");
  assert.equal((await connectAdmin(env, { action: "approve", id: "x1" }, now)).status, 400);
  const a = await connectAdmin(env, { action: "approve", id: "22", account: "mallory" }, now);
  assert.deepEqual(a.approved, { id: "22", account: "alice" }, "account comes from the report, not the request");
  assert.deepEqual((await runnerConnect(env)).approved, [{ id: "22", account: "alice" }]);
  const v = await connectView(env);
  assert.equal(v.installations.find((x) => x.id === "22").state, "approved");
  assert.equal(v.installations.find((x) => x.id === "33").state, "pending");
  // uninstalled after approval: shown as gone
  await saveConnectStatus(env, { installations: [{ id: 33, account: "stranger" }] }, () => new Date(now().getTime() + 60000));
  assert.equal((await connectView(env)).gone[0].id, "22");
  assert.equal((await connectAdmin(env, { action: "revoke", id: "22" }, now)).revoked.account, "alice");
  assert.deepEqual((await runnerConnect(env)).approved, []);
  assert.equal((await connectAdmin(env, { action: "revoke", id: "22" }, now)).status, 404);
  assert.equal((await connectAdmin(env, { action: "nope", id: "22" }, now)).status, 400);
});

test("same id now belonging to another account is shown pending (approval was for the old account)", async () => {
  const env = envOf();
  await saveConnectStatus(env, { installations: [{ id: 44, account: "carol" }] }, now);
  await connectAdmin(env, { action: "approve", id: "44" }, now);
  await saveConnectStatus(env, { installations: [{ id: 44, account: "carol-renamed" }] }, () => new Date(now().getTime() + 60000));
  assert.equal((await connectView(env)).installations[0].state, "pending");
  assert.ok(env.STATE.m.has(CONNECT_KV));
});
