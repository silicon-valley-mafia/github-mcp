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

// ---------- real git: a branch already on the remote cannot carry guarded changes onto the target (review of #391) ----------
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { makeGitSessions } from "../git-sessions.mjs";
let hasGit = true;
try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { hasGit = false; }
const Gt = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8" }).trim();

test("G8 git_push / git_branch_transfer: guarded or workflow changes already on another remote branch are refused on the target", { skip: !hasGit && "git not installed" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g8-"));
  const bare = path.join(dir, "me", "r.git");
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  Gt(dir, "init", "--bare", bare);
  const seed = path.join(dir, "seed");
  Gt(dir, "init", seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
  Gt(seed, "add", "-A"); Gt(seed, "commit", "-m", "first"); Gt(seed, "push", bare, "main");
  // someone allowed to write code put these on other branches
  Gt(seed, "checkout", "-b", "evil");
  fs.mkdirSync(path.join(seed, "runner")); fs.writeFileSync(path.join(seed, "runner", "run.sh"), "echo pwn\n");
  Gt(seed, "add", "-A"); Gt(seed, "commit", "-m", "code"); Gt(seed, "push", bare, "evil");
  Gt(seed, "checkout", "-b", "wfb", "main");
  fs.mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true }); fs.writeFileSync(path.join(seed, ".github", "workflows", "x.yml"), "on: push\n");
  Gt(seed, "add", "-A"); Gt(seed, "commit", "-m", "wf"); Gt(seed, "push", bare, "wfb");
  const g = makeGitSessions({ token: "t0k3n-0000000", env: { ALLOWED_OWNERS: "me", PATH: process.env.PATH, GIT_ALLOW_PROTOCOL_TEST: "file" }, root: path.join(dir, "sessions"),
    remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git` });
  await runWithContext({ codeGuard: G("me/r:runner") }, async () => {
    const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
    for (const [br, re] of [["evil", /server code, guarded/], ["wfb", /workflow files are off limits/]]) {
      let r = await g.tools.git_run({ session_id, args: ["fetch", "origin", br] }); assert.equal(r.exit_code, 0, r.stderr);
      r = await g.tools.git_run({ session_id, args: ["reset", "--hard", "FETCH_HEAD"] }); assert.equal(r.exit_code, 0, r.stderr);
      await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" }), re, br);
      // An existing non-default tip is not an allowed base for a new ref.
      const fresh=`new-${br}`;
      await assert.rejects(g.tools.git_branch_transfer({owner:'me',repo:'r',source_repo:'r',source_branch:br,branch:fresh}),re);
      await assert.rejects(g.tools.git_push({session_id,owner:'me',repo:'r',branch:fresh}),re);
      assert.equal(Gt(dir,'--git-dir',bare,'branch','--list',fresh),'');
      const file=br==='wfb'?'.github/workflows/x.yml':'runner/run.sh';
      await g.tools.git_session_write({session_id,files:[{path:file,text:'changed locally\n'}]});
      for(const args of [['add','-A'],['commit','-m','local change']]) {
        const result=await g.tools.git_run({session_id,args});
        assert.equal(result.exit_code,0,result.stderr);
      }
      await assert.rejects(g.tools.git_push({session_id,owner:'me',repo:'r',branch:fresh+'-changed'}),re);
      assert.equal(Gt(dir,'--git-dir',bare,'branch','--list',fresh+'-changed'),'');
      await assert.rejects(g.tools.git_branch_transfer({ source_owner: "me", source_repo: "r", source_branch: br, owner: "me", repo: "r", branch: "main" }), re, "transfer " + br);
    }
    assert.equal(Gt(dir, "--git-dir", bare, "log", "--format=%s", "main"), "first", "main unchanged");
  });
  await runWithContext({ codeGuard: G("me/r:runner"), workflows: true }, async () => {
    const r = await g.tools.git_branch_transfer({ source_owner: "me", source_repo: "r", source_branch: "evil", owner: "me", repo: "r", branch: "main" });
    assert.ok(r.target, "allowed with workflow permission");
  });
  g.closeAll();
});
