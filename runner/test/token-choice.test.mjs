import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTokenPool } from "../token-pool.mjs";
import { runWithContext, contextFromHeaders, tokenChoice, extraTokensUsed, TOKEN_CHOICE_HEADER, TOKEN_PIN_HEADER } from "../call-context.mjs";
import { resolveChoice, addTokenToSchemas, choiceProblem, withTokenChoice, NO_TOKEN_TOOLS, TOKEN_ARG } from "../token-choice.mjs";
import { makeCallOfficial } from "../server.mjs";

// TODO #152: the caller picks the GitHub identity per call: auto | user (the owner's PAT) | reserve (app / RESERVE_PAT).
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const J = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
const reset = () => String(Math.floor(Date.now() / 1000) + 1800);

function fakeGitHub({ accounts = { P: "alice", B: "other" }, remaining = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const tok = String((init.headers || {}).authorization || "").replace(/^Bearer /, "");
    const u = String(url).replace("https://api.github.com", "");
    calls.push({ u, tok });
    if (u === "/user" && !calls.some((c) => c.counted)) { /* init lookups */ }
    if (u === "/user") return accounts[tok] ? J(200, { login: accounts[tok] }) : J(401, { message: "Bad credentials" });
    if (u.startsWith("/app/installations?")) return J(200, [{ id: 77, account: { login: "alice" } }]);
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(u)) return J(201, { token: "APPTOKEN", expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (u === "/rate_limit") return J(200, { resources: { core: { limit: 5000, remaining: remaining[tok] ?? 5000, reset: Number(reset()) } } });
    const left = remaining[tok] ?? 5000;
    if (left <= 0) return J(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset() });
    remaining[tok] = left - 1;
    return J(200, { by: tok }, { "x-ratelimit-remaining": String(left - 1), "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset() });
  };
  return { fetchImpl, calls, remaining };
}
const by = async (res) => (await res.json()).by;

test("resolveChoice: default auto, valid values, bad value, owner pin", () => {
  assert.deepEqual(resolveChoice(undefined, undefined), { choice: "auto" });
  assert.deepEqual(resolveChoice("User", undefined), { choice: "user" });
  assert.deepEqual(resolveChoice("reserve", ""), { choice: "reserve" });
  assert.match(resolveChoice("bot", undefined).error, /token must be one of auto, user, reserve/);
  assert.deepEqual(resolveChoice(undefined, "user"), { choice: "user" }, "pin applies when nothing is passed");
  assert.deepEqual(resolveChoice("auto", "reserve"), { choice: "reserve" }, "auto = the pin");
  assert.deepEqual(resolveChoice("user", "user"), { choice: "user" });
  assert.match(resolveChoice("reserve", "user").error, /pinned to token "user"/);
  assert.deepEqual(resolveChoice("reserve", "garbage"), { choice: "reserve" }, "an unknown pin value is ignored");
});

test("schemas: `token` on GitHub tools, not on tools that never call GitHub; existing property kept", () => {
  const tools = [
    { name: "commit_files", inputSchema: { type: "object", properties: { owner: { type: "string" } } } },
    { name: "server_info", inputSchema: { type: "object", properties: {} } },
    { name: "get_me", inputSchema: { type: "object", properties: {} } },
    { name: "x", inputSchema: { type: "object", properties: { token: { type: "number" } } } },
  ];
  const out = addTokenToSchemas(tools);
  assert.deepEqual(out[0].inputSchema.properties.token.enum, ["auto", "user", "reserve"]);
  assert.equal(out[1].inputSchema.properties.token, undefined);
  assert.ok(out[2].inputSchema.properties.token);
  assert.equal(out[3].inputSchema.properties.token.type, "number");
  for (const n of ["server_info", "upload_chunk", "delete_upload", "run_command", "wake_runner"]) assert.ok(NO_TOKEN_TOOLS.has(n), n);
});

test("context: x-mcp-token-choice -> tokenChoice(); anything else / outside a call = auto", () => {
  assert.equal(contextFromHeaders({ [TOKEN_CHOICE_HEADER]: "reserve" }).tokenChoice, "reserve");
  assert.equal(contextFromHeaders({ [TOKEN_CHOICE_HEADER]: "root" }).tokenChoice, "auto");
  assert.equal(tokenChoice(), "auto");
  runWithContext({ tokenChoice: "user" }, () => assert.equal(tokenChoice(), "user"));
});

test("pool: user = the PAT even below the switch point; reserve = the reserve even while the PAT is fine; auto unchanged", async () => {
  const g = fakeGitHub({ remaining: { P: 50 } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  const U = "https://api.github.com/repos/alice/r/commits";
  assert.equal(await by(await pool.fetch(U)), "B", "auto: PAT is low (50 <= 100), reserve used");
  assert.equal(await runWithContext({ tokenChoice: "user" }, async () => by(await pool.fetch(U))), "P");
  assert.equal(runWithContext({ tokenChoice: "user" }, () => pool.current("get_file_contents")), "P");
  g.remaining.P = 4000; await pool.refresh();
  assert.equal(await by(await pool.fetch(U)), "P", "auto: PAT fine again");
  const sw = pool.stats().switches;
  assert.equal(await runWithContext({ tokenChoice: "reserve" }, async () => by(await pool.fetch(U))), "B");
  assert.equal(runWithContext({ tokenChoice: "reserve" }, () => pool.current("list_commits")), "B");
  const used = await runWithContext({ tokenChoice: "reserve" }, async () => { await pool.fetch(U); return extraTokensUsed(); });
  assert.deepEqual(used, ["reserve_pat"], "the audit line names the source");
  assert.equal(pool.stats().switches, sw, "explicit choices do not count as switches");
  assert.equal(pool.stats().active, "primary", "and do not move the active source");
});

test("pool: user with an exhausted PAT is NOT repeated with the reserve; choiceStatus says why", async () => {
  const g = fakeGitHub({ remaining: { P: 0 } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  const st = pool.choiceStatus("user");
  assert.equal(st.ok, false);
  assert.match(st.reason, /^RATE_LIMITED: the owner's own token has no calls left until /);
  const n = g.calls.length;
  const res = await runWithContext({ tokenChoice: "user" }, () => pool.fetch("https://api.github.com/repos/alice/r"));
  assert.equal(res.status, 403);
  assert.deepEqual(g.calls.slice(n).map((c) => c.tok), ["P"], "one call, with the PAT only");
  assert.equal(pool.choiceStatus("reserve").ok, true);
});

test("pool: reserve refused when none is set up, when switched off, when exhausted", async () => {
  const g = fakeGitHub();
  const only = makeTokenPool({ primary: "P", fetchImpl: g.fetchImpl, env: {} });
  await only.init();
  assert.match(only.choiceStatus("reserve").reason, /no reserve token is set up/);
  const off = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: { TOKEN_RESERVE_SWITCH_AT: "off" } });
  await off.init();
  assert.match(off.choiceStatus("reserve").reason, /switched off .*TOKEN_RESERVE_SWITCH_AT=off/);
  const g2 = fakeGitHub({ remaining: { B: 0 } });
  const ex = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g2.fetchImpl, env: {} });
  await ex.init();
  assert.match(ex.choiceStatus("reserve").reason, /^RATE_LIMITED: the reserve \(reserve_pat\) has no calls left/);
});

test("pool: GitHub App reserve; explicit choice skips the extra per-repository tokens (#131)", async () => {
  const g = fakeGitHub();
  const extras = { init: async () => {}, refresh: async () => {}, resolve: async () => ({ name: "friend", token: "F" }),
    noteReply() {}, owners: () => [], secrets: () => ["F"], nameOf: () => null, stats: () => ({ tokens: [] }) };
  const pool = makeTokenPool({ primary: "P", appId: "1", appKey: PEM, fetchImpl: g.fetchImpl, env: { ALLOWED_OWNERS: "alice" }, extras });
  await pool.init();
  assert.equal(await by(await pool.fetch("https://api.github.com/repos/alice/r")), "F", "auto: the extra token serves this repository");
  assert.equal(await runWithContext({ tokenChoice: "reserve" }, async () => by(await pool.fetch("https://api.github.com/repos/alice/r"))), "APPTOKEN");
  assert.equal(await runWithContext({ tokenChoice: "user" }, async () => by(await pool.fetch("https://api.github.com/repos/alice/r"))), "P");
  assert.equal(await runWithContext({ tokenChoice: "user" }, () => pool.extraFor({ owner: "alice", repo: "r", write: true })), null);
});

test("choiceProblem: reserve refused for user-scoped tools and github_api paths, before anything is sent", async () => {
  const g = fakeGitHub();
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  assert.match(choiceProblem("reserve", "get_me", {}, pool), /^TOKEN_CHOICE_REFUSED: get_me only works as the signed-in user/);
  assert.match(choiceProblem("reserve", "github_api", { path: "/user/repos" }, pool), /github_api \/user\/repos only works/);
  assert.equal(choiceProblem("reserve", "github_api", { path: "/repos/alice/r" }, pool), null);
  assert.equal(choiceProblem("user", "get_me", {}, pool), null);
  assert.equal(choiceProblem("auto", "get_me", {}, null), null);
  assert.match(choiceProblem("reserve", "list_commits", {}, null), /no reserve token is set up/);
  assert.equal(choiceProblem("user", "list_commits", {}, null), null, "no pool = one token: user is fine");
});

// #165: owner's token blocked -> a user-scoped auto call is refused with the reset time; other calls are not touched.
const blockedPool = { choiceStatus: (w) => (w === "user"
  ? { ok: false, reason: "RATE_LIMITED: the owner's own token has no calls left until 2026-12-08T10:37:21.000Z (this hourly pool is shared). Use token \"reserve\" or \"auto\", or wait." }
  : { ok: true }) };
test("choiceProblem auto: user-scoped call refused with the reset time while the owner's token is blocked (#165)", () => {
  assert.match(choiceProblem("auto", "get_me", {}, blockedPool), /^RATE_LIMITED: get_me only works as the signed-in owner .* until 2026-12-08T10:37:21\.000Z\. The reserve GitHub App cannot/);
  assert.match(choiceProblem("auto", "github_api", { path: "/notifications" }, blockedPool), /github_api \/notifications only works/);
  assert.equal(choiceProblem("auto", "list_commits", {}, blockedPool), null, "normal calls go to the reserve as before");
  assert.equal(choiceProblem("auto", "github_api", { path: "/repos/alice/r" }, blockedPool), null);
  assert.equal(choiceProblem("auto", "get_me", {}, { choiceStatus: () => ({ ok: true }) }), null, "owner's token fine -> no refusal");
});
test("withTokenChoice auto: blocked owner token -> user-scoped call refused before anything is sent (#165)", async () => {
  const seen = [];
  const inner = async (req, res) => { seen.push(await readAll(req)); res.writeHead(200); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } })); };
  const stats = { user: 0, reserve: 0, refused: 0 };
  const w = withTokenChoice(inner, blockedPool, stats);
  const call = (name, args) => { const res = fakeRes(); return w(fakeReq({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), res).then(() => res); };
  const r1 = await call("get_me", {});
  assert.equal(seen.length, 0, "nothing sent");
  const m = JSON.parse(r1.body);
  assert.equal(m.result.isError, true);
  const [message, hint] = m.result.content[0].text.split('\n');
  assert.match(message, /RATE_LIMITED: get_me .* Nothing was read or changed\.$/);
  const seconds = JSON.parse(hint).retry_after_s;
  assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 120);
  assert.equal(stats.refused, 1);
  await call("list_commits", { owner: "alice", repo: "r" });
  assert.equal(seen.length, 1, "a normal call still goes through");
  assert.equal(stats.user + stats.reserve, 0, "auto calls are not counted as explicit choices");
});

