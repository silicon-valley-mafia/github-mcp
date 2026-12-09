import test from "node:test";
import assert from "node:assert/strict";
import { pushWasNoOp } from "../git-sessions.mjs";

// Live 2026-12-09: a push that sent nothing answered pushed: true. Real git output (git push --porcelain).
test("pushWasNoOp: only when every ref is up to date", () => {
  const upToDate = "To https://github.com/o/r.git\n=\tHEAD:refs/heads/feature/x\t[up to date]\nDone\n";
  const ff = "To https://github.com/o/r.git\n \tHEAD:refs/heads/feature/x\tf8512f4..18398be\nDone\n";
  const newRef = "To https://github.com/o/r.git\n*\tHEAD:refs/heads/new\t[new branch]\nDone\n";
  const mixed = "To https://github.com/o/r.git\n=\tHEAD:refs/heads/main\t[up to date]\n*\trefs/tags/v1:refs/tags/v1\t[new tag]\nDone\n";
  assert.equal(pushWasNoOp(upToDate), true);
  assert.equal(pushWasNoOp(ff), false);
  assert.equal(pushWasNoOp(newRef), false);
  assert.equal(pushWasNoOp(mixed), false, "a new tag is a real push");
  assert.equal(pushWasNoOp(""), false, "no report: do not claim no-op");
  assert.equal(pushWasNoOp(undefined), false);
});
