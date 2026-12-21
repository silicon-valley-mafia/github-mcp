// TODO #156 (per-repository token rules) and #157 (internal actions on the reserve app), owner request 2026-12-08.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTokenPool } from "../token-pool.mjs";
import { makeExtraTokens } from "../extra-tokens.mjs";
import { runWithContext, runInternal, internalGh, internalArea, parseTokenAccess, noteExtraTokenUsed, extraTokensUsed } from "../call-context.mjs";
import { makeCallOfficial } from "../server.mjs";
import { parseRepoRules, parseInternalToken, ruleFor, normRuleToken } from "../../worker/src/token-rules.js";

const J = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
const reset = () => String(Math.floor(Date.now() / 1000) + 1800);
function fakeGitHub(left = {}) {
  const calls = [];
  const accounts = { P: "me", B: "other", F: "friend" };
  const fetchImpl = async (url, init = {}) => {
    const tok = String((init.headers || {}).authorization || "").replace(/^Bearer /, "");
    const u = String(url).replace("https://api.github.com", "");
    if (u === "/user") return accounts[tok] ? J(200, { login: accounts[tok] }) : J(401, {});
    if (u === "/rate_limit") return J(200, { resources: { core: { limit: 5000, remaining: left[tok] ?? 4000, reset: Number(reset()) } } });
    if (u.startsWith("/user/repos")) return J(200, tok === "F" ? [{ full_name: "friend/shared", permissions: { push: true } }, { full_name: "friend/ro", permissions: { push: false } }] : []);
    if (/^\/repos\/[^/]+\/[^/]+$/.test(u) && !init.method) return J(200, { permissions: { push: true }, private: true, default_branch: "main" });
    calls.push({ u, tok, m: init.method || "GET" });
    return J(200, { by: tok }, { "x-ratelimit-remaining": String(left[tok] ?? 4000), "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset() });
  };
  return { fetchImpl, calls };
}
async function setup(env = {}, left) {
  const gh = fakeGitHub(left);
  const extras = makeExtraTokens({ primary: "P", envText: "friend=F", env, fetchImpl: gh.fetchImpl });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", env, fetchImpl: gh.fetchImpl, extras });
  await pool.init();
  return { gh, pool, extras };
}
const by = async (res) => (await res.json()).by;
const U = (r, p = "contents/a") => `https://api.github.com/repos/${r}/${p}`;
const ctx = (access = "*", tokens = "*", tokenChoice = "auto") => ({ access: parseTokenAccess(access), tokens, tokenChoice });

test("rules: parsing (text and objects), aliases, errors, first match wins, globs stay inside a name part", () => {
  const p = parseRepoRules("me/a = reserve\n# note\nme/* = Main only; friend/* = friend\n");
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.rules, [{ repo: "me/a", token: "reserve", only: false }, { repo: "me/*", token: "main", only: true }, { repo: "friend/*", token: "friend", only: false }]);
  assert.deepEqual(parseRepoRules([{ repo: "X/Y", token: "app", only: true }]).rules, [{ repo: "x/y", token: "reserve", only: true }]);
  for (const [a, b] of [["mine", "main"], ["pat", "main"], ["bot", "reserve"], ["Friend", "friend"], ["no way", null], ["", null]]) assert.equal(normRuleToken(a), b, a);
  assert.equal(parseRepoRules("me = main").errors.length, 1, "owner/repo needed");
  assert.equal(parseRepoRules("me/a = main sometimes").errors.length, 1);
  assert.equal(parseRepoRules("me/a/b = main").errors.length, 1);
  assert.equal(ruleFor(p.rules, "ME", "A").token, "reserve", "first match, case-insensitive");
  assert.equal(ruleFor(p.rules, "me", "b").token, "main");
  assert.equal(ruleFor(p.rules, "other", "a"), null);
  assert.equal(ruleFor(parseRepoRules("*/doc* = main").rules, "x", "docs").token, "main");
  assert.equal(ruleFor(parseRepoRules("m*/a = main").rules, "me", "a").token, "main");
  assert.equal(ruleFor(parseRepoRules("me.x/a = main").rules, "meyx", "a"), null, "a dot is literal");
});

test("INTERNAL_TOKEN: one word or per area (* = the rest), aliases, canonical text, invalid = defaults + error", () => {
  const all = (c) => ({ audit: c, labels: c, guards: c, polling: c, logs: c });
  const D = { audit: "auto", labels: "auto", guards: "auto", polling: "reserve", logs: "reserve" };
  assert.deepEqual(parseInternalToken("").value, D);
  assert.deepEqual(parseInternalToken("reserve"), { value: all("reserve"), canonical: "reserve" });
  assert.deepEqual(parseInternalToken("app").value, all("reserve"));
  assert.deepEqual(parseInternalToken("auto"), { value: all("auto"), canonical: "auto" }, "#164: explicit auto also covers polling");
  assert.deepEqual(parseInternalToken("audit=reserve, *=user").value, { audit: "reserve", labels: "user", guards: "user", polling: "user", logs: "user" });
  assert.equal(parseInternalToken("audit=reserve,labels=auto,guards=auto").canonical, "audit=reserve,labels=auto,guards=auto,polling=reserve,logs=reserve");
  assert.equal(parseInternalToken("audit=user,labels=user,guards=user,polling=user,logs=user").canonical, "user");
  assert.equal(parseInternalToken("audit=auto,labels=auto,guards=auto").canonical, "", "the defaults");
  for (const x of ["reserve", "auto", "user", "audit=reserve,polling=auto", "*=user,polling=reserve"]) {
    assert.deepEqual(parseInternalToken(parseInternalToken(x).canonical).value, parseInternalToken(x).value, "round trip " + x);
  }
  for (const bad of ["sometimes", "audit=maybe", "backups=reserve", "audit:reserve"]) {
    const r = parseInternalToken(bad);
    assert.ok(r.error, bad); assert.deepEqual(r.value, D);
  }
});

test("#156 rule main / reserve / extra: that token is used for the repository; other repositories unchanged", async () => {
  const { pool, gh } = await setup({ REPO_TOKEN_RULES: "me/app = reserve\nfriend/shared = main\nme/x = friend" });
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await pool.fetch(U("me/app"))), "B", "reserve rule");
    assert.equal(await by(await pool.fetch(U("me/other"))), "P", "no rule: normal choice");
    assert.equal(await by(await pool.fetch(U("friend/shared"), { method: "PUT" })), "P", "main rule");
    assert.equal(await by(await pool.fetch(U("me/x"))), "P", "extra rule that cannot reach the repository: soft -> normal choice");
  });
  await runWithContext(ctx(), async () => {
    const before = gh.calls.length;
    const st = pool.stats();
    assert.deepEqual(st.repo_rules, ["me/app = reserve", "friend/shared = main", "me/x = friend"]);
    assert.equal(st.rules.reserve, 1); assert.equal(st.rules.main, 1); assert.equal(st.rules["friend:fallback"], 1);
    assert.equal(gh.calls.length, before);
  });
});

