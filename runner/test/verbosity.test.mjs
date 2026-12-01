import test from "node:test";
import assert from "node:assert/strict";
import { slim, slimReply, augmentTool, makeVerbosity, verbosityConfig, LEVELS } from "../verbosity.mjs";

const user = (login) => ({ login, id: 1, node_id: "U_x", avatar_url: "https://a/x", gravatar_id: "", url: `https://api.github.com/users/${login}`,
  html_url: `https://github.com/${login}`, followers_url: "https://api.github.com/f", repos_url: "https://api.github.com/r", type: "User", site_admin: false });
const repo = () => {
  const r = { id: 9, node_id: "R_x", name: "github-mcp", full_name: "o/github-mcp", private: false, owner: user("o"), html_url: "https://github.com/o/github-mcp",
    description: "On-demand MCP", default_branch: "main", clone_url: "https://github.com/o/github-mcp.git" };
  for (const k of ["forks", "keys", "teams", "hooks", "events", "tags", "blobs", "trees", "commits", "issues", "pulls", "labels", "releases", "milestones"]) r[`${k}_url`] = `https://api.github.com/repos/o/github-mcp/${k}{/x}`;
  return r;
};
const pr = () => ({
  url: "https://api.github.com/repos/o/r/pulls/45", id: 5, node_id: "PR_x", html_url: "https://github.com/o/r/pull/45", diff_url: "https://github.com/o/r/pull/45.diff",
  number: 45, state: "open", title: "runner 0.9.3", user: user("silicon-valley-mafia"), body: "x".repeat(1000), labels: [], milestone: null,
  head: { label: "o:feat", ref: "feat", sha: "a0d4", user: user("o"), repo: repo() }, base: { label: "o:main", ref: "main", sha: "b0a8", user: user("o"), repo: repo() },
  _links: { self: { href: "x" } }, reactions: { total_count: 2, "+1": 2, url: "https://api.github.com/x" }, merged: false,
});

test("full = unchanged (same object)", () => {
  const v = pr();
  assert.equal(slim(v, "full"), v);
});

test("lean: links/node ids dropped, users -> login, repos -> full_name, html_url kept, >70% smaller", () => {
  const v = pr();
  const s = slim(v, "lean");
  assert.equal(s.user, "silicon-valley-mafia");
  assert.equal(s.head.repo, "o/github-mcp");
  assert.equal(s.base.user, "o");
  assert.equal(s.html_url, "https://github.com/o/r/pull/45");
  assert.equal(s.url, undefined); assert.equal(s.diff_url, undefined); assert.equal(s.node_id, undefined); assert.equal(s._links, undefined);
  assert.equal(s.reactions, 2);
  assert.equal(s.body.length, 1000, "lean keeps text");
  assert.equal(s.milestone, null, "lean keeps nulls");
  const before = JSON.stringify(v).length, after = JSON.stringify(s).length;
  assert.ok(after < before * 0.3, `${after} vs ${before}`);
});

test("top-level user/repo object is kept as an object (get_me, get_repository)", () => {
  const u = slim(user("me"), "lean");
  assert.equal(typeof u, "object"); assert.equal(u.login, "me"); assert.equal(u.followers_url, undefined);
  assert.equal(slim(repo(), "lean").owner, "o");
});

test("minimal: long strings cut and marked, nulls / empty arrays dropped", () => {
  const s = slim(pr(), "minimal");
  assert.match(s.body, /^x{400}\.\.\.\[600 more characters; verbosity "full" shows all\]$/);
  assert.equal("milestone" in s, false);
  assert.equal("labels" in s, false);
});

test("list items that ARE users / repos stay objects (collaborators, search_users, list repos)", () => {
  const s = slim([{ ...user("a"), permissions: { admin: true }, role_name: "admin" }], "lean");
  assert.equal(s[0].login, "a"); assert.equal(s[0].role_name, "admin"); assert.equal(s[0].avatar_url, undefined);
  const r = slim({ total_count: 1, items: [repo()] }, "lean");
  assert.equal(r.items[0].full_name, "o/github-mcp"); assert.equal(r.items[0].owner, "o");
});

