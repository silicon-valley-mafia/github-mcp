// TODO 376b step 2 (hardening, Deepesh 2026-12-14 "go ahead and implement it"): git sessions run as a separate,
// unprivileged OS user. runner/git-user.sh (sourced by run.sh) creates the user (default mcpgit), the session folder
// (default /srv/mcp-git, shared with the runner user through ACLs) and installs runner/git-env-exec.mjs root-owned,
// then PROVES the separation: git runs as that user with the environment we hand it, and the user can NOT read this
// job's environment (/proc/<pid>/environ: tokens, keys) or the runner's home (workspace, RUNNER_TEMP). Only then it
// exports GIT_RUN_AS / GIT_RUN_ROOT / GIT_RUN_NODE / GIT_RUN_EXEC; otherwise git runs as before and GIT_ISOLATION says
// why (server_info -> git_sessions.isolation). Off switch: repository variable GIT_SEPARATE_USER=off.
//
// Each git command then runs as:  sudo -n -u <user> -- <node> <git-env-exec.mjs>   with { args, env, cwd, timeoutMs, store? }
// as JSON on stdin. The token stays out of every command line, and sudo -E is not needed (GitHub's runners drop the
// variables with it).
import path from "node:path";

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const abs = (p) => typeof p === "string" && path.isAbsolute(p) && !p.split("/").includes("..");

export function gitRunAs(env = process.env, platform = process.platform) {
  if (platform !== "linux") return null;
  const user = String(env.GIT_RUN_AS || "").trim();
  const root = String(env.GIT_RUN_ROOT || "").trim();
  const node = String(env.GIT_RUN_NODE || "").trim();
  const exec = String(env.GIT_RUN_EXEC || "").trim();
  if (!USER_RE.test(user) || user === "root" || !abs(root) || !abs(node) || !abs(exec)) return null;
  return { user, root, node, exec };
}

// Human-readable state for server_info.
export function gitIsolation(env = process.env, platform = process.platform) {
  const r = gitRunAs(env, platform);
  if (r) return `user ${r.user} (sessions in ${r.root})`;
  const why = String(env.GIT_ISOLATION || "").trim();
  return why || (platform === "linux" ? "off (not set up by run.sh)" : `off (${platform})`);
}

// How to start one git command: { cmd, args, env, input? }. Without runAs: plain git with the given environment.
export function gitCommand(args, { runAs = null, env = {}, cwd = null, timeoutMs = 100000, store } = {}) {
  if (!runAs) return { cmd: "git", args, env };
  return { cmd: "sudo", args: ["-n", "-u", runAs.user, "--", runAs.node, runAs.exec],
    env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" }, // sudo's own; git's comes on stdin
    input: JSON.stringify({ args, env, cwd, timeoutMs, store }) };
}

// Folder mode for folders the runner creates inside the shared session folder: with a default ACL the group bits
// become the ACL mask, so 0700 would switch the other user's access off. 0770 keeps it (the folder itself is not
// readable by anyone else: /srv/mcp-git is 0770 user:user).
export const dirMode = (runAs) => (runAs ? 0o770 : 0o700);
