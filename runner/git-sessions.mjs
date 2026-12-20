// custom GitHub MCP - real git on the runner ("GitHub Desktop" layer, TODO-6 #94b).
// A session = a clone of one repository in a private temp folder. Tools:
//   git_session_open  {owner, repo, ref?, depth?}         clone (blob-less, history on demand) -> session_id
//   git_session_write {session_id, files:[{path, text | content_base64 | delete, executable, append}]}   edit the work tree
//   git_run           {session_id, args:[...]}            one allow-listed git command (argv, never a shell)
//   git_push          {session_id, owner, repo, branch, tags?, force_with_lease?}   the only call that changes GitHub
//   git_session_close {session_id}                         delete the folder
//   git_branch_transfer {source_owner?, source_repo, source_branch, owner, repo, branch?, mode?, lfs?, delete_source?}
//                     one call: a whole branch to another repository / branch, with history or as one snapshot commit
//                     (TODO-6 #100); git_session_open extra_sources adds read-only remotes src1.. for the same by hand.
// What this adds over the API tools: executable files, annotated tags, real merges / rebases / cherry-picks / reverts,
// several commits in one push, Git LFS.
// Safety: a per-command private Git credential store outside the worktree (no auth in env or argv, scrubbed
// from all output); no hooks (core.hooksPath=/dev/null), no global / system config, no editor, no prompts; git_run
// takes only allow-listed subcommands and refuses options that run programs or reach outside the work tree (-c,
// --exec, -x, --upload-pack, --git-dir, absolute or ../ paths, URLs); nothing is written under .git/; git_push refuses
// commits that touch .github/workflows unless the connection may (admin page -> workflows), never uses plain --force, and
// force_with_lease needs the variable GIT_FORCE_PUSH=on (the Worker also treats it as destructive). Owner must be in
// ALLOWED_OWNERS. Limits: GIT_MAX_SESSIONS (default 8), GIT_SESSION_IDLE_MS (default 900000 = 15 min, then deleted),
// GIT_SESSION_MAX_MB (default 2000 per session), 100 s per command, output capped.
import { spawn } from "node:child_process";
import { gitRunAs, gitCommand, gitIsolation, dirMode } from "./git-user.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hasGitMetadata } from './git-path-policy.mjs';
import { remotePushBase, defaultMergeBase } from './git-push-base.mjs';
import { matchingRefBase } from './ref-base-policy.mjs';
import { withGitCredential, sweepGitCredentials } from './git-credential.mjs';
import { scratchRoot, childEnvBase } from "./paths.mjs";
import { gitConnection, workflowsAllowed, WORKFLOW_DIR_RE, WORKFLOWS_OFF_TEXT, noteRequest, isGuardedPath, guardedText, uncheckableWriteRefusal } from "./call-context.mjs";
// #160: git subcommands that talk to the remote (counted as GitHub requests for the usage page).
const NET_GIT = new Set(["clone", "fetch", "push", "pull", "ls-remote"]);
const NET_LFS = new Set(["push", "fetch", "pull"]);
// git push --porcelain: every ref line "=" (already up to date) = nothing was sent.
export function pushWasNoOp(stdout) {
  const refLines = String(stdout || "").split("\n").filter((l) => /^[ +*=!-]\t/.test(l));
  return refLines.length > 0 && refLines.every((l) => l.startsWith("="));
}

export function isNetworkGit(args) {
  const a = (args || []).filter((x) => typeof x === "string");
  let i = 0;
  while (i < a.length && a[i].startsWith("-")) i += a[i] === "-c" || a[i] === "-C" ? 2 : 1;
  const cmd = a[i];
  if (cmd === "lfs") return NET_LFS.has(a[i + 1]);
  return NET_GIT.has(cmd);
}

export const RUN_ALLOWED = new Set(["status", "diff", "log", "show", "add", "rm", "mv", "commit", "merge", "rebase",
  "cherry-pick", "revert", "tag", "reset", "restore", "checkout", "switch", "branch", "fetch", "stash", "ls-files",
  "ls-tree", "rev-parse", "rev-list", "blame", "describe", "shortlog", "grep", "apply", "update-index", "cat-file",
  "merge-base", "lfs", "clean", "notes", "show-ref", "for-each-ref", "count-objects"]);
// lfs fetch only downloads (from origin or a session's src1.. remote) so git_push can upload LFS objects of fetched commits.
const LFS_ALLOWED = new Set(["track", "untrack", "ls-files", "status", "version", "fetch"]);
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const badBranch = (b) => typeof b !== "string" || !b || b.length > 250 || /[\s~^:?*[\\]|\.\.|^[-/]|\/$|@\{|\.lock$|\/\./.test(b);
// Options refused in git_run args. User args always come AFTER the (allow-listed) subcommand, so git's global
// options (-c, -C, --git-dir, --exec-path...) can't be given at all; these are the subcommand options that run a
// program, read config, follow submodule URLs or are otherwise not wanted.
const BAD_LONG = ["--exec", "--upload-pack", "--receive-pack", "--open-files-in-pager", "--ext-diff", "--textconv",
  "--recurse-submodules", "--git-dir", "--work-tree", "--exec-path", "--namespace", "--config-env", "--global",
  "--system", "--file", "--remote", "--ref", "--output",
  // TODO 376b step 2 review (baOC02): grep / diff --no-index read the file system outside the repository
  "--no-index",
  // round 4: git apply --unsafe-paths writes patch paths outside the work tree
  "--unsafe-paths", "--ignore-submodules", "--no-ignore-submodules", "--submodule", "--recurse-submodules-default"];
// Security review G1: git also takes any unique start of a long option ("--exe" is --exec, "--outp" is --output), so
// a long option that is the start of a refused one is refused too. These real options only look like such a start.
const SAFE_PREFIX_OPTS = new Set(["--text"]);
const badLong = (flag) => BAD_LONG.includes(flag) || (flag.length > 2 && !SAFE_PREFIX_OPTS.has(flag) && BAD_LONG.some((b) => b.startsWith(flag)));
// Strip Git pathspec magic, then check every path component, including aliases.
const namesGitDir = v => hasGitMetadata(String(v).replace(/^:(\([^)]*\)|[^A-Za-z0-9.(]*)/, ''));
// Dangerous short options per subcommand (also inside clusters such as -ix): rebase -x <cmd> runs a shell command,
// grep -O<cmd> runs a pager program.
const BAD_SHORT = { rebase: "x", grep: "O" };
const NAME_RE = /^[A-Za-z0-9-]{1,39}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_OUT = 60000;

export const GIT_TOOLS = [
  { name: "git_session_open", description: "Clone a repository into a private temporary git workspace on the server (history and file contents load on demand). Returns session_id for git_session_write / git_run / git_push / git_session_close. Use for what the file tools can't do: executable files, annotated tags, real merges / rebases / cherry-picks / reverts, several commits in one push, Git LFS. Sessions are deleted after 15 idle minutes.",
    inputSchema: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" },
      ref: { type: "string", description: "Branch or tag to check out (default: the default branch)" },
      depth: { type: "integer", minimum: 1, maximum: 100000, description: "Optional: only the last N commits (faster for big repos; merges / rebases may need full history)" },
      extra_sources: { type: "array", maxItems: 5, description: "Optional: other repositories to read from in this session. Each becomes a read-only remote named src1, src2, ... (git_run [\"fetch\",\"src1\",\"dev\"], then merge / cherry-pick / checkout src1/dev); git_push still goes only to owner/repo. Moves whole branches with history between repositories.",
        items: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, required: ["owner", "repo"], additionalProperties: false } },
    }, required: ["owner", "repo"], additionalProperties: false } },
  { name: "git_session_write", description: "Create, change or delete files in a git session's work tree (not committed yet; then use git_run add / commit). executable:true makes a file executable (mode 100755), false makes it normal. append:true adds text / content_base64 to the END of the file instead of replacing it (creates it if missing; with text, a line break is added first if the file does not end with one) - so a big file never has to be sent whole.",
    inputSchema: { type: "object", properties: {
      session_id: { type: "string" },
      files: { type: "array", minItems: 1, maxItems: 500, items: { type: "object", properties: {
        path: { type: "string" }, text: { type: "string" }, content_base64: { type: "string" },
        append: { type: "boolean", description: "Add text / content_base64 at the end instead of replacing the file" },
        delete: { type: "boolean" }, executable: { type: "boolean" } }, required: ["path"], additionalProperties: false } },
    }, required: ["session_id", "files"], additionalProperties: false } },
  { name: "git_run", description: "Run ONE git command in a session, as an argument list without 'git', e.g. [\"commit\",\"-am\",\"msg\"], [\"tag\",\"-a\",\"v1.2\",\"-m\",\"notes\"], [\"merge\",\"--no-ff\",\"origin/dev\"], [\"rebase\",\"origin/main\"], [\"update-index\",\"--chmod=+x\",\"run.sh\"], [\"lfs\",\"track\",\"*.bin\"], [\"log\",\"--oneline\",\"-20\"]. Allowed: status diff log show add rm mv commit merge rebase cherry-pick revert tag reset restore checkout switch branch fetch stash ls-files ls-tree rev-parse rev-list blame describe shortlog grep apply update-index cat-file merge-base lfs clean notes show-ref for-each-ref count-objects. Changes stay local until git_push.",
    inputSchema: { type: "object", properties: {
      session_id: { type: "string" },
      args: { type: "array", minItems: 1, maxItems: 200, items: { type: "string" } },
    }, required: ["session_id", "args"], additionalProperties: false } },
  { name: "git_push", description: "Push a session's current HEAD to a branch on GitHub (and optional tags). owner / repo must be the session's repository; branch defaults to the branch checked out in the session. Normal pushes only; force_with_lease rewrites history and needs full access plus the server variable GIT_FORCE_PUSH=on. Commits touching .github/workflows are refused unless the connection may write workflows (admin page). Git LFS objects are uploaded first.",
    inputSchema: { type: "object", properties: {
      session_id: { type: "string" }, owner: { type: "string" }, repo: { type: "string" },
      branch: { type: "string", description: "Target branch (created if missing); default: the session's checked-out branch" },
      tags: { type: "array", maxItems: 50, items: { type: "string" }, description: "Tags to push as well" },
      force_with_lease: { type: "boolean", description: "Rewrite the branch, only if it is still where this session last saw it" },
    }, required: ["session_id", "owner", "repo"], additionalProperties: false } },
  { name: "git_session_close", description: "Delete a git session's workspace (unpushed work is lost). owner / repo are optional; if given they must be the session's.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" }, owner: { type: "string" }, repo: { type: "string" } }, required: ["session_id"], additionalProperties: false } },
  { name: "git_branch_transfer", description: "Copy or move a whole branch from one repository to another (or to another branch name) in ONE call. mode \"history\" (default) pushes the source commits unchanged (same SHAs, authors, dates, executable bits, merges); mode \"snapshot\" adds ONE commit whose files are exactly the source tip (on top of the target branch if it exists). Git LFS files are carried over. delete_source:true turns the copy into a move: the source branch is deleted only after the target is verified, never the source's default branch. Never rewrites the target: a target branch with commits the source lacks is refused in history mode. Commits that change .github/workflows are refused.",
    inputSchema: { type: "object", properties: {
      source_owner: { type: "string", description: "Default: owner" }, source_repo: { type: "string" },
      source_branch: { type: "string" },
      owner: { type: "string", description: "Target owner" }, repo: { type: "string", description: "Target repository" },
      branch: { type: "string", description: "Target branch (default: source_branch); created if missing" },
      mode: { type: "string", enum: ["history", "snapshot"], description: "history (default) or snapshot" },
      message: { type: "string", description: "snapshot mode: commit message (default names the source)" },
      lfs: { type: "boolean", description: "Carry Git LFS objects (default: automatic when the source's .gitattributes uses filter=lfs)" },
      delete_source: { type: "boolean", description: "Move instead of copy: delete the source branch after the target is verified" },
    }, required: ["source_repo", "source_branch", "owner", "repo"], additionalProperties: false } },
];