test("#156 'only': a rule that cannot run refuses, nothing sent; read-only extra refuses writes", async () => {
  const { pool, gh } = await setup({ REPO_TOKEN_RULES: "friend/ro = friend only\nme/* = reserve only" });
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await pool.fetch(U("friend/ro"))), "F", "a read works with the extra token");
    const before = gh.calls.length;
    await assert.rejects(pool.fetch(U("friend/ro"), { method: "PUT" }), /REPO_TOKEN_RULE: the rule "friend\/ro = friend only".*cannot write/);
    assert.equal(gh.calls.length, before, "nothing sent");
  });
  await runWithContext(ctx("main"), async () => {
    const before = gh.calls.length;
    await assert.rejects(pool.fetch(U("me/a")), /REPO_TOKEN_RULE.*may not use the reserve/);
    assert.equal(gh.calls.length, before);
  });
});

test("#156 a rule never widens a connection, and an explicit call choice beats it", async () => {
  const { pool } = await setup({ REPO_TOKEN_RULES: "me/a = reserve\nfriend/shared = friend" });
  await runWithContext(ctx("main", []), async () => {
    assert.equal(await by(await pool.fetch(U("me/a"))), "P", "reserve not allowed -> soft rule falls back to main");
    assert.equal(await by(await pool.fetch(U("friend/shared"))), "P", "extra not allowed for this connection");
  });
  await runWithContext(ctx("*", "*", "user"), async () => {
    assert.equal(await by(await pool.fetch(U("me/a"))), "P", "token:user wins over the rule");
  });
  const m = await setup({ REPO_TOKEN_RULES: "me/b = main\nme/c = main only" });
  await runWithContext(ctx("reserve", []), async () => {
    assert.equal(await by(await m.pool.fetch(U("me/b"))), "B", "main not allowed -> soft main rule falls back to the reserve");
    await assert.rejects(m.pool.fetch(U("me/c")), /REPO_TOKEN_RULE.*may not use the main token/);
  });
  await runWithContext(ctx("*", "*"), async () => {
    assert.equal(await by(await pool.fetch(U("friend/shared"))), "F", "allowed: the rule picks the friend's token although main could");
  });
});

