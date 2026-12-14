// TODO 376b step 2 (hardening, Deepesh 2026-12-14 "go ahead and implement it"): git sessions run as a separate,
// unprivileged OS user. runner/git-user.sh (sourced by run.sh) creates the user (default mcpgit) and the session folder
// (default /srv/mcp-git, shared with the runner user through ACLs) and PROVES the separation first: git runs as that
// user, sudo keeps the per-command variables, and the user can NOT read this job's environment (/proc/<pid>/environ:
// tokens, keys) or the runner's home (workspace, RUNNER_TEMP, uploads). Only then it exports GIT_RUN_AS + GIT_RUN_ROOT;
// otherwise git runs as before and GIT_ISOLATION says why (server_info -> git_sessions.isolation).
// Off switch: repository variable GIT_SEPARATE_USER=off (picked up at the next runner start / hand-over).
//
// Each git command then runs as:  sudo -n -E -u <user> -- timeout -s KILL <s> env HOME=<home> git <args...>
// -E keeps the command's own small environment (built in git-sessions.mjs baseEnv: PATH, the per-command GIT_CONFIG_*
// auth header, identity) - the server's environment is never passed (it never was: childEnvBase). The token stays in
// the environment, never on the command line (ps shows arguments to every user). `timeout` runs AS the user, so a
// stuck git is killed even though the runner may not signal another user's processes.
import path from "node:path";

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export function gitRunAs(env = process.env, platform = process.platform) {
  if (platform !== "linux") return null;
  const user = String(env.GIT_RUN_AS || "").trim();
  const root = String(env.GIT_RUN_ROOT || "").trim();
  if (!USER_RE.test(user) || user === "root" || !path.isAbsolute(root) || root.split("/").includes("..")) return null;
  return { user, root };
}

// Human-readable state for server_info.
export function gitIsolation(env = process.env, platform = process.platform) {
  const r = gitRunAs(env, platform);
  if (r) return `user ${r.user} (sessions in ${r.root})`;
  const why = String(env.GIT_ISOLATION || "").trim();
  return why || (platform === "linux" ? "off (not set up by run.sh)" : `off (${platform})`);
}

// The command line for one git command as `runAs` (null -> plain git).
export function gitCommand(args, { runAs = null, home = null, timeoutMs = 100000 } = {}) {
  if (!runAs) return { cmd: "git", args };
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  return { cmd: "sudo", args: ["-n", "-E", "-u", runAs.user, "--", "timeout", "-s", "KILL", String(secs), "env",
    ...(home ? [`HOME=${home}`] : []), "git", ...args] };
}

// Folder mode for folders the runner creates inside the shared session folder: with a default ACL the group bits
// become the ACL mask, so 0700 would switch the other user's access off. 0770 keeps it (the folder itself is not
// readable by anyone else: /srv/mcp-git is 0770 user:user).
export const dirMode = (runAs) => (runAs ? 0o770 : 0o700);
