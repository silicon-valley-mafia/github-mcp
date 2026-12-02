import test from "node:test";
import assert from "node:assert/strict";
import { baseEffect, effectOf, reposOf, checkCall, normalizeProfile } from "../src/profiles.js";

// TODO-6 #100: git_branch_transfer writes the target branch (a move also deletes the source branch);
// git_session_open extra_sources reads other repositories.
const P = (x) => normalizeProfile(x);
const copy = { source_owner: "me", source_repo: "s", source_branch: "feat", owner: "me", repo: "t", branch: "feat-in" };
const move = { ...copy, delete_source: true };

test("git_branch_transfer: copy = write, move = destructive; both repositories are checked", () => {
  assert.equal(baseEffect("git_branch_transfer"), "write");
  assert.equal(effectOf("git_branch_transfer", copy), "write");
  assert.equal(effectOf("git_branch_transfer", move), "destructive");
  assert.deepEqual(reposOf("git_branch_transfer", copy), ["me/t", "me/s"]);
  assert.equal(checkCall(P({ tier: "read-only" }), "git_branch_transfer", copy).code, "tier_too_low");
  assert.equal(checkCall(P({ tier: "read-write" }), "git_branch_transfer", copy).ok, true);
  assert.equal(checkCall(P({ tier: "read-write" }), "git_branch_transfer", move).code, "tier_too_low");
  assert.equal(checkCall(P({ tier: "full" }), "git_branch_transfer", move).ok, true);
  assert.equal(checkCall(P({ tier: "read-write", repos: ["me/t"] }), "git_branch_transfer", copy).code, "repo_not_allowed");
  assert.equal(checkCall(P({ tier: "read-write", repos: ["me/t", "me/s"] }), "git_branch_transfer", copy).ok, true);
});

test("git_branch_transfer: write branches cover the target (default = source_branch) and, for a move, the source", () => {
  const rw = (wb) => P({ tier: "full", write_branches: wb });
  assert.equal(checkCall(rw(["feat-in"]), "git_branch_transfer", copy).ok, true);
  assert.equal(checkCall(rw(["other"]), "git_branch_transfer", copy).code, "branch_not_allowed");
  const noBranch = { ...copy }; delete noBranch.branch;
  assert.equal(checkCall(rw(["feat"]), "git_branch_transfer", noBranch).ok, true, "target defaults to source_branch");
  assert.equal(checkCall(rw(["feat-in"]), "git_branch_transfer", move).code, "branch_not_allowed", "a move deletes feat");
  assert.equal(checkCall(rw(["feat-in", "feat"]), "git_branch_transfer", move).ok, true);
  assert.equal(checkCall(P({ tier: "full", deny_paths: ["secret/*"] }), "git_branch_transfer", copy).code, "path_denied");
});

test("git_session_open: extra_sources must be on the repo list", () => {
  const open = { owner: "me", repo: "t", extra_sources: [{ owner: "me", repo: "s" }] };
  assert.equal(effectOf("git_session_open", open), "read");
  assert.deepEqual(reposOf("git_session_open", open), ["me/t", "me/s"]);
  assert.equal(checkCall(P({ tier: "read-only", repos: ["me/t"] }), "git_session_open", open).code, "repo_not_allowed");
  assert.equal(checkCall(P({ tier: "read-only", repos: ["me/t", "me/s"] }), "git_session_open", open).ok, true);
  assert.equal(checkCall(P({ tier: "read-only" }), "git_session_open", open).ok, true);
});
