// e2e-tools 48321443520 (2026-12-09): patch_text right after commit_files on the same branch read the previous commit
// (GitHub read-after-write lag) and failed "old text found 0 time(s)". commitChanges now remembers its own writes.
import test from "node:test";
import assert from "node:assert/strict";
import { freshHead, noteHead, _resetRecentHeads, recentHeadStats } from "../aggregator.mjs";

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
function gh(status) {
  const calls = [];
  const f = async (method, url) => {
    calls.push(url);
    if (status instanceof Error) throw status;
    return { status: 200, data: { status } };
  };
  f.calls = calls;
  return f;
}

test("freshHead: no record or same sha -> what GitHub said, no extra call", async () => {
  _resetRecentHeads();
  const g = gh("ahead");
  assert.equal(await freshHead(g, "me", "r", "main", A), A);
  noteHead("me", "r", "main", A);
  assert.equal(await freshHead(g, "me", "r", "main", A), A);
  assert.equal(g.calls.length, 0);
});

test("freshHead: our commit ahead of a lagging read -> ours; someone wrote after us -> theirs", async () => {
  _resetRecentHeads();
  noteHead("Me", "R", "main", B);
  const lag = gh("ahead");
  assert.equal(await freshHead(lag, "me", "r", "main", A), B, "owner / repo case does not matter");
  assert.deepEqual(lag.calls, [`/repos/me/r/compare/${A}...${B}`]);
  assert.equal(recentHeadStats.lag_fixed, 1);
  assert.equal(await freshHead(gh("behind"), "me", "r", "main", C), C);
  assert.equal(await freshHead(gh("diverged"), "me", "r", "main", C), C);
  assert.equal(await freshHead(gh(new Error("GitHub API 502")), "me", "r", "main", A), A, "compare failing -> what GitHub said");
  assert.equal(await freshHead(gh("ahead"), "me", "r", "other-branch", A), A, "other branch: no record");
});

// agent review 2026-12-13: "Feature" and "feature" are different branches; one must never lend its head to the other.
test("freshHead: branch name case matters (owner / repo case does not)", async () => {
  _resetRecentHeads();
  noteHead("me", "r", "feature", B);
  const g = gh("ahead");
  assert.equal(await freshHead(g, "me", "r", "Feature", A), A, "other branch's head must not be used as the parent");
  assert.equal(g.calls.length, 0);
  assert.equal(await freshHead(g, "ME", "R", "feature", A), B, "same branch, owner / repo in other case -> ours");
});

test("freshHead: a record older than 60 s is ignored", async () => {
  _resetRecentHeads();
  noteHead("me", "r", "main", B, 1000);
  const g = gh("ahead");
  assert.equal(await freshHead(g, "me", "r", "main", A, 1000 + 61000), A);
  assert.equal(g.calls.length, 0);
});
