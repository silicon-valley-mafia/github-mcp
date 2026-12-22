import test from "node:test";
import assert from "node:assert/strict";
import { makeGithubApi, guard, GITHUB_API_TOOL, GLOBAL_WRITES, pick, projectReply, parseApiFields } from "../github-api.mjs";
import { parseApiCall } from "../../worker/src/profiles.js";

const ENV = { ALLOWED_OWNERS: "me, Other" };
function fakeGh(handler) {
  const calls = [];
  const gh = async (method, url, body, opts) => { calls.push({ method, url, body, opts }); return handler({ method, url, body, opts }); };
  return { gh, calls };
}
const g = (args, env = ENV) => guard(parseApiCall(args), args, env);

test("schema: tool is described and has no required fields", () => {
  assert.equal(GITHUB_API_TOOL.name, "github_api");
  assert.ok(GITHUB_API_TOOL.inputSchema.properties.path && GITHUB_API_TOOL.inputSchema.properties.graphql);
  assert.ok(GLOBAL_WRITES.includes("/gists"));
});

test("guard: owners, global writes, workflows, GraphQL writes, argument shapes", () => {
  assert.equal(g({ path: "/repos/me/r/releases" }), null);
  assert.equal(g({ path: "/repos/other/r" }), null, "case-insensitive owner");
  assert.match(g({ path: "/repos/stranger/r" }), /not allowed/);
  assert.match(g({ path: "/orgs/stranger/repos" }), /not allowed/);
  assert.match(g({ path: "/repos/me/r" }, {}), /ALLOWED_OWNERS is not set/);
  assert.equal(g({ path: "/users/anyone" }), null, "user profile reads are fine");
  assert.equal(g({ path: "/rate_limit" }), null);
  assert.equal(g({ method: "POST", path: "/gists" }), null);
  assert.equal(g({ method: "POST", path: "/user/repos" }), null);
  assert.match(g({ method: "POST", path: "/user/keys" }), /account-wide writes/);
  assert.match(g({ method: "DELETE", path: "/authorizations/1" }), /account-wide writes/);
  assert.match(g({ method: "PUT", path: "/repos/me/r/contents/.github/workflows/x.yml" }), /off limits/);
  assert.match(g({ method: "PUT", path: "/repos/me/r/contents/.GitHub/Workflows/x.yml" }), /off limits/);
  assert.equal(g({ path: "/repos/me/r/contents/.github/workflows/x.yml" }), null, "reading workflows is fine");
  assert.equal(g({ graphql: "{ viewer { login } }" }), null);
  assert.match(g({ graphql: "mutation { x }" }), /API_GRAPHQL_WRITES/);
  assert.equal(g({ graphql: "mutation { x }" }, { ...ENV, API_GRAPHQL_WRITES: "on" }), null);
  assert.match(g({ path: "/repos/me/r", accept: "text/html" }), /accept/);
  assert.equal(g({ path: "/repos/me/r/pulls/1", accept: "application/vnd.github.diff" }), null);
  assert.equal(g({ path: "/repos/me/r/readme", accept: "application/vnd.github.raw+json" }), null);
  assert.match(g({ path: "/repos/me/r", query: { a: { b: 1 } } }), /query/);
  assert.match(g({ path: "/repos/me/r", body: { a: 1 } }), /no body/);
  assert.match(g({ method: "POST", path: "/repos/me/r/issues", body: "x" }), /body/);
  assert.match(g({ method: "POST", path: "/repos/me/r/issues", all_pages: true }), /GET only/);
  assert.match(g({ path: "/repos/me/r", verbosity: "huge" }), /verbosity/);
  assert.match(g({ path: "https://x" }), /path/);
});

test("refused calls never reach GitHub", async () => {
  const { gh, calls } = fakeGh(() => ({ status: 200, data: {} }));
  const api = makeGithubApi({ gh, env: ENV });
  await assert.rejects(api.tools.github_api({ path: "/repos/stranger/r" }), /Nothing was read or changed/);
  await assert.rejects(api.tools.github_api({ graphql: "mutation { x }" }), /API_GRAPHQL_WRITES/);
  assert.equal(calls.length, 0);
  assert.equal(api.stats().refused, 2);
});

