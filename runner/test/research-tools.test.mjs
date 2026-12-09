// runner/research-tools.mjs (#83 item 27): search / fetch, the ChatGPT deep research + company knowledge interface.
import test from "node:test";
import assert from "node:assert/strict";
import { RESEARCH_TOOLS, makeResearchTools, cutText, interleave } from "../research-tools.mjs";
import { parseResearchId, searchScopes } from "../../worker/src/research-ids.js";
import { baseEffect, reposOf } from "../../worker/src/profiles.js";
import * as A from "../aggregator.mjs";

process.env.ALLOWED_OWNERS = "zq-owner-7731";
const O = "zq-owner-7731";
const err = (status, msg = "boom") => { const e = new Error(`GitHub API ${status}: ${msg}`); e.status = status; return e; };

function rig(handler) {
  const calls = [];
  const gh = async (method, url, body, opts) => { calls.push({ method, url, opts }); return handler(method, url, opts); };
  const t = makeResearchTools({ gh });
  return { ...t.tools, stats: t.stats, calls };
}

test("schemas: names, read-only, outputSchema per OpenAI's search/fetch shape", () => {
  assert.deepEqual(RESEARCH_TOOLS.map((t) => t.name), ["search", "fetch"]);
  for (const t of RESEARCH_TOOLS) {
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.equal(t.annotations.readOnlyHint, true);
    assert.ok(t.outputSchema && t.outputSchema.type === "object");
  }
  assert.deepEqual(RESEARCH_TOOLS[0].inputSchema.required, ["query"]);
  assert.deepEqual(RESEARCH_TOOLS[1].inputSchema.required, ["id"]);
  assert.deepEqual(RESEARCH_TOOLS[0].outputSchema.required, ["results"]);
  assert.deepEqual(RESEARCH_TOOLS[1].outputSchema.required, ["id", "title", "text", "url"]);
  assert.equal(baseEffect("search"), "read");
  assert.equal(baseEffect("fetch"), "read");
});

test("parseResearchId: short ids, refs, links; bad ones refused", () => {
  assert.deepEqual(parseResearchId("o/r"), { kind: "repo", owner: "o", repo: "r" });
  assert.deepEqual(parseResearchId(" o/r#12 "), { kind: "issue", owner: "o", repo: "r", number: 12 });
  assert.deepEqual(parseResearchId("o/r:docs/a b.md"), { kind: "file", owner: "o", repo: "r", path: "docs/a b.md" });
  assert.deepEqual(parseResearchId("o/r@v1.2:src/x.js"), { kind: "file", owner: "o", repo: "r", ref: "v1.2", path: "src/x.js" });
  assert.deepEqual(parseResearchId("https://github.com/o/r"), { kind: "repo", owner: "o", repo: "r" });
  assert.deepEqual(parseResearchId("https://github.com/o/r.git"), { kind: "repo", owner: "o", repo: "r" });
  assert.deepEqual(parseResearchId("https://github.com/o/r/pull/7#issuecomment-1"), { kind: "issue", owner: "o", repo: "r", number: 7 });
  assert.deepEqual(parseResearchId("https://github.com/o/r/issues/3"), { kind: "issue", owner: "o", repo: "r", number: 3 });
  assert.deepEqual(parseResearchId("https://github.com/o/r/blob/main/a/b%20c.md?plain=1"), { kind: "file", owner: "o", repo: "r", ref: "main", path: "a/b c.md" });
  assert.deepEqual(parseResearchId("https://github.com/o/r/tree/dev/src/"), { kind: "file", owner: "o", repo: "r", ref: "dev", path: "src" });
  for (const bad of ["", "o", "o/r/x", "o/r:../x", "o/r:a//b", "o/..", "https://gitlab.com/o/r", "http://github.com/o/r", "o/r#x", "-o/r", "https://github.com/o/r/blob/main/a%zz"]) {
    assert.ok(parseResearchId(bad).error, `should refuse ${JSON.stringify(bad)}`);
  }
});

