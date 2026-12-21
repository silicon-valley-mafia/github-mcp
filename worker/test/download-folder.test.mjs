import test from "node:test";
import assert from "node:assert/strict";
import { baseEffect, effectOf, reposOf, checkCall, normalizeProfile, annotationsFor } from "../src/profiles.js";
import { PREFIX_CORE } from "../src/listing.js";

// TODO-6 #101: download_folder is a read; with save_to it writes ONE file to save_to (repo, branch, path).
const P = (x) => normalizeProfile(x);
const dl = { owner: "me", repo: "r", path: "docs" };
const save = { ...dl, save_to: { owner: "me", repo: "art", branch: "dl", path: "z/docs.zip" } };

test("download_folder: read by default, write with save_to, listed directly", () => {
  assert.equal(baseEffect("download_folder"), "read");
  // A static hint cannot promise read-only for a tool that accepts save_to.
  assert.equal(annotationsFor('download_folder').readOnlyHint, false);
  assert.equal(annotationsFor('download_folder').idempotentHint, false);
  assert.equal(effectOf("download_folder", dl), "read");
  assert.equal(effectOf("download_folder", save), "write");
  assert.ok(PREFIX_CORE.includes("download_folder"));
});

test("download_folder: tier and repo list cover the save_to target", () => {
  assert.deepEqual(reposOf("download_folder", save), ["me/r", "me/art"]);
  assert.equal(checkCall(P({ tier: "read-only" }), "download_folder", dl).ok, true);
  assert.equal(checkCall(P({ tier: "read-only" }), "download_folder", save).code, "tier_too_low");
  assert.equal(checkCall(P({ tier: "read-write" }), "download_folder", save).ok, true);
  assert.equal(checkCall(P({ tier: "read-write", repos: ["me/r"] }), "download_folder", save).code, "repo_not_allowed");
  assert.equal(checkCall(P({ tier: "read-write", repos: ["me/*"] }), "download_folder", save).ok, true);
});

test("download_folder: write branches and protected paths judge save_to, not the folder being read", () => {
  assert.equal(checkCall(P({ tier: "read-write", write_branches: ["dl"] }), "download_folder", { ...save, ref: "main" }).ok, true);
  assert.equal(checkCall(P({ tier: "read-write", write_branches: ["main"] }), "download_folder", { ...save, ref: "main" }).code, "branch_not_allowed");
  assert.equal(checkCall(P({ tier: "read-write", deny_paths: ["docs*"] }), "download_folder", save).ok, true);
  assert.equal(checkCall(P({ tier: "read-write", deny_paths: ["z/*"] }), "download_folder", save).code, "path_denied");
  assert.equal(checkCall(P({ tier: "read-only", deny_paths: ["docs*"] }), "download_folder", dl).ok, true);
});
