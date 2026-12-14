// TODO 376b step 2: git sessions run as a separate unprivileged user (git-user.mjs / git-user.sh).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitRunAs, gitIsolation, gitCommand, dirMode } from "../git-user.mjs";
import { makeGitSessions } from "../git-sessions.mjs";

test("gitRunAs: only on Linux with a valid user and an absolute root; never root", () => {
  const env = { GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "/srv/mcp-git" };
  assert.deepEqual(gitRunAs(env, "linux"), { user: "mcpgit", root: "/srv/mcp-git" });
  assert.equal(gitRunAs(env, "darwin"), null);
  assert.equal(gitRunAs(env, "win32"), null);
  for (const bad of [{}, { GIT_RUN_AS: "mcpgit" }, { GIT_RUN_AS: "root", GIT_RUN_ROOT: "/srv" }, { GIT_RUN_AS: "a b", GIT_RUN_ROOT: "/srv" },
    { GIT_RUN_AS: "-u", GIT_RUN_ROOT: "/srv" }, { GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "srv" }, { GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "/srv/../etc" }]) {
    assert.equal(gitRunAs(bad, "linux"), null, JSON.stringify(bad));
  }
});

test("gitIsolation explains the state (server_info)", () => {
  assert.match(gitIsolation({ GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "/srv/mcp-git" }, "linux"), /^user mcpgit/);
  assert.equal(gitIsolation({ GIT_ISOLATION: "off (variable GIT_SEPARATE_USER=off)" }, "linux"), "off (variable GIT_SEPARATE_USER=off)");
  assert.match(gitIsolation({}, "linux"), /not set up/);
  assert.match(gitIsolation({}, "win32"), /off \(win32\)/);
});

test("gitCommand: sudo -n -E -u user -- timeout ... env HOME=... git args; token never on the command line", () => {
  assert.deepEqual(gitCommand(["status"]), { cmd: "git", args: ["status"] });
  const c = gitCommand(["-c", "core.hooksPath=/dev/null", "push"], { runAs: { user: "mcpgit", root: "/srv/mcp-git" }, home: "/srv/mcp-git/x/h", timeoutMs: 100000 });
  assert.equal(c.cmd, "sudo");
  assert.deepEqual(c.args, ["-n", "-E", "-u", "mcpgit", "--", "timeout", "-s", "KILL", "100", "env", "HOME=/srv/mcp-git/x/h", "git", "-c", "core.hooksPath=/dev/null", "push"]);
  assert.equal(gitCommand(["x"], { runAs: { user: "u", root: "/r" }, timeoutMs: 1 }).args[8], "1", "at least 1 s");
  assert.equal(dirMode(null), 0o700);
  assert.equal(dirMode({ user: "u", root: "/r" }), 0o770, "group bits = ACL mask, keeps the git user's access");
});

test("makeGitSessions: with runAs every git command gets it, sessions live in the shared root, stats say so", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gu-"));
  const seen = [];
  const exec = async (args, o) => { seen.push(o); return { code: 0, stdout: "", stderr: "" }; };
  const runAs = { user: "mcpgit", root };
  const g = makeGitSessions({ token: "t", env: { ALLOWED_OWNERS: "me" }, runAs, exec });
  assert.match(g.stats().isolation, /^user mcpgit \(sessions in .*git-sessions\)$/);
  assert.ok(fs.existsSync(path.join(root, "git-sessions")));
  await g.tools.git_session_open({ owner: "me", repo: "app" }).catch(() => {});
  assert.ok(seen.length >= 1);
  assert.ok(seen.every((o) => o.runAs === runAs), "every git command runs as the git user");
  const plain = makeGitSessions({ token: "t", env: { ALLOWED_OWNERS: "me", MCP_SCRATCH_DIR: root }, runAs: null, exec });
  assert.match(plain.stats().isolation, /^off/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("git-user.sh: proofs before turning on, off switch, never stops the runner; run.sh sources it before the server", () => {
  const sh = fs.readFileSync(new URL("../git-user.sh", import.meta.url), "utf8");
  for (const must of ["GIT_SEPARATE_USER", "/proc/$$/environ", "ls \"$HOME\"", "chmod o-rwx \"$HOME\"", "ISO_PROBE=ok sudo -n -E", "setfacl", "--shell /usr/sbin/nologin",
    "export GIT_RUN_AS=\"$u\" GIT_RUN_ROOT=\"$root\"", "return 0"]) assert.ok(sh.includes(must), must);
  assert.ok(!/\bexit\b|\bdie\b/.test(sh), "a failed setup never stops the runner");
  const run = fs.readFileSync(new URL("../run.sh", import.meta.url), "utf8");
  const at = run.indexOf(". runner/git-user.sh"), srv = run.indexOf("node runner/supervise.mjs");
  assert.ok(at > 0 && at < srv && run.includes("setup_git_user || true"), "set up before the server starts");
  const yml = fs.readFileSync(new URL("../../.github/workflows/runner.yml", import.meta.url), "utf8");
  assert.match(yml, /GIT_SEPARATE_USER: \$\{\{ vars\.GIT_SEPARATE_USER \}\}/);
});
