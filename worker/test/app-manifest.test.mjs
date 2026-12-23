import test from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { extraAdmin, runnerTokens, saveRunnerStatus, loadExtra, publicView } from "../src/extra-tokens.js";
import { FULL_PERMISSIONS, cleanPermissions, buildManifest, MANIFEST_STATE_KV } from "../src/app-manifest.js";

// 2026-12-15 (owner): a second App with every permission, made from the admin page; each installation approved there.
const KEY = "runner-key-0123456789abcdef";
const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const kv = () => { const m = new Map(); return { m, get: async (k, t) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; };
const J = (status, body) => new Response(JSON.stringify(body), { status });
const verify = (jwt) => { const [h, b, s] = jwt.split("."); return nodeCrypto.createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url")); };
const ORIGIN = "https://mcp.example.workers.dev";
function gh({ code = "abc123code", convStatus = 201 } = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    const u = String(url);
    calls.push({ u, method: init.method || "GET", auth: init.headers && init.headers.authorization });
    if (u === `https://api.github.com/app-manifests/${code}/conversions`) {
      if (init.method !== "POST") return J(405, {});
      if (init.headers && init.headers.authorization) return J(400, { message: "no auth expected" });
      return convStatus === 201 ? J(201, { id: 9001, slug: "svm-mcp-full", pem: PEM, owner: { login: "silicon-valley-mafia" }, client_secret: "SECRET-CS", webhook_secret: "SECRET-WH", html_url: "https://github.com/apps/svm-mcp-full" }) : J(convStatus, {});
    }
    const jwt = String((init.headers || {}).authorization || "").replace("Bearer ", "");
    if (!jwt || !verify(jwt)) return J(401, {});
    if (u === "https://api.github.com/app") return J(200, { slug: "svm-mcp-full", owner: { login: "silicon-valley-mafia" } });
    if (u.startsWith("https://api.github.com/app/installations")) return J(200, []);
    return J(404, {});
  };
  return { f, calls };
}

test("FULL_PERMISSIONS: every key valid, highest level, metadata read; cleanPermissions guards the page's edits", () => {
  const n = Object.keys(FULL_PERMISSIONS).length;
  assert.ok(n >= 55, `${n} permissions`);
  for (const [k, v] of Object.entries(FULL_PERMISSIONS)) assert.ok(/^[a-z][a-z0-9_]+$/.test(k) && ["read", "write", "admin"].includes(v), k);
  assert.equal(FULL_PERMISSIONS.metadata, "read");
  for (const k of ["contents", "workflows", "administration", "secrets", "organization_administration", "members", "pull_requests", "issues"]) assert.equal(FULL_PERMISSIONS[k], "write", k);
  assert.equal(FULL_PERMISSIONS.repository_projects, "admin");
  assert.deepEqual(cleanPermissions(undefined).perms, { ...FULL_PERMISSIONS });
  assert.match(cleanPermissions({ contents: "owner" }).error, /level/);
  assert.match(cleanPermissions({ "bad key": "read" }).error, /name/);
  assert.match(cleanPermissions({ issues: "write" }).error, /contents/);
  assert.match(cleanPermissions([1]).error, /object/);
  const m = buildManifest({ name: "x", origin: ORIGIN, permissions: { contents: "write" } });
  assert.equal(m.public, true); assert.equal(m.redirect_url, `${ORIGIN}/admin/apps`); assert.equal(m.hook_attributes.active, false); assert.deepEqual(m.default_events, []);
});

test("manifest_start -> from_manifest: one-time state, key sealed (never shown, secrets dropped), no installation approved", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  const { f, calls } = gh();
  const o = { fetchImpl: f, origin: ORIGIN };
  assert.match((await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "bad/name" }, o)).error, /App name/);
  assert.match((await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "ok", org: "-bad" }, o)).error, /organization/);
  assert.match((await extraAdmin(env, { action: "manifest_start", name: "all", app_name: "ok" }, o)).error, /keyword|name/);
  assert.match((await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "ok" }, { ...o, origin: "http://x" })).error, /https/);
  const st = await extraAdmin(env, { action: "manifest_start", name: "Full", app_name: "svm-mcp-full", prefer: "this" }, o);
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.match(st.post_url, /^https:\/\/github\.com\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
  assert.deepEqual(st.manifest.default_permissions, { ...FULL_PERMISSIONS });
  const org = await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "svm-mcp-full", org: "acme" }, o);
  assert.match(org.post_url, /^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=/);
  // the second start replaced the first state
  assert.match((await extraAdmin(env, { action: "from_manifest", code: "abc123code", state: st.state }, o)).error, /not started|used already/);
  const st2 = await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "svm-mcp-full", prefer: "this" }, o);
  assert.match((await extraAdmin(env, { action: "from_manifest", code: "abc123code", state: "f".repeat(32) }, o)).error, /not started/);
  // a wrong state is refused without using up the stored one (a stray link cannot block a real creation)
  const st3 = await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "svm-mcp-full", prefer: "this" }, o);
  const r = await extraAdmin(env, { action: "from_manifest", code: "abc123code", state: st3.state }, o);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual({ ...r.added, installations: undefined }, { name: "full", account: "svm-mcp-full[bot]", app_id: "9001", slug: "svm-mcp-full",
    install_url: "https://github.com/apps/svm-mcp-full/installations/new", installs: 0, installations: undefined });
  const t = r.tokens.find((x) => x.name === "full");
  assert.equal(t.kind, "app"); assert.equal(t.prefer, "this"); assert.deepEqual(t.approved, []); assert.equal(t.made_here, true);
  const body = PEM.split("\n")[1];
  const all = JSON.stringify(r) + [...env.STATE.m.values()].join("");
  assert.ok(!all.includes(body), "key never in the reply or plain in KV");
  assert.ok(!all.includes("SECRET-CS") && !all.includes("SECRET-WH"), "client / webhook secrets dropped");
  // replay of the same state is refused
  assert.match((await extraAdmin(env, { action: "from_manifest", code: "abc123code", state: st3.state }, o)).error, /used already/);
  assert.equal(calls.filter((c) => c.u.includes("/conversions")).length, 1, "the code is exchanged once");
  const rt = await runnerTokens(env);
  assert.deepEqual(rt.tokens[0].approved, []);
  assert.ok(rt.tokens[0].key.includes(body));
  void st2;
});

