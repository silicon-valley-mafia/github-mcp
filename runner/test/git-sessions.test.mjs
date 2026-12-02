import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { checkRunArgs, checkWorkPath, gitConfig, makeGitSessions, GIT_TOOLS, RUN_ALLOWED } from "../git-sessions.mjs";

const ENV = { ALLOWED_OWNERS: "me", PATH: process.env.PATH };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gs-"));

// ---------- pure checks (run everywhere) ----------
test("tool schemas: five tools, push needs owner/repo/branch", () => {
  assert.deepEqual(GIT_TOOLS.map((t) => t.name), ["git_session_open", "git_session_write", "git_run", "git_push", "git_session_close"]);
  assert.deepEqual(GIT_TOOLS[3].inputSchema.required, ["session_id", "owner", "repo", "branch"]);
  assert.ok(!RUN_ALLOWED.has("push") && !RUN_ALLOWED.has("config") && !RUN_ALLOWED.has("remote") && !RUN_ALLOWED.has("submodule"));
});

test("checkRunArgs: allowed commands pass", () => {
  for (const a of [["status"], ["commit", "-am", "msg"], ["commit", "-C", "HEAD"], ["tag", "-a", "v1", "-m", "notes"],
    ["merge", "--no-ff", "origin/dev"], ["rebase", "origin/main"], ["rebase", "-i", "HEAD~2"], ["log", "--oneline", "a..b"],
    ["diff", "main...dev"], ["update-index", "--chmod=+x", "run.sh"], ["lfs", "track", "*.bin"], ["clean", "-xfd"],
    ["fetch", "origin", "dev"], ["grep", "-n", "TODO"], ["checkout", "--", "a/b.txt"], ["show", "HEAD:dir/x"]]) {
    assert.equal(checkRunArgs(a), null, a.join(" "));
  }
});

test("checkRunArgs: refused commands and options", () => {
  const bad = [
    [["push", "origin"], /not allowed/], [["config", "core.hooksPath", "x"], /not allowed/], [["remote", "add", "x", "y"], /not allowed/],
    [["submodule", "update"], /not allowed/], [["clone", "x"], /not allowed/], [["lfs", "push", "origin"], /lfs push/],
    [["rebase", "-x", "rm -rf ~", "HEAD~1"], /-x/], [["rebase", "-ix", "sh"], /-x/], [["rebase", "--exec=sh", "main"], /--exec/],
    [["grep", "-Ovim", "x"], /-O/], [["grep", "--open-files-in-pager=sh", "x"], /--open-files-in-pager/],
    [["fetch", "--upload-pack=sh", "origin"], /--upload-pack/], [["checkout", "--recurse-submodules", "main"], /recurse/],
    [["diff", "--output=/etc/x"], /outside/], [["apply", "/tmp/p.patch"], /outside/], [["add", "../x"], /outside/],
    [["add", "a/../../x"], /outside/], [["show", "~/x"], /outside/], [["fetch", "https://evil/x.git"], /URL/],
    [["fetch", "ext::sh -c x"], /URL/], [["fetch", "git@github.com:x/y"], /URL/], [[], /1-200/], [["status", 5], /string/],
    [["notes", "--ref=x", "add"], /--ref/], [["log", "--git-dir=/x"], /--git-dir/],
  ];
  for (const [a, re] of bad) assert.match(String(checkRunArgs(a)), re, JSON.stringify(a));
  assert.equal(checkRunArgs(["add", "--", "-weird-name"]), null, "after -- a leading dash is a path");
});

test("checkWorkPath", () => {
  assert.equal(checkWorkPath("a/b.sh"), null);
  assert.equal(checkWorkPath(".github/workflows/x.yml"), null, "allowed locally; git_push refuses it");
  for (const p of ["/etc/x", "../x", "a/../b", "a//b", ".git/hooks/pre-commit", ".GIT/config", "~/x", "a\\b", "", 5]) assert.ok(checkWorkPath(p), String(p));
});

test("gitConfig defaults and bounds", () => {
  assert.deepEqual(gitConfig({}), { maxSessions: 4, idleMs: 900000, maxMb: 2000, forcePush: false, commandMs: 100000 });
  const c = gitConfig({ GIT_MAX_SESSIONS: "99", GIT_SESSION_IDLE_MS: "", GIT_SESSION_MAX_MB: "300", GIT_FORCE_PUSH: "ON" });
  assert.deepEqual([c.maxSessions, c.idleMs, c.maxMb, c.forcePush], [4, 900000, 300, true]);
});

