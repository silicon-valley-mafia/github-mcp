// Per-connection permission profiles (TODO #76 Part B).
// A "connection" = one client key from MCP_KEY. It is identified by a short SHA-256 id of the key, never the key
// itself. A profile can only NARROW what the server's GitHub token allows; it never widens it.
// Pure functions + a tiny KV store wrapper, so the Worker and the tests share the same logic.
import { parseResearchId, searchScopes } from "./research-ids.js";
import { parseFullAppPolicy, catalog as fullAppCatalog, actionOf as fullAppAction, toRequest as fullAppRequest, policyProblem as fullAppPolicyProblem, graphqlCommand as fullAppGraphql, effectiveCommand as fullAppEffective } from "./full-app.js";

export const TIERS = ["read-only", "read-write", "full"];
export const DEFAULT_TIER = "read-only";

// ---------- tool classification ----------
// effect: "read" | "write" | "destructive". Explicit names win over patterns.
const EXPLICIT = {
  // custom tools (runner/*.mjs)
  read_file_any_size: "read", list_files: "read", read_blob: "read", grep_repo: "read", read_file_padded: "read",
  download_folder: "read", // save_to is upgraded to write by effectOf()
  fetch_url: "write", // mode "send" (nothing written to GitHub) is downgraded to read by effectOf()
  server_info: "read", wake_runner: "read",
  wait_for_checks: "read", // waits for CI + reads failed-job logs (runner/ci-tools.mjs)
  search_job_log: "read", // greps one whole job log (runner/ci-tools.mjs)
  read_pull_requests: "read", // many PRs in one call (runner/pr-tools.mjs)
  repo_overview: "read", // repository overview in one call (runner/overview-tools.mjs)
  upload_release_asset: "write", // overwrite:true is upgraded to destructive by effectOf()
  // runner/issue-tools.mjs (#83 items 19, 21, 23)
  milestones: "write", // action list is read, delete is destructive (effectOf())
  create_repository_from_template: "write",
  search: "read", fetch: "read", // runner/research-tools.mjs (#83 item 27, ChatGPT deep research interface)
  undo_commit: "write", // runner/undo-tools.mjs (#83 item 31): one new commit; dry_run:true is a read
  wiki: "write", // runner/wiki-tools.mjs (#83 item 18): list/read/search are read, delete is destructive (effectOf())
  write_binary: "write", upload_chunk: "write", delete_upload: "write", // runner-local scratch, not GitHub
  commit_files: "write", append_text: "write", patch_text: "write",
  copy_path: "write", concat_parts: "write", update_repository: "write", issue_dependencies: "write", sub_issues: "write",
  update_ref: "write", // force:true is upgraded to destructive by effectOf()
  delete_branch: "destructive", delete_repository: "destructive",
  actions_cleanup: "destructive", // dry_run (the default) is downgraded to read by effectOf()
  // git sessions (runner/git-sessions.mjs): only git_push changes GitHub; the rest work in a private local clone.
  // Security review G1 (2026-12-13): writing files or running a changing git command in a session can set up git to
  // run programs, so those are writes; git_run is a read only for the read-only commands in GIT_READ_CMDS (effectOf()).
  git_session_open: "read", git_session_write: "write", git_run: "write", git_session_close: "read",
  git_push: "write", // force_with_lease:true is upgraded to destructive by effectOf()
  git_branch_transfer: "write", // delete_source:true (a move) is upgraded to destructive by effectOf()
  // official tools whose names don't follow the patterns below
  issue_read: "read", pull_request_read: "read", actions_get: "read", actions_list: "read", get_job_logs: "read",
  projects_get: "read", projects_list: "read", custom_properties_read: "read", repository_ruleset_read: "read",
  check_dependency_vulnerabilities: "read", semantic_issue_similarity_search: "read", github_support_docs_search: "read",
  run_secret_scanning: "read",
  // read-only per GitHub's own annotations, but their names don't match READ_RE (2026-12-11: read-only connections
  // were refused them as "write")
  ui_get: "read", find_duplicate: "read", issue_artifact_read: "read", pull_request_artifact_read: "read",
  merge_pull_request: "destructive", mark_all_notifications_read: "write", delete_file: "destructive",
  // Official main 2026-12-01 (github-mcp-server PR #3986, not yet in a release): auto-merge is a merge that happens
  // later, so it gets the same level as merge_pull_request (without this line the name would fall to "write").
  enable_pull_request_auto_merge: "destructive",
};
const READ_RE = /^(get_|list_|search_|read_)/;
const DESTRUCTIVE_RE = /^(delete_|remove_|dismiss_)/;

export function baseEffect(tool) {
  if (Object.prototype.hasOwnProperty.call(EXPLICIT, tool)) return EXPLICIT[tool];
  if (READ_RE.test(tool)) return "read";
  if (DESTRUCTIVE_RE.test(tool)) return "destructive";
  return "write"; // unknown tools are treated as writes (safe default)
}

// ---------- github_api (TODO #94a): one tool, its effect comes from its arguments ----------
// Shared by the Worker (permissions) and the runner (execution), so both read a call the same way.
export const API_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
// Arg-dependent tools: listed for every tier that may read; each call is then judged by effectOf().
export const ARG_DEPENDENT = new Set(["github_api", "gh_run", "milestones", "wiki", "git_run", "full_app"]);
// git_run commands that only look (security review G1). Everything else changes the session (files, index, refs,
// config through --output...) and needs a write level.
export const GIT_READ_CMDS = new Set(["status", "diff", "log", "show", "ls-files", "ls-tree", "rev-parse", "rev-list",
  "blame", "describe", "shortlog", "grep", "cat-file", "merge-base", "show-ref", "for-each-ref", "count-objects", "fetch"]);
// git branch only lists with these options (no names): a read.
const GIT_BRANCH_LIST_OPTS = new Set(["-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose", "--show-current"]);
export function gitRunEffect(args) {
  if (!Array.isArray(args) || !args.length) return "write";
  const [sub, ...rest] = args;
  if (GIT_READ_CMDS.has(sub)) return "read";
  if (sub === "branch" && rest.every((a) => GIT_BRANCH_LIST_OPTS.has(a))) return "read";
  return "write";
}
// Write tools with dry_run (runner/plan.mjs, #83 item 30): {dry_run: true} is a read. They stay unlisted for read-only
// connections (tool lists unchanged), which can still preview through `github` {tool, arguments}.
export const DRY_RUN_TOOLS = new Set(["commit_files", "patch_text", "append_text", "undo_commit"]);
// True when a GraphQL document contains a mutation (or a subscription) operation. Strings and comments are removed
// first; any remaining `mutation` keyword counts (a false positive only means the call needs write access).
// Security review G2: one pass from left to right, so a quote inside a comment can't hide the text after it (the old
// regexes paired quotes across comments). A comment ends at \n or \r; a plain string may not span lines; anything left
// open (string, block string) counts as a write (fail closed).
export function graphqlIsWrite(q) {
  const src = String(q || "");
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "#") {
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++;
      out += " ";
    } else if (src.startsWith('"""', i)) {
      i += 3;
      for (;;) {
        if (i >= src.length) return true;
        if (src.startsWith('\\"""', i)) { i += 4; continue; }
        if (src.startsWith('"""', i)) { i += 3; break; }
        i++;
      }
      out += " ";
    } else if (c === '"') {
      i++;
      for (;;) {
        if (i >= src.length || src[i] === "\n" || src[i] === "\r") return true;
        if (src[i] === "\\") { if (src[i + 1] === "\n" || src[i + 1] === "\r") return true; i += 2; continue; }
        if (src[i] === '"') { i++; break; }
        i++;
      }
      out += " ";
    } else { out += c; i++; }
  }
  return /(^|[^A-Za-z0-9_])(mutation|subscription)([^A-Za-z0-9_]|$)/.test(out);
}
// Parse a github_api call. Returns { method, path, graphql, write, effect, owner, repo, scope } or { error }.
export function parseApiCall(args = {}) {
  const bad = (error) => ({ error });
  if (args.graphql !== undefined) {
    if (typeof args.graphql !== "string" || !args.graphql.trim()) return bad("graphql must be a non-empty GraphQL document");
    if (args.path !== undefined || (args.method !== undefined && String(args.method).toUpperCase() !== "POST")) return bad("give either graphql (with optional variables) or method + path, not both");
    const write = graphqlIsWrite(args.graphql);
    return { method: "GRAPHQL", path: write ? "mutation" : "query", graphql: true, write, effect: write ? "write" : "read", owner: null, repo: null, scope: "graphql" };
  }
  const method = String(args.method === undefined ? "GET" : args.method).toUpperCase();
  if (!API_METHODS.includes(method)) return bad(`method must be one of ${API_METHODS.join(", ")}`);
  const raw = args.path;
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.length > 2000) return bad("path must start with / and be at most 2000 characters (for example /repos/OWNER/REPO/releases)");
  if (/[\x00-\x20\\]|:\/\/|%(2e|2f|5c|00)/i.test(raw)) return bad("path must not contain spaces, control characters, backslashes, a scheme or encoded . / \\");
  // Canonicalize only the route prefix. Repository, ref and file names retain case.
  const path = raw.split("?")[0].replace(/^\/[^/]+/, first => first.toLowerCase());
  // Live 2026-12-11 07:36Z: POST path "/graphql" was refused as an account-wide write with no hint of the right form.
  if (/^\/graphql\/?$/i.test(path)) return bad("for GraphQL give graphql (the query text) and optional variables instead of method + path /graphql");
  const segs = path.split("/").slice(1);
  if (segs.some((s, i) => s === "." || s === ".." || (s === "" && i < segs.length - 1))) return bad("path must not contain empty, . or .. segments");
  let owner = null, repo = null, scope = "global";
  if (segs[0] === "repos" && segs[1]) { owner = segs[1]; repo = segs[2] || null; scope = "repo"; if (!repo) return bad("a /repos path needs /repos/OWNER/REPO"); }
  else if ((segs[0] === "orgs" || segs[0] === "users") && segs[1]) { owner = segs[1]; scope = segs[0] === "orgs" ? "org" : "user"; }
  let effect = method === "GET" || method === "HEAD" ? "read" : method === "DELETE" ? "destructive" : "write";
  if (effect === "write" && /\/transfer$/.test(path)) effect = "destructive"; // moving a repository away
  // Merging a pull request is destructive everywhere else (merge_pull_request, gh pr merge); the raw API was "write",
  // so a read-write connection could merge through github_api (found 2026-12-11).
  if (method === "PUT" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge\/?$/.test(path)) effect = "destructive";
  return { method, path, graphql: false, write: effect !== "read", effect, owner, repo, scope };
}
// "METHOD path-glob" rules, e.g. "GET *", "POST /repos/me/*/releases*", "GRAPHQL query".
export function apiRuleMatches(rules, call) {
  return rules.some((r) => {
    const m = /^\s*(\S+)\s+(\S.*?)\s*$/.exec(String(r));
    if (!m) return false;
    return glob(m[1], call.method) && glob(m[2], call.path);
  });
}

