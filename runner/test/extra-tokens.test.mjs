import test from "node:test";
import assert from "node:assert/strict";
import { makeExtraTokens, parseEnvTokens, repoOfUrl, validName, lowLimitWarning } from "../extra-tokens.mjs";
import { runWithContext, contextFromHeaders } from "../call-context.mjs";
import { makeTokenPool } from "../token-pool.mjs";
import { makeGhCli } from "../gh-cli.mjs";

// TODO #131: extra GitHub tokens (PATs of other accounts, e.g. a friend's for a joint project).
const J = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

// Fake GitHub: token -> account; account -> repos it reaches (full_name -> push); primary access per repo.
function fakeGitHub({ accounts = { P: "me", F: "friend", G: "other" }, reach = {}, expiry = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const h = init.headers || {};
    const tok = String(h.authorization || "").replace(/^Bearer /, "");
    const u = String(url).replace("https://api.github.com", "");
    calls.push({ u, method: init.method || "GET", tok });
    if (u === "/user") {
      if (!accounts[tok]) return J(401, { message: "Bad credentials" });
      return J(200, { login: accounts[tok] }, expiry[tok] ? { "github-authentication-token-expiration": expiry[tok] } : {});
    }
    if (u.startsWith("/rate_limit")) return J(200, { resources: { core: { limit: 5000, remaining: 4000, reset: 9999999999 } } });
    if (u.startsWith("/user/repos")) {
      const page = Number(new URL("https://x" + u).searchParams.get("page"));
      const r = reach[tok] || {};
      const arr = page === 1 ? Object.entries(r).map(([full_name, push]) => ({ full_name, permissions: { pull: true, push } })) : [];
      return J(200, arr);
    }
    const m = /^\/repos\/([^/]+)\/([^/?]+)$/.exec(u);
    if (m && (init.method || "GET") === "GET") {
      const r = (reach[tok] || {})[`${m[1]}/${m[2]}`];
      if (r === undefined) return J(404, { message: "Not Found" });
      return J(200, { full_name: `${m[1]}/${m[2]}`, permissions: { pull: true, push: r } }, { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000" });
    }
    return J(200, { ok: true, by: tok }, { "x-ratelimit-remaining": "4998", "x-ratelimit-limit": "5000" });
  };
  return { fetchImpl, calls };
}

const REACH = { P: { "me/a": true, "friend/shared": false }, F: { "friend/shared": true, "friend/priv": true, "org/x": false } };

test("parseEnvTokens: name=token[,prefer], comments, bad lines reported without the token", () => {
  const p = parseEnvTokens("# joint\nfriend=ghp_AAAA\nOrg2 = ghp_BBBB , this\nbad line\nprimary=ghp_C\nfriend=ghp_D\nx=ghp_E,always\n");
  assert.deepEqual(p.tokens.map((t) => [t.name, t.token, t.prefer]), [["friend", "ghp_AAAA", "default"], ["org2", "ghp_BBBB", "this"]]);
  assert.equal(p.errors.length, 4);
  assert.ok(!p.errors.join(" ").includes("ghp_"), "errors never echo a token");
  assert.equal(validName("main"), false);
  assert.equal(validName("a-b_1"), true);
});

test("redaction knows every EXTRA_GH_PATS token, also before the registry runs", async () => {
  const { ownSecrets } = await import("../redact.mjs");
  const s = [...ownSecrets({ EXTRA_GH_PATS: "# c\nfriend=ghp_SECRETSECRET1,this\nb = github_pat_SECRET22222\n" })];
  assert.ok(s.includes("ghp_SECRETSECRET1"));
  assert.ok(s.includes("github_pat_SECRET22222"));
});

test("repoOfUrl reads owner/repo from REST URLs only", () => {
  assert.deepEqual(repoOfUrl("https://api.github.com/repos/o/r/contents/x?ref=main"), { owner: "o", repo: "r" });
  assert.deepEqual(repoOfUrl("https://uploads.github.com/repos/o/r/releases/1/assets"), { owner: "o", repo: "r" });
  assert.equal(repoOfUrl("https://api.github.com/user/repos"), null);
  assert.equal(repoOfUrl("https://api.github.com/repos/o"), null);
});

test("contextFromHeaders: x-mcp-tokens * / - / names / absent", () => {
  assert.equal(contextFromHeaders({ "x-mcp-tokens": "*" }).tokens, "*");
  assert.deepEqual(contextFromHeaders({ "x-mcp-tokens": "-" }).tokens, []);
  assert.deepEqual(contextFromHeaders({ "x-mcp-tokens": "Friend, org2" }).tokens, ["friend", "org2"]);
  assert.equal(contextFromHeaders({}).tokens, null);
});

async function setup(opts = {}) {
  const gh = fakeGitHub({ reach: REACH, ...opts.gh });
  const x = makeExtraTokens({ primary: "P", envText: opts.envText ?? "friend=F", env: opts.env || {}, fetchImpl: gh.fetchImpl, local: !!opts.local,
    workerUrl: opts.workerUrl || "", runnerKey: opts.runnerKey || "", now: opts.now });
  await x.init({ primaryAccount: "me" });
  return { x, gh };
}

test("resolve, prefer mine (default): main token when it can, the extra token only where it is needed", async () => {
  const { x } = await setup();
  await runWithContext({ tokens: "*" }, async () => {
    assert.equal(await x.resolve({ owner: "me", repo: "a", write: true }), null, "own repo: main token");
    assert.equal(await x.resolve({ owner: "friend", repo: "shared", write: false }), null, "main can read: main token");
    assert.deepEqual(await x.resolve({ owner: "friend", repo: "shared", write: true }), { name: "friend", token: "F" }, "main cannot push: extra");
    assert.deepEqual(await x.resolve({ owner: "friend", repo: "priv", write: false }), { name: "friend", token: "F" }, "main cannot see it");
    assert.equal(await x.resolve({ owner: "org", repo: "x", write: true }), null, "extra has no push there either: main (GitHub decides)");
    assert.equal(await x.resolve({ owner: "nobody", repo: "z" }), null);
  });
  const s = x.stats();
  assert.equal(s.tokens[0].account, "friend");
  assert.equal(s.tokens[0].repos, 3);
  assert.equal(s.used.friend, 2);
  assert.ok(!JSON.stringify(s).includes('"F"'), "stats never carry a token");
  assert.deepEqual(x.owners().sort(), ["friend", "org"]);
});

test("resolve, prefer this (per token or as default) uses the extra token even where the main one could", async () => {
  const a = await setup({ envText: "friend=F,this" });
  await runWithContext({ tokens: "*" }, async () => {
    assert.deepEqual(await a.x.resolve({ owner: "friend", repo: "shared", write: false }), { name: "friend", token: "F" });
  });
  const b = await setup({ env: { EXTRA_TOKENS_PREFER: "this" } });
  await runWithContext({ tokens: "*" }, async () => {
    assert.deepEqual(await b.x.resolve({ owner: "friend", repo: "shared", write: false }), { name: "friend", token: "F" });
  });
  const c = await setup({ envText: "friend=F,mine", env: { EXTRA_TOKENS_PREFER: "this" } });
  await runWithContext({ tokens: "*" }, async () => {
    assert.equal(await c.x.resolve({ owner: "friend", repo: "shared", write: false }), null, "the token's own mine beats the default");
  });
});

test("resolve follows the connection's allowed list; no header = none (runner), all (local mode)", async () => {
  const { x } = await setup();
  const w = { owner: "friend", repo: "priv", write: true };
  assert.equal(await runWithContext({ tokens: [] }, () => x.resolve(w)), null);
  assert.equal(await runWithContext({ tokens: ["other"] }, () => x.resolve(w)), null);
  assert.equal((await runWithContext({ tokens: ["friend"] }, () => x.resolve(w))).name, "friend");
  assert.equal(await x.resolve(w), null, "outside any call context on the runner: none");
  const l = await setup({ local: true });
  assert.equal((await l.x.resolve(w)).name, "friend", "local mode: every token");
});

test("a rejected, same-account or main-token extra is disabled with a reason", async () => {
  const { x } = await setup({ envText: "bad=ZZZ\nsame=Q\nself=P", gh: { accounts: { P: "me", Q: "me" } } });
  const st = Object.fromEntries(x.stats().tokens.map((t) => [t.name, t]));
  assert.equal(st.bad.enabled, false); assert.match(st.bad.reason, /rejected/);
  assert.equal(st.same.enabled, false); assert.match(st.same.reason, /same GitHub account/);
  assert.equal(st.self.enabled, false); assert.match(st.self.reason, /main token itself/);
});

test("noteReply: 401 disables, rate limit parks the token until reset", async () => {
  let t = 1_000_000;
  const { x } = await setup({ now: () => t });
  const w = { owner: "friend", repo: "priv", write: true };
  x.noteReply("friend", 403, new Headers({ "x-ratelimit-remaining": "0", "retry-after": "30" }));
  assert.equal(await runWithContext({ tokens: "*" }, () => x.resolve(w)), null, "parked");
  t += 31000;
  assert.equal((await runWithContext({ tokens: "*" }, () => x.resolve(w))).name, "friend", "back after retry-after");
  x.noteReply("friend", 401, new Headers());
  assert.equal(await runWithContext({ tokens: "*" }, () => x.resolve(w)), null);
  assert.equal(x.stats().tokens[0].enabled, false);
});

test("expiry header becomes token_expires_at + days_left", async () => {
  const now = Date.parse("2026-12-06T00:00:00Z");
  const { x } = await setup({ now: () => now, gh: { expiry: { F: "2026-12-16 00:00:00 UTC" } } });
  const s = x.stats().tokens[0];
  assert.equal(s.token_expires_at, "2026-12-16T00:00:00.000Z");
  assert.equal(s.days_left, 10);
});

test("Worker list (admin page): pulled with the runner key, replaced on change, removed tokens dropped", async () => {
  const gh = fakeGitHub({ reach: REACH });
  let list = { version: 1, prefer_default: "mine", tokens: [{ name: "friend", token: "F", prefer: "default" }] };
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith("https://w.example/runner/tokens")) { seen.push(init.headers["x-runner-key"]); return J(200, list); }
    return gh.fetchImpl(url, init);
  };
  const x = makeExtraTokens({ primary: "P", env: {}, fetchImpl, workerUrl: "https://w.example/", runnerKey: "K".repeat(20) });
  await x.init({ primaryAccount: "me" });
  assert.equal(seen[0], "K".repeat(20));
  assert.deepEqual(x.names(), ["friend"]);
  assert.equal(x.stats().tokens[0].source, "admin");
  list = { version: 2, prefer_default: "this", tokens: [] };
  await x.refresh();
  assert.deepEqual(x.names(), []);
  assert.equal(x.preferDefault(), "this");
});

