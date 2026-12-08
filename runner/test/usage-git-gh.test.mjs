// #160 gap: git sessions and gh_run talk to GitHub themselves (not through pool.fetch), so they are counted as
// "<source>/git" (one per network git command) and "<source>/gh" (one per gh run) in the call's src/gh fields.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWithContext, callRequests } from "../call-context.mjs";
import { makeGitSessions, isNetworkGit } from "../git-sessions.mjs";
import { makeGhCli } from "../gh-cli.mjs";

const ENV = { ALLOWED_OWNERS: "me", PATH: process.env.PATH };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const names = { "tok-primary": "primary", "tok-app": "app" };
const sourceOf = (t) => names[t] || null;

test("isNetworkGit: remote commands only, options before the command skipped", () => {
  for (const a of [["clone", "x"], ["fetch", "origin"], ["push", "--porcelain", "origin"], ["pull"], ["ls-remote", "origin"],
    ["lfs", "push", "origin", "HEAD"], ["lfs", "fetch"], ["-c", "a=b", "fetch", "origin"], ["-C", "dir", "push"]]) assert.equal(isNetworkGit(a), true, a.join(" "));
  for (const a of [["status"], ["commit", "-m", "push"], ["log", "fetch"], ["lfs", "track", "*.bin"], ["lfs", "version"], ["-c", "fetch=1", "status"], [], null])
    assert.equal(isNetworkGit(a), false, JSON.stringify(a));
});

test("git session: clone + fetch counted as <source>/git, local commands not", async () => {
  let tok = "tok-primary";
  const exec = async (args, o) => {
    const i = args.indexOf("clone");
    if (i >= 0) fs.mkdirSync(args[args.length - 1], { recursive: true });
    if (args.includes("lfs") && args.includes("version")) return { code: 1, stdout: "", stderr: "" };
    return { code: 0, stdout: "abc123\n", stderr: "" };
  };
  const g = makeGitSessions({ token: () => tok, env: ENV, root: tmp("ugs-"), exec, sourceOf });
  await runWithContext({ requests: {} }, async () => {
    const s = await g.tools.git_session_open({ owner: "me", repo: "r" });
    await g.tools.git_run({ session_id: s.session_id, args: ["status"] });
    await g.tools.git_run({ session_id: s.session_id, args: ["log", "-1"] });
    tok = "tok-app";
    await g.tools.git_run({ session_id: s.session_id, args: ["fetch", "origin", "main"] });
    assert.deepEqual(callRequests(), { "primary/git": 1, "app/git": 1 });
  });
  g.closeAll();
});

test("gh_run: one <source>/gh per run; unknown token name -> unknown/gh", async () => {
  const exec = async () => ({ code: 0, stdout: "ok", stderr: "" });
  const c = makeGhCli({ token: "tok-app", env: { ALLOWED_OWNERS: "me", PATH: "/usr/bin:/bin" }, root: tmp("ugh-"), exec, sourceOf });
  await runWithContext({ requests: {} }, async () => {
    await c.tools.gh_run({ owner: "me", repo: "sandbox", args: ["release", "list"] });
    await c.tools.gh_run({ owner: "me", repo: "sandbox", args: ["release", "list"] });
    assert.deepEqual(callRequests(), { "app/gh": 2 });
  });
  const c2 = makeGhCli({ token: "tok-other", env: { ALLOWED_OWNERS: "me", PATH: "/usr/bin:/bin" }, root: tmp("ugh-"), exec });
  await runWithContext({ requests: {} }, async () => {
    await c2.tools.gh_run({ owner: "me", repo: "sandbox", args: ["release", "list"] });
    assert.deepEqual(callRequests(), { "unknown/gh": 1 });
  });
});