test("#156 soft reserve rule falls back when the reserve is out of calls; main rule falls back when main is exhausted", async () => {
  const { pool } = await setup({ REPO_TOKEN_RULES: "me/a = reserve\nme/b = main" }, { B: 0, P: 4000 });
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await pool.fetch(U("me/a"))), "P");
  });
  const s2 = await setup({ REPO_TOKEN_RULES: "me/b = main" }, { P: 0 });
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await s2.pool.fetch(U("me/b"))), "B", "main has 0 left: normal choice (reserve)");
  });
});

test("#156 Worker list replaces env rules; official-tool path applies rules (only -> error result, nothing sent)", async () => {
  const gh = fakeGitHub();
  const worker = async (url, init) => String(url).endsWith("/runner/tokens")
    ? J(200, { version: 3, prefer_default: "mine", tokens: [], repo_rules: [{ repo: "me/a", token: "reserve", only: true }], internal_token: "audit=reserve" })
    : String(url).endsWith("/runner/tokens/status") ? J(200, {}) : gh.fetchImpl(url, init);
  const extras = makeExtraTokens({ primary: "P", envText: "", env: { REPO_TOKEN_RULES: "me/a = main" }, workerUrl: "https://w", runnerKey: "k".repeat(20), fetchImpl: worker });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", env: {}, fetchImpl: gh.fetchImpl, extras });
  await pool.init();
  assert.deepEqual(pool.stats().repo_rules, ["me/a = reserve only"]);
  assert.deepEqual(pool.stats().internal_token, { audit: "reserve", labels: "auto", guards: "auto", polling: "reserve", logs: "reserve" });
  const seen = [];
  const gms = async (url, init) => { seen.push(init.headers.authorization); return J(200, { jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { content: [{ type: "text", text: "ok" }] } }, { "content-type": "application/json" }); };
  const call = makeCallOfficial(gms, pool);
  const body = (repo) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_file_contents", arguments: { owner: "me", repo, path: "x" } } });
  await runWithContext(ctx(), async () => {
    await call("http://gms", (t) => pool.current(t), body("a"));
    assert.deepEqual(seen, ["Bearer B"], "reserve per the rule");
  });
  await runWithContext(ctx("main"), async () => {
    const m = await call("http://gms", (t) => pool.current(t), body("a"));
    assert.equal(m.result.isError, true);
    assert.match(m.result.content[0].text, /REPO_TOKEN_RULE/);
    assert.equal(seen.length, 1, "nothing sent to the official server");
  });
});

test("#157 internal areas: audit / labels / guards follow INTERNAL_TOKEN; tool calls and explicit choices are untouched", async () => {
  const { pool, gh } = await setup({ INTERNAL_TOKEN: "audit=reserve,labels=user,guards=auto" }, { P: 50 });
  // P has 50 left, below the switch point (100): the normal choice is the reserve.
  const get = (url) => pool.fetch(url);
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await get(U("me/a"))), "B", "normal call: reserve (main is low)");
    assert.equal(await by(await runInternal("labels", () => get(U("me/a")))), "P", "labels=user: main although low");
    assert.equal(await by(await runInternal("guards", () => get(U("me/a")))), "B", "guards=auto");
  });
  const s2 = await setup({ INTERNAL_TOKEN: "audit=reserve" });
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await s2.pool.fetch(U("me/a"))), "P", "normal call: main (plenty left)");
    assert.equal(await by(await runInternal("audit", () => s2.pool.fetch(U("me/a"), { method: "PUT" }))), "B", "audit=reserve");
  });
  await runWithContext(ctx("*", "*", "user"), async () => {
    assert.equal(await by(await runInternal("audit", () => s2.pool.fetch(U("me/a")))), "P", "an explicit choice wins");
  });
  assert.equal(s2.pool.stats().internal["audit:reserve"], 1);
  assert.ok(gh.calls.length > 0);
});

test("#157 internal choice that cannot run falls back; inherit keeps the caller's limits, audit starts clean", async () => {
  const { pool } = await setup({ INTERNAL_TOKEN: "reserve" });
  await runWithContext(ctx("main", []), async () => {
    assert.equal(await by(await runInternal("labels", () => pool.fetch(U("me/a")))), "P", "caller may not use the reserve: labels stay on main");
    assert.equal(await by(await runInternal("audit", () => pool.fetch(U("me/a")), { inherit: false })), "B", "audit: clean context, reserve");
  });
  const off = await setup({ INTERNAL_TOKEN: "reserve", TOKEN_RESERVE_SWITCH_AT: "off" });
  assert.equal(await by(await runInternal("audit", () => off.pool.fetch(U("me/a")), { inherit: false })), "P", "reserve switched off: fallback");
  assert.equal(off.pool.stats().internal["audit:fallback"], 1);
});

