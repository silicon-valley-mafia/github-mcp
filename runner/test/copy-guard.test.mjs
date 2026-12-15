// 2026-12-15 option copy_needs_workflows (owner: "nice to have, by default allow"): with header x-mcp-copy-guard: 1
// from the Worker, the runner refuses forks, repositories made from a template and fork syncs on every route
// (github_api, official fork_repository / create_repository_from_template, own create_repository_from_template,
// gh repo sync). Without the header nothing changes.
import test from "node:test";
import assert from "node:assert/strict";
import { contextFromHeaders, runWithContext, copyWriteRefusal } from "../call-context.mjs";
import { makeOfficialWriteGuard } from "../aggregator.mjs";
import { checkGhWorkflows } from "../workflow-guard.mjs";
import { makeIssueTools } from "../issue-tools.mjs";
import { guard } from "../github-api.mjs";
import { parseApiCall, parseGhCall } from "../../worker/src/profiles.js";

const on = (fn) => runWithContext({ ...contextFromHeaders({ "x-mcp-copy-guard": "1" }), workflows: true }, fn);
const off = (fn) => runWithContext({ ...contextFromHeaders({}), workflows: false }, fn);

test("header -> copyGuard; only exactly 1 switches it on; nothing outside a call", () => {
  assert.equal(contextFromHeaders({ "x-mcp-copy-guard": "1" }).copyGuard, true);
  for (const v of [undefined, "", "0", "true", "yes"]) assert.equal(contextFromHeaders(v === undefined ? {} : { "x-mcp-copy-guard": v }).copyGuard, false, String(v));
  assert.equal(copyWriteRefusal("x"), null);
  on(() => assert.match(copyWriteRefusal("x"), /^x is refused: .*copies need workflow writes/));
  off(() => assert.equal(copyWriteRefusal("x"), null));
});

test("github_api: POST forks / generate / merge-upstream refused with the header; reads and other writes pass", () => {
  const env = { ALLOWED_OWNERS: "me" };
  const g = (a) => guard(parseApiCall(a), a, env);
  on(() => {
    assert.match(String(g({ method: "POST", path: "/repos/me/app/forks", body: {} })), /copies need workflow writes/);
    assert.match(String(g({ method: "POST", path: "/repos/me/tpl/generate", body: { owner: "me", name: "n" } })), /copies need workflow writes/);
    assert.match(String(g({ method: "POST", path: "/repos/me/app/merge-upstream", body: { branch: "main" } })), /copies need workflow writes/);
    assert.match(String(g({ method: "POST", path: "/repos/me/app/security-advisories/GHSA-xxxx-yyyy-zzzz/forks", body: {} })), /copies need workflow writes/, "baOC02 round 2");
    assert.match(String(g({ method: "PUT", path: "/repos/me/app/pulls/3/update-branch", body: {} })), /copies need workflow writes/, "round 4");
    assert.match(String(g({ method: "PUT", path: "/repos/me/app/import", body: { vcs_url: "https://example.com/x.git" } })), /copies need workflow writes/, "baOC02 round 3");
    assert.equal(g({ method: "GET", path: "/repos/me/app/forks" }), null, "listing forks is a read");
    assert.equal(g({ method: "POST", path: "/repos/me/app/issues", body: { title: "t" } }), null);
  });
  off(() => {
    assert.equal(g({ method: "POST", path: "/repos/me/app/forks", body: {} }), null, "no header: unchanged (default allow)");
    assert.equal(g({ method: "POST", path: "/repos/me/app/merge-upstream", body: { branch: "main" } }), null);
  });
});

test("baOC02 round 1: a GraphQL cloneTemplateRepository mutation is refused with the header", () => {
  const env = { ALLOWED_OWNERS: "me", API_GRAPHQL_WRITES: "on" };
  const gq = (graphql) => guard(parseApiCall({ graphql }), { graphql }, env);
  on(() => {
    assert.match(String(gq("mutation { cloneTemplateRepository(input: {repositoryId: \"R\", name: \"n\", ownerId: \"O\", visibility: PRIVATE}) { repository { id } } }")), /brings another branch or repository in.*refused/);
    assert.match(String(gq("mutation { x: cloneTemplateRepository(input: $i) { clientMutationId } }")), /refused/);
    for (const f of ["mergePullRequest", "enablePullRequestAutoMerge", "updatePullRequestBranch", "mergeBranch", "startRepositoryMigration", "startOrganizationMigration"]) {
      assert.match(String(gq(`mutation { ${f}(input: $i) { clientMutationId } }`)), /refused/, "round 4 " + f);
    }
    // round 7: every mutation is refused with the header (a name list is never complete)
    assert.match(String(gq("mutation { enqueuePullRequest(input: $i) { clientMutationId } }")), /GraphQL mutation .*refused/);
    assert.match(String(gq("mutation { addStar(input: {starrableId: \"x\"}) { clientMutationId } }")), /refused/);
    assert.equal(gq("query { viewer { login } }"), null);
  });
  off(() => assert.equal(gq("mutation { cloneTemplateRepository(input: $i) { clientMutationId } }"), null, "no header: unchanged"));
});

