// TODO 376b step 2: CI proof on a real Linux runner (local-mode.yml, ubuntu jobs) that git sessions really run as the
// separate user set up by runner/git-user.sh: a whole session (open, write, commit, push to a local bare repository)
// works, the files git writes belong to that user, and that user can't read this process's environment.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { gitRunAs } from "../runner/git-user.mjs";
import { makeGitSessions } from "../runner/git-sessions.mjs";

const fail = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };
const runAs = gitRunAs(process.env);
if (!runAs) fail(`git user not set up (GIT_ISOLATION=${process.env.GIT_ISOLATION || "-"})`);

const dir = path.join(runAs.root, `ci-${process.pid}`);
fs.mkdirSync(dir, { mode: 0o770 });
// The stand-in for GitHub is a local bare repository, so it must belong to the git user (git refuses a repository of
// another user: "dubious ownership"); the runner-side checks below may read it (safe.directory=*, test only).
const G = (cwd, ...a) => execFileSync("git", ["-c", "safe.directory=*", "-c", "init.defaultBranch=main", "-c", "user.name=ci", "-c", "user.email=ci@x", ...a], { cwd, encoding: "utf8" }).trim();
const bare = path.join(dir, "me", "r.git");
fs.mkdirSync(path.dirname(bare), { recursive: true, mode: 0o770 });
execFileSync("sudo", ["-n", "-u", runAs.user, "--", "git", "-c", "init.defaultBranch=main", "init", "-q", "--bare", bare], { cwd: dir });
const seed = path.join(dir, "seed");
G(dir, "init", seed);
fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
G(seed, "add", "-A"); G(seed, "commit", "-m", "first"); G(seed, "push", bare, "main");

process.env.CI_SECRET_PROBE = "must-not-leak";
const g = makeGitSessions({ token: "t0k3n-0000000", runAs, env: { ALLOWED_OWNERS: "me", PATH: process.env.PATH, GIT_ALLOW_PROTOCOL_TEST: "file" },
  root: path.join(dir, "sessions"), remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git` });
if (!/^user /.test(g.stats().isolation)) fail(`stats.isolation = ${g.stats().isolation}`);
const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
const w = path.join(dir, "sessions", session_id, "w");
await g.tools.git_session_write({ session_id, files: [{ path: "b.txt", text: "two\n" }, { path: "run.sh", text: "echo hi\n", executable: true }] });
// a file git checked out (owned by the git user): edit it and flip its executable bit from the runner side
if (fs.statSync(path.join(w, "a.txt")).uid === process.getuid()) fail("a.txt should be owned by the git user");
await g.tools.git_session_write({ session_id, files: [{ path: "a.txt", text: "one-edited\n", executable: true }] });
await g.tools.git_run({ session_id, args: ["add", "-A"] });
await g.tools.git_run({ session_id, args: ["commit", "-m", "second"] });
// git (as its user) changes a runner-written file: branch switch and back
await g.tools.git_run({ session_id, args: ["checkout", "-q", "-b", "side", "HEAD~1"] });
await g.tools.git_run({ session_id, args: ["checkout", "-q", "main"] });
if (fs.readFileSync(path.join(w, "a.txt"), "utf8") !== "one-edited\n") fail("checkout round trip");
const p = await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" });
if (!p.pushed) fail(`push: ${JSON.stringify(p)}`);
if (G(dir, "--git-dir", bare, "show", "main:b.txt") !== "two") fail("pushed content");
if (!G(dir, "--git-dir", bare, "ls-tree", "main", "run.sh").startsWith("100755")) fail("executable bit");
if (!G(dir, "--git-dir", bare, "ls-tree", "main", "a.txt").startsWith("100755")) fail("executable bit on the git user's file");
if (G(dir, "--git-dir", bare, "show", "main:a.txt") !== "one-edited") fail("edit of the git user's file");
const uid = Number(execFileSync("id", ["-u", runAs.user], { encoding: "utf8" }).trim());
if (fs.statSync(path.join(w, ".git", "HEAD")).uid !== uid) fail(".git/HEAD is not owned by the git user");
if (uid === process.getuid()) fail("git user is the runner user");
const peek = spawnSync("sudo", ["-n", "-u", runAs.user, "--", "cat", `/proc/${process.pid}/environ`], { encoding: "utf8" });
if (peek.status === 0 || String(peek.stdout).includes("must-not-leak")) fail("the git user can read this process's environment");
const home = spawnSync("sudo", ["-n", "-u", runAs.user, "--", "ls", process.env.HOME], { encoding: "utf8" });
if (home.status === 0) fail("the git user can list $HOME");
await g.tools.git_session_close({ session_id });
if (fs.existsSync(path.join(dir, "sessions", session_id))) fail("session folder not deleted by the runner user");
// git_branch_transfer builds its own throwaway session (live e2e 2026-12-14: its work folder was made by the runner
// user -> "dubious ownership"); both modes into a second bare repository of the git user.
const bare2 = path.join(dir, "me", "r2.git");
execFileSync("sudo", ["-n", "-u", runAs.user, "--", "git", "-c", "init.defaultBranch=main", "init", "-q", "--bare", bare2], { cwd: dir });
const t1 = await g.tools.git_branch_transfer({ source_owner: "me", source_repo: "r", source_branch: "main", owner: "me", repo: "r2", branch: "copy" });
if (!t1.transferred || G(dir, "--git-dir", bare2, "rev-parse", "copy") !== G(dir, "--git-dir", bare, "rev-parse", "main")) fail(`transfer history: ${JSON.stringify(t1)}`);
const t2 = await g.tools.git_branch_transfer({ source_owner: "me", source_repo: "r", source_branch: "main", owner: "me", repo: "r2", branch: "snap", mode: "snapshot" });
if (!t2.transferred || G(dir, "--git-dir", bare2, "show", "snap:b.txt") !== "two") fail(`transfer snapshot: ${JSON.stringify(t2)}`);
if (fs.readdirSync(path.join(dir, "sessions")).length) fail("transfer left a session folder behind");
fs.rmSync(dir, { recursive: true, force: true });
console.log(`ok: git ran as ${runAs.user} (uid ${uid}); open/write/commit/push/close work; environment and $HOME closed to it`);