test("plain call: method, query, body, accept pass through; verbosity slims", async () => {
  const { gh, calls } = fakeGh(() => ({ status: 201, data: { id: 1, node_id: "X", url: "https://api.github.com/x", html_url: "https://github.com/x", author: { login: "me", avatar_url: "a", site_admin: false } } }));
  const api = makeGithubApi({ gh:(m,p,...rest)=>p.endsWith('/git/ref/tags/v1')?{status:200,data:{object:{sha:'abc'}}}:gh(m,p,...rest), env: ENV });
  const r = await api.tools.github_api({ method: "post", path: "/repos/me/r/releases?draft=1", query: { a: 1, b: true }, body: { tag_name: "v1" }, verbosity: "lean" });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "/repos/me/r/releases?draft=1&a=1&b=true");
  assert.deepEqual(calls[0].body, { tag_name: "v1" });
  assert.equal(r.status, 201);
  assert.deepEqual(r.data, { id: 1, html_url: "https://github.com/x", author: "me" });
  await api.tools.github_api({ path: "/repos/me/r/pulls/1", accept: "application/vnd.github.diff" });
  assert.deepEqual(calls[1].opts, { accept: "application/vnd.github.diff" });
  assert.equal(calls[1].body, undefined);
});

test("GraphQL: query goes to /graphql with variables; errors without data throw", async () => {
  let reply = { status: 200, data: { data: { viewer: { login: "me" } } } };
  const { gh, calls } = fakeGh(() => reply);
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ graphql: "query($n:Int!){ viewer { login } }", variables: { n: 1 } });
  assert.deepEqual([calls[0].method, calls[0].url], ["POST", "/graphql"]);
  assert.deepEqual(calls[0].body.variables, { n: 1 });
  assert.deepEqual(r.data, { viewer: { login: "me" } });
  assert.equal(r.graphql, "query");
  reply = { status: 200, data: { errors: [{ message: "Field x doesn't exist" }] } };
  await assert.rejects(api.tools.github_api({ graphql: "{ x }" }), /doesn't exist/);
});

test("all_pages: whole pages, short page ends, max_items gives exact next_page", async () => {
  const total = 250;
  const { gh, calls } = fakeGh(({ url }) => {
    const u = new URL(`https://h${url}`);
    const per = Number(u.searchParams.get("per_page")); const page = Number(u.searchParams.get("page"));
    const items = []; for (let i = (page - 1) * per; i < Math.min(total, page * per); i++) items.push({ n: i });
    return { status: 200, data: items };
  });
  const api = makeGithubApi({ gh, env: ENV });
  const all = await api.tools.github_api({ path: "/repos/me/r/issues", all_pages: true });
  assert.equal(all.data.length, 250);
  assert.equal(all._auto_paging.pages, 3);
  assert.equal(all._auto_paging.stopped, "end");
  assert.equal(all._auto_paging.next_page, null);
  const cut = await api.tools.github_api({ path: "/repos/me/r/issues", all_pages: true, max_items: 120, query: { per_page: 50 } });
  assert.equal(cut.data.length, 150, "whole pages");
  assert.equal(cut._auto_paging.stopped, "max_items");
  assert.equal(cut._auto_paging.next_page, 4);
  assert.equal(cut.data[149].n, 149, "next page 4 starts at item 150: no gap, no overlap");
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("all_pages: object replies merge their single list; exact multiple ends on empty page", async () => {
  const { gh } = fakeGh(({ url }) => {
    const page = Number(new URL(`https://h${url}`).searchParams.get("page"));
    return { status: 200, data: { total_count: 4, workflow_runs: page <= 2 ? [{ id: page * 10 }, { id: page * 10 + 1 }] : [] } };
  });
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ path: "/repos/me/r/actions/runs", all_pages: true, query: { per_page: 2 } });
  assert.equal(r.data.total_count, 4);
  assert.deepEqual(r.data.workflow_runs.map((x) => x.id), [10, 11, 20, 21]);
  assert.equal(r._auto_paging.stopped, "end");
});