test("official fork_repository / create_repository_from_template refused before any GitHub call", async () => {
  const calls = [];
  const gh = async (m, u) => { calls.push(`${m} ${u}`); return { status: 404, data: {} }; };
  const stats = { checked: 0, refused: 0, last: null };
  const g = makeOfficialWriteGuard(gh, stats);
  await on(async () => {
    assert.match(await g("fork_repository", { owner: "me", repo: "app" }), /fork_repository is refused/);
    assert.match(await g("create_repository_from_template", { template_owner: "me", template_repo: "tpl", name: "n" }), /refused/);
    assert.match(await g("update_pull_request_branch", { owner: "me", repo: "app", pullNumber: 3 }), /update_pull_request_branch is refused/, "round 4");
    assert.equal(await g("delete_file", { owner: "me", repo: "app", branch: "main", message: "m", path: "a" }), null);
  });
  assert.equal(stats.refused, 3);
  assert.equal(calls.length, 0);
  await off(async () => assert.equal(await g("fork_repository", { owner: "me", repo: "app" }), null, "no header: unchanged"));
});

test("own create_repository_from_template refused with the header", async () => {
  const gh = async () => { throw new Error("must not be called"); };
  const t = makeIssueTools({ gh });
  const tool = t.tools.create_repository_from_template;
  assert.equal(typeof tool, "function");
  await on(async () => {
    await assert.rejects(() => tool({ template_owner: "me", template_repo: "tpl", name: "n" }), /copies need workflow writes/);
  });
});

test("baOC02 round 5: percent-encoded paths are refused too; the workflow merge check sees encoded merges", async () => {
  const env = { ALLOWED_OWNERS: "me" };
  const g = (a) => guard(parseApiCall(a), a, env);
  on(() => {
    assert.match(String(g({ method: "PUT", path: "/repos/me/app/pulls/%34%30%39/update-branch", body: {} })), /copies need workflow writes/);
    assert.match(String(g({ method: "POST", path: "/repos/me/app/%66orks", body: {} })), /copies need workflow writes/);
  });
  // round 6: with protected paths, every copy route is refused (it changes files it does not name)
  const { denyPathsHeader } = await import("../deny-paths.mjs");
  await runWithContext(contextFromHeaders({ "x-mcp-deny-paths": denyPathsHeader(["secrets/*"]) }), async () => {
    assert.match(String(g({ method: "PUT", path: "/repos/me/app/import", body: { vcs_url: "https://example.com/x.git" } })), /protected paths/);
    assert.match(String(g({ method: "POST", path: "/repos/me/app/security-advisories/GHSA-x/forks", body: {} })), /protected paths/);
  });
  const { checkApiWorkflows } = await import("../workflow-guard.mjs");
  const gh = async () => { throw new Error("GitHub unavailable in test"); };
  const st = { checked: 0, refused: 0, last: null };
  await runWithContext({ workflows: false }, async () => {
    const r = await checkApiWorkflows(gh, parseApiCall({ method: "PUT", path: "/repos/me/app/pulls/%34%32/merge" }), {}, null, st);
    assert.ok(r, "an encoded PR merge reaches the workflow check (fails closed here)");
  });
});

test("gh repo sync refused with the header (even with workflows allowed); without it the usual check runs", async () => {
  const gh = async () => { throw new Error("must not be called"); };
  const st = () => ({ checked: 0, refused: 0, last: null });
  const args = ["repo", "sync", "me/app"];
  await on(async () => {
    assert.match(await checkGhWorkflows(gh, parseGhCall({ owner: "me", repo: "app", args }), args, st()), /gh repo sync is refused/);
  });
  await runWithContext({ workflows: true }, async () => {
    assert.equal(await checkGhWorkflows(gh, parseGhCall({ owner: "me", repo: "app", args }), args, st()), null, "no header + workflows on: unchanged");
  });
});