const num = (v, d, lo, hi) => { const x = Number(v); return v === undefined || v === null || String(v).trim() === "" || !Number.isFinite(x) || x < lo || x > hi ? d : Math.floor(x); };
export function gitConfig(env = process.env) {
  return {
    maxSessions: num(env.GIT_MAX_SESSIONS, 8, 1, 20), // 2026-12-09: 4 -> 8 (several agents share one runner)
    idleMs: num(env.GIT_SESSION_IDLE_MS, 900000, 60000, 6 * 3600000),
    maxMb: num(env.GIT_SESSION_MAX_MB, 2000, 50, 10000),
    forcePush: String(env.GIT_FORCE_PUSH || "").toLowerCase() === "on",
    commandMs: 100000,
  };
}

// A path inside the work tree: relative, no .. / empty segments, nothing under .git.
export function checkWorkPath(p) {
  // Bug hunt 2026-12-10 (live): "../escape.txt" was refused with no reason; same wording as checkWritePath now.
  if (typeof p !== "string" || !p) return "bad path: give a path such as docs/a.md";
  if (p.length > 1000) return `bad path: ${p.length} characters, at most 1000`;
  if (p.includes("\0")) return `refused path "${p}" (contains a NUL character)`;
  if (p.includes("\\")) return `refused path "${p}" (use / between folders, not a backslash)`;
  if (p.startsWith("/") || p.startsWith("~")) return `refused path "${p}" (must be relative)`;
  const parts = p.split("/");
  if (parts.some((s) => s === "..")) return `refused path "${p}" (".." would leave the work tree)`;
  if (parts.some((s) => s === ".")) return `refused path "${p}" ("." is not allowed as a path part)`;
  if (p.endsWith("/")) return `refused path "${p}" (a file path can't end with /)`;
  if (parts.includes("")) return `refused path "${p}" (empty folder name (//))`;
  if (hasGitMetadata(p)) return `refused path "${p}" (.git is off limits)`;
  return null;
}

// The TEXT of a message option (-m / --message / --message=, or a short cluster ending in m such as -am) of these
// commands is only a message: it is never read as a URL, remote, option or path, so it skips the URL and path checks
// below (it still gets the length / NUL checks). Found 2026-12-09: a PR link in a commit body was refused.
// -F / --file, pathspecs and every other argument are checked exactly as before.
const MESSAGE_SUBS = new Set(["commit", "tag", "merge", "stash"]);
// What to do instead, for commands agents commonly try (2026-12-10: 46 git_run refusals on 2026-12-09, reasons
// unrecorded until #268). Policy is unchanged; the refusal just names the working alternative.
export const RUN_HINTS = {
  push: "use git_push (it pushes the session branch and uploads LFS objects)",
  pull: "use git_run [\"fetch\",\"origin\",\"<branch>\"] then [\"rebase\",\"FETCH_HEAD\"] (or merge FETCH_HEAD)",
  clone: "use git_session_open (it clones the repository for you)",
  init: "use git_session_open (it clones the repository for you)",
  config: "identity is set by git_session_open; for one commit use git_run [\"commit\",\"--author=Name <email>\",\"-m\",\"...\"]",
  remote: "the session has one remote, origin; fetch with git_run [\"fetch\",\"origin\",\"<branch>\"], list with [\"branch\",\"-r\"]",
  "ls-remote": "fetch with git_run [\"fetch\",\"origin\",\"<branch>\"], then [\"branch\",\"-r\"] or [\"show-ref\"]",
  reflog: "use git_run [\"log\",\"-g\",\"--oneline\"] (the reflog as a log)",
  submodule: "submodules are not supported in sessions",
  worktree: "open a second session with git_session_open instead",
  gc: "not needed: sessions are temporary clones", prune: "not needed: sessions are temporary clones", fsck: "not needed: sessions are temporary clones",
};

// TODO 376b step 2 review: every possible value glued inside a short-option cluster: "-aFx" -> ["Fx", "x"]
// (the first letter is always an option). Long options and plain arguments -> [].
export function shortValues(a) {
  if (typeof a !== "string" || !/^-[A-Za-z]./.test(a) || a.startsWith("--")) return [];
  const out = [];
  for (let i = 2; i < a.length; i++) out.push(a.slice(i)); // no cap: args are at most 4000 characters (checkRunArgs)
  return out;
}