// Repository settings that are hard to take back (2026-12-11): making a repository public exposes everything in it
// (forks / clones can't be recalled), archiving makes it read-only for everyone, renaming breaks every link and clone
// URL others hold. Same level as transferring or deleting it. Other settings stay writes.
export function riskyRepoSettings(b, current = "") {
  if (!b || typeof b !== "object") return false;
  return String(b.visibility || "").toLowerCase() === "public" || b.private === false || b.private === "false" ||
    b.archived === true || b.archived === "true" || (typeof b.name === "string" && b.name.trim() !== "" && b.name.trim().toLowerCase() !== String(current).toLowerCase());
}

// Arguments can make a call more dangerous than its name.
export function effectOf(tool, args = {}) {
  // full_app (owner 2026-12-15): the catalog command's own effect; find / schema / list / accounts only read.
  if (tool === "full_app") {
    const act = fullAppAction(args);
    if (act === "invalid") return "write";
    if (act === "graphql") return typeof args.graphql === "string" && !graphqlIsWrite(args.graphql) ? "read" : "destructive";
    if (act !== "run") return "read";
    const c = fullAppCatalog().get(String(args.command || ""));
    return c ? fullAppEffective(c, args).effect : "write";
  }
  if (tool === "github_api") {
    const c = parseApiCall(args);
    if (c.error) return "write";
    if (c.method === "PATCH" && /^\/repos\/[^/]+\/[^/]+\/?$/.test(c.path) && riskyRepoSettings(args.body, c.repo)) return "destructive";
    return c.effect;
  }
  if (tool === "update_repository" && riskyRepoSettings(args, args.repo)) return "destructive";
  if (tool === "gh_run") {
    const c = parseGhCall(args);
    return c.error ? "write" : c.effect;
  }
  if (tool === "git_run") return gitRunEffect(args.args);
  const base = baseEffect(tool);
  // #83 item 30: a dry run writes nothing (runner/plan.mjs), so read-only connections may preview changes.
  if (DRY_RUN_TOOLS.has(tool) && args.dry_run === true) return "read";
  if (tool === "update_ref" && args.force) return "destructive";
  if (tool === "git_push" && args.force_with_lease) return "destructive";
  if (tool === "git_branch_transfer" && args.delete_source) return "destructive"; // deletes the source branch
  if (tool === "actions_cleanup") return args.dry_run === false ? "destructive" : "read";
  // 2026-12-15: wait_for_checks re-runs cancelled Actions jobs when rerun_cancelled > 0 (a write: it starts CI jobs)
  if (tool === "wait_for_checks") return args.rerun_cancelled !== undefined && args.rerun_cancelled !== null && Number(args.rerun_cancelled) !== 0 ? "write" : "read";
  if (tool === "copy_path" && (args.delete_source || args.move)) return "destructive";
  if (tool === "commit_files" && Array.isArray(args.files) && args.files.some((f) => f && f.delete)) return "destructive";
  if (tool === "concat_parts" && args.delete_parts) return "destructive";
  if (tool === "upload_release_asset" && args.overwrite === true) return "destructive"; // deletes the old asset
  if (tool === "milestones") return args.action === "list" ? "read" : args.action === "delete" ? "destructive" : "write";
  if (tool === "wiki") return ["list", "read", "search"].includes(args.action) ? "read" : args.action === "delete" ? "destructive" : "write";
  if (tool === "download_folder" && args.save_to) return "write"; // commits the zip to save_to
  if (tool === "fetch_url") return args.mode === "send" || (args.download_id && !args.url) ? "read" : "write"; // follow-ups only read the job
  if (/^(delete|remove)/i.test(String(args.method || args.action || ""))) return "destructive";
  return base;
}

// MCP tool annotations derived from the same table (clients treat them as hints only; we still enforce).
export function annotationsFor(tool) {
  // Static MCP hints describe all argument forms, including save_to.
  if (tool === 'download_folder') return {readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:true};
  const e = baseEffect(tool);
  // idempotentHint (#83 item 2): repeating a read changes nothing; writes are not assumed idempotent (an identical
  // second create/append/commit makes a second change) - callers get that only by passing idempotency_key.
  return { readOnlyHint: e === "read", destructiveHint: e === "destructive", idempotentHint: e === "read", openWorldHint: true };
}

// Human title (#83 item 2) for tools that ship without one (ours): "read_file_any_size" -> "Read file any size".
const TITLE_WORDS = { github: "GitHub", api: "API", gh: "gh CLI", pr: "PR", prs: "PRs", ci: "CI", ref: "ref", sha: "SHA", mcp: "MCP" };
export function titleFor(name) {
  const parts = String(name || "").split("_").filter(Boolean);
  return parts.map((w, i) => TITLE_WORDS[w] || (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}

const TIER_ALLOWS = {
  "read-only": new Set(["read"]),
  "read-write": new Set(["read", "write"]),
  full: new Set(["read", "write", "destructive"]),
};

// ---------- profile shape ----------
// { tier, enabled, label, expires_at (ISO|null), allow_tools[], deny_tools[], repos[], write_branches[],
//   deny_paths[], calls_per_minute (number|null), oauth_idle_days (null|0|1..3650),
//   workflow_writes ("off" | "on" | ["owner/repo" | "!owner/repo", ...]), extra_tokens, token_choice ("auto" | "user" |
//   "reserve") }  — every list accepts * wildcards.

// Writing .github/workflows/ (TODO #122). A workflow runs code with the repository's secrets, so it is OFF by default
// for every connection, for our tools AND the official ones called through this server. "on" = any repository the
// connection may write. A list mixes inclusions (owner/repo) and exclusions (!owner/repo), * wildcards in both:
// allowed = matches an inclusion (none listed = every repository, e.g. "on, !me/prod") and no exclusion; an
// exclusion always wins. The Worker tells the runner per call (header x-mcp-workflows: 1), so the runner's own
// guards (file tools, git_push, github_api) follow the same rule.
export const WORKFLOW_DIR_RE = /^\.github\/workflows(\/|$)/i;
const WF_REPO_RE = /^[A-Za-z0-9_.*-]+\/[A-Za-z0-9_.*-]+$/;
const WF_ALL_RE = /^(on|yes|true|all|\*|\*\/\*)$/i;
// input -> "off" | "on" | [entries: "owner/repo" inclusions, "!owner/repo" exclusions]; undefined = invalid.
// "on" inside a list ("on, !me/prod") means "every repository" and is dropped (no inclusion = every repository).
export function parseWorkflowWrites(v) {
  if (v === null || v === undefined || v === false) return "off";
  if (v === true) return "on";
  const items = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (!items.length) return "off";
  if (items.length === 1 && /^(off|no|false|none)$/i.test(items[0])) return "off";
  if (items.length > 100) return undefined;
  const out = [];
  let all = false;
  for (const raw of items) {
    if (WF_ALL_RE.test(raw)) { all = true; continue; }
    const x = raw.replace(/^[!-]\s*/, "");
    if (!WF_REPO_RE.test(x) || x.includes("..")) return undefined;
    const ex = x !== raw;
    if (!ex && /^\*\/\*$/.test(x)) { all = true; continue; }
    out.push(ex ? `!${x}` : x);
  }
  if (!out.length) return "on"; // only "on" entries
  if (all && out.some((x) => !x.startsWith("!"))) return undefined; // "on" + an inclusion is contradictory
  return out;
}
// The two halves of a list setting.
export function workflowLists(w) {
  const arr = Array.isArray(w) ? w : [];
  return { include: arr.filter((x) => !x.startsWith("!")), exclude: arr.filter((x) => x.startsWith("!")).map((x) => x.slice(1)) };
}

// OAuth sign-ins end after this many days without a token refresh, unless the connection sets oauth_idle_days.
export const OAUTH_IDLE_DAYS_DEFAULT = 30;
export const OAUTH_IDLE_DAYS_MAX = 3650;
// oauth_idle_days input -> null (default, 30 days), 0 (never ends for inactivity), 1..3650 days; undefined = invalid.
export function parseIdleDays(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toLowerCase();
  if (s === "" || s === "default") return null;
  if (s === "off" || s === "never" || s === "0" || v === false) return 0;
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n >= 1 && n <= OAUTH_IDLE_DAYS_MAX ? n : undefined;
}
export function normalizeProfile(p = {}, fallbackTier = DEFAULT_TIER) {
  const tier = TIERS.includes(p.tier) ? p.tier : fallbackTier;
  // A string is accepted as a comma list (never silently dropped: an empty list means "no restriction").
  const list = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).map((x) => String(x).trim()).filter(Boolean);
  const cpm = Number(p.calls_per_minute);
  return {
    tier,
    enabled: !(p.enabled === false || p.enabled === 0 || String(p.enabled).toLowerCase() === "false"),
    label: String(p.label || ""),
    expires_at: p.expires_at || null,
    allow_tools: list(p.allow_tools),
    deny_tools: list(p.deny_tools),
    repos: list(p.repos),
    write_branches: list(p.write_branches),
    deny_paths: list(p.deny_paths),
    api_rules: list(p.api_rules),
    // tools/list for this connection: "prefix" / "compact" / "full" (#93, #102); "" = server default (TOOL_LISTING).
    listing: ["prefix", "full", "compact"].includes(String(p.listing || "").toLowerCase()) ? String(p.listing).toLowerCase() : "",
    calls_per_minute: Number.isFinite(cpm) && cpm > 0 ? cpm : null,
    // OAuth sign-ins only: days without use before the sign-in ends; null = default (30), 0 = never.
    oauth_idle_days: parseIdleDays(p.oauth_idle_days) ?? null,
    // .github/workflows/ writes: "off" (default) | "on" | ["owner/repo", ...]; anything invalid stays off.
    workflow_writes: parseWorkflowWrites(p.workflow_writes) ?? "off",
    // #131 extra GitHub tokens this connection may use: "default" (all when it can write, none when read-only) |
    // "all" | "none" | [names]; anything invalid = "default".
    extra_tokens: parseExtraTokens(p.extra_tokens) ?? "default",
    // #152 which GitHub identity this connection's calls use: "auto" (default: the caller's `token` argument decides,
    // else the PAT with the reserve app as fallback) | "user" (always the owner's PAT) | "reserve" (always the reserve
    // GitHub App); anything invalid = "auto".
    token_choice: parseTokenChoice(p.token_choice) ?? "auto",
    // #155 which of the server's GitHub tokens this connection may use: "default" (all, as before: the main token,
    // the reserve app, extra tokens per extra_tokens) | ["main" | "reserve" | extra token names]; invalid = default.
    token_access: parseTokenAccess(p.token_access) ?? "default",
    // 2026-12-15 full_app (the full-permission App's command tool): "off" (default) | { max_risk 1-5, allow, deny }.
    full_app: parseFullAppPolicy(p.full_app,true) ?? "off",
    // 2026-12-15 (owner: "nice to have, by default allow"): true = forks, repositories made from a template and fork
    // syncs (they bring in another repository's files, workflow files included, without naming them) need workflow
    // writes ON for this connection, like full_app. Default false = allowed as before.
    copy_needs_workflows: parseOnOff(p.copy_needs_workflows),
  };
}

// true only for true / "true" / "on" / "yes" / 1; anything else (missing, invalid) = false (the default).
export function parseOnOff(v) {
  if (v === true || v === 1) return true;
  return ["true", "on", "yes", "1"].includes(String(v ?? "").trim().toLowerCase());
}

// Calls that copy another repository's files in without naming them (copy_needs_workflows).
const COPY_TOOLS = new Set(["fork_repository", "create_repository_from_template", "create_repository_using_template", "update_pull_request_branch"]);
// baOC02 PR #409 round 2: also the temporary private fork of a security advisory; round 3: source imports (PUT /import);
// round 4: updating a pull request branch (brings the base branch in, e.g. from the parent into a fork's branch)
export const COPY_API_RE = /^\/repos\/[^/]+\/[^/]+\/(merge-upstream|forks|generate|import|security-advisories\/[^/]+\/forks|pulls\/\d+\/update-branch)\/?$/i;
// GraphQL mutations that copy a repository in (baOC02 PR #409 round 1): field names are plain tokens in the query
// text (aliases keep them: "x: cloneTemplateRepository"), so a word match finds them.
// round 4: GraphQL merges / branch updates (the REST merge workflow check does not see GraphQL) and migrations
export const COPY_GRAPHQL_RE = /\b(cloneTemplateRepository|forkRepository|mergeUpstream|syncFork|mergePullRequest|enablePullRequestAutoMerge|updatePullRequestBranch|mergeBranch|startRepositoryMigration|startOrganizationMigration)\b/;
// baOC02 PR #409 round 5: GitHub accepts percent-encoded path segments (/pulls/%34%30%39/update-branch), so path
// patterns are tested on the raw path AND on its decoded form (decoded up to 3 times; malformed = raw only).
export function decodedPath(p) {
  let s = String(p || "");
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(s); i++) { try { s = decodeURIComponent(s); } catch { break; } }
  return s;
}
export function pathMatches(re, p) { return re.test(String(p || "")) || re.test(decodedPath(p)); }
export function isCopyCall(tool, args = {}, api = null, ghc = null) {
  if (COPY_TOOLS.has(tool)) return true;
  if (tool === "github_api") {
    const c = api || parseApiCall(args);
    if (c.error || !c.write) return false;
    // round 7: every GraphQL mutation counts (enqueuePullRequest & co.: a name list is never complete), like full_app,
    // where a mutation needs workflow writes ON too. COPY_GRAPHQL_RE stays for the wording.
    return c.graphql ? true : pathMatches(COPY_API_RE, c.path);
  }
  if (tool === "gh_run") { const g = ghc || parseGhCall(args); return !g.error && g.group === "repo" && g.sub === "sync"; }
  return false;
}
// Header for the runner's second check: "1" when this connection's copies must be refused (option on, workflow
// writes not ON, or "Lock code" in force). Built from the profile only; a client's own x-mcp-* headers never pass.
export function copyGuardHeader(profile, codeLocked = false) {
  return profile && profile.copy_needs_workflows && (codeLocked || profile.workflow_writes !== "on") ? "1" : "";
}

