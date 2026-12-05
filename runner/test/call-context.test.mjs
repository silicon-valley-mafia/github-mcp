// TODO #122: the Worker marks a call with x-mcp-workflows: 1 when its connection may write .github/workflows/; the
// runner's guards (checkWritePath, github_api contents, git_push / git_branch_transfer) follow that per call.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { withCallContext, runWithContext, workflowsAllowed, contextFromHeaders } from "../call-context.mjs";
import { checkWritePath } from "../aggregator.mjs";
import { guard } from "../github-api.mjs";
import { parseApiCall } from "../../worker/src/profiles.js";
import { makeGitSessions } from "../git-sessions.mjs";

test("contextFromHeaders: only the exact value 1 turns workflows on", () => {
  assert.equal(contextFromHeaders({ "x-mcp-workflows": "1" }).workflows, true);
  for (const v of [undefined, "", "0", "true", "yes", "11"]) assert.equal(contextFromHeaders({ "x-mcp-workflows": v }).workflows, false, String(v));
  assert.equal(workflowsAllowed(), false, "outside any call: off");
});

test("checkWritePath: workflows refused by default, allowed in a marked call; .git never", () => {
  assert.throws(() => checkWritePath(".github/workflows/x.yml"), /refused path.*workflow files are off limits for this connection/);
  assert.throws(() => checkWritePath(".GITHUB/Workflows/x.yml"), /refused/);
  runWithContext({ workflows: true }, () => {
    checkWritePath(".github/workflows/x.yml");
    assert.throws(() => checkWritePath(".git/config"), /\.git is off limits/);
    assert.throws(() => checkWritePath("a/../b"), /refused/);
  });
  runWithContext({ workflows: false }, () => assert.throws(() => checkWritePath(".github/workflows/x.yml"), /refused/));
});

test("github_api guard: contents writes to workflows follow the call's context", () => {
  const env = { ALLOWED_OWNERS: "me" };
  const g = (args) => guard(parseApiCall(args), args, env);
  const put = { method: "PUT", path: "/repos/me/r/contents/.github/workflows/x.yml" };
  assert.match(g(put), /refused: workflow files are off limits/);
  runWithContext({ workflows: true }, () => {
    assert.equal(g(put), null);
    assert.match(g({ method: "PUT", path: "/repos/me/r/contents/.git/config" }), /\.git are off limits/);
  });
});

test("withCallContext: concurrent requests each keep their own setting across awaits", async () => {
  const seen = {};
  const h = withCallContext(async (req) => {
    await new Promise((r) => setTimeout(r, req.delay));
    seen[req.name] = workflowsAllowed();
    await Promise.resolve();
    seen[req.name + "2"] = workflowsAllowed();
  });
  await Promise.all([
    h({ name: "on", delay: 20, headers: { "x-mcp-workflows": "1" } }),
    h({ name: "off", delay: 5, headers: {} }),
    h({ name: "on2x", delay: 1, headers: { "x-mcp-workflows": "1" } }),
  ]);
  assert.deepEqual(seen, { on: true, on2: true, off: false, off2: false, on2x: true, on2x2: true });
  assert.equal(workflowsAllowed(), false, "nothing leaks out");
});

test("server.mjs wires the context innermost (inside the queue, so a queued call keeps its own setting)", () => {
  const src = fs.readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(src, /withQueue\(withCallContext\(\(req, res\) => h\.http\(req, res\)\), queue\)/);
});

let hasGit = true;
try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { hasGit = false; }
const G = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8" }).trim();

test("real git: git_push of a workflow commit - refused by default, pushed in a marked call", { skip: !hasGit && "git not installed" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-"));
  const bare = path.join(dir, "me", "r.git");
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  G(dir, "init", "--bare", bare);
  const seed = path.join(dir, "seed");
  G(dir, "init", seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "first");
  G(seed, "push", bare, "main");
  const g = makeGitSessions({ token: "t0k3n-0000000", env: { ALLOWED_OWNERS: "me", PATH: process.env.PATH, GIT_ALLOW_PROTOCOL_TEST: "file" },
    root: path.join(dir, "sessions"), remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git` });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  await g.tools.git_session_write({ session_id, files: [{ path: ".github/workflows/x.yml", text: "on: push\n" }] });
  await g.tools.git_run({ session_id, args: ["add", "-A"] });
  await g.tools.git_run({ session_id, args: ["commit", "-m", "wf"] });
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "wf" }), /workflow files are off limits/);
  const p = await runWithContext({ workflows: true }, () => g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "wf" }));
  assert.equal(p.pushed, true);
  assert.equal(G(dir, "--git-dir", bare, "show", "wf:.github/workflows/x.yml"), "on: push");
  await g.tools.git_session_close({ session_id });
  fs.rmSync(dir, { recursive: true, force: true });
});