test("all_pages on a non-list reply returns it once with a note", async () => {
  const { gh, calls } = fakeGh(() => ({ status: 200, data: { a: 1, b: 2 } }));
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ path: "/repos/me/r", all_pages: true });
  assert.deepEqual(r.data, { a: 1, b: 2 });
  assert.match(r.note, /not a list/);
  assert.equal(calls.length, 1);
});

test("all_pages stops after 20 pages with next_page", async () => {
  const { gh, calls } = fakeGh(() => ({ status: 200, data: [1, 2] }));
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ path: "/repos/me/r/x", all_pages: true, max_items: 5000, query: { per_page: 2 } });
  assert.equal(calls.length, 20);
  assert.equal(r._auto_paging.stopped, "max_pages");
  assert.equal(r._auto_paging.next_page, 21);
});

// ---- fields + unknown arguments (runner 0.26.0) ----

test("guard: unknown arguments are refused (an ignored argument looks like it worked)", () => {
  assert.match(g({ path: "/repos/me/r", feilds: ["a"] }), /unknown argument\(s\) feilds \(did you mean fields\?\); github_api takes .*fields/);
  assert.match(g({ path: "/repos/me/r", per_page: 5 }), /unknown argument\(s\) per_page/);
  assert.equal(g({ path: "/repos/me/r", idempotency_key: "k" }), null, "idempotency_key passes");
});

test("guard: fields shape - list or comma text, not empty, max 50, safe names, REST only", () => {
  assert.equal(g({ path: "/repos/me/r", fields: ["name", "owner.login"] }), null);
  assert.equal(g({ path: "/repos/me/r", fields: "name, owner.login" }), null);
  assert.match(g({ path: "/repos/me/r", fields: [] }), /empty/);
  assert.match(g({ path: "/repos/me/r", fields: 5 }), /list of key names/);
  assert.match(g({ path: "/repos/me/r", fields: Array.from({ length: 51 }, (_, i) => `k${i}`) }), /at most 50/);
  assert.match(g({ path: "/repos/me/r", fields: ["a..b"] }), /bad name/);
  assert.match(g({ path: "/repos/me/r", fields: ["a.b.c.d.e.f"] }), /bad name/);
  assert.match(g({ path: "/repos/me/r", fields: ["__proto__ x"] }), /bad name/);
  assert.match(g({ path: "/repos/me/r", fields: ["__proto__"] }), /bad name/);
  assert.match(g({ path: "/repos/me/r", fields: ["a.constructor.prototype"] }), /bad name/);
  assert.match(g({ graphql: "{ viewer { login } }", fields: ["x"] }), /REST paths only/);
  assert.deepEqual(parseApiFields(["a", " a ", "b"]), ["a", "b"]);
});

test("pick: top-level, dotted, through arrays, missing keys skipped, null parents shown", () => {
  const pr = { number: 1, title: "t", head: { sha: "s", ref: "r", repo: { full_name: "o/r", big: 1 } }, labels: [{ name: "a", id: 1 }, { name: "b", id: 2 }], merged_by: null, x: 9 };
  assert.deepEqual(pick(pr, ["number", "head.sha", "head.repo.full_name", "labels.name", "merged_by.login", "nope"]),
    { number: 1, head: { sha: "s", repo: { full_name: "o/r" } }, labels: [{ name: "a" }, { name: "b" }], merged_by: null });
  assert.deepEqual(pick(pr, ["head.sha", "head.ref"]), { head: { sha: "s", ref: "r" } }, "two paths into one object merge");
  assert.deepEqual(pick(pr, ["head.repo.full_name", "head.repo.big"]), { head: { repo: { full_name: "o/r", big: 1 } } }, "merge is deep (2 shared levels)");
  assert.deepEqual(pick(pr, ["labels.name", "labels.id"]), { labels: [{ name: "a", id: 1 }, { name: "b", id: 2 }] }, "two paths into one array merge");
  assert.equal(pick("text", ["a"]), "text");
  assert.deepEqual(pick({ a: 1 }, ["toString", "hasOwnProperty"]), {}, "inherited keys are never picked");
  assert.deepEqual(pick({ a: [1, 2] }, ["a.b"]), { a: [1, 2] }, "array of plain values stays");
});

