// 2026-12-15 (owner): token classes for extra PATs / Apps. use = how a connection on "default" gets the token
// (full / read / off), scope = owner or owner/repo patterns, token groups (@name), <App>:<account> names, and the
// x-mcp-read-only header for read-only connections. Worker side.
import test from "node:test";
import assert from "node:assert/strict";
import { extraAdmin, runnerTokens, publicView, loadExtra, parseScope, parseGroups, USES } from "../src/extra-tokens.js";
import { normalizeProfile, parseTokenAccess, parseExtraTokens, extraTokensHeader, readOnlyHeader, keyId } from "../src/profiles.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

const KEY = "runner-key-0123456789abcdef";
const TOK = "ghp_" + "A".repeat(36);
const TOK2 = "ghp_" + "B".repeat(36);
const kv = () => { const m = new Map(); return { m, get: async (k, t) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; };
const J = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const gh = (accounts) => async (url, init) => {
  const tok = String(init.headers.authorization).replace("Bearer ", "");
  return accounts[tok] ? J(200, { login: accounts[tok] }, { "github-authentication-token-expiration": "2027-01-01 00:00:00 UTC" }) : J(401, {});
};
const mkEnv = () => ({ STATE: kv(), RUNNER_KEY: KEY, MCP_GH_PAT: "ghp_" + "M".repeat(36) });
const fetchImpl = gh({ [TOK]: "friend", [TOK2]: "friend2", ["ghp_" + "M".repeat(36)]: "me" });

test("parseScope: owner, owner/repo and * patterns; lower-cased, de-duplicated; junk refused", () => {
  assert.deepEqual(parseScope("Friend friend2/Proj, friend"), { scope: ["friend", "friend2/proj"] });
  assert.deepEqual(parseScope(["a/*", "b-*"]), { scope: ["a/*", "b-*"] });
  assert.deepEqual(parseScope(""), { scope: [] });
  assert.deepEqual(parseScope(undefined), { scope: [] });
  assert.match(parseScope("a/b/c").error, /owner\/repo/);
  assert.match(parseScope("bad name!").error, /owner/);
  assert.match(parseScope(Array.from({ length: 51 }, (_, i) => "o" + i)).error, /50/);
});

test("parseGroups: name = a, b lines; comments; @ prefix; bad names / items / duplicates reported", () => {
  const g = parseGroups("friends = de-zone, Full-App:Di-Kun  # mine\n@apps = app:*, full-app:*\n\n# only a comment");
  assert.deepEqual(g.errors, []);
  assert.deepEqual(g.groups, { friends: ["de-zone", "full-app:di-kun"], apps: ["app:*", "full-app:*"] });
  assert.match(parseGroups("friends de-zone").errors[0], /name = token/);
  assert.match(parseGroups("Bad Name = x").errors[0], /name = token|a-z/);
  assert.match(parseGroups("g = @other").errors[0], /not a token name/, "no groups inside groups");
  assert.match(parseGroups("g = a\ng = b").errors[0], /twice/);
  assert.match(parseGroups("g = ").errors[0], /1-30/);
  assert.deepEqual(parseGroups("").groups, {});
});

test("add: PAT class defaults to full; use/scope accepted and checked; class action changes both", async () => {
  const env = mkEnv();
  let r = await extraAdmin(env, { action: "add", name: "friend", token: TOK }, { fetchImpl });
  assert.equal(r.tokens[0].use, "full");
  assert.deepEqual(r.tokens[0].scope, []);
  r = await extraAdmin(env, { action: "add", name: "friend2", token: TOK2, use: "read", scope: "friend2/*" }, { fetchImpl });
  const t2 = r.tokens.find((t) => t.name === "friend2");
  assert.equal(t2.use, "read");
  assert.deepEqual(t2.scope, ["friend2/*"]);
  assert.equal((await extraAdmin(env, { action: "add", name: "x", token: TOK, use: "write" }, { fetchImpl })).status, 400);
  // class
  r = await extraAdmin(env, { action: "class", name: "friend", use: "off", scope: "friend friend/app" });
  assert.equal(r.ok, true);
  const t = r.tokens.find((x) => x.name === "friend");
  assert.equal(t.use, "off");
  assert.deepEqual(t.scope, ["friend", "friend/app"]);
  assert.equal((await extraAdmin(env, { action: "class", name: "nobody", use: "off" })).status, 404);
  assert.match((await extraAdmin(env, { action: "class", name: "friend", use: "maybe" })).error, /full|read|off/);
  assert.match((await extraAdmin(env, { action: "class", name: "friend", use: "read", scope: "a/b/c" })).error, /owner/);
  // a refused change leaves the old class
  assert.equal(publicView(await loadExtra(env)).tokens.find((x) => x.name === "friend").use, "off");
  // the runner gets use + scope, never more than it needs
  const rt = await runnerTokens(env);
  assert.deepEqual(rt.tokens.map(({ name, use, scope }) => ({ name, use, scope })),
    [{ name: "friend", use: "off", scope: ["friend", "friend/app"] }, { name: "friend2", use: "read", scope: ["friend2/*"] }]);
  assert.deepEqual(rt.groups, {});
});

test("old records without use/scope read as full / everywhere (no behaviour change for existing tokens)", async () => {
  const env = mkEnv();
  await extraAdmin(env, { action: "add", name: "friend", token: TOK }, { fetchImpl });
  const d = JSON.parse(env.STATE.m.get("extra_tokens"));
  delete d.tokens[0].use; delete d.tokens[0].scope; delete d.groups;
  env.STATE.m.set("extra_tokens", JSON.stringify(d));
  const v = publicView(await loadExtra(env));
  assert.equal(v.tokens[0].use, "full");
  assert.deepEqual(v.tokens[0].scope, []);
  assert.deepEqual(v.groups, {});
  const rt = await runnerTokens(env);
  assert.equal(rt.tokens[0].use, "full");
  assert.deepEqual(rt.groups, {});
});

test("groups action: saved, shown as text, sent to the runner; bad text refused and nothing changes; version bumps", async () => {
  const env = mkEnv();
  await extraAdmin(env, { action: "add", name: "friend", token: TOK }, { fetchImpl });
  const v0 = (await loadExtra(env)).version;
  let r = await extraAdmin(env, { action: "groups", groups: "friends = friend, full-app:di-kun" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.groups, { friends: ["friend", "full-app:di-kun"] });
  assert.equal(r.groups_text, "friends = friend, full-app:di-kun");
  assert.ok((await loadExtra(env)).version > v0, "the runner re-reads");
  assert.deepEqual((await runnerTokens(env)).groups, { friends: ["friend", "full-app:di-kun"] });
  r = await extraAdmin(env, { action: "groups", groups: "oops" });
  assert.equal(r.status, 400);
  assert.deepEqual((await loadExtra(env)).groups, { friends: ["friend", "full-app:di-kun"] });
  assert.equal((await extraAdmin(env, { action: "groups", groups: "x".repeat(10001) })).status, 400);
  r = await extraAdmin(env, { action: "groups", groups: "" });
  assert.deepEqual(r.groups, {});
  assert.deepEqual(USES, ["full", "read", "off"]);
});

test("connection token lists accept @group and <App>:<account>; still refuse junk", () => {
  assert.deepEqual(parseTokenAccess("main, @friends, full-app:di-kun, full-app:*, app:x"), ["main", "@friends", "full-app:di-kun", "full-app:*", "app:x"]);
  assert.equal(parseTokenAccess("@"), undefined);
  assert.equal(parseTokenAccess("a:b:c"), undefined);
  assert.equal(parseTokenAccess("@bad!"), undefined);
  assert.deepEqual(parseExtraTokens("@friends"), ["@friends"]);
  const p = normalizeProfile({ tier: "read-write", token_access: "main, @friends, full-app:di-kun" });
  assert.equal(extraTokensHeader(p), "@friends,full-app:di-kun");
});

test("readOnlyHeader: only read-only connections", () => {
  assert.equal(readOnlyHeader(null), "");
  assert.equal(readOnlyHeader(normalizeProfile({ tier: "read-only" })), "1");
  assert.equal(readOnlyHeader(normalizeProfile({ tier: "read-write" })), "");
  assert.equal(readOnlyHeader(normalizeProfile({ tier: "full" })), "");
  // a read-only connection on "default" still gets no extra tokens at all (unchanged); naming them allows reads
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "read-only" })), "-");
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "read-only", token_access: "main, friend" })), "friend");
});