test("from_manifest: expired state, bad code, GitHub refusal", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  const { f } = gh({ convStatus: 404 });
  let t = 1_000_000;
  const o = { fetchImpl: f, origin: ORIGIN, now: () => new Date(t) };
  const st = await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "x" }, o);
  t += 3600001;
  assert.match((await extraAdmin(env, { action: "from_manifest", code: "abc123code", state: st.state }, o)).error, /older than 1 hour/);
  const st2 = await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "x" }, o);
  assert.match((await extraAdmin(env, { action: "from_manifest", code: "../x", state: st2.state }, o)).error, /malformed/);
  const st3 = await extraAdmin(env, { action: "manifest_start", name: "full", app_name: "x" }, o);
  assert.match((await extraAdmin(env, { action: "from_manifest", code: "abc123code", state: st3.state }, o)).error, /did not accept/);
  assert.equal((await loadExtra(env)).tokens.length, 0);
  assert.ok(env.STATE.m.has(MANIFEST_STATE_KV));
});

test("approve_install / revoke_install: only installations the runner reported; account kept from the report", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  const { f } = gh();
  const o = { fetchImpl: f, origin: ORIGIN };
  assert.equal((await extraAdmin(env, { action: "add_app", name: "full", app_id: "9001", private_key: PEM }, o)).ok, true);
  assert.equal((await extraAdmin(env, { action: "approve_install", name: "full", id: "55" }, o)).status, 404, "not reported yet");
  await saveRunnerStatus(env, { tokens: [{ name: "full", source: "admin", kind: "app", installs: 0, installations: [
    { id: "55", account: "Friend", type: "User", repository_selection: "all", repos: null, approved: false },
    { id: "bad", account: "x" }, { id: "56", account: "-bad-" }] }] });
  env.ALLOWED_OWNERS='elsewhere';
  const outside=await extraAdmin(env,{action:'approve_install',name:'full',id:'55'},o);
  assert.equal(outside.ok,true);
  assert.equal(outside.confirm,undefined);
  assert.match(outside.warning,/ALLOWED_OWNERS.*Ordinary tools.*App commands cannot/);
  assert.deepEqual((await runnerTokens(env)).tokens[0].approved,[{id:'55',account:'friend'}]);
  assert.ok((await extraAdmin(env,{action:'revoke_install',name:'full',id:'55'},o)).ok);
  env.ALLOWED_OWNERS='FRIEND';
  const a = await extraAdmin(env, { action: "approve_install", name: "full", id: "55", account: "someone-else" }, o);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.warning,undefined);
  assert.deepEqual(a.approved, { name: "full", id: "55", account: "friend" });
  assert.deepEqual(publicView(await loadExtra(env)).tokens[0].approved.map(({ id, account }) => ({ id, account })), [{ id: "55", account: "friend" }]);
  assert.deepEqual((await runnerTokens(env)).tokens[0].approved, [{ id: "55", account: "friend" }]);
  assert.equal((await extraAdmin(env, { action: "approve_install", name: "full", id: "x1" }, o)).status, 400);
  assert.equal((await extraAdmin(env, { action: "approve_install", name: "nope", id: "55" }, o)).status, 404);
  const rv = await extraAdmin(env, { action: "revoke_install", name: "full", id: "55" }, o);
  assert.deepEqual(rv.revoked, { name: "full", id: "55", account: "friend" });
  assert.deepEqual((await runnerTokens(env)).tokens[0].approved, []);
  assert.equal((await extraAdmin(env, { action: "revoke_install", name: "full", id: "55" }, o)).status, 404);
});

test("an App added before approvals existed (no approved field) has no installation approved", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  const { f } = gh();
  await extraAdmin(env, { action: "add_app", name: "old", app_id: "9001", private_key: PEM }, { fetchImpl: f });
  const d = JSON.parse(env.STATE.m.get("extra_tokens"));
  delete d.tokens[0].approved;
  env.STATE.m.set("extra_tokens", JSON.stringify(d));
  assert.deepEqual((await runnerTokens(env)).tokens[0].approved, []);
});