// The http wrapper: takes the argument off, refuses early, passes the choice in the header, augments tools/list.
function fakeReq(msg, headers = {}) {
  const buf = Buffer.from(JSON.stringify(msg));
  return { url: "/mcp", method: "POST", headers: { "content-type": "application/json", ...headers }, async *[Symbol.asyncIterator]() { yield buf; } };
}
function fakeRes() {
  const r = { status: 0, body: "" };
  r.writeHead = (s) => { r.status = s; return r; };
  r.setHeader = () => {};
  r.write = (c) => { r.body += c; return true; };
  r.end = (c) => { if (c) r.body += c; };
  return r;
}
async function readAll(req) { const parts = []; for await (const c of req) parts.push(c); return JSON.parse(Buffer.concat(parts).toString("utf8")); }

test("withTokenChoice: strips `token`, sets the context header, refuses bad values and impossible choices", async () => {
  const g = fakeGitHub();
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  const seen = [];
  const inner = async (req, res) => { seen.push({ h: req.headers[TOKEN_CHOICE_HEADER], m: await readAll(req) }); res.writeHead(200); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } })); };
  const stats = { user: 0, reserve: 0, refused: 0 };
  const w = withTokenChoice(inner, pool, stats);
  const call = (args, headers) => { const res = fakeRes(); return w(fakeReq({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_commits", arguments: args } }, headers), res).then(() => res); };

  await call({ owner: "alice", repo: "r", token: "reserve" });
  assert.equal(seen.at(-1).h, "reserve");
  assert.deepEqual(seen.at(-1).m.params.arguments, { owner: "alice", repo: "r" }, "argument removed");
  await call({ owner: "alice", repo: "r" }, { [TOKEN_CHOICE_HEADER]: "reserve" });
  assert.equal(seen.at(-1).h, undefined, "a caller-supplied context header is dropped");
  await call({ owner: "alice", repo: "r", token: "auto" });
  assert.equal(seen.at(-1).h, undefined);
  assert.deepEqual(seen.at(-1).m.params.arguments, { owner: "alice", repo: "r" });
  await call({ owner: "alice", repo: "r" }, { [TOKEN_PIN_HEADER]: "user" });
  assert.equal(seen.at(-1).h, "user", "owner pin applied");

  const n = seen.length;
  let r = await call({ owner: "alice", repo: "r", token: "app" });
  assert.match(JSON.parse(r.body).result.content[0].text, /^list_commits: token must be one of auto, user, reserve .*Nothing was read or changed\.$/);
  r = await call({ owner: "alice", repo: "r", token: "reserve" }, { [TOKEN_PIN_HEADER]: "user" });
  assert.match(JSON.parse(r.body).result.content[0].text, /pinned to token "user"/);
  const res = fakeRes();
  await w(fakeReq({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_me", arguments: { token: "reserve" } } }), res);
  assert.match(JSON.parse(res.body).result.content[0].text, /^TOKEN_CHOICE_REFUSED: get_me only works as the signed-in user/);
  assert.equal(seen.length, n, "refused calls never reach the tools");
  assert.deepEqual(stats, { user: 1, reserve: 1, refused: 3 });

  const lr = fakeRes();
  const wl = withTokenChoice(async (req, res2) => { res2.writeHead(200, { "content-type": "application/json" }); res2.end(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { tools: [{ name: "list_commits", inputSchema: { type: "object", properties: {} } }, { name: "server_info", inputSchema: { type: "object", properties: {} } }] } })); }, pool);
  await wl(fakeReq({ jsonrpc: "2.0", id: 3, method: "tools/list" }), lr);
  const tl = JSON.parse(lr.body).result.tools;
  assert.ok(tl[0].inputSchema.properties[TOKEN_ARG]);
  assert.equal(tl[1].inputSchema.properties[TOKEN_ARG], undefined);
});

test("official tools: an explicit choice is never repeated with the other token after a rate limit", async () => {
  const g = fakeGitHub({ remaining: { P: 4000 } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  const used = [];
  const gms = async (url, init) => { used.push(init.headers.authorization); return J(200, { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "API rate limit exceeded" }] } }); };
  const call = makeCallOfficial(gms, pool);
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_commits", arguments: { owner: "alice", repo: "r" } } };
  g.remaining.P = 0; // /rate_limit now says 0 left: a real limit
  await runWithContext({ tokenChoice: "user" }, () => call("http://gms", (t) => pool.current(t), body));
  assert.deepEqual(used, ["Bearer P"], "one call with the PAT, no repeat with the reserve");
  used.length = 0;
  await call("http://gms", (t) => pool.current(t), body);
  assert.equal(used.at(-1), "Bearer B", "auto still switches (unchanged behaviour)");
});