// git_run argument check. Returns an error message or null.
export function checkRunArgs(args) {
  if (!Array.isArray(args) || !args.length || args.length > 200) return "args must be a list of 1-200 strings";
  if (args.some((a) => typeof a !== "string" || a.length > 4000 || a.includes("\0"))) return "every arg must be a string (max 4000 characters, no NUL)";
  const [sub, ...rest] = args;
  if (!RUN_ALLOWED.has(sub)) {
    const hint = Object.prototype.hasOwnProperty.call(RUN_HINTS, sub) ? ` - ${RUN_HINTS[sub]}` : "";
    return `git ${sub} is not allowed here${hint} (allowed: ${[...RUN_ALLOWED].join(", ")}; pushing is git_push)`;
  }
  if (sub === "lfs" && !LFS_ALLOWED.has(rest[0])) return `git lfs ${rest[0] || ""} is not allowed (allowed: ${[...LFS_ALLOWED].join(", ")}; git_push uploads LFS objects)`;
  if (sub==='update-index' && rest.some(a=>/(^|[=,])0*160000(,|$)/.test(a))) return 'gitlink mode 160000 is not allowed';
  if (sub==='update-index' && rest.some(a=>a.startsWith('--') && a.length>2 && ['--cacheinfo','--index-info'].some(n=>n.startsWith(a.split('=')[0])))) return 'direct index entries are not allowed';
  const fetching=sub==='fetch' || (sub==='lfs' && rest[0]==='fetch');
  let afterDashes = false;
  let messageNext = false;
  for (const a of rest) {
    if (messageNext) { messageNext = false; continue; } // the message text itself
    if (a === "--") { afterDashes = true; continue; }
    if (!afterDashes && MESSAGE_SUBS.has(sub)) {
      if (a === "--message" || /^-[A-Za-z]*m$/.test(a)) { messageNext = true; continue; }
      if (a.startsWith("--message=")) continue;
    }
    if (!afterDashes && a.startsWith("--")) {
      const flag = a.split("=")[0];
      if (badLong(flag)) return `option ${flag} is not allowed`;
    } else if (!afterDashes && /^-[A-Za-z]/.test(a) && BAD_SHORT[sub] && a.slice(1).split("=")[0].includes(BAD_SHORT[sub])) {
      return `option -${BAD_SHORT[sub]} is not allowed for git ${sub}`;
    }
    const val = !afterDashes && a.startsWith("-") && a.includes("=") ? a.slice(a.indexOf("=") + 1) : a;
    if (/^[\/~]/.test(val) || /(^|\/)\.\.(\/|$)/.test(val)) return `"${a}" points outside the work tree`;
    // TODO 376b step 2 review (baOC02): a value glued to a short option (-F/proc/self/environ, -t../x) gets the same
    // check as a separate argument (which "/..." already fails above).
    // Round 2: short options can be clustered (-aF/x, -aFenv), so EVERY place a value could start is checked.
    for (const glued of afterDashes ? [] : shortValues(a)) {
      if (/^[\/~]/.test(glued) || /(^|\/)\.\.(\/|$)/.test(glued)) return `"${a}" points outside the work tree`;
      if (namesGitDir(glued)) return `"${a}" points into .git, which is off limits`;
    }
    if (namesGitDir(val)) return `"${a}" points into .git, which is off limits`;
    if (/:\/\/|::|^[^\s/@]+@[^\s/:]+:/.test(val)) return `"${a}" looks like a URL or remote helper; only the session's own remote is used`;
    if (fetching && (a.includes(':') || (a.startsWith('--') && a.length>2 && '--refmap'.startsWith(a.split('=')[0]))))
      return 'fetch destination refspecs and refmaps are not allowed; fetch a source branch only';
  }
  return null;
}

function scrubber(secrets) {
  const s = secrets.filter((x) => x && x.length >= 8);
  return (text) => { let t = String(text || ""); for (const x of s) t = t.split(x).join("***"); return t; };
}
const cap = (t) => (t.length > MAX_OUT ? `${t.slice(0, MAX_OUT)}\n...[${t.length - MAX_OUT} more characters cut]` : t);

function dirMb(dir) {
  let bytes = 0;
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.isFile()) { try { bytes += fs.statSync(p).size; } catch {} }
    }
  };
  walk(dir);
  return bytes / 1048576;
}

/** Pure: paths of one git_session_write call where one is used as a file and another needs it as a folder. */
export function writePathClash(paths) {
  const set = new Set(paths.map(String));
  for (const p of set) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (set.has(dir)) return `"${dir.slice(0, 80)}" is both a file and the folder of "${p.slice(0, 80)}" in this call`;
    }
  }
  return null;
}