// ---------- Worker -> runner: x-mcp-read-only ----------
const MCP_KEY = "client-key-rororororororororo";
const TUNNEL = "https://ro-test-tunnel.trycloudflare.com";
let forwarded = [];
const realFetch = globalThis.fetch;
async function setup(profile) {
  _resetMemory(); _resetSettings();
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === `${TUNNEL}/mcp`) {
      forwarded.push({ headers: init.headers });
      const m = JSON.parse(init.body);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(null, { status: 204 });
  };
  const env = { MCP_KEY, RUNNER_KEY: "runner-key-zzzzzzzzzzzzzzzz", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: profile } }));
  return env;
}
const call = (env, name, args, extraHeaders = {}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18", ...extraHeaders },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }),
}), env, { waitUntil() {} });

test("Worker: read-only connection -> x-mcp-read-only: 1; others none; a client's own header is never forwarded", async () => {
  try {
    let env = await setup({ tier: "read-only", token_access: "main, friend" }); forwarded = [];
    let j = await (await call(env, "get_file_contents", { owner: "me", repo: "app", path: "a.md" })).json();
    assert.equal(j.result.content[0].text, "ran");
    assert.equal(forwarded[0].headers["x-mcp-read-only"], "1");
    assert.equal(forwarded[0].headers["x-mcp-tokens"], "friend");
    env = await setup({ tier: "read-write" }); forwarded = [];
    j = await (await call(env, "get_file_contents", { owner: "me", repo: "app", path: "a.md" }, { "x-mcp-read-only": "0" })).json();
    assert.equal(j.result.content[0].text, "ran");
    assert.equal(forwarded[0].headers["x-mcp-read-only"], undefined);
    env = await setup({ tier: "read-write" }); forwarded = [];
    await call(env, "get_file_contents", { owner: "me", repo: "app", path: "a.md" }, { "x-mcp-read-only": "1" });
    assert.equal(forwarded[0].headers["x-mcp-read-only"], undefined, "the client cannot set it either");
  } finally { globalThis.fetch = realFetch; }
});
