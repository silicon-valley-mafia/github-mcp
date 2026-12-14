// TODO 376b (hardening step 1, 2026-12-14): the runner checks the connection's protected paths again (header
// x-mcp-deny-paths from the Worker) on every route that writes: own file tools (checkWritePath), github_api contents,
// official push_files / create_or_update_file / delete_file, and refuses writes that change files they don't name
// (merges, ref moves, fork sync, git_push, git_branch_transfer) - like the Worker.
import test from "node:test";
import assert from "node:assert/strict";
import { parseDenyPaths, denyPathsHeader, deniedBy, DENY_ALL, canonPath } from "../deny-paths.mjs";
import { contextFromHeaders, runWithContext, denyPaths, checkDenyPath, deniedPathOf, uncheckableWriteRefusal } from "../call-context.mjs";
import { checkWritePath, makeOfficialWriteGuard } from "../aggregator.mjs";
import { checkPullMergeWorkflows, checkRefWorkflows, checkGhWorkflows } from "../workflow-guard.mjs";
import { canonPath as workerCanon, glob as workerGlob, parseGhCall } from "../../worker/src/profiles.js";

const ctx = (list) => contextFromHeaders({ "x-mcp-deny-paths": denyPathsHeader(list) });
const inCtx = (list, fn) => runWithContext(ctx(list), fn);

test("parseDenyPaths: absent/empty -> none; good list; unreadable -> deny all (fails closed)", () => {
  assert.deepEqual(parseDenyPaths(undefined), []);
  assert.deepEqual(parseDenyPaths(""), []);
  assert.deepEqual(parseDenyPaths(denyPathsHeader(["a/*", " b "])), ["a/*", "b"]);
  for (const bad of ["%E0%A4%A", "notjson", encodeURIComponent('{"a":1}'), encodeURIComponent("[1]"), encodeURIComponent(JSON.stringify(Array(201).fill("x")))]) {
    assert.deepEqual(parseDenyPaths(bad), [DENY_ALL], bad.slice(0, 20));
  }
  assert.match(deniedBy([DENY_ALL], "anything.md"), /could not be read/);
});

test("context: header -> denyPaths(); none outside a call / without the header", () => {
  assert.deepEqual(denyPaths(), []);
  assert.deepEqual(contextFromHeaders({}).denyPaths, []);
  inCtx(["secrets/*"], () => assert.deepEqual(denyPaths(), ["secrets/*"]));
  assert.deepEqual(denyPaths(), [], "nothing leaks out");
});

test("matching agrees with the Worker: globs, case, ./ .. // and %xx forms", () => {
  for (const p of ["a/./b", "./x", "a//b", "a/../secrets/k", "../x", "x/"]) assert.equal(canonPath(p), workerCanon(p), p);
  for (const [g, v] of [["secrets/*", "secrets/a/b"], [".github/**", ".GITHUB/x"], ["*.pem", "a/b.pem"], ["a", "ab"]]) {
    assert.equal(!!deniedBy([g], v), workerGlob(g, canonPath(v)), `${g} ~ ${v}`);
  }
  const L = ["secrets/*"];
  for (const p of ["secrets/k", "./secrets/k", "docs/../secrets/k", "secrets//k", "Secrets/K", "secrets%2Fk", "secrets%252Fk"]) assert.ok(deniedBy(L, p), p);
  for (const p of ["docs/secrets/k", "secretsX", "readme.md"]) assert.equal(deniedBy(L, p), null, p);
});

test("checkWritePath (every own file tool) refuses a protected path; others and no-list calls pass", () => {
  inCtx(["secrets/*", "*.pem"], () => {
    assert.throws(() => checkWritePath("secrets/k.txt", "me", "app"), /refused path "secrets\/k.txt" \(protected for this connection: secrets\/\*; admin page -> protected paths\)/);
    assert.throws(() => checkWritePath("keys/a.pem"), /protected for this connection: \*\.pem/, "also the early check without owner/repo");
    assert.throws(() => checkDenyPath("docs/../secrets/x"), /protected/);
    assert.doesNotThrow(() => checkWritePath("docs/a.md", "me", "app"));
  });
  assert.doesNotThrow(() => checkWritePath("secrets/k.txt", "me", "app"), "no header: unchanged");
  assert.equal(deniedPathOf("secrets/k.txt"), null);
});