test("searchScopes + reposOf: scope from the query or the id; no scope = */* (repo lists must name repo:)", () => {
  assert.deepEqual(searchScopes("bug repo:o/r user:u ORG:g -repo:o/skip"), { repos: [{ owner: "o", repo: "r" }], owners: ["u", "g"] });
  assert.deepEqual(reposOf("search", { query: "bug repo:o/r user:u" }), ["o/r", "u/*"]);
  assert.deepEqual(reposOf("search", { query: "bug" }), ["*/*"]);
  assert.deepEqual(reposOf("fetch", { id: "o/r#1" }), ["o/r"]);
  assert.deepEqual(reposOf("fetch", { id: "https://github.com/o/r/blob/main/x" }), ["o/r"]);
  assert.deepEqual(reposOf("fetch", { id: "nonsense" }), ["*/*"]);
});

test("search: scope added for allowed owners, kinds interleaved, ids fetchable", async () => {
  const t = rig((m, url) => {
    if (url.startsWith("/search/repositories")) return { data: { items: [{ full_name: `${O}/a`, description: "repo A", html_url: "https://github.com/x/a" }, { full_name: `${O}/b`, html_url: "https://github.com/x/b" }] } };
    if (url.startsWith("/search/issues") && decodeURIComponent(url).includes("is:issue")) return { data: { items: [{ repository_url: `https://api.github.com/repos/${O}/a`, number: 5, state: "open", title: "Bug", html_url: "https://github.com/x/a/issues/5" }] } };
    if (url.startsWith("/search/issues") && decodeURIComponent(url).includes("is:pr")) return { data: { items: [{ repository_url: `https://api.github.com/repos/${O}/a`, number: 6, state: "closed", title: "Fix", html_url: "https://github.com/x/a/pull/6", pull_request: {} }] } };
    if (url.startsWith("/search/code")) return { data: { items: [{ repository: { full_name: `${O}/a` }, path: "src/x.js", html_url: "https://github.com/x/a/blob/main/src/x.js" }] } };
    throw new Error("unexpected " + url);
  });
  const r = await t.search({ query: "token" });
  assert.deepEqual(r.results.map((x) => x.id), [`${O}/a`, `${O}/a#5`, `${O}/a#6`, `${O}/a:src/x.js`, `${O}/b`]);
  assert.equal(r.results[0].title, `${O}/a - repo A`);
  assert.match(r.results[2].title, /PR \(closed\): Fix/);
  assert.equal(r.errors, undefined);
  for (const c of t.calls) assert.ok(decodeURIComponent(c.url).includes(`token user:${O}`), c.url);
  for (const x of r.results) assert.ok(!parseResearchId(x.id).error, `id not fetchable: ${x.id}`);
  assert.equal(t.stats().searches, 1);
  assert.equal(t.stats().results, 5);
});

test("search: own scope kept and checked, is:pr = one issue search, limit, kinds, per-kind errors", async () => {
  const t = rig((m, url) => {
    if (url.startsWith("/search/code")) throw err(422, "Validation Failed");
    if (url.startsWith("/search/repositories")) return { data: { items: [1, 2, 3].map((n) => ({ full_name: `${O}/r${n}`, html_url: `u${n}` })) } };
    return { data: { items: [] } };
  });
  const r = await t.search({ query: `x repo:${O}/r1`, kinds: ["repos", "code"], limit: 2 });
  assert.deepEqual(r.results.map((x) => x.id), [`${O}/r1`, `${O}/r2`]);
  assert.match(r.errors.code, /422/);
  assert.ok(!decodeURIComponent(t.calls[0].url).includes("user:"), "own scope must not get user: added");
  assert.ok(t.calls[0].url.includes("per_page=2"));
  t.calls.length = 0;
  await t.search({ query: `is:pr review user:${O}` });
  assert.equal(t.calls.length, 1);
  assert.ok(t.calls[0].url.startsWith("/search/issues") && !decodeURIComponent(t.calls[0].url).includes("is:issue"));
  await assert.rejects(t.search({ query: "x repo:other/r" }), /not allowed/);
  await assert.rejects(t.search({ query: "x org:other" }), /not allowed/);
  await assert.rejects(t.search({ query: " " }), /non-empty/);
  await assert.rejects(t.search({ query: "x".repeat(257) }), /256/);
  await assert.rejects(t.search({ query: "x", kinds: ["wiki"] }), /kinds/);
  // repo:<missing>: GitHub 422s; the reply names the repository (one look-up), not "Validation Failed"
  const gone = rig((m, url) => {
    if (url === `/repos/${O}/nope`) throw err(404, "Not Found");
    if (url.startsWith("/search/code")) return { data: { items: [] } };
    throw err(422, "Validation Failed");
  });
  await assert.rejects(gone.search({ query: `x repo:${O}/nope` }), /repository zq-owner-7731\/nope \(in repo:\) not found, or this token cannot see it/);
  assert.equal(gone.calls.filter((c) => c.url === `/repos/${O}/nope`).length, 1);
  // the repository exists: the 422 stays a per-kind error, no internal mark leaks
  const here = rig((m, url) => { if (url === `/repos/${O}/r1`) return { data: {} }; if (url.startsWith("/search/code")) throw err(422, "Validation Failed"); return { data: { items: [] } }; });
  const ok = await here.search({ query: `x repo:${O}/r1`, kinds: ["repos", "code"] });
  assert.deepEqual(Object.keys(ok.errors), ["code"]);
  const all = rig(() => { throw err(503, "down"); });
  await assert.rejects(all.search({ query: "x" }), /search failed: repos: GitHub API 503/);
});