test("token pool: REST calls on a repository the extra token serves go out with it; others keep the main token", async () => {
  const F = "ghp_FRIEND";
  const gh = fakeGitHub({ accounts: { P: "me", [F]: "friend" }, reach: { P: REACH.P, [F]: REACH.F } });
  const extras = makeExtraTokens({ primary: "P", envText: `friend=${F}`, env: {}, fetchImpl: gh.fetchImpl });
  const pool = makeTokenPool({ primary: "P", env: {}, fetchImpl: gh.fetchImpl, extras });
  await pool.init();
  gh.calls.length = 0;
  await runWithContext({ tokens: "*" }, async () => {
    await pool.fetch("https://api.github.com/repos/friend/priv/contents/a", { method: "GET", headers: {} });
    await pool.fetch("https://api.github.com/repos/friend/shared/git/refs", { method: "POST", headers: {} });
    await pool.fetch("https://api.github.com/repos/me/a/git/refs", { method: "POST", headers: {} });
  });
  const real = gh.calls.filter((c) => !/^\/repos\/[^/]+\/[^/]+$/.test(c.u));
  assert.deepEqual(real.map((c) => c.tok), [F, F, "P"]);
  assert.equal(pool.nameOf(F), "friend");
  assert.ok(pool.secrets().includes(F));
  assert.equal(pool.stats().extra.tokens[0].name, "friend");
  assert.deepEqual(pool.extraOwners().sort(), ["friend", "org"]);
});

