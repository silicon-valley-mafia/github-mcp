import test from "node:test";
import assert from "node:assert/strict";
import { baseEffect, effectOf, normalizeProfile, toolVisible, checkCall } from "../src/profiles.js";

test("git tools: open/close are read, writing files is write (git_run: by command), push is write, force_with_lease is destructive", () => {
  for (const t of ["git_session_open", "git_session_close"]) assert.equal(baseEffect(t), "read", t);
  assert.equal(baseEffect("git_session_write"), "write");
  assert.equal(effectOf("git_run", { args: ["status"] }), "read");
  assert.equal(effectOf("git_push", { branch: "main" }), "write");
  assert.equal(effectOf("git_push", { branch: "main", force_with_lease: true }), "destructive");
  const ro = normalizeProfile({ tier: "read-only" });
  assert.equal(toolVisible(ro, "git_run"), true);
  assert.equal(toolVisible(ro, "git_push"), false);
});

test("git_push: tier, repos, write branches, tags, protected paths", () => {
  const a = { session_id: "x", owner: "me", repo: "r", branch: "dev" };
  assert.equal(checkCall(normalizeProfile({ tier: "read-only" }), "git_push", a).code, "tier_too_low");
  assert.equal(checkCall(normalizeProfile({ tier: "read-write" }), "git_push", a).ok, true);
  assert.equal(checkCall(normalizeProfile({ tier: "read-write" }), "git_push", { ...a, force_with_lease: true }).code, "tier_too_low");
  assert.equal(checkCall(normalizeProfile({ tier: "full" }), "git_push", { ...a, force_with_lease: true }).ok, true);
  assert.equal(checkCall(normalizeProfile({ tier: "full", repos: ["me/other"] }), "git_push", a).code, "repo_not_allowed");
  assert.equal(checkCall(normalizeProfile({ tier: "full", repos: ["me/other"] }), "git_session_open", { owner: "me", repo: "r" }).code, "repo_not_allowed");
  const wb = normalizeProfile({ tier: "full", write_branches: ["dev"] });
  assert.equal(checkCall(wb, "git_push", a).ok, true);
  assert.equal(checkCall(wb, "git_push", { ...a, branch: "main" }).code, "branch_not_allowed");
  assert.equal(checkCall(wb, "git_push", { ...a, tags: ["v1"] }).code, "branch_not_allowed");
  assert.equal(checkCall(wb, "git_push", { session_id: "x", owner: "me", repo: "r" }).code, "branch_not_allowed", "branch must be named");
  assert.equal(checkCall(normalizeProfile({ tier: "full", deny_paths: ["secret/*"] }), "git_push", a).code, "path_denied");
  assert.equal(checkCall(normalizeProfile({ tier: "full", deny_paths: ["secret/*"] }), "git_run", { session_id: "x", args: ["status"] }).ok, true);
});
