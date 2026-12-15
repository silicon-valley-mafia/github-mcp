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

test("isCopyCall: GraphQL and reads are never copies", () => {
  assert.equal(isCopyCall("github_api", { graphql: "query { viewer { login } }" }), false);
  assert.equal(isCopyCall("github_api", { method: "GET", path: "/repos/me/app/forks" }), false);
  assert.equal(isCopyCall("create_repository", { name: "x" }), false);
  assert.equal(isCopyCall("github_api", { method: "POST", path: "/repos/me/app/forks" }), true);
});
