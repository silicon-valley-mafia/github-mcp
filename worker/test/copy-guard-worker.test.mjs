// 2026-12-15 option copy_needs_workflows (default off = allowed as before): forks, repositories made from a template
// and fork syncs need workflow writes ON when the option is on; the runner gets x-mcp-copy-guard: 1 as a second check.
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProfile, checkCall, copyGuardHeader, isCopyCall, parseOnOff } from "../src/profiles.js";

const P = (x) => normalizeProfile({ tier: "full", ...x });
const CALLS = [
  ["github_api", { method: "POST", path: "/repos/me/app/forks", body: {} }],
  ["github_api", { method: "POST", path: "/repos/me/tpl/generate", body: { owner: "me", name: "n" } }],
  ["github_api", { method: "POST", path: "/repos/me/app/merge-upstream", body: { branch: "main" } }],
  ["fork_repository", { owner: "me", repo: "app" }],
  ["create_repository_from_template", { template_owner: "me", template_repo: "tpl", name: "n" }],
  ["gh_run", { owner: "me", repo: "app", args: ["repo", "sync", "me/app"] }],
];

test("default: the option is off and every copy passes as before", () => {
  const p = P({});
  assert.equal(p.copy_needs_workflows, false);
  for (const [tool, a] of CALLS) assert.equal(checkCall(p, tool, a).ok, true, tool + " " + (a.path || ""));
  assert.equal(copyGuardHeader(p), "");
});

test("parseOnOff: only clear yes values switch it on", () => {
  for (const v of [true, 1, "true", "on", "yes", " ON ", "1"]) assert.equal(parseOnOff(v), true, String(v));
  for (const v of [false, 0, "", "off", "no", null, undefined, "maybe", {}]) assert.equal(parseOnOff(v), false, String(v));
});

test("option on + workflows off / listed: every copy refused (workflow_not_allowed); other writes pass", () => {
  for (const wf of ["off", ["me/app"]]) {
    const p = P({ copy_needs_workflows: true, workflow_writes: wf });
    for (const [tool, a] of CALLS) {
      const v = checkCall(p, tool, a);
      assert.equal(v.ok, false, tool + " " + (a.path || ""));
      assert.equal(v.code, "workflow_not_allowed");
      assert.match(v.reason, /copies need workflow writes/);
    }
    assert.equal(checkCall(p, "github_api", { method: "GET", path: "/repos/me/app/forks" }).ok, true, "listing forks is a read");
    assert.equal(checkCall(p, "github_api", { method: "POST", path: "/repos/me/app/issues", body: { title: "t" } }).ok, true);
    assert.equal(checkCall(p, "gh_run", { owner: "me", repo: "app", args: ["repo", "view", "me/app"] }).ok, true);
    assert.equal(copyGuardHeader(p), "1");
  }
});

test("option on + workflows ON: copies pass; Lock code turns the runner header back on", () => {
  const p = P({ copy_needs_workflows: "on", workflow_writes: "on" });
  for (const [tool, a] of CALLS) assert.equal(checkCall(p, tool, a).ok, true, tool);
  assert.equal(copyGuardHeader(p), "");
  assert.equal(copyGuardHeader(p, true), "1", "Lock code = workflows off for everyone");
  // the Worker passes a profile with workflow_writes "off" while Lock code is in force
  assert.equal(checkCall({ ...p, workflow_writes: "off" }, "fork_repository", { owner: "me", repo: "app" }).code, "workflow_not_allowed");
});

test("baOC02 round 1: GraphQL template copies are copies (aliases too); other mutations and queries are not", () => {
  const p = P({ copy_needs_workflows: true });
  const m = (q) => ({ graphql: q });
  for (const q of ["mutation { cloneTemplateRepository(input: {repositoryId: \"R\", name: \"n\", ownerId: \"O\", visibility: PRIVATE}) { repository { id } } }",
    "mutation M { x: cloneTemplateRepository(input: $i) { clientMutationId } }"]) {
    assert.equal(isCopyCall("github_api", m(q)), true, q);
    const v = checkCall(p, "github_api", m(q));
    assert.equal(v.ok, false);
    assert.equal(v.code, "workflow_not_allowed");
    assert.match(v.reason, /GraphQL mutation/);
  }
  // round 7: EVERY mutation counts (enqueuePullRequest ... a name list is never complete), like full_app
  for (const q of ["mutation { addStar(input: {starrableId: \"x\"}) { clientMutationId } }", "mutation { enqueuePullRequest(input: $i) { clientMutationId } }"]) {
    assert.equal(isCopyCall("github_api", m(q)), true, q);
    assert.equal(checkCall(p, "github_api", m(q)).code, "workflow_not_allowed", q);
  }
  assert.equal(isCopyCall("github_api", m("query { viewer { login } }")), false);
  assert.equal(checkCall(P({}), "github_api", m("mutation { enqueuePullRequest(input: $i) { clientMutationId } }")).code !== "workflow_not_allowed", true, "option off: unchanged");
  assert.equal(checkCall(P({ copy_needs_workflows: true, workflow_writes: "on" }), "github_api", m("mutation { cloneTemplateRepository(input: $i) { clientMutationId } }")).ok, true);
});

