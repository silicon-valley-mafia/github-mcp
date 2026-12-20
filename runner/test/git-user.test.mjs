// TODO 376b step 2: git sessions run as a separate unprivileged user (git-user.mjs / git-user.sh).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitRunAs, gitIsolation, gitCommand, dirMode } from "../git-user.mjs";
import { makeGitSessions, checkRunArgs, linksOutside, shortValues } from "../git-sessions.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("git-env-exec.mjs: runs git with exactly the env from stdin, passes output + exit code, refuses bad input", async (t) => {
  try { execFileSync("git", ["--version"]); } catch { return t.skip("git not installed"); }
  const helper = fileURLToPath(new URL("../git-env-exec.mjs", import.meta.url));
  const run = (input) => spawnSync(process.execPath, [helper], { input, encoding: "utf8", env: { PATH: process.env.PATH, LEAK: "parent-only" } });
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "probe.v", GIT_CONFIG_VALUE_0: "env-ok" };
  const ok = run(JSON.stringify({ args: ["config", "--get", "probe.v"], env, cwd: "/", timeoutMs: 20000 }));
  assert.equal(ok.status, 0, ok.stderr); assert.equal(ok.stdout.trim(), "env-ok");
  const miss = run(JSON.stringify({ args: ["config", "--get", "no.such"], env, cwd: "/", timeoutMs: 20000 }));
  assert.equal(miss.status, 1, "git's own exit code");
  assert.equal(run("not json").status, 126);
  assert.equal(run(JSON.stringify({ args: "status" })).status, 126);
});