test("lists of objects slimmed item by item; non-API url kept", () => {
  const s = slim([{ sha: "1", author: user("a"), url: "https://example.com/x" }], "lean");
  assert.deepEqual(s, [{ sha: "1", author: "a", url: "https://example.com/x" }]);
});

test("slimReply: JSON text + structuredContent slimmed; plain text, resources and errors untouched", () => {
  const v = pr();
  const r = slimReply({ id: 1, result: { content: [{ type: "text", text: JSON.stringify(v) }, { type: "resource", resource: { text: JSON.stringify(v) } }], structuredContent: v } }, "lean");
  assert.equal(JSON.parse(r.result.content[0].text).user, "silicon-valley-mafia");
  assert.equal(r.result.content[1].resource.text, JSON.stringify(v));
  assert.equal(r.result.structuredContent.user, "silicon-valley-mafia");
  const plain = { id: 1, result: { content: [{ type: "text", text: "successfully downloaded" }] } };
  assert.equal(slimReply(plain, "lean"), plain);
  const err = { id: 1, result: { isError: true, content: [{ type: "text", text: JSON.stringify(v) }] } };
  assert.equal(slimReply(err, "lean"), err);
});

test("augmentTool: read-only tools only, copies, not twice", () => {
  const ro = { name: "list_issues", inputSchema: { type: "object", properties: {} } };
  const ann = { name: "pull_request_read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } };
  const wr = { name: "create_issue", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {} } };
  assert.deepEqual(augmentTool(ro).inputSchema.properties.verbosity.enum, LEVELS);
  assert.ok(augmentTool(ann).inputSchema.properties.verbosity);
  assert.equal(augmentTool(wr), wr);
  assert.equal(ro.inputSchema.properties.verbosity, undefined);
  const once = augmentTool(ro); assert.equal(augmentTool(once), once);
});

test("config: DEFAULT_VERBOSITY", () => {
  assert.equal(verbosityConfig({}).defaultLevel, "full");
  assert.equal(verbosityConfig({ DEFAULT_VERBOSITY: "LEAN" }).defaultLevel, "lean");
  assert.equal(verbosityConfig({ DEFAULT_VERBOSITY: "tiny" }).defaultLevel, "full");
});

test("makeVerbosity: strips the arg, bad value refused without a call, default applies, tools/list augmented", async () => {
  let seen = null; let calls = 0;
  const inner = async (_u, _t, b) => {
    if (b.method === "tools/list") return { id: b.id, result: { tools: [{ name: "get_me", inputSchema: { type: "object", properties: {} } }] } };
    calls++; seen = b.params.arguments; return { id: b.id, result: { content: [{ type: "text", text: JSON.stringify(pr()) }] } };
  };
  const v = makeVerbosity({ defaultLevel: "full" });
  const off = v.official(inner);
  const r = await off("u", "t", { id: 1, method: "tools/call", params: { name: "pull_request_read", arguments: { n: 1, verbosity: "lean" } } });
  assert.deepEqual(seen, { n: 1 });
  assert.equal(JSON.parse(r.result.content[0].text).user, "silicon-valley-mafia");
  const bad = await off("u", "t", { id: 2, method: "tools/call", params: { name: "x", arguments: { verbosity: "huge" } } });
  assert.equal(bad.result.isError, true); assert.equal(calls, 1);
  const plain = await off("u", "t", { id: 3, method: "tools/call", params: { name: "x", arguments: {} } });
  assert.equal(typeof JSON.parse(plain.result.content[0].text).user, "object", "default full = unchanged");
  const d = makeVerbosity({ defaultLevel: "lean" }).official(inner);
  const r2 = await d("u", "t", { id: 4, method: "tools/call", params: { name: "x", arguments: {} } });
  assert.equal(JSON.parse(r2.result.content[0].text).user, "silicon-valley-mafia", "DEFAULT_VERBOSITY applies");
  const l = await off("u", "t", { id: 5, method: "tools/list" });
  assert.ok(l.result.tools[0].inputSchema.properties.verbosity);
  assert.deepEqual(v.stats(), { defaultLevel: "full", slimmed: 1, refused: 1 });
});
