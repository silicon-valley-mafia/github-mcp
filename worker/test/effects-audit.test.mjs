// Effect audit 2026-12-11: our level for each tool compared with GitHub's own annotations and with each other.
import test from "node:test";
import assert from "node:assert/strict";
import { baseEffect, effectOf, annotationsFor, riskyRepoSettings } from "../src/profiles.js";

test("tools GitHub marks read-only are reads here too (were refused to read-only connections)", () => {
  for (const t of ["ui_get", "find_duplicate", "issue_artifact_read", "pull_request_artifact_read"]) {
    assert.equal(baseEffect(t), "read", t);
    assert.equal(annotationsFor(t).readOnlyHint, true, t);
  }
});

test("writes whose delete is a method / action argument become destructive with it", () => {
  for (const [t, m] of [["issue_artifact_write", "delete"], ["pull_request_artifact_write", "delete"], ["label_write", "delete"],
    ["discussion_comment_write", "delete"], ["actions_run_trigger", "delete_workflow_run_logs"]]) {
    assert.equal(effectOf(t, { method: m }), "destructive", `${t} ${m}`);
    assert.equal(effectOf(t, { method: "create" }), "write", `${t} create`);
  }
});

test("repository settings that are hard to undo are destructive (update_repository and the raw PATCH)", () => {
  const risky = [{ visibility: "public" }, { visibility: "PUBLIC" }, { private: false }, { archived: true }, { name: "new-name" }];
  for (const b of risky) {
    assert.equal(effectOf("update_repository", { owner: "me", repo: "r", ...b }), "destructive", JSON.stringify(b));
    assert.equal(effectOf("github_api", { method: "PATCH", path: "/repos/me/r", body: b }), "destructive", JSON.stringify(b));
  }
  const fine = [{ description: "x" }, { visibility: "private" }, { private: true }, { archived: false }, { has_wiki: false },
    { name: "r" }, { name: "R" }, { default_branch: "main" }];
  for (const b of fine) {
    assert.equal(effectOf("update_repository", { owner: "me", repo: "r", ...b }), "write", JSON.stringify(b));
    assert.equal(effectOf("github_api", { method: "PATCH", path: "/repos/me/r", body: b }), "write", JSON.stringify(b));
  }
  // only the repository itself: other PATCH paths keep their level
  assert.equal(effectOf("github_api", { method: "PATCH", path: "/repos/me/r/issues/1", body: { name: "x", archived: true } }), "write");
  assert.equal(effectOf("github_api", { method: "GET", path: "/repos/me/r", body: { visibility: "public" } }), "read");
  assert.equal(riskyRepoSettings(null), false);
});
