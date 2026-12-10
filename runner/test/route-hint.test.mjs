// Live 2026-12-11 (#187 test): update_ref on another account's repo failed - POST /graphql names no repository, so the
// GraphQL ref update went out with the main token. gh opts.repo -> x-mcp-route-repo header -> token-pool routes by it.
import test from "node:test";
import assert from "node:assert/strict";
import { makeTokenPool, takeRouteHint, ROUTE_HEADER } from "../token-pool.mjs";
import { makeGh } from "../aggregator.mjs";
import { casRef } from "../extra-tools.mjs";

test("takeRouteHint: reads and always strips the header; only owner/repo counts", () => {
  const a = takeRouteHint({ method: "POST", headers: { accept: "x", "X-MCP-Route-Repo": "alice/app" } });
  assert.equal(a.repo, "alice/app");
  assert.deepEqual(a.init.headers, { accept: "x" });
  const bad = takeRouteHint({ headers: { [ROUTE_HEADER]: "../../etc" } });
  assert.equal(bad.repo, null);
  assert.deepEqual(bad.init.headers, {}, "a bad hint is still removed");
  assert.equal(takeRouteHint({}).repo, null);
  assert.equal(takeRouteHint({ headers: { a: "b" } }).repo, null);
});

test("gh opts.repo becomes the routing header; no header without it", async () => {
  const seen = [];
  const gh = makeGh("T", async (url, init) => { seen.push(init.headers); return new Response("{}", { status: 200 }); });
  await gh("POST", "/graphql", { query: "q" }, { repo: "alice/app" });
  await gh("POST", "/graphql", { query: "q" });
  assert.equal(seen[0][ROUTE_HEADER], "alice/app");
  assert.equal(seen[1][ROUTE_HEADER], undefined);
});

test("casRef sends the repository with its GraphQL mutation", async () => {
  const calls = [];
  const gh = async (m, u, b, o) => { calls.push({ m, u, o }); return { status: 200, data: u === "/graphql" ? { data: {} } : { node_id: "R_1" } }; };
  const r = await casRef(gh, { owner: "alice", repo: "app", ref: "heads/x", before: "0".repeat(40), after: "a".repeat(40) });
  assert.equal(r.ok, true);
  const g = calls.find((c) => c.u === "/graphql");
  assert.equal(g.o && g.o.repo, "alice/app");
});

test("pool.fetch: a hinted /graphql call goes out with the token for that repository; GitHub never sees the header", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), auth: init.headers.authorization, hint: Object.keys(init.headers).some((k) => k.toLowerCase() === ROUTE_HEADER) });
    return new Response("{}", { status: 200, headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" } });
  };
  const extras = {
    async resolve({ owner }) { return owner === "alice" ? { name: "app:alice", token: "ALICE" } : null; },
    noteReply() {}, rules() { return []; }, ruleErrors() { return []; }, internalToken() { return ""; },
    nameOf() { return null; }, secrets() { return []; }, owners() { return []; }, stats() { return { tokens: [] }; },
  };
  const pool = makeTokenPool({ primary: "P", fetchImpl, env: {}, extras });
  await pool.fetch("https://api.github.com/graphql", { method: "POST", headers: { [ROUTE_HEADER]: "alice/app" }, body: "{}" });
  await pool.fetch("https://api.github.com/graphql", { method: "POST", headers: {}, body: "{}" });
  assert.equal(sent[0].url, "https://api.github.com/graphql", "the real URL is called");
  assert.equal(sent[0].auth, "Bearer ALICE");
  assert.equal(sent[0].hint, false);
  assert.equal(sent[1].auth, "Bearer P", "no hint: main token as before");
});