/** Does the deepest EXISTING folder on the way to `full` resolve (symlinks followed) inside root? Creates nothing. */
export function insideTree(root, full) {
  let d = path.dirname(full);
  for (;;) {
    let real = null;
    try { real = fs.realpathSync(d); } catch { real = null; }
    if (real !== null) return real === root || real.startsWith(root + path.sep);
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
}

/** TODO 376b step 2 review: does root/rel exist and resolve (symlinks followed) outside root? Creates nothing. */
export function linksOutside(root, rel) {
  let real;
  try { real = fs.realpathSync(path.join(root, rel)); } catch { return false; } // missing / not a path: git can't read it
  return !(real === root || real.startsWith(root + path.sep));
}

/** Security review G1: does `full` (symlinks on the way followed) land in root's own .git folder? Creates nothing. */
export function insideGitDir(root, full) {
  if (hasGitMetadata(path.relative(root,full))) return true;
  let d = full;
  for (;;) {
    let real = null;
    try { real = fs.realpathSync(d); } catch { real = null; }
    if (real !== null) {
      return hasGitMetadata(path.relative(root, path.join(real, path.relative(d,full))));
    }
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
}

// exec(args, {cwd, env, timeoutMs}) -> {code, stdout, stderr}; injectable for tests.
// Bug hunt 2026-12-13: setEncoding keeps a UTF-8 character split across output chunks whole (git diff / show / log of
// non-ASCII text came back with U+FFFD pairs at chunk edges). cmd is only changed by tests.
// TODO 376b step 2: runAs (git-user.mjs) runs git as that user through sudo + git-env-exec.mjs (environment on stdin);
// the helper's own timeout kills a stuck git, the outer timer (5 s later) is only a fallback.
export function spawnGit(args, { cwd, env, timeoutMs, cmd = "git", runAs = null, store }) {
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    const c = runAs && cmd === "git" ? gitCommand(args, { runAs, env, cwd, timeoutMs, store }) : { cmd, args, env };
    const p = spawn(c.cmd, c.args, { cwd, env: c.env, stdio: [c.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
    if (c.input !== undefined) { p.stdin.on("error", () => {}); p.stdin.end(c.input); timeoutMs += 5000; }
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    const t = setTimeout(() => { if (!done) { err += `\n[stopped after ${timeoutMs} ms]`; p.kill("SIGKILL"); } }, timeoutMs);
    p.stdout.on("data", (d) => { if (out.length < 4 * MAX_OUT) out += d; });
    p.stderr.on("data", (d) => { if (err.length < 4 * MAX_OUT) err += d; });
    p.on("error", (e) => { done = true; clearTimeout(t); resolve({ code: 127, stdout: out, stderr: `${err}${e.message}` }); });
    p.on("close", (code) => { done = true; clearTimeout(t); resolve({ code: code === null ? 137 : code, stdout: out, stderr: err }); });
  });
}

const SESSION_MISSING = 'git session not found for this connection; open a new one with git_session_open';
export function sessionBindingError(session,caller) {
  return session?.connection && session.connection === caller ? null : SESSION_MISSING;
}

export function makeGitSessions({ token, secrets = null, gh = null, env = process.env, runAs = gitRunAs(env),
  root = path.join(runAs ? runAs.root : scratchRoot(env), "git-sessions"),
  remoteUrl = (o, r) => `https://github.com/${o}/${r}.git`, exec = spawnGit, now = () => Date.now(), cfg = gitConfig(env), tokenFor = null,
  sourceOf = null } = {}) {
  const DIR_MODE = dirMode(runAs); // TODO 376b step 2 (git-user.mjs)
  // Resolve name and token atomically. Never infer identity from a possibly expired secret.
  async function repositoryCredential(owner, repo) {
    const entry = tokenFor ? await tokenFor(owner, repo, true) : null;
    if (entry == null) return null;
    if (typeof entry.name !== 'string' || !entry.name.trim() || typeof entry.token !== 'string' || !entry.token)
      refuse('git session repository credential unavailable; open a new session');
    return entry;
  }
  const sessions = new Map();
  const gone = new Map(); // #172: id -> why it was dropped
  // #172: first 4 hex of every session id name this runner (from GITHUB_RUN_ID, else random per process), so an id from
  // an earlier runner (hand-over / restart) gets a precise error instead of "not found".
  const runTag = /^\d+$/.test(String(env.GITHUB_RUN_ID || "")) ? ((Number(env.GITHUB_RUN_ID) * 31 + (Number(env.RUNNER_RESTARTS) || 0)) % 65536).toString(16).padStart(4, "0") : crypto.randomBytes(2).toString("hex");
  const stats = { opened: 0, closed: 0, expired: 0, runs: 0, refused: 0, pushes: 0 };
  // #103: token may be a function (reserve token pool): read it per command, scrub every token the pool knows.
  const tokNow = () => (typeof token === "function" ? token() : token);
  const basicOf = (t) => (t ? Buffer.from(`x-access-token:${t}`).toString("base64") : "");
  const scrub = (s, selected) => {
    const all = [selected, tokNow(), ...(secrets ? secrets() : []), ...[...sessions.values()].map((x) => x.tok)].filter(Boolean);
    return scrubber([...all, ...all.map(basicOf), ...all.map(encodeURIComponent)])(s);
  };
  let identity = null;
  fs.mkdirSync(root, { recursive: true, mode: DIR_MODE });
  sweepGitCredentials(root);

  const allowedOwners = () => String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean).map((a) => a.toLowerCase());
  const refuse = (m) => { stats.refused++; const e = new Error(`${m}. Nothing was changed.`); e.refused = true; throw e; };
  function baseEnv(home) {
    const e = {
      ...childEnvBase(env), HOME: home, LANG: "C.UTF-8",
      GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_PAGER: "cat", PAGER: "cat",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: env.GIT_ALLOW_PROTOCOL_TEST || "https",
      GIT_ASKPASS: "true", SSH_ASKPASS: "true", GIT_LFS_SKIP_SMUDGE: "0",
      GIT_CONFIG_COUNT: '0',
    };
    if (identity) Object.assign(e, { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email });
    return e;
  }
  // Preserve Git's owner check (reset exceptions, never trust '*'). Do not
  // inspect nested worktrees, including submodules already in a checkout.
  const PRE = ['-c','safe.directory=', '-c','submodule.recurse=false', '-c','fetch.recurseSubmodules=false',
    '-c','diff.ignoreSubmodules=all','-c','core.protectHFS=true','-c','core.protectNTFS=true',
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.file.allow=" + (env.GIT_ALLOW_PROTOCOL_TEST ? "always" : "never"), "-c", "advice.detachedHead=false"];
  // Git LFS: the clean/smudge filters normally live in the global config (which is off here), so they are given per
  // command when git-lfs is installed. A repository's .gitattributes can then only name this one filter.
  let lfsPre = null;
  async function lfsArgs() {
    if (lfsPre === null) {
      sweepGitCredentials(root); // the version probe bypasses withGitCredential
      const v = await exec(["lfs", "version"], { cwd: root, env: { ...childEnvBase(env), HOME: root }, timeoutMs: 10000, runAs }).catch(() => ({ code: 1 }));
      lfsPre = v.code === 0 ? ["-c", "filter.lfs.clean=git-lfs clean -- %f", "-c", "filter.lfs.smudge=git-lfs smudge -- %f",
        "-c", "filter.lfs.process=git-lfs filter-process", "-c", "filter.lfs.required=true"] : [];
    }
    return lfsPre;
  }
  async function git(s, args, timeoutMs = cfg.commandMs, tok = null, scopes = s?.scopes || []) {
    // #177 (audit 2026-12-11, TDrive): a session whose folder vanished (disk clean-up / earlier failure) made git fail
    // with a bare "spawn git ENOENT" (Node reports a missing cwd that way). Say the session is gone instead.
    if (s && !fs.existsSync(s.dir)) {
      drop(s.id, "its folder on the runner was removed");
      refuse(`git session ${s.id} is gone: its folder on the runner was removed; open a new one with git_session_open (unpushed changes in it are lost)`);
    }
    const selected=s?.tok || tok || tokNow();
    if (isNetworkGit(args)) noteRequest(`${(sourceOf && sourceOf(selected)) || 'unknown'}/git`);
    // Blobless clones can fetch lazily even on a nominally local command.
    // Never attach a helper to config, remote setup or local LFS inspection.
    const needsAuth=scopes.length && !['config','remote','init','rev-parse','symbolic-ref','status','branch','show-ref','count-objects','update-ref','for-each-ref'].includes(args[0]) &&
      (args[0]!=='lfs' || isNetworkGit(args));
    const command=args[0]==='status' ? ['status','--ignore-submodules=all',...args.slice(1)] : args;
    const argv=[...PRE, ...(await lfsArgs()), ...command];
    const child=baseEnv(s ? s.home : root);
    child.GIT_CEILING_DIRECTORIES=path.resolve(s ? s.base : path.dirname(root));
    child.GIT_DISCOVERY_ACROSS_FILESYSTEM='0';
    child.GIT_NO_REPLACE_OBJECTS='1';
    if(s) {
      child.GIT_DIR=path.resolve(s.dir,'.git');
      child.GIT_WORK_TREE=path.resolve(s.dir);
    }
    const options={cwd:s ? s.dir : root,env:child,timeoutMs,runAs};
    const r=await withGitCredential(root,needsAuth ? selected : null,scopes,options,o=>exec(argv,o));
    return {code:r.code,stdout:scrub(r.stdout,selected),stderr:scrub(r.stderr,selected),truncated:!!r.truncated || (r.stdout || '').length>=4*MAX_OUT};
  }
  async function ensureIdentity() {
    if (identity) return;
    let login = "custom-github-mcp", id = null;
    try { if (gh) { const u = await gh("GET", "/user"); login = u.data.login || login; id = u.data.id; } } catch {}
    identity = { name: login, email: id ? `${id}+${login}@users.noreply.github.com` : `${login}@users.noreply.github.com` };
  }
  function sweep() {
    const t = now();
    for (const [id, s] of sessions) if (!s.busy && t - s.last > cfg.idleMs) { drop(id, "expired"); stats.expired++; }
  }
  // #172: why a session id is no longer here (closed / expired / ...), so the error can say so; capped.
  function drop(id, reason = "deleted") {
    const s = sessions.get(id);
    if (!s) return;
    if (!s.internal) { gone.set(id, {reason, connection:s.connection}); if (gone.size > 500) gone.delete(gone.keys().next().value); }
    sessions.delete(id);
    try { fs.rmSync(s.base, { recursive: true, force: true }); } catch {}
  }
  function binding() {
    const id=gitConnection();
    if(!id) refuse('git session requires a trusted connection identity; reconnect and open a new session');
    return id;
  }
  function get(id) {
    sweep();
    const found = typeof id === "string" ? sessions.get(id) : null;
    const s = found && !found.internal ? found : null; // git_branch_transfer's own workspaces are not reachable
    const caller = binding();
    // Only the opener can see a tombstone. Never reveal another connection's session.
    if (!s) {
      const why = goneWhy(id, caller);
      if (why) refuse(`git session ${why}; open a new one with git_session_open (unpushed changes in it are lost)`);
    }
    const problem = sessionBindingError(s, caller);
    if (problem) refuse(problem);
    s.last = now();
    return s;
  }
  async function getForUse(id) {
    const s=get(id);
    // A changed selection or withdrawn extra-token grant must not silently
    // switch identities or reuse a credential the opener can no longer use.
    if (s.credentialSource) {
      const current = await repositoryCredential(s.owner, s.repo).catch(() => null);
      if (current?.name !== s.credentialSource) refuse('git session repository credential changed or unavailable; open a new session');
      if (sessions.get(id) !== s) refuse(SESSION_MISSING);
      s.tok = current.token; // same pool entry, possibly a renewed installation token
    }
    return s;
  }
  function goneWhy(id, caller) {
    const entry = typeof id === 'string' ? gone.get(id) : undefined;
    const r = entry?.connection === caller ? entry.reason : null;
    if (r === "closed") return "was already closed";
    if (r === "expired") return `expired after ${cfg.idleMs / 60000} idle minutes`;
    if (r) return `was deleted (${r})`;
    // A prior runner tag alone is not evidence that the caller owned the session.
    return null;
  }
  // 2026-12-09: at the limit, say WHICH sessions are open and when they free up (several agents share the runner; a
  // bare "close one" left callers stuck). Session ids are never shown: only their owner may close them.
  function fullMessage() {
    const t = now();
    const rows = [...sessions.values()].filter(s=>!s.internal && s.connection===gitConnection()).map((s) => {
      const idle = Math.max(0, t - s.last);
      const left = Math.max(1, Math.ceil((cfg.idleMs - idle) / 60000));
      const what = s.busy ? "running a command" : `idle ${Math.floor(idle / 60000)} min, expires in ~${left} min`;
      return `${s.owner}/${s.repo}${s.internal ? " (git_branch_transfer)" : ""}: ${what}`;
    });
    return `already ${sessions.size} open git sessions (limit GIT_MAX_SESSIONS = ${cfg.maxSessions}): ${rows.join("; ")}. ` +
      `Close one of YOUR sessions with git_session_close, or retry after the soonest expiry (sessions end after ` +
      `${cfg.idleMs / 60000} idle minutes). Other agents may be using the rest - don't wait idle; commit_files / ` +
      `patch_text write without a session`;
  }

  // One command at a time per session.
  function locked(s, fn) {
    const run = s.chain.then(async () => { s.busy = true; try { return await fn(); } finally { s.busy = false; s.last = now(); } });
    s.chain = run.catch(() => {});
    return run;
  }
  function checkSize(s) {
    const mb = dirMb(s.dir);
    if (mb > cfg.maxMb) { drop(s.id); refuse(`git session ${s.id} grew to ${Math.round(mb)} MB (limit GIT_SESSION_MAX_MB = ${cfg.maxMb}); it was deleted`); }
    return Math.round(mb * 10) / 10;
  }

  async function git_session_open(a = {}) {
    const connection=binding();
    sweepGitCredentials(root);
    const owner = String(a.owner || ""), repo = String(a.repo || "");
    if (!NAME_RE.test(owner) || !REPO_RE.test(repo) || repo === "." || repo === "..") refuse("bad owner or repo");
    const allowed = allowedOwners();
    if (!allowed.length) refuse("ALLOWED_OWNERS is not set; git sessions refuse every repository");
    if (!allowed.includes(owner.toLowerCase())) refuse(`owner "${owner}" is not allowed (ALLOWED_OWNERS: ${allowed.join(", ")})`);
    if (a.ref !== undefined && (typeof a.ref !== "string" || !/^[A-Za-z0-9._\/-]{1,250}$/.test(a.ref) || a.ref.startsWith("-") || a.ref.includes(".."))) refuse("bad ref");
    if (a.depth !== undefined && !(Number.isInteger(a.depth) && a.depth >= 1 && a.depth <= 100000)) refuse("depth must be a whole number 1-100000");
    const extras = a.extra_sources === undefined ? [] : a.extra_sources;
    if (!Array.isArray(extras) || extras.length > 5) refuse("extra_sources must list at most 5 repositories");
    const sources = [];
    for (const x of extras) {
      const so = String((x && x.owner) || ""), sr = String((x && x.repo) || "");
      if (!NAME_RE.test(so) || !REPO_RE.test(sr) || sr === "." || sr === "..") refuse("extra_sources: bad owner or repo");
      if (!allowed.includes(so.toLowerCase())) refuse(`extra_sources: owner "${so}" is not allowed (ALLOWED_OWNERS: ${allowed.join(", ")})`);
      const full = `${so}/${sr}`.toLowerCase();
      if (full === `${owner}/${repo}`.toLowerCase() || sources.some((s) => `${s.owner}/${s.repo}`.toLowerCase() === full)) refuse(`extra_sources: ${so}/${sr} is listed twice (the session repository is already "origin")`);
      sources.push({ remote: `src${sources.length + 1}`, owner: so, repo: sr });
    }
    sweep();
    if (sessions.size >= cfg.maxSessions) refuse(fullMessage());
    await ensureIdentity();
    const id = runTag + crypto.randomBytes(10).toString("hex"); // 24 hex: 4 = this runner (#172), 20 random
    const base = path.join(root, id);
    const s = { id, connection, base, dir: path.join(base, "w"), home: path.join(base, "h"), owner, repo, last: now(), busy: false, chain: Promise.resolve() };
    // #131: a repository an extra token serves is cloned and pushed with it (write = a session may push).
    // The pinned repository credential is accessible only via the bound session.
    const credential = await repositoryCredential(owner, repo);
    s.credentialSource = credential?.name ?? null;
    s.tok = credential?.token ?? null;
    fs.mkdirSync(s.home, { recursive: true, mode: DIR_MODE });
    sessions.set(id, s);
    const args = ["clone", "--no-tags", "--filter=blob:none", ...(a.depth ? ["--depth", String(a.depth)] : []), ...(a.ref ? ["--branch", a.ref] : []), "--", remoteUrl(owner, repo), s.dir];
    s.scopes=[`${owner}/${repo}`,...sources.map(x=>`${x.owner}/${x.repo}`)];
    const r = await locked(s, () => git(null, args, 110000, s.tok, [s.scopes[0]]));
    if (r.code !== 0) {
      drop(id);
      const err = cap(r.stderr.trim());
      // Bug hunt 2026-12-10: a missing repository came back as raw git output (with the runner's temp folder in it).
      if (/remote: Repository not found|fatal: repository '[^']*' not found/i.test(err)) {
        throw new Error(`git_session_open: repository ${owner}/${repo} not found (or the token cannot see it); no session opened`);
      }
      throw new Error(`git_session_open: clone failed: ${err.split(s.dir).join("<session folder>").slice(0, 2000)}`);
    }
    for (const x of sources) {
      const ra = await locked(s, () => git(s, ["remote", "add", x.remote, remoteUrl(x.owner, x.repo)]));
      if (ra.code !== 0) { drop(id); throw new Error(`git_session_open: could not add ${x.owner}/${x.repo} as ${x.remote}: ${ra.stderr.trim().slice(0, 500)}`); }
    }
    stats.opened++;
    const head = await locked(s, () => git(s, ["rev-parse", "HEAD"]));
    const br = await locked(s, () => git(s, ["rev-parse", "--abbrev-ref", "HEAD"]));
    return { session_id: id, owner, repo, branch: br.stdout.trim(), head: head.stdout.trim(), size_mb: checkSize(s),
      ...(sources.length ? { sources, sources_note: "read-only remotes: git_run [\"fetch\",\"src1\",\"<branch>\"] then use src1/<branch>; for Git LFS files also [\"lfs\",\"fetch\",\"src1\",\"src1/<branch>\"] before git_push" } : {}),
      identity, expires_after_idle_minutes: cfg.idleMs / 60000,
      next: "git_session_write (edit files) -> git_run [\"add\",\"-A\"] / [\"commit\",\"-m\",\"...\"] -> git_push -> git_session_close" };
  }

  async function git_session_write(a = {}) {
    const s = await getForUse(a.session_id);
    if (!Array.isArray(a.files) || !a.files.length || a.files.length > 500) refuse("files must list 1-500 entries");
    for (const f of a.files) {
      const why = checkWorkPath(f && f.path);
      if (why) refuse(`git_session_write: ${why}`);
      const kinds = ["text", "content_base64", "delete"].filter((k) => f[k] !== undefined && f[k] !== false);
      if (kinds.length > 1) refuse(`git_session_write: ${f.path}: give only one of text / content_base64 / delete`);
      if (!kinds.length && f.executable === undefined) refuse(`git_session_write: ${f.path}: nothing to do (give text, content_base64, delete or executable)`);
      if (f.append && !(f.text !== undefined || f.content_base64 !== undefined)) refuse(`git_session_write: ${f.path}: append needs text or content_base64`);
    }
    // Bug hunt 2026-12-13: "a" and "a/b" in one call failed half-way with a raw EEXIST / ENOTDIR error after the
    // earlier files were already written (and the refusal said "Nothing was changed").
    const clash = writePathClash(a.files.map((f) => f.path));
    if (clash) refuse(`git_session_write: ${clash}`);
    return locked(s, async () => {
      // Bug hunt 2026-12-13: every file is checked BEFORE anything is written. The symlink check used to run after
      // mkdirSync(parent, {recursive}), so "link/new/x.txt" with link -> outside created the folder "new" OUTSIDE the
      // work tree before refusing; and a refusal for file 3 came after files 1-2 were written.
      const root = fs.realpathSync(s.dir);
      for (const f of a.files) {
        if (!insideTree(root, path.join(s.dir, f.path))) refuse(`git_session_write: ${f.path} leaves the work tree`);
        // A symlink in the repository (link -> .git) must not give a way into .git (security review G1).
        if (insideGitDir(root, path.join(root, f.path))) refuse(`git_session_write: ${f.path} leads into .git, which is off limits`);
        if (!f.append && !f.delete && (f.text !== undefined || f.content_base64 !== undefined)) {
          const n = f.text !== undefined ? Buffer.byteLength(String(f.text), "utf8") : Buffer.from(String(f.content_base64), "base64").length;
          if (n > 100 * 1048576) refuse(`git_session_write: ${f.path} is over 100 MB`);
        }
      }
      const done = [];
      for (const f of a.files) {
        const full = path.join(s.dir, f.path);
        // Refuse writes through a symbolic link that leaves the work tree (checked again right before writing).
        if (!insideTree(root, full)) refuse(`git_session_write: ${f.path} leaves the work tree`);
        if (insideGitDir(root,full)) refuse('git_session_write: .git is off limits');
        const parent = path.dirname(full);
        fs.mkdirSync(parent, { recursive: true });
        const realParent = fs.realpathSync(parent);
        if (!(realParent === root || realParent.startsWith(root + path.sep))) refuse(`git_session_write: ${f.path} leaves the work tree`);
        if (insideGitDir(root, path.join(realParent, path.basename(full)))) refuse(`git_session_write: ${f.path} leads into .git, which is off limits`);
        try { if (fs.lstatSync(full).isSymbolicLink()) fs.unlinkSync(full); } catch {}
        if (f.delete) { fs.rmSync(full, { force: true }); done.push({ path: f.path, deleted: true }); continue; }
        if (f.text !== undefined || f.content_base64 !== undefined) {
          const buf = f.text !== undefined ? Buffer.from(String(f.text), "utf8") : Buffer.from(String(f.content_base64), "base64");
          if (f.append && fs.existsSync(full)) {
            const size = fs.statSync(full).size;
            if (size + buf.length > 100 * 1048576) refuse(`git_session_write: ${f.path} would be over 100 MB`);
            let sep = Buffer.alloc(0);
            if (f.text !== undefined && size > 0 && buf.length) {
              const fd = fs.openSync(full, "r"); const last = Buffer.alloc(1);
              try { fs.readSync(fd, last, 0, 1, size - 1); } finally { fs.closeSync(fd); }
              if (last[0] !== 0x0a) sep = Buffer.from("\n");
            }
            fs.appendFileSync(full, Buffer.concat([sep, buf]));
          } else {
            if (buf.length > 100 * 1048576) refuse(`git_session_write: ${f.path} is over 100 MB`);
            fs.writeFileSync(full, buf);
          }
        } else if (!fs.existsSync(full)) refuse(`git_session_write: ${f.path} does not exist (executable alone needs an existing file)`);
        let indexed = false;
        if (f.executable !== undefined) {
          const mode = f.executable ? 0o755 : 0o644;
          try { fs.chmodSync(full, mode); } catch (e) {
            // TODO 376b step 2: a file git checked out belongs to the git user, and only a file's owner may chmod it.
            // Replace it with our own copy (same bytes; the folder is shared, so unlink + create is allowed).
            if (!runAs || e.code !== "EPERM") throw e;
            const data = fs.readFileSync(full);
            fs.unlinkSync(full);
            fs.writeFileSync(full, data, { mode });
            fs.chmodSync(full, mode);
          }
          // Windows (local mode #82): the file system has no exec bit, so chmod is ignored and `git add` would record
          // 100644. Then record the mode in git's index instead (stages this file; a later `add -A` keeps the mode).
          if (!!(fs.statSync(full).mode & 0o100) !== !!f.executable) {
            const r = await git(s, ["update-index", "--add", `--chmod=${f.executable ? "+" : "-"}x`, "--", f.path]);
            if (r.code !== 0) refuse(`git_session_write: ${f.path}: could not record the executable bit (${(r.stderr || r.stdout).trim().slice(0, 200)})`);
            indexed = true;
          }
        }
        const st = fs.statSync(full);
        done.push({ path: f.path, bytes: st.size, executable: indexed ? !!f.executable : !!(st.mode & 0o100), ...(f.append ? { appended: true } : {}), ...(indexed ? { mode_set_in_index: true } : {}) });
      }
      return { session_id: s.id, written: done, size_mb: checkSize(s), next: "git_run [\"add\",\"-A\"] then [\"commit\",\"-m\",\"...\"]" };
    });
  }

  async function git_run(a = {}) {
    const s = await getForUse(a.session_id);
    const why = checkRunArgs(a.args);
    if (why) refuse(`git_run: ${why}`);
    stats.runs++;
    return locked(s, async () => {
      // A path argument that reaches .git through a symlink in the work tree (security review G1).
      const root = fs.realpathSync(s.dir);
      for (const x of a.args.slice(1)) {
        const v = x.startsWith("-") && x.includes("=") ? x.slice(x.indexOf("=") + 1) : x;
        if (v && !v.startsWith("-") && insideGitDir(root, path.join(root, v))) refuse(`git_run: "${x}" leads into .git, which is off limits`);
        // TODO 376b step 2 review (baOC02): an argument that is (or ends in) a symlink to something OUTSIDE the work
        // tree could make git read that file (-F / --file= / -t, --pathspec-from-file, grep -f, apply, blame
        // --contents). Checked for the plain value, the value after
        // "=" and the value glued to a short option (-Fx). Sessions are locked, so nothing changes in between.
        for (const c of new Set([x, v, ...shortValues(x)])) {
          // round 6: no "-" exception - a file name may start with "-" (-F-env reads the file "-env")
          if (c && !/^[\/~]/.test(c) && insideGitDir(root,path.join(root,c))) refuse('git_run: path leads into .git, which is off limits');
          if (c && !/^[\/~]/.test(c) && linksOutside(root, c)) refuse(`git_run: "${x}" is a symlink to something outside the work tree; git may not read through it`);
        }
      }
      const r = await git(s, a.args);
      return { session_id: s.id, command: `git ${a.args.join(" ")}`, exit_code: r.code, ok: r.code === 0,
        stdout: cap(r.stdout), stderr: cap(r.stderr), size_mb: checkSize(s) };
    });
  }

  // Both entry points verify the actual remote before comparing any paths.
  async function pushEvidence(s,branch) {
    return remotePushBase(argv=>git(s,argv),branch,async()=>{
      if(!gh || s.repo.endsWith('.wiki'))return null;
      return (await gh('GET',`/repos/${s.owner}/${s.repo}`)).data?.default_branch;
    },s.internal ? 'refs/mcp/verified-target' : null);
  }

  // Compare the actual outgoing commit, not HEAD (transfer has no checkout).
  // Guard checks never trim, line-split or accept incomplete Git output.
  async function verifyLanding(s,ref,{tip,base},what,tag=false) {
    if(workflowsAllowed())return base;
    const tool=s.internal?'git_branch_transfer':'git_push';
    const guarded=async argv=>{
      const result=await git(s,argv);
      if(result.code!==0 || result.truncated || (result.stdout && !result.stdout.endsWith('\0')))
        refuse(`${tool}: cannot verify ${what}; nothing pushed`);
      return result.stdout.split('\0').find(p=>p && isGuardedPath(s.owner,s.repo,p));
    };
    const changes=async (candidate,treeOnly=false)=>{
      const tree=candidate ? ['diff','--name-only','-z','--no-renames','--ignore-submodules=none',candidate,ref,'--']
        : ['ls-tree','-r','--name-only','-z',ref,'--'];
      const changed=await guarded(tree);
      if(changed || treeOnly)return changed;
      return guarded(['log','--format=','--name-only','-z','--no-renames',ref,...(candidate?['--not',candidate]:[]),'--']);
    };
    let selected=base, bad;
    if(!tag && !tip && base) {
      selected=await matchingRefBase(base,
        def=>defaultMergeBase(argv=>git(s,argv),def,ref),
        async candidate=>{bad=await changes(candidate,true);return !bad;});
      if(!selected && !bad)refuse(`${tool}: cannot verify guarded tree; nothing pushed`);
    } else bad=await changes(base);
    if(bad)refuse(`${tool}: ${what} changes ${bad}; ${guardedText(s.owner,s.repo,bad)}`);
    return selected;
  }

  async function git_push(a = {}) {
    const denied = uncheckableWriteRefusal("git_push"); // TODO 376b: like the Worker (protected paths)
    if (denied) refuse(denied);
    const s = await getForUse(a.session_id);
    // owner / repo stay required: the Worker checks repository-scoped access from them before the call arrives.
    if (!a.owner || !a.repo) refuse(`git_push: give owner and repo too (this session is owner "${s.owner}", repo "${s.repo}")`);
    if (String(a.owner).toLowerCase() !== s.owner.toLowerCase() || String(a.repo).toLowerCase() !== s.repo.toLowerCase()) {
      refuse(`git_push: this session is ${s.owner}/${s.repo}, not ${a.owner}/${a.repo}`);
    }
    // branch defaults to the branch checked out in the session (refused on a detached HEAD).
    let branch = String(a.branch ?? "");
    if (a.branch === undefined || a.branch === null) {
      const cur = await git(s, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      branch = cur.code === 0 ? cur.stdout.trim() : "";
      if (!branch) refuse("git_push: no branch given and the session is not on a branch (detached HEAD); pass branch");
    }
    if (badBranch(branch)) refuse(`git_push: bad branch name "${branch.slice(0, 100)}"`);
    const tags = a.tags === undefined ? [] : a.tags;
    if (!Array.isArray(tags) || tags.length > 50 || tags.some((t) => typeof t !== "string" || !/^[A-Za-z0-9._\/-]{1,250}$/.test(t) || t.startsWith("-") || t.includes(".."))) refuse("git_push: bad tags list");
    if (a.force_with_lease && !cfg.forcePush) refuse("git_push: force_with_lease is off on this server (variable GIT_FORCE_PUSH=on turns it on; plain --force is never used)");
    return locked(s, async () => {
      const evidence=await pushEvidence(s,branch);
      const {tip}=evidence;
      const selected=await verifyLanding(s,'HEAD',evidence,'a commit to push');
      for(const t of tags) {
        const ref=`refs/tags/${t}^{commit}`;
        if((await git(s,['rev-parse','--verify','-q',ref])).code!==0) refuse(`git_push: tag ${t} not found in this session`);
        await verifyLanding(s,ref,{base:selected},`tag ${t}`,true);
      }
      const lfs = await git(s, ["lfs", "ls-files", "--name-only"]);
      let lfsPushed = false;
      if (lfs.code === 0 && lfs.stdout.trim()) {
        const lp = await git(s, ["lfs", "push", "origin", "HEAD"], 110000);
        if (lp.code !== 0) throw new Error(`git_push: Git LFS upload failed, nothing pushed: ${lp.stderr.trim().slice(0, 1000)}`);
        lfsPushed = true;
      }
      const refspecs = [`HEAD:refs/heads/${branch}`, ...tags.map((t) => `refs/tags/${t}:refs/tags/${t}`)];
      const args = ["push", "--porcelain", ...(a.force_with_lease || !tip ? [`--force-with-lease=refs/heads/${branch}:${tip || ''}`] : []), "origin", ...refspecs];
      const r = await git(s, args, 110000);
      stats.pushes++;
      const head = (await git(s, ["rev-parse", "HEAD"])).stdout.trim();
      if (r.code !== 0) {
        const msg = `${r.stdout}\n${r.stderr}`.trim();
        const rejected = /rejected|non-fast-forward|fetch first|stale info/.test(msg);
        throw new Error(`git_push: ${rejected ? "rejected - the branch moved or has commits this session doesn't have (git_run fetch + merge/rebase, then push again)" : "failed"}: ${cap(msg).slice(0, 2000)}`);
      }
      // --porcelain marks each ref: "=" up to date, " " fast-forward, "+" forced, "*" new. Live 2026-12-09 a push sent
      // in the same parallel batch as its commit ran first and answered pushed: true although nothing was sent.
      const upToDate = pushWasNoOp(r.stdout);
      return { pushed: !upToDate, ...(upToDate ? { up_to_date: true,
        note: `nothing new to push: ${branch} on GitHub is already at ${head.slice(0, 7)}. If you expected a new commit, it was not made yet (check git_run ["status"] / ["log","-1"]; run commit and push as separate, sequential calls)` } : {}),
        owner: s.owner, repo: s.repo, branch, commit: head, tags, lfs_uploaded: lfsPushed,
        forced: !!a.force_with_lease, report: cap(r.stdout.trim()) };
    });
  }

  // TODO-6 #100: a whole branch to another repository (or branch name) in one call, in a private throwaway session.
  async function git_branch_transfer(a = {}) {
    const deniedT = uncheckableWriteRefusal("git_branch_transfer"); // TODO 376b
    if (deniedT) refuse(deniedT);
    const so = String(a.source_owner || a.owner || ""), sr = String(a.source_repo || ""), sb = String(a.source_branch || "");
    const to = String(a.owner || ""), tr = String(a.repo || ""), tb = String(a.branch || sb);
    const mode = a.mode === undefined ? "history" : a.mode;
    for (const [o, r] of [[so, sr], [to, tr]]) if (!NAME_RE.test(o) || !REPO_RE.test(r) || r === "." || r === "..") refuse("git_branch_transfer: bad owner or repo");
    if (badBranch(sb)) refuse("git_branch_transfer: bad source_branch");
    if (badBranch(tb)) refuse("git_branch_transfer: bad branch");
    if (!["history", "snapshot"].includes(mode)) refuse("git_branch_transfer: mode must be \"history\" or \"snapshot\"");
    if (a.lfs !== undefined && typeof a.lfs !== "boolean") refuse("git_branch_transfer: lfs must be true or false");
    if (a.message !== undefined && (typeof a.message !== "string" || !a.message.trim() || a.message.length > 5000 || a.message.includes("\0"))) refuse("git_branch_transfer: message must be 1-5000 characters");
    const allowed = allowedOwners();
    if (!allowed.length) refuse("ALLOWED_OWNERS is not set; git sessions refuse every repository");
    for (const o of [so, to]) if (!allowed.includes(o.toLowerCase())) refuse(`git_branch_transfer: owner "${o}" is not allowed (ALLOWED_OWNERS: ${allowed.join(", ")})`);
    const same = so.toLowerCase() === to.toLowerCase() && sr.toLowerCase() === tr.toLowerCase();
    if (same && sb === tb) refuse("git_branch_transfer: source and target are the same branch");
    if (a.delete_source) {
      if (!gh) refuse("git_branch_transfer: delete_source needs the GitHub API client on this server");
      let def = null;
      try { def = (await gh("GET", `/repos/${so}/${sr}`)).data.default_branch; } catch (e) { throw new Error(`git_branch_transfer: could not read ${so}/${sr}: ${String(e.message || e).slice(0, 300)}`); }
      if (def === sb) refuse(`git_branch_transfer: ${sb} is the default branch of ${so}/${sr}; it is never deleted (copy without delete_source, or change the default branch first)`);
    }
    sweep();
    if (sessions.size >= cfg.maxSessions) refuse(fullMessage());
    await ensureIdentity();
    const id = `x${crypto.randomBytes(11).toString("hex")}`;
    const base = path.join(root, id);
    const s = { id, base, dir: path.join(base, "w"), home: path.join(base, "h"), owner: to, repo: tr, last: now(), busy: false, chain: Promise.resolve(), internal: true };
    s.tok = (await repositoryCredential(to, tr))?.token ?? null; // target credential, single call
    s.scopes=[`${to}/${tr}`,`${so}/${sr}`];
    fs.mkdirSync(s.home, { recursive: true, mode: DIR_MODE });
    sessions.set(id, s);
    stats.transfers = (stats.transfers || 0) + 1;
    const fail = (what, r) => new Error(`git_branch_transfer: ${what} failed, nothing was changed on GitHub: ${cap(`${r.stderr}\n${r.stdout}`.trim()).slice(0, 1500)}`);
    const step = async (args, what, t) => { const r = await git(s, args, t); if (r.code !== 0) throw fail(what, r); return r.stdout.trim(); };
    try {
      return await locked(s, async () => {
        // The SOURCE branch is fetched first and in full (every object local, so Git LFS can scan it), then the
        // target's branches blob-less (only commits + trees are needed to compare / verify; nothing is checked out).
        // TODO 376b step 2 (live e2e 2026-12-14): git itself creates the work folder, so with a separate git user
        // (git-user.mjs) it belongs to that user; a folder made here belonged to the runner -> "dubious ownership".
        const ini = await git(null, ["init", "-q", s.dir]);
        if (ini.code !== 0) throw fail("preparing the workspace", ini);
        await step(["remote", "add", "origin", remoteUrl(to, tr)], "adding the target");
        const remote = same ? "origin" : "src";
        if (!same) await step(["remote", "add", "src", remoteUrl(so, sr)], "adding the source");
        const f = await git(s, ["fetch", "--no-tags", remote, `+refs/heads/${sb}:refs/mcp/source`], 110000);
        if (f.code !== 0) {
          if (/couldn't find remote ref|not our ref|no such ref/i.test(f.stderr)) refuse(`git_branch_transfer: branch "${sb}" not found in ${so}/${sr}`);
          throw fail(`fetching ${so}/${sr} ${sb}`, f);
        }
        checkSize(s);
        await step(["config", "remote.origin.promisor", "true"], "preparing the target fetch");
        await step(["config", "remote.origin.partialclonefilter", "blob:none"], "preparing the target fetch");
        const tf = await git(s, ["fetch", "--no-tags", "--filter=blob:none", "origin", "+refs/heads/*:refs/mcp/count/*"], 110000);
        if (tf.code !== 0) throw fail(`fetching the target ${to}/${tr}`, tf);
        checkSize(s);
        const srcSha = await step(["rev-parse", "refs/mcp/source^{commit}"], "reading the source tip");
        const evidence=await pushEvidence(s,tb);
        const prev=evidence.tip;
        checkSize(s);
        const result = (extra) => ({ mode, source: { owner: so, repo: sr, branch: sb, commit: srcSha }, target: { owner: to, repo: tr, branch: tb, previous: prev, ...extra.target }, ...extra.rest });
        let newSha, commits;
        if (mode === "history") {
          if (prev === srcSha) {
            return result({ target: { commit: prev }, rest: { transferred: false, note: "the target branch is already at the source commit; nothing to do", commits_pushed: 0, source_deleted: false } });
          }
          if (prev) {
            const anc = await git(s, ["merge-base", "--is-ancestor", prev, srcSha]);
            if (anc.code === 1) refuse(`git_branch_transfer: target branch "${tb}" already exists in ${to}/${tr} with commits that are not in the source; history mode never rewrites a branch (pick another target branch, or use mode "snapshot" to add one commit on top)`);
            if (anc.code !== 0) throw fail("comparing the branches", anc);
          }
          // The all-head snapshot is for counts only, never permission evidence.
          commits = Number(await step(['rev-list','--count',srcSha,'--not','--glob=refs/mcp/count/*'],'counting the commits'));
          newSha = srcSha;
        } else {
          const tree = await step(["rev-parse", `${srcSha}^{tree}`], "reading the source tree");
          const baseTree = prev ? await step(["rev-parse", `${prev}^{tree}`], "reading the target tree") : EMPTY_TREE;
          if (baseTree === tree) {
            return result({ target: { commit: prev, tree }, rest: { transferred: false, note: "the target branch already has exactly these files; nothing to do", commits_pushed: 0, source_deleted: false } });
          }
          const msg = a.message || `Snapshot of ${so}/${sr} ${sb} (${srcSha.slice(0, 12)})`;
          newSha = await step(["commit-tree", tree, ...(prev ? ["-p", prev] : []), "-m", msg], "creating the snapshot commit");
          commits = 1;
        }
        await verifyLanding(s,newSha,evidence,mode==='history'?'a commit to push':'the snapshot');
        // Git LFS: download from the source, upload to the target, before the push (GitHub needs the objects first).
        const pre = await lfsArgs();
        let wantLfs = a.lfs === true;
        if (a.lfs === undefined && pre.length) {
          const ga = await git(s, ["cat-file", "-p", `${srcSha}:.gitattributes`]);
          wantLfs = ga.code === 0 && /filter=lfs/.test(ga.stdout);
        }
        let lfsDone = false;
        if (wantLfs) {
          if (!pre.length) throw new Error("git_branch_transfer: the source uses Git LFS but git-lfs is not installed on this runner; nothing was changed");
          await step(["update-ref", "refs/heads/mcp-transfer-src", srcSha], "marking the source");
          await step(["lfs", "fetch", ...(mode === "history" ? ["--all"] : []), remote, "refs/heads/mcp-transfer-src"], "downloading Git LFS objects", 110000);
          checkSize(s);
          await step(["update-ref", "refs/heads/mcp-transfer-out", newSha], "marking the result");
          await step(["lfs", "push", "origin", "refs/heads/mcp-transfer-out"], "uploading Git LFS objects", 110000);
          lfsDone = true;
        }
        const p = await git(s, ['push','--porcelain',`--force-with-lease=refs/heads/${tb}:${prev || ''}`,'origin',`${newSha}:refs/heads/${tb}`], 110000);
        stats.pushes++;
        if (p.code !== 0) {
          const msg = `${p.stdout}\n${p.stderr}`.trim();
          throw new Error(`git_branch_transfer: push to ${to}/${tr} ${tb} ${/rejected|non-fast-forward|fetch first/.test(msg) ? "rejected - the target branch moved meanwhile; call again" : "failed"}; nothing was deleted: ${cap(msg).slice(0, 1500)}`);
        }
        const ls = await step(["ls-remote", "origin", `refs/heads/${tb}`], "verifying the target");
        const now_ = (ls.split(/\s+/)[0] || "").trim();
        if (now_ !== newSha) throw new Error(`git_branch_transfer: pushed, but ${to}/${tr} ${tb} is at ${now_ || "(missing)"} instead of ${newSha}; the source was NOT deleted`);
        let deleted = false;
        if (a.delete_source) {
          const d = await git(s, ["push", "--porcelain", `--force-with-lease=refs/heads/${sb}:${srcSha}`, remote, `:refs/heads/${sb}`], 110000);
          if (d.code !== 0) {
            return result({ target: { commit: newSha }, rest: { transferred: true, commits_pushed: commits, lfs_uploaded: lfsDone, source_deleted: false,
              warning: `the copy is complete and verified, but deleting the source branch failed (it moved, or is protected): ${cap(`${d.stdout}\n${d.stderr}`.trim()).slice(0, 800)}` } });
          }
          deleted = true;
        }
        return result({ target: { commit: newSha }, rest: { transferred: true, verified: true, commits_pushed: commits, lfs_uploaded: lfsDone, source_deleted: deleted } });
      });
    } finally {
      drop(id);
    }
  }

  async function git_session_close(a = {}) {
    // Repeat close is idempotent only for a known tombstone owned by this connection.
    if (typeof a.session_id !== 'string' || !a.session_id) refuse('session_id is required');
    sweep();
    const why = goneWhy(a.session_id, binding());
    if (why) return { closed:true, session_id:a.session_id, already_gone:true, note:`nothing to close: the session ${why}` };
    const s = get(a.session_id); // opener can still discard a revoked session
    // owner / repo accepted (audit 2026-12-15: agents pass them because git_push requires them); never close another repo's session.
    if ((a.owner !== undefined && String(a.owner).toLowerCase() !== s.owner.toLowerCase()) || (a.repo !== undefined && String(a.repo).toLowerCase() !== s.repo.toLowerCase())) {
      refuse(`git_session_close: this session is ${s.owner}/${s.repo}, not ${a.owner ?? s.owner}/${a.repo ?? s.repo}. Nothing was closed.`);
    }
    await s.chain;
    drop(s.id, "closed");
    stats.closed++;
    return { closed: true, session_id: s.id };
  }

  const timer = setInterval(sweep, 60000);
  if (timer.unref) timer.unref();
  return {
    tools: { git_session_open, git_session_write, git_run, git_push, git_session_close, git_branch_transfer },
    stats: () => ({ transfers: 0, ...stats, open: sessions.size, max_sessions: cfg.maxSessions, idle_minutes: cfg.idleMs / 60000, max_mb: cfg.maxMb, force_push: cfg.forcePush,
      isolation: runAs ? `user ${runAs.user} (sessions in ${root})` : gitIsolation(env) }),
    closeAll() { clearInterval(timer); for (const id of [...sessions.keys()]) drop(id); },
  };
}