test("audit line names the extra token a call ran with (withAudit outside withCallContext, as in server.mjs)", async () => {
  const { withAudit, cleanEvent } = await import("../audit.mjs");
  const { withCallContext } = await import("../call-context.mjs");
  const { x } = await setup();
  const added = [];
  const audit = { enabled: true, add: (evs) => { added.push(...evs.map(cleanEvent)); return added.length; } };
  const inner = withCallContext(async (req, res) => {
    await x.resolve({ owner: req.headers.o, repo: req.headers.r, write: true });
    await new Promise((r) => setTimeout(r, 5)); // the reply ends after an await, like a real call
    res.end('{"jsonrpc":"2.0","id":1,"result":{"isError":false}}');
  });
  const h = withAudit(inner, audit, () => true);
  const enc = (a) => Buffer.from(JSON.stringify(a)).toString("base64url");
  const req = (o, r) => ({ url: "/mcp", method: "POST", headers: { o, r, "x-mcp-tokens": "*", "x-audit": enc([{ tool: "t", decision: "allow" }]) } });
  const res = () => ({ writeHead() {}, write() { return true; }, end() {} });
  await Promise.all([h(req("friend", "priv"), res()), h(req("me", "a"), res())]);
  const byRepo = added.map((e) => e.token || "-").sort();
  assert.deepEqual(byRepo, ["-", "friend"], "only the call on the friend's repo is marked; concurrent calls don't mix");
  assert.equal(cleanEvent({ tool: "t", decision: "allow", token: "friend" }).token, "friend");
});

