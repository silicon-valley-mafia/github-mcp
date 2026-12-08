// TODO #155 (owner request 2026-12-08): per connection, which of the server's GitHub tokens it may use - the main
// token ("main"), the reserve GitHub App / RESERVE_PAT ("reserve") and each extra token by name. The Worker sends
// x-mcp-token-access (main / reserve) and x-mcp-tokens (extra names); the runner never uses a token outside them.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTokenPool } from "../token-pool.mjs";
import { makeExtraTokens } from "../extra-tokens.mjs";
import { runWithContext, contextFromHeaders, parseTokenAccess, tokenAccess, TOKEN_ACCESS_HEADER, TOKEN_CHOICE_HEADER } from "../call-context.mjs";
import { withTokenChoice } from "../token-choice.mjs";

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
    if (u.startsWith("/user/repos")) return J(200, tok === "F" ? [{ full_name: "friend/shared", permissions: { push: true } }] : []);
    if (/^\/repos\/[^/]+\/[^/]+$/.test(u)) return J(200, { permissions: { push: true } }); // the main token can do everything
    calls.push({ u, tok });
    return J(200, { by: tok }, { "x-ratelimit-remaining": String(left[tok] ?? 4000), "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset() });
  };
  return { fetchImpl, calls };
}
async function setup(left) {
  const gh = fakeGitHub(left);
  const extras = makeExtraTokens({ primary: "P", envText: "friend=F", env: {}, fetchImpl: gh.fetchImpl });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", env: {}, fetchImpl: gh.fetchImpl, extras });
  await pool.init();
  return { gh, pool };
}
const by = async (res) => (await res.json()).by;
const SHARED = "https://api.github.com/repos/friend/shared/contents/a";
const MINE = "https://api.github.com/repos/me/a/contents/a";
const ctx = (access, tokens = "*", tokenChoice = "auto") => ({ access: parseTokenAccess(access), tokens, tokenChoice });

test("parseTokenAccess / context header: absent or * = both; - = neither; lists", () => {
  assert.deepEqual(parseTokenAccess(undefined), { main: true, reserve: true });
  assert.deepEqual(parseTokenAccess("*"), { main: true, reserve: true });
  assert.deepEqual(parseTokenAccess("-"), { main: false, reserve: false });
  assert.deepEqual(parseTokenAccess("main"), { main: true, reserve: false });
  assert.deepEqual(parseTokenAccess(" Reserve "), { main: false, reserve: true });
  assert.deepEqual(contextFromHeaders({ [TOKEN_ACCESS_HEADER]: "reserve" }).access, { main: false, reserve: true });
  assert.deepEqual(tokenAccess(), { main: true, reserve: true }, "outside a call: all");
});

test("default (all): unchanged - main token, friend's token only where needed", async () => {
  const { pool } = await setup();
  await runWithContext(ctx("*"), async () => {
    assert.equal(await by(await pool.fetch(MINE)), "P");
    assert.equal(await by(await pool.fetch(SHARED)), "P", "prefer mine: main can do it");
  });
});

test("main only: never the reserve, never an extra token", async () => {
  const { pool } = await setup();
  await runWithContext(ctx("main", []), async () => {
    assert.equal(await by(await pool.fetch(SHARED)), "P");
    assert.equal(pool.current("get_file_contents"), "P");
  });
});

test("extra token only (friend's PAT): used even where the main token could; elsewhere refused, nothing sent", async () => {
  const { pool, gh } = await setup();
  await runWithContext(ctx("-", ["friend"]), async () => {
    assert.equal(await by(await pool.fetch(SHARED)), "F", "friend's token, although main could");
    const before = gh.calls.length;
    await assert.rejects(pool.fetch(MINE), /TOKEN_NOT_ALLOWED/);
    assert.equal(gh.calls.length, before, "nothing sent to GitHub");
    assert.throws(() => pool.current("get_file_contents"), /TOKEN_NOT_ALLOWED/);
    assert.deepEqual(await pool.extraFor({ owner: "friend", repo: "shared", write: true }), { name: "friend", token: "F" });
  });
});

test("reserve only: the reserve instead of the main token; friend's token where it reaches", async () => {
  const { pool } = await setup();
  await runWithContext(ctx("reserve", ["friend"]), async () => {
    assert.equal(await by(await pool.fetch(MINE)), "B");
    assert.equal(pool.current("get_file_contents"), "B");
    assert.equal(await by(await pool.fetch(SHARED)), "F");
  });
});

test("not the main token: user-scoped calls are not quietly moved to it", async () => {
  const { pool } = await setup();
  await runWithContext(ctx("reserve", []), async () => {
    assert.equal(pool.current("get_me"), "B", "a user-scoped tool does not jump back to the main token");
  });
});

function wrapped() {
  const seen = [];
  const inner = async (req, res) => { seen.push(req.headers); res.writeHead(200, {}); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran" }] } })); };
  return { h: withTokenChoice(inner), seen };
}
async function send(h, name, args, headers = {}) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  let out = "";
  const res = { writeHead() { return res; }, setHeader() {}, write(c) { out += c; }, end(c) { if (c) out += c; } };
  await h({ url: "/mcp", method: "POST", headers, async *[Symbol.asyncIterator]() { yield body; } }, res);
  return out;
}

test("wrapper: an explicit token outside the connection's tokens is refused before anything runs", async () => {
  const { h, seen } = wrapped();
  assert.match(await send(h, "get_file_contents", { owner: "o", repo: "r", token: "user" }, { [TOKEN_ACCESS_HEADER]: "reserve" }), /TOKEN_NOT_ALLOWED: this connection may not use the owner's own token/);
  assert.match(await send(h, "get_file_contents", { owner: "o", repo: "r", token: "reserve" }, { [TOKEN_ACCESS_HEADER]: "main" }), /TOKEN_NOT_ALLOWED: this connection may not use the reserve/);
  assert.match(await send(h, "get_me", {}, { [TOKEN_ACCESS_HEADER]: "reserve" }), /get_me only works as the owner/);
  assert.equal(seen.length, 0, "nothing reached the server");
  assert.match(await send(h, "get_file_contents", { owner: "o", repo: "r", token: "user" }, { [TOKEN_ACCESS_HEADER]: "main" }), /ran/);
  assert.equal(seen[0][TOKEN_CHOICE_HEADER], "user");
  assert.match(await send(h, "server_info", {}, { [TOKEN_ACCESS_HEADER]: "-" }), /ran/, "server_info needs no token");
});

test("main token low (the pool would switch to the reserve): a main-only connection stays on it; a reserve-only one never jumps back", async () => {
  const { pool } = await setup({ P: 50 }); // 50 <= switch point 100
  assert.equal(pool.current("get_file_contents"), "B", "precondition: auto switches to the reserve");
  await runWithContext(ctx("main", []), async () => {
    assert.equal(pool.current("get_file_contents"), "P", "main only: stays on the main token");
    assert.equal(await by(await pool.fetch(MINE)), "P");
  });
  assert.equal(pool.current("get_me"), "P", "precondition: auto keeps user-scoped calls on the main token");
  await runWithContext(ctx("reserve", []), async () => {
    assert.equal(pool.current("get_me"), "B", "reserve only: a user-scoped call does not jump back to the main token");
  });
});