test("baOC02 round 1: presets keep the option; switching it off counts as widening", async () => {
  const { PRESET_FIELDS, presetFields, applyPreset, wideningChanges } = await import("../src/admin-status.js");
  assert.ok(PRESET_FIELDS.includes("copy_needs_workflows"));
  assert.equal(presetFields(P({ copy_needs_workflows: true })).copy_needs_workflows, true);
  assert.equal(applyPreset({ copy_needs_workflows: false }, { copy_needs_workflows: true }).copy_needs_workflows, true);
  assert.equal(applyPreset({ copy_needs_workflows: true }, { tier: "read-write" }).copy_needs_workflows, true, "a preset without it keeps the current value");
  const T = ["read-only", "read-write", "full"];
  assert.ok(wideningChanges(P({ copy_needs_workflows: true }), P({}), T).some((x) => /copies need workflow writes: on -> off/.test(x)));
  assert.ok(!wideningChanges(P({}), P({ copy_needs_workflows: true }), T).some((x) => /copies/.test(x)), "switching it on narrows");
});

test("baOC02 round 2: a security advisory's temporary private fork is a copy (github_api + full_app rule)", () => {
  const a = { method: "POST", path: "/repos/me/app/security-advisories/GHSA-xxxx-yyyy-zzzz/forks" };
  assert.equal(isCopyCall("github_api", a), true);
  const v = checkCall(P({ copy_needs_workflows: true }), "github_api", a);
  assert.equal(v.code, "workflow_not_allowed");
  assert.equal(checkCall(P({}), "github_api", a).ok, true, "option off: unchanged");
  assert.equal(isCopyCall("github_api", { method: "GET", path: "/repos/me/app/security-advisories/GHSA-x/forks" }), false);
});

test("baOC02 round 3: a source import (PUT / PATCH /import) is a copy; reading its status is not", () => {
  for (const method of ["PUT", "PATCH"]) {
    const a = { method, path: "/repos/me/app/import", body: { vcs_url: "https://example.com/x.git" } };
    assert.equal(isCopyCall("github_api", a), true, method);
    assert.equal(checkCall(P({ copy_needs_workflows: true }), "github_api", a).code, "workflow_not_allowed", method);
  }
  assert.equal(isCopyCall("github_api", { method: "GET", path: "/repos/me/app/import" }), false);
  assert.equal(isCopyCall("github_api", { method: "PATCH", path: "/repos/me/app/import/lfs" }), false, "LFS preference only");
});

test("baOC02 round 4: pull request branch updates, GraphQL merges and migrations are copies", () => {
  const p = P({ copy_needs_workflows: true });
  assert.equal(checkCall(p, "github_api", { method: "PUT", path: "/repos/me/app/pulls/3/update-branch", body: {} }).code, "workflow_not_allowed");
  assert.equal(checkCall(p, "update_pull_request_branch", { owner: "me", repo: "app", pullNumber: 3 }).code, "workflow_not_allowed");
  for (const f of ["mergePullRequest", "enablePullRequestAutoMerge", "updatePullRequestBranch", "mergeBranch", "startRepositoryMigration", "startOrganizationMigration"]) {
    assert.equal(isCopyCall("github_api", { graphql: `mutation { ${f}(input: $i) { clientMutationId } }` }), true, f);
  }
  assert.equal(checkCall(P({}), "update_pull_request_branch", { owner: "me", repo: "app", pullNumber: 3 }).ok, true, "option off: unchanged");
  assert.equal(isCopyCall("github_api", { method: "GET", path: "/repos/me/app/pulls/3" }), false);
});

test("baOC02 round 5: percent-encoded path segments are matched too (copy option + protected paths)", async () => {
  const { decodedPath, pathMatches, COPY_API_RE } = await import("../src/profiles.js");
  assert.equal(decodedPath("/repos/me/app/pulls/%34%30%39/update-branch"), "/repos/me/app/pulls/409/update-branch");
  assert.equal(decodedPath("/repos/me/app/pulls/%2534/update-branch"), "/repos/me/app/pulls/4/update-branch", "double encoded");
  assert.equal(decodedPath("/a/%E0%A4%A"), "/a/%E0%A4%A", "malformed: raw");
  assert.ok(pathMatches(COPY_API_RE, "/repos/me/app/%66orks"));
  const p = P({ copy_needs_workflows: true });
  for (const path of ["/repos/me/app/pulls/%34%30%39/update-branch", "/repos/me/app/%66orks", "/repos/me/app/merge%2Dupstream"]) {
    assert.equal(checkCall(p, "github_api", { method: "POST", path, body: {} }).code, "workflow_not_allowed", path);
  }
  const d = P({ deny_paths: ["secrets/*"] });
  assert.equal(checkCall(d, "github_api", { method: "PUT", path: "/repos/me/app/pulls/%34%32/merge", body: {} }).code, "path_denied", "protected paths: encoded merge refused like the plain one");
  // round 6: every copy route counts as "changes files it does not name" for protected paths
  for (const path of ["/repos/me/app/import", "/repos/me/app/security-advisories/GHSA-x/forks", "/repos/me/app/pulls/3/update-branch"]) {
    assert.equal(checkCall(d, "github_api", { method: "PUT", path, body: {} }).code, "path_denied", path);
  }
});

test("isCopyCall: GraphQL and reads are never copies", () => {
  assert.equal(isCopyCall("github_api", { graphql: "query { viewer { login } }" }), false);
  assert.equal(isCopyCall("github_api", { method: "GET", path: "/repos/me/app/forks" }), false);
  assert.equal(isCopyCall("create_repository", { name: "x" }), false);
  assert.equal(isCopyCall("github_api", { method: "POST", path: "/repos/me/app/forks" }), true);
});
