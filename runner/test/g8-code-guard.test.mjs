// G8 (owner yes 2026-12-14): the server's own code folders (runner/, scripts/, worker/ of the server repository) are
// guarded like .github/workflows/ in the runner's own tools: file writes, github_api contents writes, git_push and
// merges / ref moves (workflowsSig).
import test from "node:test";
import assert from "node:assert/strict";
import { runWithContext, contextFromHeaders, parseCodeGuard, defaultCodeGuardSpec, guardedCodeDir, isGuardedPath, _resetCodeGuard, CODE_GUARD_HEADER } from "../call-context.mjs";
import { checkWritePath } from "../aggregator.mjs";
import { workflowsSig } from "../workflow-guard.mjs";

const G = (spec) => parseCodeGuard(spec);

test("G8 parse: owner/repo:dirs; bare repo = runner,scripts,worker; off; bad entries dropped, the rest kept", () => {
  assert.deepEqual([...G("Me/Srv:runner, scripts/").get("me/srv")], ["runner", "scripts"]);
  assert.deepEqual([...G("me/srv").get("me/srv")], ["runner", "scripts", "worker"]);
  assert.equal(G("off").size, 0);
  assert.equal(G("").size, 0);
  const m = G("bad repo:x;me/srv:../x,ok;a/b:");
  assert.deepEqual([...m.keys()], ["me/srv"]);
  assert.deepEqual([...m.get("me/srv")], ["ok"]);
  assert.equal(defaultCodeGuardSpec({ GITHUB_REPOSITORY: "o/github-mcp" }), "o/github-mcp:runner,scripts,worker");
  assert.equal(defaultCodeGuardSpec({ CODE_GUARD: "x/y:a", GITHUB_REPOSITORY: "o/github-mcp" }), "x/y:a");
  assert.equal(defaultCodeGuardSpec({}), "off");
  assert.equal(contextFromHeaders({ [CODE_GUARD_HEADER]: "off" }).codeGuard.size, 0);
  assert.equal("codeGuard" in contextFromHeaders({}), false, "no header = env default");
});

test("G8 checkWritePath: guarded folders refused without workflow permission, allowed with it; other repos / folders untouched", () => {
  const ctx = { codeGuard: G("me/srv:runner,scripts,worker") };
  runWithContext(ctx, () => {
    for (const p of ["runner/run.sh", "Scripts/x.sh", "worker/src/index.js"]) {
      assert.throws(() => checkWritePath(p, "me", "srv"), /server code, guarded like workflow files/, p);
      assert.throws(() => checkWritePath(p, "ME", "SRV"), /guarded/, "case-insensitive repo " + p);
    }
    for (const [p, o, r] of [["runner/run.sh", "me", "other"], ["docs/a.md", "me", "srv"], ["runnerx/a", "me", "srv"], ["runner", "me", "srv"]]) {
      assert.doesNotThrow(() => checkWritePath(p, o, r), p + " " + o + "/" + r);
    }
    assert.doesNotThrow(() => checkWritePath("runner/run.sh"), "no repo given = fast path only (commitChanges checks again with the repo)");
    assert.equal(isGuardedPath("me", "srv", ".github/workflows/x.yml"), true);
    assert.equal(guardedCodeDir("me", "srv", "worker/a"), "worker");
  });
  runWithContext({ ...ctx, workflows: true }, () => assert.doesNotThrow(() => checkWritePath("runner/run.sh", "me", "srv")));
  runWithContext({ codeGuard: G("off") }, () => assert.doesNotThrow(() => checkWritePath("runner/run.sh", "me", "srv")));
});

test("G8 outside a Worker call: env default <GITHUB_REPOSITORY>:runner,scripts,worker", () => {
  const was = process.env.GITHUB_REPOSITORY, wasCg = process.env.CODE_GUARD;
  try {
    delete process.env.CODE_GUARD;
    process.env.GITHUB_REPOSITORY = "me/srv";
    _resetCodeGuard();
    runWithContext({}, () => assert.throws(() => checkWritePath("scripts/a.sh", "me", "srv"), /guarded/));
  } finally {
    if (was === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = was;
    if (wasCg !== undefined) process.env.CODE_GUARD = wasCg;
    _resetCodeGuard();
  }
});

test("G8 workflowsSig: in a guarded repository the code folders are part of the signature (merges / ref moves)", async () => {
  const trees = { c1: [{ path: "runner", type: "tree", sha: "R1" }, { path: "docs", type: "tree", sha: "D1" }], c2: [{ path: "runner", type: "tree", sha: "R2" }, { path: "docs", type: "tree", sha: "D1" }], c3: [{ path: "runner", type: "tree", sha: "R1" }, { path: "docs", type: "tree", sha: "D9" }] };
  const gh = async (method, url) => {
    const m = /\/git\/trees\/(.+)$/.exec(url);
    return { status: 200, data: { tree: trees[decodeURIComponent(m[1])] } };
  };
  await runWithContext({ codeGuard: G("me/srv:runner") }, async () => {
    const [a, b, c] = [await workflowsSig(gh, "me", "srv", "c1"), await workflowsSig(gh, "me", "srv", "c2"), await workflowsSig(gh, "me", "srv", "c3")];
    assert.notEqual(a, b, "runner/ changed -> different signature (refused without workflow permission)");
    assert.equal(a, c, "only docs/ changed -> same signature (allowed)");
    assert.equal(await workflowsSig(gh, "me", "other", "c1"), await workflowsSig(gh, "me", "other", "c2"), "other repositories: workflows only");
  });
});