test("projectReply: bare list, wrapped list ({total_count, items}) keeps the wrapper, single object", () => {
  assert.deepEqual(projectReply([{ a: 1, b: 2 }, { a: 3, b: 4 }], ["a"]), [{ a: 1 }, { a: 3 }]);
  assert.deepEqual(projectReply({ total_count: 2, workflow_runs: [{ id: 1, name: "n", big: 1 }] }, ["id"]), { total_count: 2, workflow_runs: [{ id: 1 }] });
  assert.deepEqual(projectReply({ id: 1, name: "n", big: 1 }, ["id", "name"]), { id: 1, name: "n" });
  assert.deepEqual(projectReply({ a: 1 }, null), { a: 1 });
  // a single object with ONE array property (release + assets): its own keys asked -> the object is projected
  const rel = { id: 7, tag_name: "v1", draft: true, body: "x".repeat(50), assets: [{ id: 1, name: "a.zip", size: 3 }] };
  assert.deepEqual(projectReply(rel, ["id", "tag_name", "draft"]), { id: 7, tag_name: "v1", draft: true });
  assert.deepEqual(projectReply(rel, ["id", "assets.name"]), { id: 7, assets: [{ name: "a.zip" }] });
  // a path that is not an own key -> still the list wrapper (item keys), wrapper kept
  assert.deepEqual(projectReply({ total_count: 1, items: [{ number: 5, t: 1 }] }, ["number"]), { total_count: 1, items: [{ number: 5 }] });
  assert.deepEqual(projectReply({ total_count: 1, items: [{ number: 5 }] }, ["total_count"]), { total_count: 1 });
  // mixed (one own key, one item key) -> list mode, as before: wrapper kept whole, items projected
  assert.deepEqual(projectReply(rel, ["id", "name"]), { ...rel, assets: [{ id: 1, name: "a.zip" }] });
  // a bare list is always list mode, even for a name arrays own ("length")
  assert.deepEqual(projectReply([{ length: 1, a: 2 }], ["length"]), [{ length: 1 }]);
});

test("github_api: fields applied to a list reply, after verbosity, and echoed back", async () => {
  const { gh } = fakeGh(() => ({ status: 200, data: { total_count: 1, workflow_runs: [{ id: 7, status: "completed", url: "https://api", actor: { login: "me", id: 1, avatar_url: "https://a" } }] } }));
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ path: "/repos/me/r/actions/runs", fields: ["id", "status", "actor"], verbosity: "lean" });
  assert.deepEqual(r.data, { total_count: 1, workflow_runs: [{ id: 7, status: "completed", actor: "me" }] });
  assert.deepEqual(r.fields, ["id", "status", "actor"]);
});

test("github_api: fields on a single object and with all_pages", async () => {
  let n = 0;
  const { gh } = fakeGh(({ url }) => {
    if (url.includes("/pulls/1")) return { status: 201, data: { number: 1, title: "t", body: "long", head: { sha: "s" } } };
    n++; return { status: 200, data: n === 1 ? [{ id: 1, x: 1 }, { id: 2, x: 2 }] : [{ id: 3, x: 3 }] };
  });
  const api = makeGithubApi({ gh, env: ENV });
  const one = await api.tools.github_api({ method: "PATCH", path: "/repos/me/r/pulls/1", body: { title: "t" }, fields: "number,head.sha" });
  assert.deepEqual(one.data, { number: 1, head: { sha: "s" } });
  const all = await api.tools.github_api({ path: "/repos/me/r/issues", all_pages: true, query: { per_page: 2 }, fields: ["id"] });
  assert.deepEqual(all.data, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.equal(all._auto_paging.pages, 2);
});

test("github_api: unknown argument never reaches GitHub", async () => {
  const { gh, calls } = fakeGh(() => ({ status: 200, data: {} }));
  const api = makeGithubApi({ gh, env: ENV });
  await assert.rejects(api.tools.github_api({ path: "/repos/me/r", fileds: ["x"] }), /unknown argument.*Nothing was read or changed/);
  assert.equal(calls.length, 0);
});