// ---------- with a fake git (run everywhere) ----------
function fakeExec(log, { failClone = false, stdout = "" } = {}) {
  return async (args, opts) => {
    log.push({ args, env: opts.env, cwd: opts.cwd });
    const i = args.indexOf("clone");
    if (i >= 0) { if (failClone) return { code: 128, stdout: "", stderr: `fatal: auth ${opts.env.GIT_CONFIG_VALUE_0}` }; fs.mkdirSync(args[args.length - 1], { recursive: true }); }
    if (args.includes("lfs") && args.includes("version")) return { code: 1, stdout: "", stderr: "" };
    return { code: 0, stdout: stdout || "abc123\n", stderr: "" };
  };
}

test("open: owner checks, token only in env (never argv), session limit, unknown session", async () => {
  const log = [];
  const g = makeGitSessions({ token: "ghp_SECRETTOKEN123", env: ENV, root: tmp(), exec: fakeExec(log), cfg: { ...gitConfig({}), maxSessions: 1 } });
  await assert.rejects(g.tools.git_session_open({ owner: "stranger", repo: "r" }), /not allowed/);
  await assert.rejects(g.tools.git_session_open({ owner: "me", repo: "../x" }), /bad owner or repo/);
  await assert.rejects(g.tools.git_session_open({ owner: "me", repo: "r", ref: "--upload-pack=x" }), /bad ref/);
  assert.equal(log.length, 0, "refused before any git command");
  const s = await g.tools.git_session_open({ owner: "me", repo: "r" });
  assert.match(s.session_id, /^[0-9a-f]{24}$/);
  const clone = log.find((c) => c.args.includes("clone"));
  assert.ok(!clone.args.join(" ").includes("SECRETTOKEN"), "token not in argv");
  assert.ok(Buffer.from(clone.env.GIT_CONFIG_VALUE_0.split(" ").pop(), "base64").toString().includes("ghp_SECRETTOKEN123"));
  assert.equal(clone.env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.ok(clone.args.includes("core.hooksPath=/dev/null"));
  assert.equal(clone.env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(clone.env.GIT_ALLOW_PROTOCOL, "https");
  await assert.rejects(g.tools.git_session_open({ owner: "me", repo: "r2" }), /limit GIT_MAX_SESSIONS/);
  await assert.rejects(g.tools.git_run({ session_id: "nope", args: ["status"] }), /not found/);
  await g.tools.git_session_close({ session_id: s.session_id });
  await assert.rejects(g.tools.git_run({ session_id: s.session_id, args: ["status"] }), /not found/);
  g.closeAll();
});

test("token is scrubbed from git output", async () => {
  const log = [];
  const g = makeGitSessions({ token: "ghp_SECRETTOKEN123", env: ENV, root: tmp(), exec: fakeExec(log, { failClone: true }) });
  const e = await g.tools.git_session_open({ owner: "me", repo: "r" }).catch((x) => x);
  assert.match(e.message, /clone failed/);
  assert.ok(!e.message.includes("SECRETTOKEN") && !e.message.includes(Buffer.from("x-access-token:ghp_SECRETTOKEN123").toString("base64")));
  g.closeAll();
});

test("push refusals before any network call: wrong repo, bad branch, force off", async () => {
  const log = [];
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root: tmp(), exec: fakeExec(log) });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const n = log.length;
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "other", branch: "main" }), /this session is me\/r/);
  for (const b of ["", "-x", "a..b", "a b", "a:b", "x.lock", "/a", "a/"]) await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: b }), /bad branch/, b);
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main", tags: ["--all"] }), /bad tags/);
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main", force_with_lease: true }), /GIT_FORCE_PUSH/);
  await assert.rejects(g.tools.git_run({ session_id, args: ["push"] }), /not allowed/);
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: ".git/hooks/post-commit", text: "x" }] }), /off limits/);
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "a", text: "x", delete: true }] }), /only one/);
  assert.equal(log.length, n, "nothing ran");
  g.closeAll();
});

// ---------- real git (skipped where git is not installed; CI and the runner have it) ----------
let hasGit = true;
try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { hasGit = false; }
const G = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8" }).trim();

