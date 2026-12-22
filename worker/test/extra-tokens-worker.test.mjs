import test from "node:test";
import assert from "node:assert/strict";
import { sealToken, openToken, extraAdmin, runnerTokens, loadExtra, publicView, validExtraName } from "../src/extra-tokens.js";
import { normalizeProfile, parseExtraTokens, extraTokensHeader } from "../src/profiles.js";

// TODO #131: extra GitHub tokens on the Worker (admin page source A).
const KEY = "runner-key-0123456789abcdef";
const TOK = "ghp_" + "A".repeat(36);
const kv = () => { const m = new Map(); return { m, get: async (k, t) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; };
const J = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const gh = (accounts) => async (url, init) => {
  const tok = String(init.headers.authorization).replace("Bearer ", "");
  return accounts[tok] ? J(200, { login: accounts[tok] }, { "github-authentication-token-expiration": "2027-01-01 00:00:00 UTC" }) : J(401, {});
};

test("seal/open round trip; another key cannot open; the ciphertext is not the token", async () => {
  const s = await sealToken(KEY, TOK);
  assert.ok(!s.enc.includes("ghp_"));
  assert.equal(await openToken(KEY, s), TOK);
  await assert.rejects(openToken(KEY + "x", s));
  await assert.rejects(sealToken("short", TOK), /RUNNER_KEY/);
});

test("extraAdmin add / prefer / default / remove; the token never comes back", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY, MCP_GH_PAT: "ghp_" + "M".repeat(36) };
  const fetchImpl = gh({ [TOK]: "friend", [env.MCP_GH_PAT]: "me", ["ghp_" + "S".repeat(36)]: "me" });
  const a = await extraAdmin(env, { action: "add", name: "Friend", token: TOK }, { fetchImpl });
  assert.equal(a.ok, true);
  assert.equal(a.added.account, "friend");
  assert.equal(a.tokens[0].hint, "AAAA");
  assert.equal(publicView({tokens:[{hint:'ghp_…AAAA'}]}).tokens[0].hint,'AAAA');
  assert.ok(!JSON.stringify(a).includes(TOK));
  assert.ok(![...env.STATE.m.values()].join("").includes(TOK), "KV holds no plain token");
  assert.equal((await extraAdmin(env, { action: "add", name: "friend", token: TOK }, { fetchImpl })).status, 409);
  assert.match((await extraAdmin(env, { action: "add", name: "x", token: "ghp_" + "Z".repeat(36) }, { fetchImpl })).error, /rejected/);
  assert.match((await extraAdmin(env, { action: "add", name: "y", token: "ghp_" + "S".repeat(36) }, { fetchImpl })).error, /main account/);
  assert.match((await extraAdmin(env, { action: "add", name: "z", token: env.MCP_GH_PAT }, { fetchImpl })).error, /main token/);
  assert.match((await extraAdmin(env, { action: "add", name: "main", token: TOK }, { fetchImpl })).error, /name/);
  assert.match((await extraAdmin(env, { action: "add", name: "q", token: "hello" }, { fetchImpl })).error, /look like/);
  assert.equal((await extraAdmin(env, { action: "prefer", name: "friend", prefer: "this" })).tokens[0].prefer, "this");
  assert.equal((await extraAdmin(env, { action: "default", prefer: "this" })).prefer_default, "this");
  assert.equal((await extraAdmin(env, { action: "default", prefer: "x" })).status, 400);
  const rt = await runnerTokens(env);
  assert.deepEqual(rt.tokens, [{ name: "friend", token: TOK, prefer: "this", use: "full", scope: [] }]);
  assert.equal(rt.prefer_default, "this");
  const v1 = rt.version;
  assert.equal((await extraAdmin(env, { action: "remove", name: "friend" })).tokens.length, 0);
  const rt2 = await runnerTokens(env);
  assert.deepEqual(rt2.tokens, []);
  assert.ok(rt2.version > v1, "every change bumps the version the runner compares");
  assert.equal((await extraAdmin(env, { action: "remove", name: "friend" })).status, 404);
});

test("runnerTokens reports a token it cannot decrypt instead of failing", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  await extraAdmin(env, { action: "add", name: "f", token: TOK }, { fetchImpl: gh({ [TOK]: "friend" }) });
  const r = await runnerTokens({ ...env, RUNNER_KEY: KEY + "-rotated" });
  assert.deepEqual(r.tokens, []);
  assert.match(r.errors[0], /cannot be decrypted/);
});

test("profile extra_tokens: parse, normalize, header (default = all when it can write)", () => {
  assert.equal(parseExtraTokens(undefined), "default");
  assert.equal(parseExtraTokens("all"), "all");
  assert.equal(parseExtraTokens("off"), "none");
  assert.deepEqual(parseExtraTokens("Friend, org2, friend"), ["friend", "org2"]);
  assert.equal(parseExtraTokens("bad name!"), undefined);
  assert.equal(normalizeProfile({ extra_tokens: "bad!" }).extra_tokens, "default");
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "read-write" })), "*");
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "full" })), "*");
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "read-only" })), "-");
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "read-only", extra_tokens: "all" })), "*");
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "full", extra_tokens: "none" })), "-");
  assert.equal(extraTokensHeader(normalizeProfile({ tier: "full", extra_tokens: ["a", "b"] })), "a,b");
  assert.equal(extraTokensHeader(null), "*");
  assert.equal(validExtraName("primary"), false);
});

test("publicView never includes enc/iv", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  await extraAdmin(env, { action: "add", name: "f", token: TOK }, { fetchImpl: gh({ [TOK]: "friend" }) });
  const v = publicView(await loadExtra(env));
  assert.deepEqual(Object.keys(v.tokens[0]).sort(), ["account", "added_at", "expires", "hint", "name", "prefer", "scope", "use"]);
});
