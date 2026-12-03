// TODO-6 #82 step 2: checks that git accepts the runner's isolation settings on this OS (run by
// .github/workflows/local-mode.yml on Linux, macOS and Windows). git-sessions.mjs, big-blobs.mjs and gh-cli.mjs pass
// GIT_CONFIG_GLOBAL=/dev/null and -c core.hooksPath=/dev/null; on Windows "/dev/null" is not a real path, so this
// proves Git for Windows maps it (no global config read, no hooks run) instead of failing.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-devnull-"));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "probe", GIT_AUTHOR_EMAIL: "probe@example.invalid", GIT_COMMITTER_NAME: "probe", GIT_COMMITTER_EMAIL: "probe@example.invalid" };
const PRE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.file.allow=never"];
const git = (...a) => {
  const r = spawnSync("git", [...PRE, ...a], { cwd: dir, env, encoding: "utf8" });
  if (r.status !== 0) { console.error(`git ${a.join(" ")} failed (${r.status}): ${r.stderr || r.error}`); process.exit(1); }
  return r.stdout.trim();
};
git("init", "-q", "-b", "main");
// A hook that would fail the commit: it must NOT run (hooks path is /dev/null).
fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
fs.writeFileSync(path.join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
git("add", "a.txt");
git("commit", "-q", "-m", "probe");
const n = git("rev-list", "--count", "HEAD");
const hooks = git("config", "--get", "core.hooksPath");
const globalList = spawnSync("git", ["config", "--global", "--list"], { cwd: dir, env, encoding: "utf8" });
console.log(`git ${git("--version")} on ${process.platform}: commit ok (${n}), hooksPath=${hooks}, global config entries=${(globalList.stdout || "").trim() ? (globalList.stdout || "").trim().split("\n").length : 0}`);
fs.rmSync(dir, { recursive: true, force: true });
if (n !== "1" || hooks !== "/dev/null") process.exit(1);