function fixture() {
  const dir = tmp();
  const bare = path.join(dir, "me", "r.git");
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  G(dir, "init", "--bare", bare);
  const seed = path.join(dir, "seed");
  G(dir, "init", seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "first");
  G(seed, "branch", "dev");
  G(seed, "push", bare, "main", "dev");
  const g = makeGitSessions({ token: "t0k3n-0000000", env: { ...ENV, GIT_ALLOW_PROTOCOL_TEST: "file" }, root: path.join(dir, "sessions"),
    remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git` });
  return { dir, bare, seed, g };
}

test("real git: exec bit + annotated tag + push; workflow commit refused; stale push rejected", { skip: !hasGit && "git not installed" }, async () => {
  const { dir, bare, seed, g } = fixture();
  const { session_id, branch } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  assert.equal(branch, "main");
  await g.tools.git_session_write({ session_id, files: [{ path: "bin/run.sh", text: "#!/bin/sh\necho hi\n", executable: true }] });
  let r = await g.tools.git_run({ session_id, args: ["add", "-A"] }); assert.equal(r.exit_code, 0, r.stderr);
  r = await g.tools.git_run({ session_id, args: ["commit", "-m", "add run.sh"] }); assert.equal(r.exit_code, 0, r.stderr);
  r = await g.tools.git_run({ session_id, args: ["tag", "-a", "v1.0", "-m", "release one"] }); assert.equal(r.exit_code, 0, r.stderr);
  const p = await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main", tags: ["v1.0"] });
  assert.equal(p.pushed, true);
  assert.match(G(dir, "--git-dir", bare, "ls-tree", "main", "bin/run.sh"), /^100755 /);
  assert.equal(G(dir, "--git-dir", bare, "cat-file", "-t", "v1.0"), "tag");
  assert.equal(G(dir, "--git-dir", bare, "rev-parse", "main"), p.commit);

  await g.tools.git_session_write({ session_id, files: [{ path: ".github/workflows/x.yml", text: "on: push\n" }] });
  await g.tools.git_run({ session_id, args: ["add", "-A"] });
  await g.tools.git_run({ session_id, args: ["commit", "-m", "wf"] });
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "wf" }), /workflow files are off limits/);
  await g.tools.git_run({ session_id, args: ["reset", "--hard", "HEAD~1"] });

  // someone else pushes to main -> our push is rejected, fetch + rebase fixes it
  G(seed, "pull", "-q", bare, "main");
  fs.writeFileSync(path.join(seed, "b.txt"), "theirs\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "theirs"); G(seed, "push", bare, "main");
  await g.tools.git_session_write({ session_id, files: [{ path: "c.txt", text: "ours\n" }] });
  await g.tools.git_run({ session_id, args: ["add", "-A"] });
  await g.tools.git_run({ session_id, args: ["commit", "-m", "ours"] });
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" }), /rejected/);
  r = await g.tools.git_run({ session_id, args: ["rebase", "origin/main"] }); assert.equal(r.exit_code, 0, r.stderr);
  const p2 = await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" });
  assert.equal(G(dir, "--git-dir", bare, "log", "--format=%s", "-3", "main"), "ours\ntheirs\nadd run.sh");
  assert.equal(p2.forced, false);
  await g.tools.git_session_close({ session_id });
  g.closeAll();
});

test("real git: merge dev with --no-ff, push new branch; force_with_lease only when enabled", { skip: !hasGit && "git not installed" }, async () => {
  const { dir, bare, g } = fixture();
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r", ref: "dev" });
  await g.tools.git_session_write({ session_id, files: [{ path: "d.txt", text: "dev\n" }] });
  await g.tools.git_run({ session_id, args: ["add", "-A"] });
  await g.tools.git_run({ session_id, args: ["commit", "-m", "on dev"] });
  await g.tools.git_run({ session_id, args: ["checkout", "-b", "feature", "origin/main"] });
  const m = await g.tools.git_run({ session_id, args: ["merge", "--no-ff", "-m", "merge dev", "dev"] });
  assert.equal(m.exit_code, 0, m.stderr);
  await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "feature" });
  assert.equal(G(dir, "--git-dir", bare, "rev-list", "--parents", "-1", "feature").split(" ").length, 3, "merge commit has 2 parents");
  g.closeAll();

  const g2 = makeGitSessions({ token: "t0k3n-0000000", env: { ...ENV, GIT_ALLOW_PROTOCOL_TEST: "file" }, root: path.join(dir, "s2"),
    remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git`, cfg: { ...gitConfig({}), forcePush: true } });
  const s2 = await g2.tools.git_session_open({ owner: "me", repo: "r", ref: "feature" });
  await g2.tools.git_run({ session_id: s2.session_id, args: ["reset", "--hard", "HEAD~1"] });
  await assert.rejects(g2.tools.git_push({ session_id: s2.session_id, owner: "me", repo: "r", branch: "feature" }), /rejected/);
  const f = await g2.tools.git_push({ session_id: s2.session_id, owner: "me", repo: "r", branch: "feature", force_with_lease: true });
  assert.equal(f.forced, true);
  assert.equal(G(dir, "--git-dir", bare, "rev-parse", "feature"), f.commit);
  g2.closeAll();
});

test("write through a symlinked folder that leaves the work tree is refused", async () => {
  const root = tmp();
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root, exec: fakeExec([]) });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const outside = tmp();
  fs.symlinkSync(outside, path.join(root, session_id, "w", "link"));
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "link/x.txt", text: "x" }] }), /leaves the work tree/);
  assert.equal(fs.existsSync(path.join(outside, "x.txt")), false);
  await g.tools.git_session_write({ session_id, files: [{ path: "ok/x.txt", text: "x" }] });
  g.closeAll();
});