// #155 token_access input -> "default" | [names]; undefined = invalid. "main" = the owner's own token (MCP_GH_PAT),
// "reserve" = the reserve GitHub App / RESERVE_PAT, anything else = an extra token's name (admin page -> Extra
// GitHub tokens). A list is the complete allow-list: tokens not in it are never used for this connection.
const TA_MAIN = new Set(["main", "mine", "me", "pat", "user", "primary"]);
const TA_RESERVE = new Set(["reserve", "app", "bot"]);
// #187: an extra token name, or the connect App: app:<account> / app:* (every approved installation).
// 2026-12-15: also <extra App name>:<account> (one installation) and @group (admin page -> token groups).
const TOKEN_NAME_RE = /^(?:[a-z0-9][a-z0-9_-]{0,31}(?::(?:\*|[a-z0-9][a-z0-9-]{0,38}))?|app:(?:\*|[a-z0-9][a-z0-9-]{0,38})|@[a-z0-9][a-z0-9_-]{0,31})$/;
export function parseTokenAccess(v) {
  if (v === null || v === undefined || v === "" || v === true) return "default";
  const items = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (!items.length) return "default";
  if (items.length === 1 && ["default", "all", "*", "on"].includes(items[0])) return "default";
  if (items.length > 22) return undefined;
  const out = [];
  for (const x of items) {
    const n = TA_MAIN.has(x) ? "main" : TA_RESERVE.has(x) ? "reserve" : x;
    if (["default", "all", "*", "on", "none", "-", "off"].includes(n)) return undefined; // mixed with a list, or "none"
    if (!TOKEN_NAME_RE.test(n)) return undefined;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}
// Header x-mcp-token-access for the runner: "*" = all of the server's own tokens, "-" = neither, else main/reserve.
// Internal server_info visibility only. Keep each policy layer separate:
// joining patterns into one list would turn intersection into union.
// Only the tool-name policy crosses this boundary. Do not send profile data
// such as repository lists, labels, credentials or per-call arguments.
export function toolScopeHeader(profiles,fullApp=false) {
  try {
    const rules=profiles.map(({tier,allow_tools,deny_tools})=>({tier,allow_tools,deny_tools}));
    const value=encodeURIComponent(JSON.stringify({rules,fullApp}));
    return value.length<=8192 ? value : '-';
  } catch { return '-'; }
}
export function rateScopeHeader(profiles,fullApp=null) {
  try {
    const text=encodeURIComponent(JSON.stringify({repos:profiles.map(p=>p.repos),fullApp}));
    return text.length<=8192?text:"-";
  } catch { return "-"; }
}
export function tokenAccessHeader(profile) {
  const a = profile ? profile.token_access : "default";
  if (!Array.isArray(a)) return "*";
  const l = a.filter((x) => x === "main" || x === "reserve");
  return l.length ? l.join(",") : "-";
}
// A pin (token_choice) that the allow-list forbids can never run: say so when saving.
export function tokenAccessProblem(p) {
  const a = parseTokenAccess(p && p.token_access);
  const pin = parseTokenChoice(p && p.token_choice);
  if (!Array.isArray(a)) return null;
  if (pin === "user" && !a.includes("main")) return 'GitHub identity is pinned to "user" (your own token), but "main" is not in GitHub tokens it may use';
  if (pin === "reserve" && !a.includes("reserve")) return 'GitHub identity is pinned to "reserve", but "reserve" is not in GitHub tokens it may use';
  return null;
}

// #152 token_choice input -> "auto" | "user" | "reserve"; undefined = invalid. Friendly aliases accepted.
export const TOKEN_CHOICES = ["auto", "user", "reserve"];
export function parseTokenChoice(v) {
  if (v === null || v === undefined) return "auto";
  const s = String(v).trim().toLowerCase();
  if (s === "" || s === "auto" || s === "default") return "auto";
  if (s === "user" || s === "pat" || s === "me") return "user";
  if (s === "reserve" || s === "app" || s === "bot") return "reserve";
  return undefined;
}
// Header x-mcp-token-pin for the runner (runner/token-choice.mjs): the owner's pin for this connection. The Worker
// always sets it on tools/call (never forwarded from the client), so a client cannot unpin itself. No profile = auto.
export function tokenPinHeader(profile) {
  return profile ? parseTokenChoice(profile.token_choice) ?? "auto" : "auto";
}

// extra_tokens input -> "default" | "all" | "none" | [names]; undefined = invalid.
export function parseExtraTokens(v) {
  if (v === null || v === undefined || v === "") return "default";
  if (v === true) return "all";
  if (v === false) return "none";
  const items = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (!items.length) return "default";
  if (items.length === 1 && ["default", "all", "none"].includes(items[0])) return items[0];
  if (items.length === 1 && ["*", "on", "yes"].includes(items[0])) return "all";
  if (items.length === 1 && ["-", "off", "no"].includes(items[0])) return "none";
  if (items.length > 20 || items.some((x) => !TOKEN_NAME_RE.test(x))) return undefined;
  return [...new Set(items)];
}
// Header x-mcp-tokens for the runner: "*" all, "-" none, else the names. No profile (profiles off) = all.
export function extraTokensHeader(profile) {
  if (!profile) return "*";
  // #155: a token allow-list names the extra tokens itself (main / reserve are not extra tokens).
  if (Array.isArray(profile.token_access)) {
    const l = profile.token_access.filter((x) => x !== "main" && x !== "reserve");
    return l.length ? l.join(",") : "-";
  }
  const e = profile.extra_tokens ?? "default";
  if (Array.isArray(e)) return e.length ? e.join(",") : "-";
  if (e === "all") return "*";
  if (e === "none") return "-";
  return profile.tier === "read-only" ? "-" : "*";
}

// 2026-12-15: header x-mcp-read-only for the runner ("1" for a read-only connection): extra tokens only read and extra
// Apps mint read-only tokens there.
export function readOnlyHeader(profile) {
  return profile && profile.tier === "read-only" ? "1" : "";
}

// TODO 376b: header x-mcp-deny-paths for the runner (runner/deny-paths.mjs parses it): encodeURIComponent of the JSON
// list, "" when the connection has no protected paths (then no header is sent).
export function denyPathsHeader(profile) {
  const l = profile && Array.isArray(profile.deny_paths) ? profile.deny_paths.filter((x) => typeof x === "string" && x) : [];
  return l.length ? encodeURIComponent(JSON.stringify(l)) : "";
}

// Match the old non-Unicode /is canonicalization, one UTF-16 unit at a time.
function foldGlob(s) {
  return String(s).replace(/[^\x00-\x40\x5b-\x60\x7b-\x7f]/g,c=>{
    const u=c.toUpperCase();
    return u.length!==1 || (c.charCodeAt(0)>127 && u.charCodeAt(0)<128) ? c : u;
  });
}
export function glob(pattern,value) {
  const parts=foldGlob(pattern).split('*'),s=foldGlob(value);
  if(parts.length===1)return parts[0]===s;
  const first=parts[0],last=parts.at(-1),end=s.length-last.length;
  if(first.length>end || !s.startsWith(first) || !s.endsWith(last))return false;
  // KMP for interior literals: never rescan a consumed prefix, even when
  // an almost-matching literal overlaps itself many times.
  let pos=first.length;
  for(let n=1;n<parts.length-1;n++){
    const p=parts[n];
    if(!p)continue;
    const back=new Uint32Array(p.length);
    for(let i=1,j=0;i<p.length;i++){
      while(j && p[i]!==p[j])j=back[j-1];
      if(p[i]===p[j])j++;
      back[i]=j;
    }
    let j=0;
    while(pos<end && j<p.length){
      while(j && s[pos]!==p[j])j=back[j-1];
      if(s[pos++]===p[j])j++;
    }
    if(j!==p.length)return false;
  }
  return true;
}
const anyGlob = (patterns, v) => patterns.some((p) => glob(p, v));
export function profileAllowsRepo(repos, full) {
  return !repos.length || (full !== '*/*' && anyGlob(repos, full) && !/\.\.|[\x00-\x1f]/.test(full)
    && (!full.endsWith('/*') || repos.some(rule => rule.toLowerCase() === full.toLowerCase())));
}

// Canonical form for matching: no leading "./" or "/", no "//", no trailing "/".
// Security review G5: "." and ".." parts are resolved too ("a/../secret/x" is "secret/x"); a ".." above the top stays
// in the result, so it can never look like a harmless path.
export function canonPath(v) {
  let x = String(v).replace(/\\/g, "/");
  x = x.replace(/\/{2,}/g, "/");
  while (/^\.?\//.test(x)) x = x.replace(/^\.?\//, "");
  const parts = [];
  for (const s of x.replace(/\/+$/, "").split("/")) {
    if (s === ".") continue;
    if (s === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(s);
  }
  return parts.join("/");
}
// Security review G5: the same path with %xx decoded is checked as well (a tool or GitHub may decode it).
function pathForms(v) {
  const out = [canonPath(v)];
  if (/%[0-9a-f]{2}/i.test(v)) {
    let d = v;
    for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(d); i++) { try { d = decodeURIComponent(d); } catch { break; } }
    out.push(canonPath(d));
  }
  return out;
}
// The file path inside a github_api /repos/OWNER/REPO/contents/<path> call (null when it is not one).
function apiContentsPath(args) {
  const c = parseApiCall(args);
  const m = !c.error && /^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(c.path);
  return m ? m[1] : null;
}
// Write calls that change files they don't name (whole commits, merges, moved refs): with protected paths they are
// refused, like git_push (security review G5).
// The assignment tools choose their own files and branches. The third name
// is guarded defensively for versions that expose it (not in this snapshot).
export const COPILOT_AGENT_WRITERS = new Set(['assign_copilot_to_issue',
  'assign_copilot_to_issue_with_intent', 'create_pull_request_with_copilot']);
const UNCHECKABLE_PATH_WRITERS = new Set([...COPILOT_AGENT_WRITERS, "update_ref", "undo_commit", "merge_pull_request", "update_pull_request_branch",
  "enable_pull_request_auto_merge",
  // TODO 376b review (baOC02 2026-12-14): a fork / a repository made from a template gets a whole tree of files
  "fork_repository", "create_repository_from_template"]);
const API_UNCHECKABLE_PATH_RE = /^\/repos\/[^/]+\/[^/]+\/(git\/|merges\/?$|merge-upstream\/?$|pulls\/\d+\/(merge|update-branch)\/?$|contents\/?$|generate\/?$|forks\/?$)/;
const PATH_KEYS = ["path", "dest_path", "source_path", "target_path", "target", "file_path", "filename"];
export function pathsOf(args) {
  const out = [];
  const add = (v) => { if (typeof v === "string" && v) out.push(...pathForms(v)); };
  for (const k of PATH_KEYS) add(args[k]);
  if (Array.isArray(args.files)) for (const f of args.files) if (f && typeof f === "object") add(f.path);
  if (Array.isArray(args.parts)) for (const f of args.parts) add(f);
  if (Array.isArray(args.items)) for (const it of args.items) if (it && typeof it === "object") { add(it.from); add(it.to); add(it.path); }
  return out;
}

const SCOPED_SEARCH_TOOLS = new Set(['search_code','search_issues','search_pull_requests','search_commits','search_repositories']);
// Session tools are bound to the opener; git_push must still name its destination.
const REPO_FREE = new Set(['get_me','server_info','wake_runner','upload_chunk','delete_upload',
  'git_run','git_session_write','git_session_close']);
// Tools that span every repository of the account (unless given owner + repo): "*/*" for a repo-limited connection.
const ACCOUNT_WIDE_TOOLS = new Set(["list_notifications", "get_notification_details", "dismiss_notification",
  "mark_all_notifications_read", "manage_notification_subscription", "list_gists", "get_gist", "create_gist", "update_gist"]);
// Every repository a call touches (reads included): owner/repo, a copy source, a new repository's name.
export function reposOf(tool, args) {
  const out = [];
  const add = (o, r) => { if (o || r) out.push(`${o || "*"}/${r || "*"}`); };
  // Organization and user operations cover the whole owner, not one repo.
  if (tool !== 'github_api') for (const key of ['org','user','organization']) {
    if (key === 'organization' && ['create_repository','create_repository_using_template'].includes(tool) && args.name) continue;
    if (args[key]) add(args[key], '*');
  }
  // These tools don't use arbitrary owner/repo fields to constrain their result.
  if (tool === 'search_users' || tool === 'get_teams') return [];
  if (tool === 'get_team_members') return args.org ? out : [];
  // Security review G4: code / issue / commit searches name their repositories inside the query (repo:, user:, org:);
  // without one they cover everything ("*/*"), so a repo-limited connection must name an allowed repository.
  const searchRepos = (queries) => {
    if (!queries.length) out.push('*/*');
    for (const q of queries) {
      let any = false;
      // A qualifier the scope reader can't see (e.g. "(repo:x/y OR ...)") counts as "everything".
      const seen = (q.match(/(?:^|\s)-?(repo|user|org):/gi) || []).length;
      if ((q.match(/(repo|user|org|owner):/gi) || []).length !== seen) { out.push("*/*"); any = true; }
      const s = searchScopes(q);
      for (const r of s.repos) { add(r.owner, r.repo); any = true; }
      for (const o of s.owners) { add(o, "*"); any = true; }
      if (!any) out.push('*/*');
    }
  };
  if (tool === "github_api") {
    const c = parseApiCall(args);
    if (!c.error && c.owner) add(c.owner, c.repo || "*");
    // baOC02 review (PR #408): a template copy or a fork creates ANOTHER repository - it must be on the list too
    // (no name given = a name the caller can't control here: counts as owner/*; no owner = the caller's account: */*)
    if (!c.error && c.write && /^\/repos\/[^/]+\/[^/]+\/(generate|forks)\/?$/i.test(c.path)) {
      const b = args.body && typeof args.body === "object" ? args.body : {};
      const isGen = /\/generate\/?$/i.test(c.path);
      const o = isGen ? b.owner : b.organization;
      if (!o) out.push(isGen ? "*/*" : `*/${typeof b.name === "string" && b.name ? b.name : c.repo}`);
      else add(String(o), typeof b.name === "string" && b.name ? b.name : isGen ? "*" : c.repo);
    }
    // baOC02 review round 6 (PR #408): a transfer moves the repository to ANOTHER owner - the destination must be on
    // the list too (no new_owner given = refused by GitHub, counted as */* so a repo-limited connection never passes)
    if (!c.error && c.write && /^\/repos\/[^/]+\/[^/]+\/transfer\/?$/i.test(c.path)) {
      const b = args.body && typeof args.body === "object" ? args.body : {};
      const no = typeof b.new_owner === "string" && b.new_owner ? b.new_owner : null;
      if (!no) out.push("*/*");
      else add(no, typeof b.new_name === "string" && b.new_name ? b.new_name : c.repo);
    }
    if (!c.error && /^\/search\/(code|issues|commits|repositories)\/?$/i.test(c.path)) {
      const qs = [];
      const raw = String(args.path).split("?").slice(1).join("?");
      for (const kv of raw.split("&")) {
        const [k, ...v] = kv.split("=");
        if (k === "q") { try { qs.push(decodeURIComponent(v.join("=").replace(/\+/g, " "))); } catch { qs.push(""); } }
      }
      if (args.query && typeof args.query === "object" && args.query.q !== undefined) qs.push(String(args.query.q));
      searchRepos(qs);
    }
    return out;
  }
  if (SCOPED_SEARCH_TOOLS.has(tool)) {
    if (args.owner || args.repo) add(args.owner, args.repo);
    searchRepos([String(args.query ?? ''), ...(args.q === undefined ? [] : [String(args.q)])]);
    return out;
  }
  if (ACCOUNT_WIDE_TOOLS.has(tool) && (/gist/.test(tool) || !(args.owner && args.repo))) { out.push("*/*"); return out; }
  // the template is read and the new repository is created: both must be on the connection's repo list (no
  // "owner/*" entry: owner here is the NEW repository's owner, not a repo scope)
  // search / fetch: the repositories are inside the query (repo:/user:/org:) or the id. A search without a scope
  // covers every allowed owner, so it counts as "*/*" (a connection with a repo list must name a repo: in the query).
  if (tool === "search") {
    searchRepos([String(args.query ?? '')]);
    return out;
  }
  if (tool === "fetch") { const p = parseResearchId(args.id); if (!p.error) add(p.owner, p.repo); else out.push("*/*"); return out; }
  if (tool === "create_repository_from_template") { add(args.template_owner, args.template_repo); add(args.owner || args.template_owner, args.name); return out; }
  add(args.owner, args.repo);
  // fetch_url saving to its default repository (no owner / repo given): the runner picks it, so count it as "*/*".
  if (tool === "fetch_url" && !args.owner && !args.repo && args.mode !== "send" && args.url) out.push("*/*");
  if (args.source_owner || args.source_repo) add(args.source_owner || args.owner, args.source_repo || args.repo);
  if (tool === "download_folder" && args.save_to && typeof args.save_to === "object") add(args.save_to.owner, args.save_to.repo);
  // git sessions may read other repositories (remotes src1..); every one must be on the connection's repo list.
  if (tool === "git_session_open" && Array.isArray(args.extra_sources)) for (const x of args.extra_sources) add(x && x.owner, x && x.repo);
  if (tool === "create_repository" || tool === "create_repository_using_template") add(args.organization || args.owner, args.name);
  return out;
}

// Paths under .github/workflows/ that a write call names (github_api: its contents path; download_folder: save_to).
// git_push / git_branch_transfer / update_ref / undo_commit carry whole commits: the runner checks those.
// ---- G8 (owner yes 2026-12-14): the server's own code folders are guarded like workflow files ----
// runner.yml runs runner/run.sh + scripts/*.sh of the server repository with every secret; the Worker deploys from
// worker/. In the repositories of the code guard these top-level folders follow the workflow rule (admin page ->
// workflows), and the admin page's one-click "Lock code" refuses them and workflow files for EVERY connection.
// Spec "owner/repo:dir,dir;..." | "off"; stored in the profiles store (code_guard: {spec, lock}), else env CODE_GUARD,
// else <GH_REPO>:runner,scripts,worker. The runner gets it per call (x-mcp-code-guard) and checks its own tools.
export const DEFAULT_CODE_DIRS = ["runner", "scripts", "worker"];
const CG_REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const CG_DIR_RE = /^[A-Za-z0-9._-]{1,100}$/;
// Strict (admin save): canonical spec, or undefined when any entry is bad.
export function normCodeGuardSpec(v) {
  const t = String(v ?? "").trim();
  if (!t || /^(off|none|-)$/i.test(t)) return "off";
  const parts = t.split(/[;\n]+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length > 50) return undefined;
  const out = [];
  for (const part of parts) {
    const i = part.indexOf(":");
    const repo = (i < 0 ? part : part.slice(0, i)).trim();
    if (!CG_REPO_RE.test(repo) || repo.includes("..")) return undefined;
    const dirs = (i < 0 ? DEFAULT_CODE_DIRS.join(",") : part.slice(i + 1)).split(",").map((d) => d.trim().replace(/\/+$/, "")).filter(Boolean);
    if (!dirs.length || dirs.length > 50 || dirs.some((d) => !CG_DIR_RE.test(d) || d === "." || d === "..")) return undefined;
    out.push(`${repo}:${dirs.join(",")}`);
  }
  return out.join(";");
}
// Lenient (runtime): Map("owner/repo" lower -> Set(dirs lower)); bad entries dropped.
export function parseCodeGuard(spec) {
  const out = new Map();
  const t = String(spec ?? "").trim();
  if (!t || /^(off|none|-)$/i.test(t)) return out;
  for (const part of t.split(/[;\n]+/).slice(0, 50)) {
    const i = part.indexOf(":");
    const repo = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
    if (!CG_REPO_RE.test(repo)) continue;
    const dirs = (i < 0 ? DEFAULT_CODE_DIRS.join(",") : part.slice(i + 1)).split(",").map((d) => d.trim().replace(/\/+$/, "").toLowerCase())
      .filter((d) => CG_DIR_RE.test(d) && d !== "." && d !== "..").slice(0, 50);
    if (dirs.length) out.set(repo, new Set([...(out.get(repo) || []), ...dirs]));
  }
  return out;
}
export function defaultCodeGuardSpec(env) {
  if (env && typeof env.CODE_GUARD === "string" && env.CODE_GUARD.trim()) return env.CODE_GUARD.trim();
  return env && typeof env.GH_REPO === "string" && CG_REPO_RE.test(env.GH_REPO) ? `${env.GH_REPO}:${DEFAULT_CODE_DIRS.join(",")}` : "off";
}
// {spec, lock} in force: the admin page's setting wins over the deploy-time default.
export function codeGuardOf(data, env) {
  const g = data && data.code_guard && typeof data.code_guard === "object" ? data.code_guard : {};
  return { spec: typeof g.spec === "string" ? g.spec : defaultCodeGuardSpec(env), lock: g.lock === true, since: g.since || null, custom: typeof g.spec === "string" };
}
function guardedCodeHits(tool, args, guard, paths) {
  if (!(guard instanceof Map) || !guard.size) return [];
  const repos = reposOf(tool, args).map((r) => r.toLowerCase()).filter((r) => guard.has(r));
  if (tool === "download_folder" && args.save_to && typeof args.save_to === "object") {
    const r = `${args.save_to.owner || ""}/${args.save_to.repo || ""}`.toLowerCase();
    if (guard.has(r)) repos.push(r);
  }
  if (!repos.length) return [];
  return paths.filter((x) => x.includes("/") && repos.some((r) => guard.get(r).has(x.split("/")[0].toLowerCase())));
}

export function workflowPathsOf(tool, args = {}, guard = null) {
  let paths;
  if (tool === "github_api") {
    const c = parseApiCall(args);
    const m = !c.error && /^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(c.path);
    let p = null;
    if (m) { try { p = decodeURIComponent(m[1]); } catch { p = m[1]; } }
    paths = p ? [canonPath(p)] : [];
  } else if (tool === "download_folder") {
    paths = pathsOf({ path: args.save_to && args.save_to.path });
  } else paths = pathsOf(args);
  const code = guardedCodeHits(tool, args, guard, paths); // G8
  return paths.filter((x) => WORKFLOW_DIR_RE.test(x) || code.includes(x));
}
// May this connection write workflow files in every repository this call touches?
export function workflowsAllowedFor(profile, tool, args = {}) {
  const w = profile.workflow_writes;
  if (w === "on") return true;
  if (!Array.isArray(w) || !w.length) return false;
  const { include, exclude } = workflowLists(w);
  const repos = tool === "download_folder" && args.save_to && typeof args.save_to === "object"
    ? [`${args.save_to.owner || "*"}/${args.save_to.repo || "*"}`] : reposOf(tool, args);
  return repos.length > 0 && repos.every((r) => !r.includes("*") && (!include.length || anyGlob(include, r)) && !anyGlob(exclude, r));
}

// Tools that write git content to a branch; with write_branches set they must name the branch.
const BRANCH_WRITERS = new Set([...COPILOT_AGENT_WRITERS, "create_or_update_file", "push_files", "delete_file", "commit_files", "write_binary",
  "append_text", "patch_text", "copy_path", "concat_parts", "update_ref", "delete_branch", "create_branch", "git_push", "download_folder", "fetch_url",
  "git_branch_transfer", "undo_commit"]);

// Which tools this connection may SEE (tools/list). Hidden tools are also refused at call time.
export function toolVisible(profile, tool) {
  const p = profile;
  if (anyGlob(p.deny_tools, tool)) return false;
  if (p.allow_tools.length && !anyGlob(p.allow_tools, tool)) return false;
  if (ARG_DEPENDENT.has(tool)) return TIER_ALLOWS[p.tier].has("read"); // each call is judged by its arguments
  return TIER_ALLOWS[p.tier].has(baseEffect(tool));
}

export function filterTools(profile, tools, now = Date.now()) {
  if (!profile.enabled || (profile.expires_at && !(Date.parse(profile.expires_at) > now))) return [];
  return (tools || []).filter((t) => toolVisible(profile, t.name)).map((t) => {
    // The server's own hints/titles win (official tools ship good ones); ours fill only what is missing.
    const annotations = { ...annotationsFor(t.name), ...(t.annotations || {}) };
    const title = t.title || annotations.title || titleFor(t.name);
    if (!annotations.title) annotations.title = title;
    return { ...t, title, annotations };
  });
}

// Decide one tools/call. Returns { ok:true, effect } or { ok:false, code, reason } — reason names the setting to change.
export function checkCall(profile, tool, args = {}, now = Date.now(), opts = {}) {
  const p = profile;
  const no = (code, reason) => ({ ok: false, code, reason });
  if (!p.enabled) return no("connection_disabled", "This connection is switched off. An admin can switch it on (admin page → connection → enabled).");
  if (p.expires_at && !(Date.parse(p.expires_at) > now)) return no("connection_expired", `This connection expired at ${p.expires_at}. An admin can extend it (admin page → expires).`);
  if (anyGlob(p.deny_tools, tool)) return no("tool_denied", `Tool "${tool}" is in this connection's deny list (admin page → deny tools).`);
  if (p.allow_tools.length && !anyGlob(p.allow_tools, tool)) return no("tool_not_allowed", `Tool "${tool}" is not in this connection's allow list (admin page → allow tools).`);
  if (tool === "full_app") return checkFullApp(p, args, now, opts);
  const api = tool === "github_api" ? parseApiCall(args) : null;
  if (api && api.error) return no("bad_arguments", `github_api: ${api.error}. Nothing was read or changed.`);
  const ghc = tool === "gh_run" ? parseGhCall(args) : null;
  if (ghc && ghc.error) return no("bad_arguments", `gh_run: ${ghc.error}. Nothing was read or changed.`);
  const effect = effectOf(tool, args);
  if (!TIER_ALLOWS[p.tier].has(effect)) {
    return no("tier_too_low", `This connection is "${p.tier}"; "${tool}" with these arguments is a ${effect} action. An admin can raise the level (admin page → level: ${effect === "destructive" ? "full" : "read-write"}).`);
  }
  if (api) {
    if (p.api_rules.length && !apiRuleMatches(p.api_rules, api)) {
      return no("api_not_allowed", `github_api ${api.method} ${api.path} is not in this connection's API rules (admin page → API rules, e.g. "GET *" or "POST /repos/OWNER/*/releases*").`);
    }
    // A repo-limited connection: GraphQL and account-wide writes can't be tied to a repository, so they are refused;
    // /orgs and /users require OWNER/*; global reads also need explicit scope or an exception.
    if (p.repos.length && (api.graphql || (api.scope === "global" && api.write))) {
      return no("repo_not_allowed", "This connection is limited to listed repositories, and this github_api call cannot be tied to one of them (GraphQL or an account-wide write). Use a /repos/OWNER/REPO/... path (admin page → repos).");
    }
    // Security review G4: /repositories/<id>/... reaches any repository by its number, and gists / notifications
    // span every repository, so none of them can be checked against the repo list.
    if (p.repos.length && /^\/(repositories|gists|notifications)(\/|$)/i.test(api.path)) {
      return no("repo_not_allowed", "This connection is limited to listed repositories, and this github_api path (by repository id, gists or notifications) cannot be tied to one of them. Use a /repos/OWNER/REPO/... path (admin page → repos).");
    }
    if (effect !== "read" && p.write_branches.length) {
      return no("branch_not_allowed", "This connection may write only to listed branches, and a github_api write cannot be tied to one branch (admin page → write branches).");
    }
  }
  if (p.repos.length) {
    const targets = reposOf(tool, args);
    const quotaOnly = api?.method === 'GET' && api.path === '/rate_limit';
    const completionOnly = opts?.completionList === true && api?.method === 'GET' && api.path === '/user/repos';
    if (!targets.length && !REPO_FREE.has(tool) && !quotaOnly && !completionOnly)
      return no('repo_not_allowed', 'This connection requires a listed repository. Name an allowed repository or use a scoped search.');
    const bad = targets.find(full => !profileAllowsRepo(p.repos, full));
    if (bad) return no("repo_not_allowed", `Repository ${bad} is not in this connection's repo list (admin page → repos).`);
  }
  if (p.write_branches.length) {
    const fields = [args.branch, args.from_branch, args.source_branch, args.target_branch, args.save_to?.branch,
      ...(effect !== 'read' && tool !== 'download_folder' ? [args.ref] : [])];
    if (fields.some(b => b != null && (typeof b !== 'string' || /^(?:heads|refs|tags)\/|\.\.|@\{/.test(b.trim()))))
      return no('branch_not_allowed', 'Use a plain branch name without heads/, refs/, tags/, .. or @{.');
  }
  if (tool === "wait_for_checks" && effect !== "read" && p.write_branches.length) {
    return no("branch_not_allowed", "This connection may write only to listed branches, and re-running CI jobs (rerun_cancelled) cannot be tied to one branch; call wait_for_checks without rerun_cancelled (admin page → write branches).");
  }
  if (ghc && effect !== "read" && p.write_branches.length) {
    return no("branch_not_allowed", "This connection may write only to listed branches, and a gh_run write (releases, secrets, merges...) cannot be tied to one branch (admin page → write branches).");
  }
  if (tool === "git_push" || tool === "git_branch_transfer") {
    // A push carries whole commits: their paths can't be checked here, and tags are not branches.
    if (p.deny_paths.length) return no("path_denied", `This connection has protected paths, and ${tool} can't be checked file by file; use the file tools (admin page → protected paths).`);
    if (p.write_branches.length && Array.isArray(args.tags) && args.tags.length) return no("branch_not_allowed", "This connection may write only to listed branches; pushing tags is not allowed for it (admin page → write branches).");
  }
  if (effect !== "read") {
    if (p.write_branches.length) {
      // download_folder writes only to save_to (its own ref is the READ ref)
      // git_branch_transfer writes the target branch (default: source_branch) and, as a move, deletes source_branch
      const names = (tool === "download_folder" ? [args.save_to && args.save_to.branch]
        : tool === "git_branch_transfer" ? [args.branch || args.source_branch, args.delete_source ? args.source_branch : null]
        : [args.branch, args.ref]).filter(v => typeof v === 'string' && v);
      if (COPILOT_AGENT_WRITERS.has(tool)) return no('branch_not_allowed', 'This connection may write only to listed branches. The Copilot agent chooses its own branch (admin page → write branches).');
      if (tool === "merge_pull_request" || tool === "enable_pull_request_auto_merge") return no("branch_not_allowed", "This connection may write only to listed branches, and merging a pull request writes to its base branch (admin page → write branches).");
      if (!names.length && BRANCH_WRITERS.has(tool)) return no("branch_not_allowed", `This connection may write only to listed branches; give "branch" explicitly (admin page → write branches).`);
      const badB = names.find((b) => !anyGlob(p.write_branches, b));
      if (badB) return no("branch_not_allowed", `Writing to branch "${badB}" is not allowed for this connection (admin page → write branches).`);
    }
    if (p.deny_paths.length) {
      // TODO 376b review: a GraphQL mutation (e.g. createCommitOnBranch) names its files in variables we don't read
      const uncheckable = UNCHECKABLE_PATH_WRITERS.has(tool) || (api && (pathMatches(API_UNCHECKABLE_PATH_RE, api.path) || pathMatches(COPY_API_RE, api.path))) /* round 6: every copy route */ || (api && api.graphql)
        || (ghc && ghc.group === "pr" && ghc.sub === "merge")
        // TODO 376b: gh repo sync brings the parent's branch into a fork (files it doesn't name), like merge-upstream
        || (ghc && ghc.group === "repo" && ghc.sub === "sync");
      if (uncheckable) return no("path_denied", `This connection has protected paths, and ${tool} changes files it does not name, so it can't be checked file by file; use the file tools (admin page → protected paths).`);
    }
    // 2026-12-15 option copy_needs_workflows (default off): forks / template copies / fork syncs need workflow writes ON
    if (p.copy_needs_workflows && p.workflow_writes !== "on" && isCopyCall(tool, args, api, ghc)) {
      return no("workflow_not_allowed", `${tool === "github_api" ? (api.graphql ? "a GraphQL mutation (it can copy, merge or migrate without naming files)" : `github_api ${api.method} ${api.path}`) : tool === "gh_run" ? "gh repo sync" : tool} copies another repository's files in (workflow files included) without naming them, and this connection has "copies need workflow writes" on; it needs workflow writes ON (admin page → connection → workflows), or switch that option off. Nothing was changed.`);
    }
    const apiPath = api ? apiContentsPath(args) : null;
    const named = tool === "download_folder" ? pathsOf({ path: args.save_to && args.save_to.path })
      : apiPath ? pathsOf({ path: apiPath }) : pathsOf(args);
    const bad = named.find((x) => anyGlob(p.deny_paths, x));
    if (bad) return no("path_denied", `Path "${bad}" is protected for this connection (admin page → protected paths).`);
  }
  // A dry run is a read for the tier check, but the runner still checks the paths it would write (plan.mjs), so a
  // connection allowed to write workflows must get the flag for its previews too (live 2026-12-09: patch_text
  // dry_run on deploy.yml refused for a connection with workflows: on).
  const preview = DRY_RUN_TOOLS.has(tool) && args.dry_run === true;
  const workflows = (effect !== "read" || preview) && workflowsAllowedFor(p, tool, args);
  if (effect !== "read" && !workflows) {
    const wf = workflowPathsOf(tool, args, opts.codeGuard)[0];
    if (wf) {
      const l = workflowLists(p.workflow_writes);
      const what = !Array.isArray(p.workflow_writes) ? "off"
        : [l.include.length ? `only in ${l.include.join(", ")}` : "every repository", l.exclude.length ? `except ${l.exclude.join(", ")}` : ""].filter(Boolean).join(" ");
      if (opts.codeLocked) return no("code_locked", `Writing "${wf}" is refused: workflow files and guarded server code are LOCKED for every connection (admin page → Status → Unlock code).`);
      const code = !WORKFLOW_DIR_RE.test(wf) ? " It is server code, guarded like workflow files (admin page → code guard)." : "";
      return no("workflow_not_allowed", `Writing "${wf}" is refused: workflow files are off limits for this connection (workflow writes: ${what}).${code} An admin can allow it (admin page → workflows: on, or a list of owner/repo).`);
    }
  }
  return { ok: true, effect, workflows };
}

// full_app (owner 2026-12-15): the server-wide switch (opts.fullApp = { on, app }), the connection's full_app policy
// (risk level, allow / deny patterns), the tier against the command's own effect, then EVERY github_api rule on the
// equivalent request (repos, write branches, protected paths, workflow files, code guard, API rules).
const EFFECT_RANK = { read: 0, write: 1, destructive: 2 };
function checkFullApp(p, args, now, opts) {
  const no = (code, reason) => ({ ok: false, code, reason });
  const cfg = opts && opts.fullApp;
  if (!cfg || !cfg.on) return no("full_app_off", "full_app is switched OFF for the whole server (admin page -> App commands -> on/off). Nothing was read or changed.");
  if (!p.full_app || p.full_app === "off") return no("full_app_not_allowed", "full_app is off for this connection (admin page -> connection -> App commands: a risk level 1-5). Nothing was read or changed.");
  const act = fullAppAction(args);
  if (act === "invalid") return no("bad_arguments", "full_app: action must be run, find, schema, permissions, accounts or graphql. Nothing was read or changed.");
  if (act === "graphql") {
    if (typeof args.graphql !== "string" || !args.graphql.trim()) return no("bad_arguments", "full_app graphql: give graphql (the document) and optional variables. Nothing was read or changed.");
    const gc = fullAppGraphql(graphqlIsWrite(args.graphql));
    const gwhy = fullAppPolicyProblem(p.full_app, gc);
    if (gwhy) return no("full_app_policy", gwhy + ". Nothing was read or changed.");
    if (!TIER_ALLOWS[p.tier].has(gc.effect)) return no("tier_too_low", `This connection is "${p.tier}"; full_app ${gc.name} is a ${gc.effect} action.`);
    // baOC02 round 8: a mutation (createCommitOnBranch ...) can write any file on any branch, which can't be checked
    // here: it needs workflow writes ON for every repository and no write-branch limit
    if (gc.effect !== "read" && p.workflow_writes !== "on") return no("workflow_not_allowed", "full_app graphql-mutation can write any file, including workflow files and guarded server code; it needs workflow writes ON for this connection (admin page -> workflows). Nothing was read or changed.");
    if (gc.effect !== "read" && p.write_branches.length) return no("branch_not_allowed", "full_app graphql-mutation can write to any branch; this connection is limited to listed write branches. Nothing was read or changed.");
    // the github_api rules for the same GraphQL call (repo-limited connections refused, API rules, ...)
    const gv = checkCall({ ...p, allow_tools: [], deny_tools: [] }, "github_api", { graphql: args.graphql, variables: args.variables }, now, opts);
    return gv.ok ? { ...gv, effect: gc.effect, command: gc.name } : gv;
  }
  if (act !== "run") return { ok: true, effect: "read", workflows: false };
  const c0 = fullAppCatalog().get(String(args.command || ""));
  const c = c0 ? fullAppEffective(c0, args, opts?.publicRepo===true) : null;
  if (!c) return no("bad_arguments", `full_app: unknown command "${String(args.command || "").slice(0, 80)}"; find one with full_app {find: "words"}. Nothing was read or changed.`);
  const why = fullAppPolicyProblem(p.full_app, c);
  if (why) return no("full_app_policy", why + ". Nothing was read or changed.");
  if (!TIER_ALLOWS[p.tier].has(c.effect)) return no("tier_too_low", `This connection is "${p.tier}"; full_app "${c.name}" is a ${c.effect} action. An admin can raise the level (admin page -> level).`);
  // commands that act as a signed-in person: only while the chosen App's "user sign-in" switch is on (round 11)
  if (!c.installation && !c.jwt && cfg.user_signin === false) return no("user_signin_off", `full_app "${c.name}" acts as a signed-in person, and user sign-in is switched off for App "${cfg.app}" (admin page -> GitHub Apps -> Signed-in users). Nothing was read or changed.`);
  const req = fullAppRequest(c, args);
  if (req.error) return no("bad_arguments", `full_app: ${req.error}. Nothing was read or changed.`);
  if(c.name==='create-a-repository-using-a-template' && p.repos.length){
    const owner=req.body?.owner, name=req.body?.name;
    if(typeof owner!=='string' || typeof name!=='string' || !profileAllowsRepo(p.repos,`${owner}/${name}`))
      return no('repo_not_allowed','full_app: specify a destination owner and repository allowed by this connection.');
  }
  // baOC02 review round 4 (PR #408): a repo-limited connection may run only repository commands; organization,
  // enterprise, user and app-level commands can't be tied to its repositories (reads included: they reach an
  // installation's account-wide data).
  if (p.repos.length && !/^\/repos\/[^/]+\/[^/]+(\/|$)/.test(req.path)) {
    return no("repo_not_allowed", `This connection is limited to listed repositories, and full_app "${c.name}" (${c.method} ${c.path}) is not a repository command. Nothing was read or changed (admin page -> repos).`);
  }
  const v = checkCall({ ...p, allow_tools: [], deny_tools: [] }, "github_api", req, now, opts);
  if (!v.ok) return v;
  // baOC02 rounds 13-14: syncing a fork, creating a fork and creating a repository from a template bring in another
  // repository's files, workflow files included, without naming them
  if (c.method !== "GET" && pathMatches(COPY_API_RE, req.path) && p.workflow_writes !== "on")
    return no("workflow_not_allowed", `full_app "${c.name}" can bring workflow files in from another repository; it needs workflow writes ON for this connection (admin page -> workflows). Nothing was read or changed.`);
  const effect = EFFECT_RANK[v.effect] >= EFFECT_RANK[c.effect] ? v.effect : c.effect;
  if (!TIER_ALLOWS[p.tier].has(effect)) return no("tier_too_low", `This connection is "${p.tier}"; full_app "${c.name}" with these arguments is a ${effect} action.`);
  return { ...v, effect, command: c.name };
}

// ---------- connection id ----------
export async function keyId(key) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(key)));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- store (KV key "profiles": { version, seeded, connections: { [id]: profile } }) ----------
import { hasWriter, readForWrite, replayPolicy, bookBase, bookPut, guardedPut } from './policy-writer.js';
export function loadForWrite(env, stop=false) {
  return hasWriter(env) ? readForWrite(env,loadProfiles,stop) : loadProfiles(env);
}
import { tracking, rememberBase, notePolicyPut } from './policy-follow.js';
export async function loadProfiles(env) {
  if (tracking(env)) {
    const text = await env.STATE.get('profiles', 'text');
    const parsed = text == null ? null : JSON.parse(text);
    const data = parsed && parsed.connections ? parsed : { version: 1, connections: {} };
    rememberBase(env, data, text);
    return data;
  }
  const raw = env.STATE ? await env.STATE.get("profiles", "json") : null;
  return raw && raw.connections ? raw : { version: 1, connections: {} };
}
import {callPolicy,policyChanged} from './hot-reads.js';
import {putProfiles,profileNotice} from './auth-guard.js';
// Agent review G17 (2026-12-13): the profiles value carries every connection's version history (up to ~2 MB) and was
// JSON-parsed on EVERY tools/list and tools/call. The hot path (connectionProfile) now reads it as text and parses only
// when the text differs. The guarded classic request path also memoizes the
// authorization projection for 5 s. Unwrapped and writer paths stay fresh.
// Read-only: callers that change and save profiles keep using loadProfiles (a fresh copy every time).
let profilesMemo = null;
export const _profilesMemo = () => profilesMemo;
export function _resetProfilesMemo() { profilesMemo = null; }
export async function loadProfilesForCall(env, id) {
  if (env.AUTH_GUARD && env.__rawState && !env.__stateLocked && !hasWriter(env)) {
    return callPolicy(env, id, () => readCallProfiles(env,true));
  }
  return (await readCallProfiles(env,false)).data;
}
async function readCallProfiles(env, strict) {
  const empty = { version: 1, connections: {} };
  if (!env.STATE) return {data:empty};
  const text = await env.STATE.get("profiles", "text");
  if (typeof text !== 'string') return {text,data:text?.connections ? text : empty};
  const kv = env.__rawState || env.STATE;
  if (profilesMemo?.kv === kv && profilesMemo.text === text) return profilesMemo;
  let raw;
  try { raw = JSON.parse(text); } catch { if (strict) throw Error('Invalid profile document'); return {data:empty}; }
  if (strict && !raw?.connections) throw Error('Missing profile connections');
  let data = raw && raw.connections ? raw : empty;
  if (data !== empty && data.history) { data = { ...data }; delete data.history; }
  profilesMemo = { kv, text, data };
  return profilesMemo;
}
// Caller owns validation and lock. Only writer reads have a Book base.
// Do not reload, retry, normalize or await before the original put.
// Writer kind is for inventory only, never persisted.
export async function policyTxn(env, kind, data) {
  if (kind === 'resume') delete data.policy_stop;
  data.updated_at = new Date().toISOString();
  const text = JSON.stringify(data);
  let receipt;
  const put = async value => (receipt=await putProfiles(env,value));
  const base = bookBase(data);
  if (base) {
    const result=await bookPut(env,kind,data,text,base,put);
    const warning=result?.guardWarning || receipt?.warning;
    if(warning && env[profileNotice])env[profileNotice].warning=warning;
    return warning ? {...result,warning} : result;
  }
  if (hasWriter(env)) await guardedPut(data,text,put,kind);
  else {
    await put(text);
    // Bind a proof only to the exact serialized value acknowledged by the
    // guard, never a caller-owned object that may have changed during put.
    if (env.AUTH_GUARD) policyChanged(env.__rawState || env.STATE, receipt?.proof ? JSON.parse(text) : data, receipt?.proof);
  }
  notePolicyPut(env, data, text, kind);
  if(receipt?.warning)return receipt;
}

// Compatibility for callers of the original two-argument helper.
export function saveProfiles(env, data) { return policyTxn(env, "legacy", data); }

// Profile for a connection id: stored profile, else the default tier (env DEFAULT_TIER, else read-only).
export function profileFor(data, id, env = {}) {
  const fallback = TIERS.includes(env.DEFAULT_TIER) ? env.DEFAULT_TIER : DEFAULT_TIER;
  return normalizeProfile(data.connections[id] || {}, fallback);
}

// One-time seed so keys that existed before profiles shipped keep full access (owner ruling 2026-12-01).
export function seedExistingKeys(env, keys, stop=false) {
  return replayPolicy(env,()=>seedKeys(env,keys,stop));
}
async function seedKeys(env,keys,stop) {
  const data = await loadForWrite(env,stop);
  if (bookBase(data)?.emergency) return {seeded:false,data};
  if (data.seeded) return { seeded: false, data };
  for (const k of keys) {
    const id = await keyId(k);
    if (!data.connections[id]) data.connections[id] = normalizeProfile({ tier: "full", label: "existing key (seeded)" });
  }
  data.seeded = new Date().toISOString();
  // A confirmed Stop must not depend on a separate successful seed commit.
  // Include cold-store seeding in the same disabled document instead.
  if (stop && hasWriter(env)) return {seeded:true,data};
  await policyTxn(env, "seed", data);
  return { seeded: true, data };
}

// Per-connection calls-per-minute limit (in-memory per Worker instance; best effort abuse damping).
const hits = new Map();
export function rateOk(id, limit, now = Date.now()) {
  if (!limit) return true;
  const arr = (hits.get(id) || []).filter((t) => now - t < 60000);
  if (arr.length >= limit) { hits.set(id, arr); return false; }
  arr.push(now); hits.set(id, arr);
  return true;
}
// Use the hit that must expire to fall below the current limit (it may have changed).
export function rateDelay(id, limit, now) {
  const arr = hits.get(id) || [];
  return (arr[Math.max(0, arr.length - limit)] ?? now) + 60000 - now;
}
export function _resetRate() { hits.clear(); }

// ---------- gh_run (TODO #94c): GitHub CLI, one allow-listed command per call; effect from its arguments ----------
// Shared by the Worker (permissions) and the runner (execution). The repository is always args.owner/args.repo (given
// to gh as GH_REPO); anything that could point gh somewhere else is refused.
export const GH_COMMANDS = {
  release: { list: "read", view: "read", create: "write", upload: "write", edit: "write", delete: "destructive", "delete-asset": "destructive" },
  secret: { list: "read", set: "write", delete: "destructive" },
  variable: { list: "read", get: "read", set: "write", delete: "destructive" },
  workflow: { list: "read", view: "read", enable: "write", disable: "write", run: "write" },
  run: { list: "read", view: "read", rerun: "write", cancel: "write", delete: "destructive" },
  cache: { list: "read", delete: "destructive" },
  label: { list: "read", create: "write", edit: "write", delete: "destructive" },
  ruleset: { list: "read", view: "read", check: "read" },
  repo: { view: "read", sync: "write" },
  pr: { list: "read", view: "read", checks: "read", diff: "read", status: "read", comment: "write", edit: "write", ready: "write",
    close: "write", reopen: "write", review: "write", merge: "destructive" },
  issue: { list: "read", view: "read", status: "read", create: "write", comment: "write", edit: "write", close: "write",
    reopen: "write", pin: "write", unpin: "write", lock: "write", unlock: "write", delete: "destructive" },
};
// Options that take free text: a URL right after them is message text, not a target.
const GH_TEXT_OPTS = new Set(["--body", "-b", "--notes", "-n", "--title", "-t", "--message", "-m", "--subject", "--jq", "-q", "--template"]);
const GH_ALWAYS_REFUSED = new Set(["-R", "--repo", "--hostname", "-w", "--web", "--browser"]);
// Repo-level only: org / user / multi-repo secrets and variables are account-wide.
const GH_SCOPE_OPTS = new Set(["-o", "--org", "-u", "--user", "--repos", "-r", "--visibility", "-v"]);
const ghOptName = (a) => (a.startsWith("--") ? a.split("=")[0] : a.slice(0, 2));
const GH_BAD_PATH = /(^\/|^~|(^|[\\/])\.\.([\\/]|$))/;

// File and repository selectors are checked before text consumption, including
// options that appear where the caller claims a free-text value belongs.
function ghInputError(input, group, sub, full) {
  const {args,stdin_text}=input;
  const fed=typeof stdin_text==='string' && stdin_text.length>0;
  const workflow=group==='workflow' && sub==='run';
  const sync=group==='repo' && sub==='sync';
  for(let i=2;i<args.length;i++) {
    const a=args[i];
    if(a==='-' && !fed) return 'standard input requires stdin_text';
    if(!a.startsWith('-') || a==='-' || a==='--') continue;
    const n=ghOptName(a), eq=a.indexOf('=');
    if(GH_ALWAYS_REFUSED.has(n)) return `option ${n} is not allowed (the repository is always owner/repo; no browser), also not as the text of another option`;
    if(!a.startsWith('--') && a.length>2) return 'write short options separately or use the long name';
    const value=eq<0 ? args[i+1] : a.slice(eq+1);
    // -t means title on these writers, not an output template.
    const title=n==='-t' && ['issue','pr','release'].includes(group) && ['create','edit'].includes(sub);
    if(!title && ['--jq','-q','--template','-t'].includes(n) && /\benv\b/i.test(value || ''))
      return 'environment access is not allowed in jq or template expressions';
    // Only fields have reference syntax. File flags below already require
    // supplied stdin. Body, title, notes and positional text are literal.
    if((n==='--raw-field' || (workflow && n==='-f')) && /(^|=)@/.test(value || ''))
      return 'file references are not allowed in workflow fields';
    if(n==='--field' || (workflow && n==='-F')) return 'typed fields are not allowed; use -f or --raw-field for literal workflow inputs';
    if(group==='secret' && sub==='set' && ['--body','-b','--env-file','-f'].includes(n)) return 'secret values go in stdin_text, never in args';
    if(n==='--recover' || n==='--editor' || (n==='-e' && (group==='issue' || group==='pr')) || (group==='issue' && sub==='create' && (n==='--template' || n==='-T')))
      return 'editors, local templates and recovery files are not allowed';
    if(n==='-F' || n==='-i' || n==='--input' || n==='--file' || n.endsWith('-file') ||
       (n==='-f' && (group==='variable' || group==='secret'))) {
      if(value!=='-' || !fed) return 'file input requires - with stdin_text; absolute paths and files outside the work folder are not allowed';
    }
    if(n==='--source' || (sync && n==='-s')) {
      if(!sync || value?.toLowerCase()!==full) return `gh repo sync may only name ${full}`;
    }
    if(n==='--repository' || n==='--destination' ||
        n==='--repo-owner' || n==='--repo-name' || n.endsWith('-repository') || n.endsWith('-repo'))
      return 'repository overrides are not allowed';
    if(n==='--repos' || ((group==='secret' || group==='variable') && GH_SCOPE_OPTS.has(n))) return 'only repository-level options are allowed';
  }
  return group==='repo' ? ghRepoError(args,sub,full) : null;
}

// Only repo view/sync accept a repository operand. Distinguish branch and
// formatting values from repository names instead of guessing from a slash.
function ghRepoError(args, sub, full) {
  const values=sub==='sync' ? ['--branch','-b','--source','-s'] : ['--branch','-b','--json','--jq','-q','--template','-t'];
  let positional=false;
  for(let i=2;i<args.length;i++) {
    const a=args[i];
    if(!positional && a==='--') { positional=true; continue; }
    if(!positional && a.startsWith('-')) {
      const n=ghOptName(a);
      if(n==='--force' && sub==='sync') continue;
      if(!values.includes(n)) return 'unsupported repository option';
      if(!a.includes('=') && (++i>=args.length || args[i].startsWith('-'))) return 'missing repository option value';
    } else if(a.toLowerCase()!==full) return `gh repo ${sub} may only name ${full}`;
  }
  return null;
}

// Release uploads are the only positional file readers. Do not let an
// arbitrary option change which positional is the tag and which are files.
function ghReleaseError(input) {
  const supplied=new Set(Array.isArray(input.files) ? input.files.map(f=>f?.name) : []);
  const values=new Set(['--notes','-n','--notes-file','-F','--title','-t','--target','--discussion-category','--notes-start-tag']);
  const flags=new Set(['--clobber','--draft','-d','--generate-notes','--latest','--notes-from-tag','--prerelease','-p','--verify-tag','--fail-on-no-commits']);
  let positional=false,tag=false;
  for(let i=2;i<input.args.length;i++) {
    const a=input.args[i];
    if(!positional && a==='--') { positional=true; continue; }
    if(!positional && a.startsWith('-')) {
      const n=ghOptName(a);
      if(flags.has(n)) continue;
      if(!values.has(n) || input.args[1]!=='create') return 'unsupported release asset option';
      if(!a.includes('=') && ++i>=input.args.length) return 'missing release option value';
      continue;
    }
    if(!tag) { tag=true; continue; }
    const name=a.split('#')[0];
    if(!supplied.has(name) || /(^|=)@/.test(name) || /[\\:*?\[\]{}]/.test(name) || GH_BAD_PATH.test(name))
      return 'release assets require an exact relative path supplied in files';
  }
  return null;
}

// Returns { group, sub, effect, owner, repo } or { error }.
export function parseGhCall(input = {}) {
  const args = input.args;
  if (!Array.isArray(args) || !args.length || args.length > 60) return { error: "args must be a list of 1-60 strings, e.g. [\"release\", \"list\"]" };
  if (args.some((a) => typeof a !== "string" || a.length > 20000 || a.includes("\u0000"))) return { error: "every argument must be a string (no NUL, at most 20000 characters)" };
  const owner = String(input.owner || ""), repo = String(input.repo || "");
  if (!owner || !repo || /[^A-Za-z0-9_.-]/.test(owner + repo) || /^\.+$/.test(repo) || /^\.+$/.test(owner)) {
    return { error: "owner and repo are required (the command always runs against owner/repo)" };
  }
  const [group, sub] = args;
  const table = Object.prototype.hasOwnProperty.call(GH_COMMANDS, group) ? GH_COMMANDS[group] : null;
  if (!table) return { error: `"gh ${group}" is not allowed (allowed: ${Object.keys(GH_COMMANDS).join(", ")}); use github_api for raw API calls` };
  if (!sub || !Object.prototype.hasOwnProperty.call(table, sub)) return { error: `"gh ${group} ${sub || ""}" is not allowed (allowed: ${Object.keys(table).join(", ")})` };
  let effect = table[sub];
  const full = `${owner}/${repo}`.toLowerCase();
  // Security review G3: refused options are checked even in apparent text values.
  const unsafe=ghInputError(input,group,sub,full);
  if(unsafe) return {error:unsafe};
  // An option that takes text uses up the NEXT argument (when not written as --opt=text); that argument is then only
  // text, and the one after it is read normally again (the old check looked only at the previous argument).
  let textNext = false;
  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    const prevText = textNext;
    textNext = false;
    if (a.startsWith("-") && a !== "-" && !prevText) {
      if (!a.includes("=") && GH_TEXT_OPTS.has(ghOptName(a))) textNext = true;
      // Short options must stand alone ("-y", "-t" "x"): a cluster such as "-yRother/repo" could hide -R.
      if (!a.startsWith("--") && a.length > 2) return { error: `"${a.slice(0, 40)}": write short options separately (-y -t "text") or use the long name` };
      const n = ghOptName(a);
      if (GH_ALWAYS_REFUSED.has(n)) return { error: `option ${n} is not allowed (the repository is always owner/repo; no browser)` };
      if ((group === "secret" || group === "variable") && GH_SCOPE_OPTS.has(n)) return { error: `option ${n} is not allowed: only repository-level ${group}s` };
      if (group === "secret" && sub === "set" && ["--body", "-b", "--env-file", "-f"].includes(n)) return { error: "secret values go in stdin_text, never in args" };
      if (group === "repo" && sub === "sync" && n === "--force") effect = "destructive";
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : "";
      if (v && !GH_TEXT_OPTS.has(n) && (GH_BAD_PATH.test(v) || v.includes("://"))) return { error: `"${a.slice(0, 80)}" points outside the work folder or to a URL` };
      continue;
    }
    if (prevText) continue;
    if (GH_BAD_PATH.test(a)) return { error: `"${a.slice(0, 80)}" is an absolute or ../ path; files must come from "files"` };
    if (a.includes("://") || /(^|[^\w.-])github\.com\b/i.test(a) || /^[\w.-]+\/[\w.-]+#\d+$/.test(a)) {
      return { error: `"${a.slice(0, 80)}" points at a URL or another repository; give the number / name only` };
    }
  }
  if(group==='release' && (sub==='create' || sub==='upload')) {
    const error=ghReleaseError(input);
    if(error) return {error};
  }
  return { group, sub, effect, owner, repo };
}