test("status report: posted to the Worker at start and only again when a token's state changes; never a token", async () => {
  const gh = fakeGitHub({ reach: REACH });
  const posts = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url) === "https://w.example/runner/tokens") return J(200, { version: 1, prefer_default: "mine", tokens: [] });
    if (String(url) === "https://w.example/runner/tokens/status") { posts.push({ key: init.headers["x-runner-key"], body: JSON.parse(init.body) }); return J(200, { ok: true }); }
    return gh.fetchImpl(url, init);
  };
  const x = makeExtraTokens({ primary: "P", envText: "friend=F\nbad line", env: {}, fetchImpl, workerUrl: "https://w.example", runnerKey: "K".repeat(20) });
  await x.init({ primaryAccount: "me" });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].key, "K".repeat(20));
  assert.deepEqual(posts[0].body.tokens, [{ name: "friend", source: "secret", enabled: true, reason: null, account: "friend", repos: 3, token_expires_at: "never", limit: null, warning: null }]);
  assert.equal(posts[0].body.env_errors.length, 1);
  assert.ok(!JSON.stringify(posts).includes('"F"'), "no token in the report");
  await x.refresh();
  assert.equal(posts.length, 1, "unchanged -> no post (KV write budget)");
  x.noteReply("friend", 401, new Headers());
  await x.refresh();
  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.tokens[0].enabled, false);
  assert.match(posts[1].body.tokens[0].reason, /rejected/);
});

test("#176: an accepted token with a GitHub limit below 5,000 gets a warning (stats + status report); 5,000 or unknown does not", async () => {
  assert.equal(lowLimitWarning({ login: "a", limit: 5000 }), null);
  assert.equal(lowLimitWarning({ login: "a", limit: null }), null);
  assert.equal(lowLimitWarning({ login: null, limit: 60 }), null, "not accepted yet: the reason says why, no limit warning");
  assert.match(lowLimitWarning({ login: "a", limit: 60 }), /only 60 calls\/hour instead of 5000.*new token will not change/);
  const gh = fakeGitHub({ reach: REACH });
  const posts = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url) === "https://w.example/runner/tokens") return J(200, { version: 1, prefer_default: "mine", tokens: [] });
    if (String(url) === "https://w.example/runner/tokens/status") { posts.push(JSON.parse(init.body)); return J(200, { ok: true }); }
    const r = await gh.fetchImpl(url, init);
    const tok = String((init.headers || {}).authorization || "").replace(/^Bearer /, "");
    if (tok !== "F") return r;
    const h = new Headers(r.headers); h.set("x-ratelimit-limit", "60"); h.set("x-ratelimit-remaining", "53");
    return new Response(await r.text(), { status: r.status, headers: h });
  };
  const x = makeExtraTokens({ primary: "P", envText: "friend=F", env: {}, fetchImpl, workerUrl: "https://w.example", runnerKey: "K".repeat(20) });
  await x.init({ primaryAccount: "me" });
  const s = x.stats().tokens[0];
  assert.equal(s.limit, 60);
  assert.match(s.warning, /friend\) only 60 calls\/hour/);
  assert.equal(posts[0].tokens[0].limit, 60);
  assert.match(posts[0].tokens[0].warning, /only 60/);
  assert.equal(s.enabled, true, "still usable - only a warning");
});

test("gh_run uses tokenFor's token for the repository", async () => {
  let seen = null;
  const cli = makeGhCli({ token: "P", env: { ALLOWED_OWNERS: "friend" }, tokenFor: async (o, r, w) => (o === "friend" ? `F:${w}` : null),
    exec: async (args, o) => { assert.equal(o.env.GH_TOKEN,undefined);
      const config=(await import('node:fs')).readFileSync((await import('node:path')).join(o.env.GH_CONFIG_DIR,'hosts.yml'),'utf8');
      seen=JSON.parse(config.match(/^ +oauth_token: (.+)$/m)[1]);
      return { code: 0, stdout: `tok ${seen}`, stderr: "" }; } });
  const r = await cli.tools.gh_run({ owner: "friend", repo: "priv", args: ["issue", "list"] });
  assert.equal(seen, "F:false");
  assert.ok(!r.stdout.includes("F:false"), "the extra token is scrubbed from the output");
});