test("fetch repo: facts + README, metadata", async () => {
  const t = rig((m, url, opts) => {
    if (url === `/repos/${O}/a`) return { data: { full_name: `${O}/a`, description: "Desc", html_url: "https://github.com/o/a", private: true, default_branch: "main", language: "JS", topics: ["x"], stargazers_count: 1, forks_count: 0, open_issues_count: 2, created_at: "c", pushed_at: "p" } };
    if (url === `/repos/${O}/a/readme`) { assert.equal(opts.raw, true); return Buffer.from("# Hello\nworld"); }
    throw new Error(url);
  });
  const r = await t.fetch({ id: `${O}/a` });
  assert.equal(r.id, `${O}/a`);
  assert.equal(r.title, `${O}/a - Desc`);
  assert.equal(r.url, "https://github.com/o/a");
  assert.match(r.text, /Visibility: private/);
  assert.match(r.text, /## README\n\n# Hello\nworld/);
  assert.deepEqual(r.metadata, { type: "repository", owner: O, repo: "a", private: true, default_branch: "main", language: "JS", pushed_at: "p", truncated: false });
  const noReadme = rig((m, url) => { if (url.endsWith("/readme")) throw err(404); return { data: { full_name: `${O}/b`, html_url: "u", default_branch: "main" } }; });
  assert.match((await noReadme.fetch({ id: `https://github.com/${O}/b` })).text, /\(no README\)/);
  const gone = rig(() => { throw err(404); });
  await assert.rejects(gone.fetch({ id: `${O}/zz` }), /repository .* not found/);
  await assert.rejects(t.fetch({ id: "other/a" }), /not allowed/);
  await assert.rejects(t.fetch({ id: "bad id" }), /is not owner\/repo/);
});

test("fetch PR: body, branches, files, comments; issue without comments makes no comment call", async () => {
  const t = rig((m, url) => {
    if (url === `/repos/${O}/a/issues/6`) return { data: { title: "Fix", state: "closed", user: { login: "dee" }, created_at: "c", updated_at: "u", body: "Body text", comments: 2, html_url: "https://github.com/o/a/pull/6", pull_request: {}, labels: [{ name: "bug" }] } };
    if (url === `/repos/${O}/a/pulls/6`) return { data: { head: { ref: "fix" }, base: { ref: "main" }, merged: true, merged_at: "m", additions: 3, deletions: 1, changed_files: 1 } };
    if (url.startsWith(`/repos/${O}/a/pulls/6/files`)) return { data: [{ filename: "a.js", status: "modified", additions: 3, deletions: 1 }] };
    if (url.startsWith(`/repos/${O}/a/issues/6/comments`)) return { data: [{ user: { login: "x" }, created_at: "t1", body: "first" }, { user: { login: "y" }, created_at: "t2", body: "second" }] };
    if (url === `/repos/${O}/a/issues/5`) return { data: { title: "Bug", state: "open", user: { login: "dee" }, body: null, comments: 0, html_url: "h5" } };
    throw new Error(url);
  });
  const r = await t.fetch({ id: `${O}/a#6` });
  assert.equal(r.title, `${O}/a#6: Fix`);
  for (const s of ["Pull request", "Labels: bug", "fix -> main; merged m; +3 -1 in 1 files", "Body text", "- a.js (modified, +3 -1)", "## Comments (2)", "### x - t1", "second"]) assert.ok(r.text.includes(s), s);
  assert.equal(r.metadata.type, "pull_request");
  assert.equal(r.metadata.merged, true);
  t.calls.length = 0;
  const i = await t.fetch({ id: `https://github.com/${O}/a/issues/5` });
  assert.equal(i.metadata.type, "issue");
  assert.match(i.text, /\(no description\)/);
  assert.equal(t.calls.length, 1, "no PR / comment calls for a plain issue without comments");
});

test("fetch file: text, ref, raw for big files, binary, folder, cut at the limit", async () => {
  const big = "y".repeat(70000);
  const t = rig((m, url, opts) => {
    if (url === `/repos/${O}/a/contents/docs/a%20b.md?ref=v1`) return { data: { type: "file", size: 5, sha: "s1", content: Buffer.from("hello").toString("base64"), encoding: "base64", html_url: "h1" } };
    if (url === `/repos/${O}/a/contents/big.txt` && !opts) return { data: { type: "file", size: 70000, sha: "s2", content: "", encoding: "none", html_url: "h2" } };
    if (url === `/repos/${O}/a/contents/big.txt` && opts.raw) return Buffer.from(big);
    if (url === `/repos/${O}/a/contents/img.png`) return { data: { type: "file", size: 4, sha: "s3", content: Buffer.from([137, 80, 0, 1]).toString("base64"), encoding: "base64", html_url: "h3" } };
    if (url === `/repos/${O}/a/contents/src`) return { data: [{ type: "dir", name: "lib" }, { type: "file", name: "x.js", size: 9 }] };
    if (url === `/repos/${O}/a/contents/link`) return { data: { type: "symlink" } };
    throw err(404);
  });
  const f = await t.fetch({ id: `${O}/a@v1:docs/a b.md` });
  assert.deepEqual([f.id, f.text, f.url, f.metadata.ref, f.metadata.binary], [`${O}/a@v1:docs/a b.md`, "hello", "h1", "v1", false]);
  const b = await t.fetch({ id: `${O}/a:big.txt` });
  assert.equal(b.metadata.truncated, true);
  assert.equal(b.metadata.total_chars, 70000);
  assert.ok(b.text.startsWith("y".repeat(60000)) && b.text.endsWith("[... cut: 10000 more characters]"));
  const p = await t.fetch({ id: `${O}/a:img.png` });
  assert.equal(p.metadata.binary, true);
  assert.match(p.text, /binary file, 4 bytes/);
  const d = await t.fetch({ id: `${O}/a:src` });
  assert.equal(d.metadata.type, "folder");
  assert.match(d.text, /- lib\/\n- x\.js \(9 B\)/);
  await assert.rejects(t.fetch({ id: `${O}/a:link` }), /symlink, not a file/);
  await assert.rejects(t.fetch({ id: `${O}/a:nope` }), /not found/);
});

test("cutText / interleave helpers", () => {
  assert.deepEqual(cutText("abc", 3), { text: "abc", truncated: false });
  assert.deepEqual(cutText("abcd", 3), { text: "abc\n\n[... cut: 1 more characters]", truncated: true, total_chars: 4 });
  const L = (...ids) => ids.map((id) => ({ id }));
  assert.deepEqual(interleave([L("a", "b", "c"), L("x"), L("a", "y")], 10).map((x) => x.id), ["a", "x", "b", "y", "c"]);
  assert.deepEqual(interleave([L("a", "b"), L("x", "y")], 3).map((x) => x.id), ["a", "x", "b"]);
});

test("runner reply: a tool with an outputSchema also returns structuredContent; others don't", async () => {
  for (const t of RESEARCH_TOOLS) if (!A.CUSTOM_TOOLS.some((c) => c.name === t.name)) A.CUSTOM_TOOLS.push(t);
  const h = A.createHandler({ runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: { search: async () => ({ results: [{ id: "o/r", title: "o/r", url: "u" }] }), list_files: async () => ({ files: [] }) },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) });
  const call = async (name) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
  const s = await call("search");
  assert.deepEqual(s.structuredContent, { results: [{ id: "o/r", title: "o/r", url: "u" }] });
  assert.deepEqual(JSON.parse(s.content[0].text), s.structuredContent);
  const l = await call("list_files");
  assert.equal(l.structuredContent, undefined);
});