test("official push_files / create_or_update_file / delete_file: protected path refused before GitHub", async () => {
  const calls = [];
  const gh = async (m, u) => { calls.push(`${m} ${u}`); return { status: 404, data: {} }; };
  const stats = { checked: 0, refused: 0, last: null };
  const g = makeOfficialWriteGuard(gh, stats);
  await inCtx(["secrets/*"], async () => {
    assert.match(await g("push_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: "ok.md" }, { path: "secrets/a" }] }), /protected for this connection.*nothing written$/);
    assert.match(await g("create_or_update_file", { owner: "me", repo: "app", branch: "main", message: "m", path: "./secrets/b" }), /protected/);
    assert.match(await g("delete_file", { owner: "me", repo: "app", branch: "main", message: "m", path: "secrets/c" }), /protected/);
    assert.equal(await g("delete_file", { owner: "me", repo: "app", branch: "main", message: "m", path: "docs/c" }), null);
    assert.match(await g("merge_pull_request", { owner: "me", repo: "app", pullNumber: 3 }), /merge_pull_request is refused: this connection has protected paths/);
    assert.match(await g("update_pull_request_branch", { owner: "me", repo: "app", pullNumber: 3 }), /protected paths/);
    assert.match(await g("fork_repository", { owner: "me", repo: "app" }), /protected paths/);
    assert.match(await g("create_repository_from_template", { template_owner: "me", template_repo: "tpl", name: "n" }), /protected paths/);
  });
  assert.equal(stats.refused, 7);
  assert.equal(calls.length, 0, "refused before any GitHub call");
  assert.equal(await g("delete_file", { owner: "me", repo: "app", branch: "main", path: "secrets/c" }), null, "no list: delete_file not guarded");
});

test("merges, ref moves and fork sync are refused with protected paths (even when workflows are allowed)", async () => {
  const gh = async () => { throw new Error("must not be called"); };
  const st = () => ({ checked: 0, refused: 0, last: null });
  await runWithContext({ ...ctx(["secrets/*"]), workflows: true }, async () => {
    assert.match(await checkPullMergeWorkflows(gh, "me", "app", 1, st()), /protected paths/);
    assert.match(await checkRefWorkflows(gh, "me", "app", "heads/x", "a".repeat(40), null, st()), /protected paths/);
    const args = ["repo", "sync", "me/app"];
    assert.match(await checkGhWorkflows(gh, parseGhCall({ owner: "me", repo: "app", args }), args, st()), /gh repo sync of me\/app is refused/);
  });
  await runWithContext({ workflows: true }, async () => {
    assert.equal(await checkPullMergeWorkflows(gh, "me", "app", 1, st()), null, "no list + workflows on: unchanged");
  });
  assert.equal(uncheckableWriteRefusal("x"), null);
});

test("github_api: contents write to a protected path and unnamed-file writes refused", async () => {
  const { guard } = await import("../github-api.mjs");
  const { parseApiCall } = await import("../../worker/src/profiles.js");
  const env = { ALLOWED_OWNERS: "me" };
  const g = (a) => guard(parseApiCall(a), a, env);
  inCtx(["secrets/*"], () => {
    assert.match(String(g({ method: "PUT", path: "/repos/me/app/contents/secrets/k", body: {} })), /protected for this connection/);
    assert.match(String(g({ method: "PUT", path: "/repos/me/app/contents/Secrets/K", body: {} })), /protected for this connection/);
    assert.ok(g({ method: "PUT", path: "/repos/me/app/contents/secrets%2Fk", body: {} }), "encoded / is refused (older path rule)");
    assert.match(String(g({ method: "PUT", path: "/repos/me/app/contents/docs/../secrets/k", body: {} })), /protected|segments/, "refused either way");
    assert.match(String(g({ method: "POST", path: "/repos/me/app/git/refs", body: { ref: "refs/heads/x", sha: "a".repeat(40) } })), /protected paths/);
    assert.match(String(g({ method: "POST", path: "/repos/me/app/merge-upstream", body: { branch: "main" } })), /protected paths/);
    assert.equal(g({ method: "PUT", path: "/repos/me/app/contents/docs/a.md", body: {} }), null);
    assert.equal(g({ method: "GET", path: "/repos/me/app/contents/secrets/k" }), null, "reads are not affected");
    // review baOC02: GraphQL mutations (createCommitOnBranch) and template / fork copies are refused
    const gq = (graphql) => guard(parseApiCall({ graphql }), { graphql }, { ...env, API_GRAPHQL_WRITES: "on" });
    assert.match(String(gq("mutation { createCommitOnBranch(input: {}) { commit { oid } } }")), /GraphQL mutation is refused/);
    assert.equal(gq("query { viewer { login } }"), null, "GraphQL reads pass");
    assert.match(String(g({ method: "POST", path: "/repos/me/tpl/generate", body: { owner: "me", name: "n" } })), /protected paths/);
    assert.match(String(g({ method: "POST", path: "/repos/me/app/forks", body: {} })), /protected paths/);
  });
  assert.equal(g({ method: "PUT", path: "/repos/me/app/contents/secrets/k", body: {} }), null, "no list: unchanged");
});