test("#157 internal choice skips extra tokens and repo rules; internalGh tags calls and keeps the audit token list", async () => {
  const { pool } = await setup({ INTERNAL_TOKEN: "user", REPO_TOKEN_RULES: "friend/shared = friend" });
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await pool.fetch(U("friend/shared"))), "F", "tool call: rule");
    assert.equal(await by(await runInternal("guards", () => pool.fetch(U("friend/shared")))), "P", "internal user: main, no rule/extra");
  });
  // an extra token that prefers "this" would normally take friend/shared; an internal user choice keeps main.
  const gh0 = fakeGitHub();
  const ex2 = makeExtraTokens({ primary: "P", envText: "friend=F,this", env: { INTERNAL_TOKEN: "user" }, fetchImpl: gh0.fetchImpl });
  const p2 = makeTokenPool({ primary: "P", reservePat: "B", env: {}, fetchImpl: gh0.fetchImpl, extras: ex2 });
  await p2.init();
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await p2.fetch(U("friend/shared"))), "F", "tool call: the 'this' extra token");
    assert.equal(await by(await runInternal("labels", () => p2.fetch(U("friend/shared")))), "P", "internal user: main");
  });
  const seen = [];
  const gh = async () => { seen.push(internalArea()); noteExtraTokenUsed("x"); return { data: {} }; };
  const w = internalGh("labels", gh);
  assert.equal(internalGh("labels", w), w, "wrapping twice is harmless");
  await runWithContext(ctx(), async () => {
    await w("GET", "/repos/a/b");
    assert.deepEqual(seen, ["labels"]);
    assert.deepEqual(extraTokensUsed(), ["x"], "tokens used inside still reach the call's audit line");
  });
  assert.equal(internalArea(), null);
});

test("#164 polling: wait_for_checks polls default to the reserve; repo rules and extra tokens still come first; caller limits kept", async () => {
  const { pool } = await setup({ REPO_TOKEN_RULES: "friend/shared = friend" });
  assert.equal(pool.stats().internal_token.polling, "reserve");
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await pool.fetch(U("me/a"))), "P", "tool call: main (plenty left)");
    assert.equal(await by(await runInternal("polling", () => pool.fetch(U("me/a")))), "B", "polling: reserve");
    assert.equal(await by(await runInternal("polling", () => pool.fetch(U("friend/shared")))), "F", "polling: the repo rule still wins");
  });
  await runWithContext(ctx("main"), async () => {
    assert.equal(await by(await runInternal("polling", () => pool.fetch(U("me/a")))), "P", "caller may not use the reserve: main");
  });
  assert.equal(pool.stats().internal["polling:reserve"], 1);
  const u = await setup({ INTERNAL_TOKEN: "polling=user" }, { P: 50 });
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await runInternal("polling", () => u.pool.fetch(U("me/a")))), "P", "polling=user: main although low");
  });
});

test("#274 user-scoped calls (star / watch) ignore repository rules and extra tokens: they act as the owner", async () => {
  const { pool, gh } = await setup({ REPO_TOKEN_RULES: "me/a = reserve; friend/shared = friend" });
  const seen = [];
  const gms = async (url, init) => { seen.push(init.headers.authorization); return J(200, { jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { content: [{ type: "text", text: "ok" }] } }, { "content-type": "application/json" }); };
  const call = makeCallOfficial(gms, pool);
  const body = (name, owner, repo) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { owner, repo } } });
  await runWithContext(ctx(), async () => {
    await call("http://gms", (t) => pool.current(t), body("get_file_contents", "me", "a"));
    await call("http://gms", (t) => pool.current(t), body("star_repository", "me", "a"));
    await call("http://gms", (t) => pool.current(t), body("manage_repository_notification_subscription", "me", "a"));
    await call("http://gms", (t) => pool.current(t), body("get_file_contents", "friend", "shared"));
    await call("http://gms", (t) => pool.current(t), body("star_repository", "friend", "shared"));
  });
  assert.deepEqual(seen, ["Bearer B", "Bearer P", "Bearer P", "Bearer F", "Bearer P"],
    "rule / extra token for repository content; the owner's token for starring and watching");
  await runWithContext(ctx(), async () => {
    assert.equal(await by(await pool.fetch(U("me/a"))), "B", "contents: the rule");
    assert.equal(await by(await pool.fetch(U("me/a", "subscription"), { method: "PUT" })), "P", "watch: the owner");
    assert.equal(await by(await pool.fetch(U("friend/shared", "subscription"), { method: "PUT" })), "P", "watch: the owner, not the friend");
  });
  assert.ok(gh.calls.length >= 3);
});
