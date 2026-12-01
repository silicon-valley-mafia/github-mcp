import test from "node:test";
import assert from "node:assert/strict";
import { baseEffect, effectOf, annotationsFor, normalizeProfile, checkCall } from "../src/profiles.js";

test("actions_cleanup: destructive tool, but a dry run (the default) only reads", () => {
  assert.equal(baseEffect("actions_cleanup"), "destructive");
  assert.equal(annotationsFor("actions_cleanup").destructiveHint, true);
  assert.equal(effectOf("actions_cleanup", {}), "read");
  assert.equal(effectOf("actions_cleanup", { dry_run: true }), "read");
  assert.equal(effectOf("actions_cleanup", { dry_run: false }), "destructive");
  const ro = normalizeProfile({ tier: "read-only", enabled: true });
  const rw = normalizeProfile({ tier: "read-write", enabled: true });
  const full = normalizeProfile({ tier: "full", enabled: true });
  const args = { owner: "o", repo: "r", confirm: "o/r" };
  assert.equal(checkCall(ro, "actions_cleanup", args).ok, true);
  assert.equal(checkCall(ro, "actions_cleanup", { ...args, dry_run: false }).ok, false);
  assert.equal(checkCall(rw, "actions_cleanup", { ...args, dry_run: false }).ok, false);
  assert.equal(checkCall(full, "actions_cleanup", { ...args, dry_run: false }).ok, true);
});