test("review baOC02: --no-index refused (also abbreviated); linksOutside", () => {
  for (const a of [["grep", "--no-index", "x"], ["diff", "--no-index", "a", "b"], ["grep", "--no-inde", "x"]]) assert.match(String(checkRunArgs(a)), /--no-ind.* is not allowed/, a.join(" "));
  assert.equal(checkRunArgs(["diff", "--no-indent-heuristic"]), null, "a real option that only looks similar");
  for (const f of ["--unsafe-paths", "--unsafe"]) assert.match(String(checkRunArgs(["apply", f, "p.diff"])), /is not allowed/, f);
  assert.equal(checkRunArgs(["diff", "--unified=5"]), null);
  assert.deepEqual(shortValues("-aFx"), ["Fx", "x"]);
  assert.deepEqual(shortValues("--file=x"), []);
  assert.deepEqual(shortValues("plain"), []);
  const long = "-" + "a".repeat(3000) + "F/proc/self/environ";
  assert.match(String(checkRunArgs(["commit", long])), /points outside the work tree/, "a long cluster can't hide a value");
  for (const a of [["commit", "-aF/proc/self/environ"], ["commit", "-avt../x"], ["commit", "-aF.git/config"], ["commit", "-F/proc/self/environ"], ["commit", "-t../x"], ["commit", "-F~/x"], ["grep", "-f/etc/passwd", "x"], ["commit", "-F.git/config"]]) {
    assert.match(String(checkRunArgs(a)), /points (outside the work tree|into \.git)/, a.join(" "));
  }
  for (const a of [["commit", "-am", "/not/a/path message"], ["log", "-n5"], ["commit", "-Fmsg.txt"]]) assert.equal(checkRunArgs(a), null, a.join(" "));
  if (process.platform === "win32") return;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lo-")));
  fs.writeFileSync(path.join(root, "in.txt"), "x");
  // a real file outside the tree (macOS has no /proc; a link to nothing can't be read, so it is not "outside")
  const secret = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lo-out-"))), "secret.txt");
  fs.writeFileSync(secret, "TOKEN");
  fs.symlinkSync(secret, path.join(root, "env"));
  fs.symlinkSync("in.txt", path.join(root, "ok"));
  fs.mkdirSync(path.join(root, "d"));
  fs.symlinkSync(os.tmpdir(), path.join(root, "d", "up"));
  assert.equal(linksOutside(root, "env"), true);
  assert.equal(linksOutside(root, "d/up/whatever-missing"), false, "missing target: nothing to read");
  assert.equal(linksOutside(root, "d/up"), true);
  assert.equal(linksOutside(root, "ok"), false);
  assert.equal(linksOutside(root, "in.txt"), false);
  assert.equal(linksOutside(root, "HEAD:in.txt"), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("review baOC02: git_run refuses reading through a symlink to outside the work tree (-F, --file=, -Fx, pathspec-from-file, apply)", async (t) => {
  if (process.platform === "win32") return t.skip("symlinks");
  try { execFileSync("git", ["--version"]); } catch { return t.skip("git not installed"); }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gr-")));
  const G = (cwd, ...a) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.name=ci", "-c", "user.email=ci@x", ...a], { cwd, encoding: "utf8" }).trim();
  const bare = path.join(dir, "me", "r.git");
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  G(dir, "init", "--bare", bare);
  const seed = path.join(dir, "seed");
  G(dir, "init", seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
  const secret = path.join(dir, "secret.txt"); // outside every session work tree (stands in for /proc/self/environ)
  fs.writeFileSync(secret, "TOKEN=x\n");
  fs.symlinkSync(secret, path.join(seed, "env"));
  fs.symlinkSync(secret, path.join(seed, "-env"));
  G(seed, "add", "-A"); G(seed, "commit", "-m", "first"); G(seed, "push", bare, "main");
  const g = makeGitSessions({ token: "t0k3n-0000000", runAs: null, env: { ALLOWED_OWNERS: "me", PATH: process.env.PATH, GIT_ALLOW_PROTOCOL_TEST: "file" },
    root: path.join(dir, "sessions"), remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git` });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  for (const args of [["commit", "--allow-empty", "-F", "env"], ["commit", "--allow-empty", "-Fenv"], ["commit", "--allow-empty", "-aFenv"], ["commit", "--allow-empty", "-F-env"], ["commit", "--allow-empty", "-F", "-env"], ["checkout", "--pathspec-from-file=env"],
    ["apply", "env"], ["grep", "-f", "env", "x"], ["blame", "--contents", "env", "a.txt"]]) {
    await assert.rejects(g.tools.git_run({ session_id, args }), /symlink to something outside the work tree/, args.join(" "));
  }
  await assert.rejects(g.tools.git_run({ session_id, args: ["log", "--oneline", "--", "env"] }), /symlink/, "simple rule: any argument naming such a link");
  const ok = await g.tools.git_run({ session_id, args: ["log", "--oneline"] });
  assert.equal(ok.ok, true, "the session itself keeps working");
  // a symlink inside the tree is still fine
  fs.writeFileSync(path.join(dir, "sessions", session_id, "w", "msg.txt"), "from file\n");
  const c = await g.tools.git_run({ session_id, args: ["commit", "--allow-empty", "-F", "msg.txt"] });
  assert.equal(c.ok, true, c.stderr);
  await g.tools.git_session_close({ session_id });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("gitRunAs: only on Linux with a valid user and an absolute root; never root", () => {
  const X = { GIT_RUN_NODE: "/usr/local/bin/node", GIT_RUN_EXEC: "/usr/local/lib/mcp-git/git-env-exec.mjs" };
  const env = { GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "/srv/mcp-git", ...X };
  assert.deepEqual(gitRunAs(env, "linux"), { user: "mcpgit", root: "/srv/mcp-git", node: X.GIT_RUN_NODE, exec: X.GIT_RUN_EXEC });
  assert.equal(gitRunAs(env, "darwin"), null);
  assert.equal(gitRunAs(env, "win32"), null);
  for (const bad of [{}, { GIT_RUN_AS: "mcpgit" }, { GIT_RUN_AS: "root", GIT_RUN_ROOT: "/srv" }, { GIT_RUN_AS: "a b", GIT_RUN_ROOT: "/srv" },
    { GIT_RUN_AS: "-u", GIT_RUN_ROOT: "/srv" }, { GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "srv" }, { GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "/srv/../etc" }]) {
    assert.equal(gitRunAs({ ...X, ...bad }, "linux"), null, JSON.stringify(bad));
  }
  assert.equal(gitRunAs({ ...env, GIT_RUN_NODE: "node" }, "linux"), null, "node must be an absolute path");
  assert.equal(gitRunAs({ ...env, GIT_RUN_EXEC: "" }, "linux"), null, "helper required");
});

test("gitIsolation explains the state (server_info)", () => {
  assert.match(gitIsolation({ GIT_RUN_AS: "mcpgit", GIT_RUN_ROOT: "/srv/mcp-git", GIT_RUN_NODE: "/n", GIT_RUN_EXEC: "/e" }, "linux"), /^user mcpgit/);
  assert.equal(gitIsolation({ GIT_ISOLATION: "off (variable GIT_SEPARATE_USER=off)" }, "linux"), "off (variable GIT_SEPARATE_USER=off)");
  assert.match(gitIsolation({}, "linux"), /not set up/);
  assert.match(gitIsolation({}, "win32"), /off \(win32\)/);
});

test("gitCommand: sudo -n -u user -- node helper; credential payload only on stdin, never on the command line", () => {
  assert.deepEqual(gitCommand(["status"], { env: { A: "1" } }), { cmd: "git", args: ["status"], env: { A: "1" } });
  const runAs = { user: "mcpgit", root: "/srv/mcp-git", node: "/usr/local/bin/node", exec: "/usr/local/lib/mcp-git/git-env-exec.mjs" };
  const env = { HOME: '/srv/mcp-git/x/h' };
  const store={file:'/srv/mcp-git/.mcp-credential-'+'a'.repeat(32), contents:'synthetic-fixture'};
  const c = gitCommand(['-c','core.hooksPath=/dev/null','push'], {runAs,env,cwd:'/srv/mcp-git/x/w',timeoutMs:100000,store});
  assert.equal(c.cmd, "sudo");
  assert.deepEqual(c.args, ["-n", "-u", "mcpgit", "--", runAs.node, runAs.exec]);
  assert.doesNotMatch(JSON.stringify([c.args,c.env,JSON.parse(c.input).env]),/synthetic-fixture|authorization:|extraheader/i);
  assert.deepEqual(JSON.parse(c.input), {args:['-c','core.hooksPath=/dev/null','push'],env,cwd:'/srv/mcp-git/x/w',timeoutMs:100000,store});
  assert.equal(dirMode(null), 0o700);
  assert.equal(dirMode({ user: "u", root: "/r" }), 0o770, "group bits = ACL mask, keeps the git user's access");
});

test("makeGitSessions: with runAs every git command gets it, sessions live in the shared root, stats say so", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gu-"));
  const seen = [];
  const exec = async (args, o) => { seen.push(o); return { code: 0, stdout: "", stderr: "" }; };
  const runAs = { user: "mcpgit", root, node: "/n", exec: "/e" };
  const g = makeGitSessions({ token: "t", env: { ALLOWED_OWNERS: "me" }, runAs, exec });
  assert.match(g.stats().isolation, /^user mcpgit \(sessions in .*git-sessions\)$/);
  assert.ok(fs.existsSync(path.join(root, "git-sessions")));
  await g.tools.git_session_open({ owner: "me", repo: "app" }).catch(() => {});
  assert.ok(seen.length >= 1);
  assert.ok(seen.some(o=>o.store));
  for(const o of seen) assert.doesNotMatch(JSON.stringify(o.env),/authorization:|extraheader|x-access-token:/i);
  assert.ok(seen.every((o) => o.runAs === runAs), "every git command runs as the git user");
  const plain = makeGitSessions({ token: "t", env: { ALLOWED_OWNERS: "me", MCP_SCRATCH_DIR: root }, runAs: null, exec });
  assert.match(plain.stats().isolation, /^off/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("git-user.sh: proofs before turning on, off switch, never stops the runner; run.sh sources it before the server", () => {
  const sh = fs.readFileSync(new URL("../git-user.sh", import.meta.url), "utf8");
  for (const must of ["GIT_SEPARATE_USER", "/proc/$$/environ", "ls \"$HOME\"", "chmod o-rwx \"$HOME\"", "\"env-ok\"", "install -D -m 0755 -o root -g root runner/git-env-exec.mjs",
    "setfacl", "--shell /usr/sbin/nologin", "export GIT_RUN_AS=\"$u\" GIT_RUN_ROOT=\"$root\" GIT_RUN_NODE=\"$nodebin\" GIT_RUN_EXEC=\"$wrap\"", "return 0"]) assert.ok(sh.includes(must), must);
  assert.ok(!sh.includes("sudo -n -E"), "no sudo -E (GitHub's runners drop the variables)");
  assert.ok(!/\bexit\b|\bdie\b/.test(sh), "a failed setup never stops the runner");
  const run = fs.readFileSync(new URL("../run.sh", import.meta.url), "utf8");
  const at = run.indexOf(". runner/git-user.sh"), srv = run.indexOf("node runner/supervise.mjs");
  assert.ok(at > 0 && at < srv && run.includes("setup_git_user || true"), "set up before the server starts");
  const yml = fs.readFileSync(new URL("../../.github/workflows/runner.yml", import.meta.url), "utf8");
  assert.match(yml, /GIT_SEPARATE_USER: \$\{\{ vars\.GIT_SEPARATE_USER \}\}/);
});
