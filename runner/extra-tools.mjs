// custom GitHub MCP - extra tools (added 2026-12-01): the gaps in the official GitHub MCP server that the VLSI coach
// recorded while using it (blob by sha, delete branch / repository, move or force a ref, repository settings, issue
// dependencies, search that works in private repositories, lean sub-issue calls, in-place text edits).
// Loaded by runner/server.mjs next to the tools in aggregator.mjs. Per-caller permissions come later (TODO #76);
// for now every tool checks ALLOWED_OWNERS, and the destructive ones need an explicit confirm / force argument.
import { numArg } from "./num-arg.mjs";
import { regexRunner } from "./safe-regex.mjs";
import { leadingFlags } from "./regex-flags.mjs";
import zlib from "node:zlib";
import { archiveTarget, archiveGroups, rateLimited, reasonCode } from './housekeeping-archive.mjs';
import { checkRepo, checkWritePath, checkReadPath, commitChanges, checkWriteTargets, gitBlobSha, sha256, mimeOf, readCalls, startByte, sliceLength, pastEndNote, eolOf, toEol, readRaw, isUtf8Prefix } from "./aggregator.mjs";
import { DRY_RUN_DOC, DRY_RUN_PROPS, planArgs } from "./plan.mjs";
import { applyEdits, editKind, regexBudget } from "./text-edits.mjs";
import { checkRefWorkflows } from "./workflow-guard.mjs";
import { BIG_REPO_BYTES, TREE_ROUTE, repoInfo, folderTree, blobBytes, mapLimit, mb } from "./big-repo.mjs";

const MAX_INLINE = 200000;
const DEFAULT_INLINE = 30000;
const MAX_TARBALL = 300 * 1024 * 1024;
const MAX_UNPACKED = 1024 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const REF_BAD = /[\s~^:?*[\\]|\.\.|^\/|\/$|\/\/|@\{|\.lock$|^-/;
const encPath = (p) => String(p).split("/").map(encodeURIComponent).join("/");

function isUtf8Text(buf) {
  if (buf.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(buf); return true; } catch { return false; }
}
function checkSha(s, what) {
  const v = String(s || "").toLowerCase();
  if (!SHA_RE.test(v)) throw new Error(`${what} must be a full 40-character sha (hexadecimal: 0-9, a-f)`);
  return v;
}
// Which git ref-name rule a name breaks (the refusal said only "bad branch name" - also for tags; bug hunt 2026-12-10).
// The other issue (owner/repo default to the call's) is the issue itself?
function sameIssue(a, owner, repo, number, n) {
  const lc = (x) => String(x || "").toLowerCase();
  return lc(owner || a.owner) === lc(a.owner) && lc(repo || a.repo) === lc(a.repo) && Number(number) === Number(n);
}

export function refWhy(b) {
  if (/\s/.test(b)) return "no spaces";
  if (/[~^:?*[\\]/.test(b)) return "none of ~ ^ : ? * [ or backslash";
  if (b.includes("..")) return "no \"..\"";
  if (b.includes("@{")) return "no \"@{\"";
  if (/^\/|\/$|\/\//.test(b)) return "no leading, trailing or double /";
  if (b.endsWith(".lock")) return "can't end with \".lock\"";
  if (b.startsWith("-")) return "can't start with \"-\"";
  return "git does not allow it";
}
function checkBranch(b, kind = "branch") {
  if (typeof b !== "string" || !b) throw new Error(`bad ${kind} name: it is empty`);
  if (b.length > 250) throw new Error(`bad ${kind} name: ${b.length} characters, at most 250`);
  if (REF_BAD.test(b)) throw new Error(`bad ${kind} name "${b.slice(0, 100)}": ${refWhy(b)}`);
  return b;
}
function issueNumber(n, what = "issue_number") {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1) throw new Error(`${what} must be a positive integer`);
  return v;
}
const leanIssue = (i) => ({
  number: i.number, id: i.id, title: i.title, state: i.state,
  repo: String(i.repository_url || "").split("/repos/")[1] || null, html_url: i.html_url,
});

// Same slice / inline rules as read_file_any_size.
function sliceOut(buf, a, out, callFor) {
  const offset = startByte(a.offset, buf.length);
  const len = sliceLength(a.length);
  const end = len === undefined ? buf.length : Math.min(buf.length, offset + len);
  const slice = buf.subarray(Math.min(offset, buf.length), end);
  const maxInline = Math.min(MAX_INLINE, Math.max(0, Number(a.max_inline_bytes) || DEFAULT_INLINE));
  out.slice = { offset: Math.min(offset, buf.length), length: slice.length, sha256: sha256(slice) };
  const as = a.as || "auto";
  if (as === "none") out.content_note = "content not requested";
  else if (slice.length > maxInline) {
    out.content_note = `slice is ${slice.length} bytes, over max_inline_bytes ${maxInline}; ` + (callFor ? "read it in slices: run the read_calls in order" : "read it in slices with offset/length");
    if (callFor) Object.assign(out, readCalls(callFor.tool, callFor.args, out.slice.offset, slice.length, maxInline || undefined));
  }
  else if (as === "base64" || (as === "auto" && !isUtf8Text(slice))) out.content_base64 = slice.toString("base64");
  else if (!isUtf8Text(slice)) out.content_note = "slice is not valid UTF-8 text; use as=base64";
  else out.text = slice.toString("utf8");
  const past = pastEndNote(a.offset, buf.length);
  if (past && !out.content_note) out.content_note = past;
  return out;
}

// Minimal tar reader (ustar + GNU long names + pax "path"). Yields regular files only.
export function* untar(buf) {
  let off = 0;
  let longName = null;
  let paxPath = null;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    let empty = true;
    for (let i = 0; i < 512; i++) if (h[i] !== 0) { empty = false; break; }
    if (empty) break;
    const field = (s, l) => { const x = h.subarray(s, s + l); const z = x.indexOf(0); return x.subarray(0, z < 0 ? l : z).toString("utf8"); };
    const size = parseInt(field(124, 12).trim() || "0", 8) || 0;
    const type = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
    let name = field(0, 100);
    const prefix = field(345, 155);
    if (prefix) name = `${prefix}/${name}`;
    const start = off + 512;
    const data = buf.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = data.toString("utf8").replace(/\0+$/, ""); continue; }
    if (type === "x") { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8")); paxPath = m ? m[1] : null; continue; }
    if (type === "g") continue;
    const full = paxPath || longName || name;
    paxPath = null; longName = null;
    if (type === "0" || type === "7") yield { path: full, data };
  }
}

async function issueId(gh, owner, repo, number) {
  checkRepo(owner, repo);
  const n = issueNumber(number, "issue number");
  try {
    return (await gh("GET", `/repos/${owner}/${repo}/issues/${n}`)).data.id;
  } catch (e) {
    if (e.status !== 404) throw e;
    if (await repoGone(gh, owner, repo)) throw Object.assign(new Error(`repository ${owner}/${repo} not found (or the token cannot see it); nothing changed`), { status: 404 });
    throw Object.assign(new Error(`issue #${n} not found in ${owner}/${repo}; nothing changed`), { status: 404 });
  }
}

// GitHub's bare 404 says nothing about WHAT is missing. Live 2026-12-09 (bug hunt): update_ref / delete_branch on a
// misspelt repository blamed the branch ("refs/heads/x does not exist", "branch not found"), and sub_issues /
// issue_dependencies on a missing issue answered "GitHub API 404: Not Found". One extra read, only after a 404.
async function repoGone(gh, owner, repo) {
  try { return (await gh("GET", `/repos/${owner}/${repo}`, undefined, { allow: [404] })).status === 404; } catch { return false; }
}
async function explainIssue404(gh, owner, repo, number, what, err) {
  if (!err || err.status !== 404 || !/^GitHub API 404/.test(String(err.message))) return err;
  try {
    if (await repoGone(gh, owner, repo)) return Object.assign(new Error(`repository ${owner}/${repo} not found (or the token cannot see it)`), { status: 404 });
    const r = await gh("GET", `/repos/${owner}/${repo}/issues/${number}`, undefined, { allow: [404, 410] });
    if (r.status === 404 || r.status === 410) return Object.assign(new Error(`issue #${number} not found in ${owner}/${repo}`), { status: 404 });
    return Object.assign(new Error(`GitHub has no ${what} for issue #${number} in ${owner}/${repo} (404: the feature may not be available for this repository)`), { status: 404 });
  } catch { return err; }
}

// ---------- tool definitions ----------
const S = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });
const OWNER = str("Repository owner (user or organization), e.g. octocat");
const REPO = str("Repository name");
const MAX_PATCH_FILES = 20;
const MAX_PATCH_EDITS = 200;
const EDITS_SCHEMA = {
  type: "array", minItems: 1, maxItems: 50,
  items: S({
    old: str("Exact text to replace"),
    regex: str("JavaScript regular expression to replace (new may use $1, $<name>, $&)"),
    flags: str("regex flags: any of i m s u (g is implied)"),
    after: str("Exact anchor text: insert new right after it"),
    before: str("Exact anchor text: insert new right before it"),
    between: { type: "array", minItems: 2, maxItems: 2, items: { type: "string" }, description: "[start, end] anchors: replace the text between them without quoting it (end = first one after start)" },
    inclusive: bool("between only: also replace the two anchors"),
    lines: str("Whole lines to replace, 1-based inclusive: \"7\" or \"120-140\" (file before this call; 7 or [120, 140] also work); new \"\" deletes them"),
    expect: str("lines only: the text those lines must hold now (no edit if they differ)"),
    at_line: num("Insert new as whole line(s) before this line (last line + 1 = append)"),
    new: str("Replacement / inserted text"),
    count: num("old / regex / after / before: expected occurrences (default 1; 0 = all)"),
    nth: num("old / regex / after / before / between: only this occurrence (1 = first, 2 = second, -1 = last); instead of count"),
    ignore_whitespace: bool("old / after / before / between: whitespace runs match any whitespace (ends trimmed)"),
  }, ["new"]),
};

export const EXTRA_TOOLS = [
  {
    name: "read_blob",
    description:
      "Read a git blob by its sha (up to 100 MB, exact bytes), e.g. an old version of a file, or a blob sha from " +
      "list_files / a tree. Returns size, SHA-256 and whether the bytes hash back to the sha; content inline for small " +
      "slices (offset/length like read_file_any_size); a bigger slice lists read_calls, the exact calls that return it in parts.",
    inputSchema: S({
      owner: OWNER, repo: REPO, blob_sha: str("Full 40-character blob sha"),
      offset: num("Start byte (default 0); negative counts back from the end"), length: num("Number of bytes (default: rest)"),
      max_inline_bytes: num("Largest slice returned inline (default 30000, max 200000)"),
      as: { type: "string", enum: ["auto", "text", "base64", "none"], description: "auto (default): text if UTF-8, else base64" },
      name_hint: str("Optional file name, only used to report a MIME type"),
    }, ["owner", "repo", "blob_sha"]),
  },
  {
    name: "delete_branch",
    description:
      "Delete a branch. Refuses the default branch. Atomic: if someone pushes to it between the check and the delete, " +
      "nothing is deleted. Returns the commit it pointed at and how to restore it (update_ref with create_if_missing).",
    inputSchema: S({
      owner: OWNER, repo: REPO, branch: str("Branch name"),
      expected_sha: str("Optional: only delete if the branch is exactly at this commit"),
    }, ["owner", "repo", "branch"]),
  },
  {
    name: "delete_repository",
    description:
      "Delete a whole repository (cannot be undone from here). confirm must be exactly \"owner/repo\". The token needs " +
      "Administration write (fine-grained) or delete_repo (classic).",
    inputSchema: S({ owner: OWNER, repo: REPO, confirm: str("Type owner/repo again to confirm") }, ["owner", "repo", "confirm"]),
  },
  {
    name: "update_ref",
    description:
      "Move a branch or tag to a commit (create it with create_if_missing). Fast-forward only unless force is true; " +
      "force rewrites history (the old commit stays reachable by its sha, returned as old_sha for undo). Atomic: a push by " +
      "someone else in between makes it fail with nothing changed, never lost. With expected_sha the ref must exist.",
    inputSchema: S({
      owner: OWNER, repo: REPO, ref: str("\"heads/<branch>\", \"tags/<tag>\" or a plain branch name"),
      sha: str("Target commit sha (40 characters)"), force: bool("Allow a non-fast-forward move (default false)"),
      expected_sha: str("Optional: only move if the ref is exactly at this commit"),
      create_if_missing: bool("Create the ref if it does not exist (default false; ignored with expected_sha)"),
    }, ["owner", "repo", "ref", "sha"]),
  },
  {
    name: "update_repository",
    description:
      "Same as github_api PATCH /repos/{owner}/{repo} (+ PUT .../topics); prefer that. " +
      "Change repository settings: name, description, homepage, visibility, default branch, features (issues, wiki, " +
      "projects, discussions), merge options, archive, template flag, topics. Only the fields you pass change. Needs " +
      "Administration write.",
    inputSchema: S({
      owner: OWNER, repo: REPO, name: str("New repository name"), description: str("Description"), homepage: str("Homepage URL"),
      visibility: { type: "string", enum: ["public", "private"], description: "public or private" },
      default_branch: str("Existing branch to make the default"),
      has_issues: bool("Issues on"), has_projects: bool("Projects on"), has_wiki: bool("Wiki on"), has_discussions: bool("Discussions on"),
      is_template: bool("Template repository"), archived: bool("Archive (true) or unarchive (false)"),
      allow_squash_merge: bool("Allow squash merge"), allow_merge_commit: bool("Allow merge commits"),
      allow_rebase_merge: bool("Allow rebase merge"), allow_auto_merge: bool("Allow auto-merge"),
      delete_branch_on_merge: bool("Delete head branches after merge"), allow_update_branch: bool("Suggest updating PR branches"),
      web_commit_signoff_required: bool("Require sign-off on web commits"),
      topics: { type: "array", items: { type: "string" }, maxItems: 20, description: "Replace all topics" },
    }, ["owner", "repo"]),
  },
  {
    name: "issue_dependencies",
    description:
      "Same as github_api /repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by; prefer that. " +
      "Read and write \"blocked by\" links between issues. action: list_blocked_by, list_blocking, add_blocked_by, " +
      "remove_blocked_by. For add/remove, blocking_issue_number is the issue that blocks issue_number (another repo " +
      "with blocking_owner / blocking_repo). Lean output (number, title, state).",
    inputSchema: S({
      owner: OWNER, repo: REPO, issue_number: num("The issue that is blocked"),
      action: { type: "string", enum: ["list_blocked_by", "list_blocking", "add_blocked_by", "remove_blocked_by"] },
      blocking_issue_number: num("The blocking issue (add / remove)"),
      blocking_owner: str("Owner of the blocking issue's repo (default: owner)"), blocking_repo: str("Its repo (default: repo)"),
    }, ["owner", "repo", "issue_number", "action"]),
  },
  {
    name: "grep_repo",
    description:
      "Search the text of every file in a repository at a ref, private repositories included (GitHub code search " +
      "often returns nothing there). Downloads the repository once as an archive (1 API call), so it is cheap on rate " +
      "limits. In a repository over 150 MB give path_prefix: then only that folder's files are read (at most 2,000). " +
      "Plain text by default, or a JavaScript regex with regex=true. Binary and very large files are skipped.",
    inputSchema: S({
      owner: OWNER, repo: REPO, pattern: str("Text (or regex) to find"), ref: str("Branch, tag or commit (default: default branch)"),
      regex: bool("Treat pattern as a regular expression"), ignore_case: bool("Case-insensitive"),
      path_prefix: str("Only files under this folder (a single file path works too)"), path_regex: str("Only paths matching this regex, e.g. \\.v$"),
      context: num("Lines of context around each match (0-3, default 0)"),
      max_matches: num("Stop after this many matches (default 200, max 2000)"),
      max_file_bytes: num("Skip files bigger than this (default 2000000)"),
      max_line_chars: num("Longest line shown (default 300, 20-5000). A longer line shows the part around the match, marked with ... and its full length"),
    }, ["owner", "repo", "pattern"]),
  },
  {
    name: "sub_issues",
    description:
      "List, add, remove or reorder sub-issues with lean output (number, id, title, state; no repository objects). " +
      "action: list, add, remove, reprioritize. Use sub_issue_number (+ sub_owner / sub_repo for another repo); for " +
      "reprioritize give after_number or before_number (a sibling sub-issue).",
    inputSchema: S({
      owner: OWNER, repo: REPO, issue_number: num("Parent issue"),
      action: { type: "string", enum: ["list", "add", "remove", "reprioritize"] },
      sub_issue_number: num("Sub-issue number"), sub_owner: str("Sub-issue repo owner (default: owner)"), sub_repo: str("Sub-issue repo (default: repo)"),
      replace_parent: bool("add: move it from its current parent"),
      after_number: num("reprioritize: place after this sibling"), before_number: num("reprioritize: place before this sibling"),
    }, ["owner", "repo", "issue_number", "action"]),
  },
  {
    name: "patch_text",
    description:
      "Edit text files in place on the server; only the edits travel through you, not the file. Each edit has " +
      "exactly ONE target (old, regex, after, before, between, lines or at_line) plus new. " +
      "old / regex / after / before / between must match exactly once unless count or nth says otherwise. Line edits " +
      "refer to the file BEFORE the call, may not overlap and run first (add expect so a stale line number fails); the " +
      "others then run in order. Several files: files: [{path, edits}]. All edits of all files land in one commit or " +
      "none. The reply shows where each edit landed (line numbers + context); a target not found names the " +
      "closest line; an unknown edit field is refused. In an all-CRLF file, line breaks in edit texts are matched and " +
      "written as CRLF unless the target holds a carriage return (then used exactly as given). " + DRY_RUN_DOC,
    inputSchema: S({
      owner: OWNER, repo: REPO, path: str("File path (or use files for several files)"), branch: str("Branch"), message: str("Commit message"),
      expected_blob_sha: str("Optional: refuse if the file's current blob sha differs"),
      ...DRY_RUN_PROPS,
      edits: EDITS_SCHEMA,
      files: {
        type: "array", minItems: 1, maxItems: MAX_PATCH_FILES,
        description: `Several files in one commit (instead of path + edits): up to ${MAX_PATCH_FILES} files, ${MAX_PATCH_EDITS} edits in all`,
        items: S({ path: str("File path"), edits: EDITS_SCHEMA, expected_blob_sha: str("Optional: refuse if this file's blob sha differs") }, ["path", "edits"]),
      },
    }, ["owner", "repo", "branch", "message"]),
  },
  {
    name: "actions_cleanup",
    description:
      "Housekeeping for GitHub Actions: delete old workflow runs (mode runs: the run with its logs and artifacts) or " +
      "only their logs and artifacts (mode logs_artifacts: the run record stays). The newest keep_latest runs are " +
      "never touched, nor any run that is not completed. dry_run (default true) only reports what would go. Works " +
      "in batches of max_deletes; when done is false call again with the same arguments and pass " +
      "below_run_id if returned. Archive batches report already_gone (count and up to 50 ids) separately from logs_missing. " +
      "confirm must be exactly \"owner/repo\". The token needs Actions write.",
    inputSchema: S({
      owner: OWNER, repo: REPO, confirm: str("Type owner/repo again to confirm"),
      mode: { type: "string", enum: ["runs", "logs_artifacts"], description: "runs (default): delete whole runs; logs_artifacts: keep the run records" },
      keep_latest: num("Newest runs to keep untouched (default 5, counted over all runs or the chosen workflow)"),
      workflow: str("Optional: only runs of this workflow file name or id (e.g. ci.yml)"),
      dry_run: bool("Only report (default true); pass false to delete"),
      archive_logs: bool("Verify logs and metadata before deletion (default on). False refuses deletion."),
      backup_repo: str("Require this exact deployment backup owner/repo"),
      max_deletes: num("Delete calls per batch (default 40, max 150; a batch also stops at time_budget_ms)"),
      below_run_id: num("Continue below this run ID when returned in logs_artifacts or in runs mode with archiving"),
      backed_attempts: { type:'array', maxItems:6000, items:{type:'string',pattern:'^[1-9][0-9]*:[1-9][0-9]*$'},
        description:'Restrict cleanup to committed metadata snapshot entries (id:attempt); never expands eligibility.' },
      retry_run_ids: { type: "array", items: { type: "integer", minimum: 1 }, minItems: 1, maxItems: 50,
        description: "Restrict cleanup to 1–50 previously errored run IDs. Keep, completion and archive checks still apply." },
      time_budget_ms: num("Stop a batch after this long (default 70000, 5000-90000); the answer then says done: false"),
    }, ["owner", "repo", "confirm"]),
  },
];

// ---------- atomic ref changes ----------
// GitHub's REST ref API has no compare-and-swap: a read-then-PATCH/DELETE can overwrite or delete a commit another
// writer pushed in between. The GraphQL updateRefs mutation takes beforeOid, which GitHub checks atomically:
// create-only = beforeOid all zeros, delete = afterOid all zeros. Verified live 2026-12-01 (mcp-tool-sandbox).
// A beforeOid mismatch comes back as a generic GraphQL error, so callers re-read the ref to explain what happened.
export const ZERO_SHA = "0".repeat(40);
const CAS_MUTATION =
  "mutation($id: ID!, $u: [RefUpdate!]!) { updateRefs(input: {repositoryId: $id, refUpdates: $u}) { clientMutationId } }";

async function repoNodeId(gh, owner, repo, known) {
  if (known && known.node_id) return known.node_id;
  const r = await gh("GET", `/repos/${owner}/${repo}`);
  return r.data.node_id;
}

// #275: after GitHub refused a ref write - is the target commit / tag object simply not in the repository? (GitHub only
// says "twirp error not_found: missing"). Asked only on that failure path; any doubt -> false (keep GitHub's text).
async function objectMissing(gh, owner, repo, sha) {
  try {
    for (const kind of ["commits", "tags"]) {
      const r = await gh("GET", `/repos/${owner}/${repo}/git/${kind}/${sha}`, undefined, { allow: [404, 422] });
      if (r.status !== 404 && r.status !== 422) return false;
    }
    return true;
  } catch { return false; }
}
const missingObjectText = (owner, repo, sha) => `commit ${sha} does not exist in ${owner}/${repo} (mistyped, or only in another repository / not pushed yet? get the full sha with list_commits); nothing changed`;

async function readRef(gh, owner, repo, ref) {
  const r = await gh("GET", `/repos/${owner}/${repo}/git/ref/${encPath(ref)}`, undefined, { allow: [404] });
  return r.status === 404 ? null : r.data.object.sha;
}

// -> { ok: true } | { ok: false, nonff: bool, message, transport: bool }
export async function casRef(gh, { owner, repo, repoInfo, ref, before, after, force }) {
  const id = await repoNodeId(gh, owner, repo, repoInfo);
  const u = { name: `refs/${ref}`, afterOid: after, beforeOid: before };
  if (force) u.force = true;
  let r;
  try {
    r = await gh("POST", "/graphql", { query: CAS_MUTATION, variables: { id, u: [u] } }, { repo: `${owner}/${repo}` });
  } catch (e) {
    if (e.status !== undefined) return { ok: false, nonff: false, message: e.message, transport: false };
    return { ok: false, nonff: false, message: String(e.message || e), transport: true };
  }
  const errs = (r.data && r.data.errors) || [];
  if (!errs.length) return { ok: true };
  const message = errs.map((x) => x && x.message).filter(Boolean).join("; ").slice(0, 300);
  return { ok: false, nonff: /fast.?forward/i.test(message), message, transport: false };
}

// Live 2026-12-10 (~17:00-17:15 UTC): GitHub's GraphQL updateRefs failed with a generic "Something went wrong" on
// every repository while the REST ref API worked. After re-reading the ref (still where we expected), update_ref
// retries once through REST - only where REST is just as safe: create-only (POST fails if the ref exists) and
// fast-forward-only moves (PATCH force:false fails unless the new commit contains the current head, so a push in
// between is never lost). Force moves never fall back (REST has no compare-and-swap); neither do moves with
// expected_sha (agent review 2026-12-13: REST cannot refuse when the ref moved after our re-read).
export const GQL_FLAKE = /something went wrong|timed? ?out|internal server error|\b50[0-4]\b/i;
async function restRef(gh, { owner, repo, ref, after, create }) {
  try {
    if (create) await gh("POST", `/repos/${owner}/${repo}/git/refs`, { ref: `refs/${ref}`, sha: after });
    else await gh("PATCH", `/repos/${owner}/${repo}/git/refs/${encPath(ref)}`, { sha: after, force: false });
    return true;
  } catch { return false; }
}
const restNote = (what) => `GitHub's GraphQL ref write failed with a server error; ${what} through the REST API instead`;

// ---------- implementations ----------
const GAP_MS = 600; // between delete calls (GitHub asks for spacing between writes)
export function makeExtraTools({ gh, archiveOptions, resolveArchive=archiveTarget, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  return {
    async read_blob(a) {
      checkRepo(a.owner, a.repo);
      const sha = checkSha(a.blob_sha, "blob_sha");
      let buf = await gh("GET", `/repos/${a.owner}/${a.repo}/git/blobs/${sha}`, undefined, { accept: "application/vnd.github.raw+json", raw: true });
      if (gitBlobSha(buf) !== sha) {
        // Some answers come as JSON with base64 content instead of raw bytes.
        try {
          const j = JSON.parse(buf.toString("utf8"));
          if (j && j.encoding === "base64" && typeof j.content === "string") buf = Buffer.from(j.content, "base64");
        } catch {}
      }
      const out = {
        blob_sha: sha, size: buf.length, sha256: sha256(buf), matches_sha: gitBlobSha(buf) === sha,
        mime: a.name_hint ? mimeOf(a.name_hint) : null, is_text: isUtf8Prefix(buf),
        over_1mib: buf.length > 1048576,
      };
      return sliceOut(buf, a, out, { tool: "read_blob", args: { owner: a.owner, repo: a.repo, blob_sha: sha, ...(a.name_hint ? { name_hint: a.name_hint } : {}) } });
    },

    async delete_branch(a) {
      checkRepo(a.owner, a.repo);
      const b = checkBranch(a.branch);
      const ref = `heads/${b}`;
      const sha = await readRef(gh, a.owner, a.repo, ref);
      if (sha === null) {
        if (await repoGone(gh, a.owner, a.repo)) throw Object.assign(new Error(`repository ${a.owner}/${a.repo} not found (or the token cannot see it); nothing deleted`), { status: 404 });
        return { deleted: false, branch: b, reason: "branch not found" };
      }
      if (a.expected_sha && checkSha(a.expected_sha, "expected_sha") !== sha) throw new Error(`branch ${b} is at ${sha}, not ${a.expected_sha}; nothing deleted`);
      const repo = (await gh("GET", `/repos/${a.owner}/${a.repo}`)).data;
      if (repo.default_branch === b) throw new Error(`${b} is the default branch; make another branch the default first (update_repository default_branch)`);
      // Atomic: GitHub deletes only if the branch is still at the commit we checked.
      const r = await casRef(gh, { owner: a.owner, repo: a.repo, repoInfo: repo, ref, before: sha, after: ZERO_SHA });
      const restore = { tool: "update_ref", ref, sha, create_if_missing: true };
      if (!r.ok) {
        const now = await readRef(gh, a.owner, a.repo, ref);
        if (now === null) {
          if (r.transport) return { deleted: true, branch: b, was_at: sha, restore, note: "connection dropped; checked afterwards: the branch is gone" };
          return { deleted: false, branch: b, reason: "deleted by someone else meanwhile", was_at: sha, restore };
        }
        if (now !== sha) throw new Error(`branch ${b} moved to ${now} while deleting (someone pushed); nothing deleted. Check the new commit, then retry with expected_sha ${now}`);
        throw new Error(`GitHub refused to delete ${b}: ${r.message || "unknown error"}; nothing deleted`);
      }
      return { deleted: true, branch: b, was_at: sha, restore };
    },

    async delete_repository(a) {
      checkRepo(a.owner, a.repo);
      const full = `${a.owner}/${a.repo}`;
      if (String(a.confirm || "").trim().toLowerCase() !== full.toLowerCase()) throw new Error(`confirm must be exactly "${full}"; nothing deleted`);
      const info = (await gh("GET", `/repos/${a.owner}/${a.repo}`)).data;
      // A fresh fork / template copy is created in the background: GitHub answers 403 "Repository cannot be deleted
      // until it is done being created on disk" for a few seconds (live e2e 2026-12-08). Wait and retry only that case.
      for (let attempt = 0; ; attempt++) {
        try {
          await gh("DELETE", `/repos/${a.owner}/${a.repo}`);
          break;
        } catch (e) {
          if (e.status === 403 && /being created/i.test(String(e.message)) && attempt < 6) { await sleep(3000 + 2000 * attempt); continue; }
          if (e.status === 403 && /being created/i.test(String(e.message))) throw new Error(`${e.message} (GitHub was still creating the repository after about a minute; try again shortly)`);
          if (e.status === 403) throw new Error(`${e.message} (the token needs Administration write, or the classic delete_repo scope)`);
          throw e;
        }
      }
      return { deleted: true, full_name: info.full_name, was_private: info.private, size_kb: info.size, default_branch: info.default_branch };
    },

    async update_ref(a) {
      checkRepo(a.owner, a.repo);
      let ref = String(a.ref || "");
      if (ref.startsWith("refs/")) ref = ref.slice(5);
      if (!/^(heads|tags)\//.test(ref)) ref = `heads/${ref}`;
      checkBranch(ref.replace(/^(heads|tags)\//, ""), ref.startsWith("tags/") ? "tag" : "branch");
      const sha = checkSha(a.sha, "sha");
      // GitHub treats the all-zero sha as "delete this ref" (live 2026-12-05: the branch vanished while this tool
      // answered updated: true). Deleting goes through delete_branch, which never deletes the default branch.
      if (sha === ZERO_SHA) throw new Error(`sha is all zeros, which would DELETE refs/${ref}; use delete_branch to delete a branch; nothing changed`);
      const expected = a.expected_sha ? checkSha(a.expected_sha, "expected_sha") : null;
      const old = await readRef(gh, a.owner, a.repo, ref);
      if (old === null) {
        if (await repoGone(gh, a.owner, a.repo)) throw Object.assign(new Error(`repository ${a.owner}/${a.repo} not found (or the token cannot see it); nothing changed`), { status: 404 });
        // expected_sha means "it must exist at this commit": never create in that case.
        if (expected) throw new Error(`refs/${ref} does not exist (expected it at ${expected}); nothing changed`);
        if (!a.create_if_missing) throw new Error(`refs/${ref} does not exist (pass create_if_missing: true to create it)`);
        const wfNew = await checkRefWorkflows(gh, a.owner, a.repo, ref, sha, null); // #126
        if (wfNew) throw new Error(wfNew);
        // Create-only (beforeOid = zeros): never overwrites a ref someone else created meanwhile.
        const r = await casRef(gh, { owner: a.owner, repo: a.repo, ref, before: ZERO_SHA, after: sha });
        if (!r.ok) {
          const now = await readRef(gh, a.owner, a.repo, ref);
          if (now === sha) return { created: true, ref: `refs/${ref}`, new_sha: sha, ...(r.transport ? { note: "connection dropped; checked afterwards: created" } : {}) };
          if (now !== null) throw new Error(`refs/${ref} was created by someone else meanwhile (at ${now}); nothing changed. Retry with expected_sha ${now} to move it`);
          if (await objectMissing(gh, a.owner, a.repo, sha)) throw new Error(missingObjectText(a.owner, a.repo, sha));
          if (GQL_FLAKE.test(r.message || "") && await restRef(gh, { owner: a.owner, repo: a.repo, ref, after: sha, create: true })) {
            return { created: true, ref: `refs/${ref}`, new_sha: sha, via: "rest", note: restNote("created (create-only)") };
          }
          throw new Error(`GitHub refused to create refs/${ref}: ${r.message || "unknown error"}; nothing changed`);
        }
        return { created: true, ref: `refs/${ref}`, new_sha: sha };
      }
      if (expected && expected !== old) throw new Error(`refs/${ref} is at ${old}, not ${expected}; nothing changed`);
      if (old === sha) return { updated: false, ref: `refs/${ref}`, sha, note: "already at this commit" };
      const wfMove = await checkRefWorkflows(gh, a.owner, a.repo, ref, sha, old); // #126
      if (wfMove) throw new Error(wfMove);
      // Atomic: GitHub moves the ref only if it is still at `old` (a push in between makes this fail, never lost).
      const r = await casRef(gh, { owner: a.owner, repo: a.repo, ref, before: old, after: sha, force: !!a.force });
      if (!r.ok) {
        if (r.nonff && !a.force) throw new Error(`moving refs/${ref} from ${old} to ${sha} is not a fast-forward; pass force: true to rewrite history`);
        const now = await readRef(gh, a.owner, a.repo, ref);
        if (now === sha) return { updated: true, ref: `refs/${ref}`, old_sha: old, new_sha: sha, forced: !!a.force, undo: { tool: "update_ref", ref, sha: old, force: true, expected_sha: sha }, ...(r.transport ? { note: "connection dropped; checked afterwards: moved" } : {}) };
        if (now !== old) throw new Error(`refs/${ref} moved to ${now === null ? "(deleted)" : now} while updating (someone else wrote); nothing changed. Check it, then retry with expected_sha ${now}`);
        if (await objectMissing(gh, a.owner, a.repo, sha)) throw new Error(missingObjectText(a.owner, a.repo, sha));
        // agent review 2026-12-13: the REST PATCH has no "only if still at <old>" condition, so a push landing between
        // the re-read above and the PATCH would be moved over (if it is a fast-forward) although the caller asked for
        // expected_sha, and old_sha / undo would point at the wrong commit. With expected_sha: no fallback at all.
        if (!a.force && expected && GQL_FLAKE.test(r.message || "")) {
          throw new Error(`GitHub refused to move refs/${ref}: ${r.message}; nothing changed. The REST fallback was not used because it cannot guarantee expected_sha ${expected} atomically (REST has no compare-and-swap). The ref is still at ${old}; retry the same call in a moment`);
        }
        if (!a.force && GQL_FLAKE.test(r.message || "") && await restRef(gh, { owner: a.owner, repo: a.repo, ref, after: sha, create: false })) {
          return { updated: true, ref: `refs/${ref}`, old_sha: old, new_sha: sha, forced: false, via: "rest", note: `${restNote("moved (fast-forward only)")}. REST has no compare-and-swap: old_sha is the head read just before the move; if someone pushed in between, their commits are inside new_sha but undo would drop them - check the history before undoing`, undo: { tool: "update_ref", ref, sha: old, force: true, expected_sha: sha } };
        }
        throw new Error(`GitHub refused to move refs/${ref}: ${r.message || "unknown error"}; nothing changed`);
      }
      return { updated: true, ref: `refs/${ref}`, old_sha: old, new_sha: sha, forced: !!a.force, undo: { tool: "update_ref", ref, sha: old, force: true, expected_sha: sha } };
    },

    async actions_cleanup(a) {
      checkRepo(a.owner, a.repo);
      const full = `${a.owner}/${a.repo}`;
      if (String(a.confirm || "").trim().toLowerCase() !== full.toLowerCase()) throw new Error(`confirm must be exactly "${full}"; nothing deleted`);
      const mode = a.mode || "runs";
      if (!["runs", "logs_artifacts"].includes(mode)) throw new Error("mode must be runs or logs_artifacts");
      const keep = a.keep_latest === undefined ? 5 : Number(a.keep_latest);
      if (!Number.isInteger(keep) || keep < 0) throw new Error("keep_latest must be a whole number >= 0");
      const dry = a.dry_run !== false;
      const started = Date.now();
      const budget = Math.min(150, Math.max(1, Number(a.max_deletes) || 40));
      const below = a.below_run_id ? Number(a.below_run_id) : Infinity;
      if (a.retry_run_ids !== undefined && (!Array.isArray(a.retry_run_ids) ||
          !a.retry_run_ids.length || a.retry_run_ids.length > 50 ||
          a.retry_run_ids.some(id => !Number.isSafeInteger(id) || id < 1))) {
        throw new Error('retry_run_ids requires 1–50 positive integer run IDs; nothing deleted');
      }
      const retry = a.retry_run_ids && new Set(a.retry_run_ids);
      const backed=a.backed_attempts===undefined?null:new Set(a.backed_attempts);
      const base = `/repos/${a.owner}/${a.repo}/actions`;
      const list = a.workflow ? `${base}/workflows/${encodeURIComponent(String(a.workflow))}/runs` : `${base}/runs`;

      // All runs, newest first (GitHub's order). Capped so one call stays bounded.
      // exclude_pull_requests: GitHub otherwise works out linked PRs for every run, which makes big pages answer 502.
      // 50 per page and up to 3 tries on 5xx (seen live on a fork with ~200 runs).
      const PER = 50;
      // Live 2026-12-10: workflow "nope.yml" answered a bare "GitHub API 404: Not Found". Say what is missing; for a
      // workflow, list the real ones (one extra call, only on this error).
      const explain404 = async (e) => {
        if (!a.workflow) return new Error(`${e.message}: no Actions run list for ${full} (repository not found, or this token can't see its Actions); nothing deleted`);
        let names = null;
        try { names = (((await gh("GET", `${base}/workflows?per_page=100`)).data || {}).workflows || []).map((w) => `${String(w.path || w.name).split("/").pop()} (id ${w.id})`); } catch { /* keep the short form */ }
        const known = names === null ? "" : names.length ? ` Workflows here: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ", ..." : ""}.` : " This repository has no workflows.";
        return new Error(`workflow "${a.workflow}" not found in ${full}: give its file name (e.g. ci.yml) or numeric id.${known} Nothing deleted`);
      };
      const getPage = async (page) => {
        for (let t = 0; ; t++) {
          try {
            return await gh("GET", `${list}?per_page=${PER}&page=${page}&exclude_pull_requests=true`);
          } catch (e) {
            if (e.status === 404 && page === 1) throw await explain404(e);
            if (!(e.status >= 500) || t >= 2) throw e;
            await sleep(2000 * (t + 1));
          }
        }
      };
      // A short page is NOT the end: right after deletions GitHub serves pages with holes (seen live: 49 of ~90 runs
      // listed, so the tool reported done too early). Page until an empty page or total_count; de-duplicate by id.
      const byId = new Map();
      let total = Infinity;
      let pageCapHit = false;
      for (let page = 1; page <= 60; page++) {
        if (page === 60) pageCapHit = true;
        const r = await getPage(page);
        const batch = (r.data && r.data.workflow_runs) || [];
        if (r.data && Number.isFinite(Number(r.data.total_count))) total = Number(r.data.total_count);
        for (const x of batch) byId.set(x.id, x);
        if (!batch.length || page * PER >= total) break;
      }
      const runs = [...byId.values()];
      // low list: more runs than one call lists (60 pages of 50): never report done while some were not even seen
      const unseen = pageCapHit && Number.isFinite(total) && total > runs.length ? total - runs.length : 0;
      runs.sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)) || y.id - x.id);
      const kept = runs.slice(0, keep);
      const older = runs.slice(keep);
      const notDone = older.filter((r) => r.status !== "completed");
      // Narrow only AFTER selecting the protected prefix on the full workflow list.
      const cand = older.filter((r) => r.status === "completed" && r.id < below &&
        (!backed || backed.has(`${r.id}:${r.run_attempt}`)) &&
        (!retry || retry.has(r.id))).sort((x, y) => y.id - x.id);
      const out = {
        repo: full, mode, dry_run: dry, total_runs: runs.length, kept: kept.map((r) => r.id),
        skipped_not_completed: notDone.map((r) => r.id), candidates: cand.length,
        deleted_runs: 0, deleted_logs: 0, deleted_artifacts: 0, errors: [], errored: [],
      };
      let sink;
      if(!dry || a.archive_logs===true) {
        try { sink=await resolveArchive(gh,a,archiveOptions?.live); }
        catch(e) {
          if(e.code!=='destination_changed')throw e;
          return {...out,done:false,destination_changed:true};
        }
      }
      if (dry) {
        if (sink) Object.assign(out,{archive_ready:true,archive_version:2,metadata_scope:true});
        if (a.archive_logs === false) out.allow_unarchived = false;
        out.would_delete = cand.slice(0, 200).map((r) => ({ id: r.id, workflow: r.name, created_at: r.created_at, conclusion: r.conclusion }));
        out.done = !unseen;
        if (unseen) { out.not_listed = unseen; out.next = `${unseen} older runs were not listed in this call (limit 3000); delete these first, then call again`; }
        return out;
      }
      let used = 0;
      let last = null;
      let stopped = null;
      // GitHub takes seconds per delete; stop the batch in time so a call never runs into the Worker's ~110 s limit.
      const deadline = started + Math.min(90000, Math.max(5000, Number(a.time_budget_ms) || 70000));
      out.failure_reasons={};
      // Allow verified runs to drain, but reserve at least 10s of the Worker window for the reply.
      const bounded = sink && mode === 'logs_artifacts';
      const drainUntil = !sink ? deadline : bounded ? Math.min(deadline + 10000, started + 100000) : Infinity;
      const timeUp = () => Date.now() >= drainUntil;
      const drainOpts = () => bounded ? { signal: AbortSignal.timeout(Math.max(1, drainUntil - Date.now())) } : {};
      if (sink) Object.assign(out, { archived_logs: 0, expired_logs: 0, logs_missing: [], already_gone: { count: 0, ids: [] } });
      const gone = id => {
        out.already_gone.count++;
        if (out.already_gone.ids.length < 50) out.already_gone.ids.push(id);
      };
      let exhausted = false;
      const failed = (id,message) => {
        if(!out.errored.includes(id))out.errored.push(id);
        out.failure_reasons[id]=message;
        out.errors.push(`Run ${id}: ${message}`);
      };
      const queue=sink?archiveGroups(gh,sink,full,cand.slice(0,budget),deadline,out,{...archiveOptions,backup_repo:a.backup_repo}):
        cand.map(run=>({run}))[Symbol.iterator]();
      const unchanged=async run=>{
        if(!sink)return true;
        try {
          const {data}=await gh('GET',`${base}/runs/${run.id}`,undefined,drainOpts());
          if(data?.status==='completed' && data.run_attempt===run.run_attempt)return true;
          failed(run.id,'recheck:changed');
        } catch(e) {
          if(e.status===404)gone(run.id);
          else if(timeUp())exhausted=true;
          else if(rateLimited(e))stopped='Run rate limit';
          else failed(run.id,`recheck:${reasonCode(e)}`);
        }
        return false;
      };
      const del=async(url,run,stage)=>{
        if(used && !timeUp())await sleep(GAP_MS);
        if(timeUp() || used>=budget){exhausted=true;return false;}
        // Never pace or list artifacts between this check and the run-wide DELETE.
        if(stage!=='artifact_delete' && !await unchanged(run))return false;
        if(timeUp()){exhausted=true;return false;}
        if(a.backup_repo && archiveOptions?.live?.current && archiveOptions.live.current().housekeeping.repo!==a.backup_repo){
          out.destination_changed=true;exhausted=true;return false;
        }
        used++;
        try {
          const r=await gh('DELETE',url,undefined,{allow:[404,410],...drainOpts()});

          return r.status<400;
        } catch(e) {
          if(e.status===404 || e.status===410)return false;
          if(bounded && timeUp() && !e.status){exhausted=true;return false;}
          if(e.status===403 && !/rate limit|secondary/i.test(e.message))throw Error(`GitHub 403: the token needs Actions: write on ${full}; stopped`);
          if(e.status===403 || e.status===429){stopped='GitHub rate limit';return false;}
          if(e.status===401)throw e;
          failed(run.id,`${stage}:${reasonCode(e)}`);
          return false;
        }
      };
      drain: while(!stopped && !exhausted && used<budget && out.errored.length<50 && !timeUp()) {
        const item=await queue.next();
        if(item.done || timeUp())break;
        const {run,skip,vanished,error}=item.value;
        if(error)failed(run.id,error);
        if(vanished)gone(run.id);
        if(skip){last=run.id;continue;}
        if(mode==='runs') {
          if(await del(`${base}/runs/${run.id}`,run,'run_delete'))out.deleted_runs++;
        } else {
          const seen=new Set();
          // Deletes shift later pages forward. Re-read page one rather than skipping a page.
          for(;;) {
            if(timeUp() || used>=budget)break drain;
            if(!await unchanged(run))break;
            let arts;
            try {
              arts=(await gh('GET',`${base}/runs/${run.id}/artifacts?per_page=100`,undefined,drainOpts())).data;
            } catch(e) {
              if(e.status===404){if(sink)gone(run.id);break;}
              if(timeUp())break drain;
              if(rateLimited(e)){stopped='Artifact rate limit';break drain;}
              failed(run.id,`artifact_list:${reasonCode(e)}`);break;
            }
            const ids=arts?.artifacts?.map(x=>x.id);
            if(!ids || ids.some(id=>!Number.isSafeInteger(id) || id<1 || seen.has(id)) || (!ids.length && arts.total_count>0)) {
              failed(run.id,'artifact_list:incomplete');break;
            }
            if(!seen.size && used && used+ids.length+1>budget)break drain;
            for(const id of ids) {
              if(used>=budget || timeUp())break drain;
              seen.add(id);
              if(await del(`${base}/artifacts/${id}`,run,'artifact_delete'))out.deleted_artifacts++;
              if(stopped || exhausted)break drain;
              if(out.errored.includes(run.id))break;
            }
            if(out.errored.includes(run.id))break;
            if(used>=budget || timeUp())break drain;
            if(ids.length===100 || arts.total_count>ids.length)continue;
            if(await del(`${base}/runs/${run.id}/logs`,run,'log_delete'))out.deleted_logs++;
            break;
          }
        }
        if(!stopped && !exhausted)last=run.id;
      }
      const processed = last === null ? 0 : cand.findIndex((r) => r.id === last) + 1;
      out.remaining = cand.length - processed;
      out.processed_ids=cand.slice(0,processed).map(r=>r.id);
      // A filtered retry is complete once all its eligible IDs have been seen.
      const outside = retry && unseen ? [...retry].filter(id=>id<below && !byId.has(id)) : [];
      out.done = out.remaining === 0 && (retry ? !outside.length : !unseen);
      if (unseen) out.not_listed = unseen;
      if (stopped) out.stopped = stopped;
      if ((sink || mode === "logs_artifacts" || retry || out.errored.length) && out.remaining && last !== null) out.below_run_id = last;
      if (!out.done) out.next = out.below_run_id ? `call again with below_run_id ${out.below_run_id}` : 'repeat from the top without below_run_id';
      return out;
    },

    async update_repository(a) {
      checkRepo(a.owner, a.repo);
      const keys = ["name", "description", "homepage", "visibility", "default_branch", "has_issues", "has_projects", "has_wiki",
        "has_discussions", "is_template", "archived", "allow_squash_merge", "allow_merge_commit", "allow_rebase_merge",
        "allow_auto_merge", "delete_branch_on_merge", "allow_update_branch", "web_commit_signoff_required"];
      const body = {};
      for (const k of keys) if (a[k] !== undefined && a[k] !== null) body[k] = a[k];
      if (body.name !== undefined && !/^[A-Za-z0-9._-]{1,100}$/.test(body.name)) throw new Error("bad new name");
      if (body.default_branch !== undefined) checkBranch(body.default_branch);
      // GitHub's topic rule (else a bare "422 Validation Failed", and after the other settings were already saved):
      // lowercase letters, digits and hyphens, start with a letter or digit, at most 50 characters. Checked BEFORE any
      // change. Upper case is lowered for you, as before.
      if (Array.isArray(a.topics)) {
        // quoted as given (the message showed the lowered form, e.g. "bad topic!" for "Bad Topic!")
        const bad = a.topics.filter((t) => !/^[a-z0-9][a-z0-9-]{0,49}$/.test(String(t).toLowerCase()));
        if (bad.length) throw new Error(`bad topic(s) ${bad.map((t) => JSON.stringify(t)).join(", ")}: a topic is lowercase letters, digits and hyphens, starts with a letter or digit, at most 50 characters; nothing changed`);
      }
      const changed = Object.keys(body);
      let info = null;
      if (changed.length) info = (await gh("PATCH", `/repos/${a.owner}/${a.repo}`, body)).data;
      let topics = null;
      if (Array.isArray(a.topics)) {
        const owner2 = info ? info.owner.login : a.owner; const repo2 = info ? info.name : a.repo;
        topics = (await gh("PUT", `/repos/${owner2}/${repo2}/topics`, { names: a.topics.map((t) => String(t).toLowerCase()) })).data.names;
        changed.push("topics");
      }
      if (!changed.length) throw new Error("nothing to change: pass at least one setting");
      if (!info) info = (await gh("GET", `/repos/${a.owner}/${a.repo}`)).data;
      return {
        changed, full_name: info.full_name, visibility: info.visibility || (info.private ? "private" : "public"),
        default_branch: info.default_branch, archived: info.archived, description: info.description,
        ...(topics ? { topics } : {}),
      };
    },

    async issue_dependencies(a) {
      checkRepo(a.owner, a.repo);
      const n = issueNumber(a.issue_number);
      // Bug hunt 2026-12-10 (live): GitHub refused it with a 422 only after the issue lookup; say it up front.
      if (a.action === "add_blocked_by" && sameIssue(a, a.blocking_owner, a.blocking_repo, a.blocking_issue_number, n)) throw new Error(`issue #${n} can't block itself; nothing changed`);
      try {
        return await (async () => {
          const base = `/repos/${a.owner}/${a.repo}/issues/${n}/dependencies`;
          const list = async (kind) => ((await gh("GET", `${base}/${kind}?per_page=100`)).data || []).map(leanIssue);
          const cut = (l) => (l.length >= 100 ? { truncated: true, note: "first 100 only (GitHub page limit)" } : {}); // low list
          if (a.action === "list_blocked_by") { const l = await list("blocked_by"); return { issue: n, blocked_by: l, ...cut(l) }; }
          if (a.action === "list_blocking") { const l = await list("blocking"); return { issue: n, blocking: l, ...cut(l) }; }
          if (a.action !== "add_blocked_by" && a.action !== "remove_blocked_by") throw new Error("unknown action");
          const id = await issueId(gh, a.blocking_owner || a.owner, a.blocking_repo || a.repo, a.blocking_issue_number);
          if (a.action === "add_blocked_by") await gh("POST", `${base}/blocked_by`, { issue_id: id });
          else await gh("DELETE", `${base}/blocked_by/${id}`);
          return { issue: n, action: a.action, blocking_issue: a.blocking_issue_number, blocked_by: await list("blocked_by") };
        })();
      } catch (e) { throw await explainIssue404(gh, a.owner, a.repo, n, "dependencies", e); }
    },

    async grep_repo(a) {
      checkRepo(a.owner, a.repo);
      if (typeof a.pattern !== "string" || !a.pattern) throw new Error("pattern is required");
      const prefix = String(a.path_prefix || "").replace(/^\/+|\/+$/g, "");
      if (prefix) checkReadPath(prefix);
      // a leading (?i) / (?s) / (?m) (PCRE / Python habit) becomes a JavaScript flag (regex-flags.mjs)
      const pf = a.regex ? leadingFlags(a.pattern, a.ignore_case ? "i" : "") : null;
      const re = pf ? new RegExp(pf.pattern, pf.flags) : null;
      const needle = a.ignore_case ? a.pattern.toLowerCase() : a.pattern;
      const pathF = a.path_regex ? leadingFlags(a.path_regex) : null;
      const pathRe = pathF ? new RegExp(pathF.pattern, pathF.flags) : null;
      // caller regexes run under a time limit (safe-regex.mjs): a runaway pattern used to freeze the whole runner
      const rx = regexRunner();
      const pathOk = (p) => !pathRe || rx.test(pathRe, p);
      const ctx = numArg(a.context, "context", 0, 3, 0);
      const maxMatches = numArg(a.max_matches, "max_matches", 1, 2000, 200);
      const maxFile = numArg(a.max_file_bytes, "max_file_bytes", 1, Number.MAX_SAFE_INTEGER, 2000000);
      // Bug hunt 2026-12-10: lines were cut at 300 chars with no sign, and a match past char 300 was not even shown
      // (audit .jsonl lines are ~600 chars). Now: a window around the match, "..." at each cut, the full length noted.
      const maxLine = numArg(a.max_line_chars, "max_line_chars", 20, 5000, 300);
      // every argument is checked above, before the first GitHub call
      const info = await repoInfo(gh, a.owner, a.repo);
      const ref = a.ref || info.default_branch;
      // matching lines of one file: [{ i, at, len }] (line index, match start, match length)
      const findHits = (lines) => {
        if (re) return rx.lines(re, lines);
        const out = [];
        for (let i = 0; i < lines.length; i++) {
          const at = (a.ignore_case ? lines[i].toLowerCase() : lines[i]).indexOf(needle);
          if (at >= 0) out.push({ i, at, len: needle.length });
        }
        return out;
      };
      const clip = (line, at = 0, len = 0) => {
        if (line.length <= maxLine) return line;
        let start = at + len > maxLine ? Math.max(0, at - Math.floor(maxLine / 3)) : 0;
        if (start + maxLine > line.length) start = line.length - maxLine;
        const end = start + maxLine;
        return (start > 0 ? "\u2026" : "") + line.slice(start, end) + (end < line.length ? "\u2026" : "") + ` [line is ${line.length} chars]`;
      };
      const matches = [];
      const files = new Set();
      let scanned = 0; let skippedBinary = 0; let skippedLarge = 0; let truncated = false;
      // false = stop (max_matches reached)
      const scanFile = (rel, data) => {
        if (data.length > maxFile) { skippedLarge++; return true; }
        if (data.includes(0)) { skippedBinary++; return true; }
        scanned++;
        const lines = data.toString("utf8").split(/\r?\n/);
        for (const h of findHits(lines)) {
          const i = h.i;
          if (matches.length >= maxMatches) { truncated = true; return false; }
          const m = { path: rel, line: i + 1, text: clip(lines[i], h.at, h.len) };
          if (ctx) {
            m.before = lines.slice(Math.max(0, i - ctx), i).map((l) => clip(l));
            m.after = lines.slice(i + 1, i + 1 + ctx).map((l) => clip(l));
          }
          matches.push(m);
          files.add(rel);
        }
        return true;
      };
      let underPrefix = 0;
      // A path_prefix that matched no file at all is almost always a typo or a wrong ref; say so instead of a bare 0.
      const prefixNote = () => (prefix && underPrefix === 0
        ? { note: `no files under path_prefix "${prefix}" at ${ref} - check the path (list_files shows what is there)` } : {});
      // Bug hunt 2026-12-10: a day's audit .jsonl (> 2 MB) was skipped silently - the reply had 0 matches and only
      // "skipped_large": 1, so the caller could not tell the search never looked. Now a hint names the fix.
      const largeHint = () => (skippedLarge
        ? { hint: `${skippedLarge} file(s) bigger than max_file_bytes (${maxFile} bytes) were NOT searched` +
            (matches.length ? "" : " - so 0 matches does not mean the text is absent") +
            "; pass a larger max_file_bytes (for example 60000000) to search them" } : {});
      // Bug hunt 2026-12-10: "errorlog|errorLog" without regex:true was searched as that literal text -> a silent 0.
      // Only when nothing matched: say the pattern looks like a regular expression and name the switch.
      const regexHint = () => {
        if (a.regex || matches.length) return {};
        const m = /\||\.\*|\.\+|\\[dwsbDWSB().[\]{}*+?|^$\/]|^\^|\$$/.exec(String(a.pattern || ""));
        // an escaped character ("\(", "\.") is searched with its backslash in plain text (live 2026-12-10)
        if (m && /^\\[^dwsbDWSB]$/.test(m[0])) return { regex_hint: `pattern has "${m[0]}": plain text needs no escaping, so the backslash was searched too - drop it, or pass regex: true` };
        return m ? { regex_hint: `pattern looks like a regular expression (it has "${m[0]}") but regex is false, so it was searched as plain text; pass regex: true` } : {};
      };
      // Bug hunt 2026-12-10: a path_regex that let no file through answered files_scanned 0 and nothing else.
      const pathRegexNote = () => (a.path_regex && !scanned && !skippedBinary && !skippedLarge && !(prefix && underPrefix === 0)
        ? { path_note: `no file path matched path_regex "${a.path_regex}"${prefix ? ` under "${prefix}"` : ""}, so nothing was searched - it is a JavaScript regex tested against each file's path (e.g. \\.md$)` } : {});
      const result = (extra) => ({
        ref, pattern: a.pattern, regex: !!a.regex, files_scanned: scanned, files_with_matches: files.size,
        match_count: matches.length, truncated, skipped_binary: skippedBinary, skipped_large: skippedLarge, ...prefixNote(),
        ...largeHint(), ...regexHint(), ...pathRegexNote(), ...extra, matches,
      });
      // Big repository + a folder: read just that folder's files (big-repo.mjs) instead of the whole archive.
      if (prefix && info.bytes > BIG_REPO_BYTES) {
        const c = await gh("GET", `/repos/${a.owner}/${a.repo}/commits/${encPath(ref)}`);
        const commit = c.data && c.data.sha;
        if (!commit) throw new Error(`ref ${ref} not found in ${a.owner}/${a.repo}`);
        const tree = await folderTree(gh, a.owner, a.repo, commit, prefix, { allowFile: true });
        underPrefix = tree.length; // was never counted here, so every big-repo search said "no files under path_prefix"
        const list = tree
          .filter((e) => e.mode !== "120000")
          .map((e) => ({ ...e, rel: e.path ? `${prefix}/${e.path}` : prefix }))
          .filter((e) => pathOk(e.rel));
        const want = list.filter((e) => e.size <= maxFile);
        skippedLarge += list.length - want.length;
        if (want.length > TREE_ROUTE.files) {
          throw new Error(`${prefix} has ${want.length} files to search. The repository is about ${mb(info.bytes)}, so grep_repo ` +
            `reads a folder file by file, at most ${TREE_ROUTE.files} files: pass a deeper path_prefix or a path_regex`);
        }
        for (let i = 0; i < want.length && !truncated; i += 32) {
          const batch = want.slice(i, i + 32);
          const datas = await mapLimit(batch, TREE_ROUTE.concurrency, (e) => blobBytes(gh, a.owner, a.repo, e.sha));
          for (let k = 0; k < batch.length; k++) if (!scanFile(batch[k].rel, datas[k])) break;
        }
        return result({ commit, route: "folder files (big repository)", archive_bytes: null });
      }
      if (info.bytes > MAX_TARBALL) {
        throw new Error(`repository is about ${mb(info.bytes)}, too large to search whole (archive limit ${mb(MAX_TARBALL)}). ` +
          "Pass path_prefix (a folder): then only that folder's files are read");
      }
      const tgz = await gh("GET", `/repos/${a.owner}/${a.repo}/tarball/${encPath(ref)}`, undefined, { raw: true });
      if (tgz.length > MAX_TARBALL) {
        throw new Error(`repository archive is too large (${mb(tgz.length)}, limit ${mb(MAX_TARBALL)}). ` +
          "Pass path_prefix (a folder): in a big repository only that folder's files are read");
      }
      const tar = zlib.gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED });
      for (const f of untar(tar)) {
        const rel = f.path.split("/").slice(1).join("/");
        // path_prefix is a folder or one file: before, a file path matched nothing (it only took "prefix/...")
        if (!rel || (prefix && rel !== prefix && !rel.startsWith(prefix + "/"))) continue;
        if (prefix) underPrefix++;
        if (!pathOk(rel)) continue;
        if (!scanFile(rel, f.data)) break;
      }
      return result({ archive_bytes: tgz.length });
    },

    async sub_issues(a) {
      checkRepo(a.owner, a.repo);
      const n = issueNumber(a.issue_number);
      if (a.action === "add" && sameIssue(a, a.sub_owner, a.sub_repo, a.sub_issue_number, n)) throw new Error(`issue #${n} can't be its own sub-issue; nothing changed`);
      try {
        return await (async () => {
          const base = `/repos/${a.owner}/${a.repo}/issues/${n}`;
          const list = async () => ((await gh("GET", `${base}/sub_issues?per_page=100`)).data || []).map(leanIssue);
          if (a.action === "list") { const l = await list(); return { parent: n, sub_issues: l, ...(l.length >= 100 ? { truncated: true, note: "first 100 only (GitHub page limit)" } : {}) }; }
          const so = a.sub_owner || a.owner; const sr = a.sub_repo || a.repo;
          const id = await issueId(gh, so, sr, a.sub_issue_number);
          // GitHub sometimes answers 5xx on add/remove (seen right after a remove + re-add, e2e 47471004934), and
          // may or may not have applied it. On 5xx: wait, look at the list, and send once more only if not applied.
          const settle = async (send, wanted) => {
            try { await send(); } catch (e) {
              if (!(e.status >= 500)) throw e;
              await sleep(1500);
              if ((await list()).some((s) => s.id === id) === wanted) return;
              await send();
            }
          };
          if (a.action === "add") {
            await settle(() => gh("POST", `${base}/sub_issues`, { sub_issue_id: id, ...(a.replace_parent ? { replace_parent: true } : {}) }), true);
          } else if (a.action === "remove") {
            await settle(() => gh("DELETE", `${base}/sub_issue`, { sub_issue_id: id }), false);
          } else if (a.action === "reprioritize") {
            const body = { sub_issue_id: id };
            if (a.after_number) body.after_id = await issueId(gh, so, sr, a.after_number);
            else if (a.before_number) body.before_id = await issueId(gh, so, sr, a.before_number);
            else throw new Error("reprioritize needs after_number or before_number");
            await gh("PATCH", `${base}/sub_issues/priority`, body);
          } else {
            throw new Error("unknown action");
          }
          return { parent: n, action: a.action, sub_issue: a.sub_issue_number, sub_issues: await list() };
        })();
      } catch (e) { throw await explainIssue404(gh, a.owner, a.repo, n, "sub-issues", e); }
    },

    async patch_text(a) {
      checkRepo(a.owner, a.repo);
      // one file (path + edits [+ expected_blob_sha]) or several (files: [{path, edits, expected_blob_sha}]) - one commit
      const multi = a.files !== undefined && a.files !== null;
      if (multi && (a.path !== undefined || a.edits !== undefined || a.expected_blob_sha !== undefined)) {
        throw new Error("give path + edits (one file) or files (several), not both; nothing written");
      }
      if (!multi && (typeof a.path !== "string" || !a.path)) throw new Error("path is required (or files for several files)");
      const targets = multi ? a.files : [{ path: a.path, edits: a.edits, expected_blob_sha: a.expected_blob_sha }];
      if (!Array.isArray(targets) || !targets.length || targets.length > MAX_PATCH_FILES) throw new Error(`files must have 1 to ${MAX_PATCH_FILES} items`);
      const seen = new Set();
      let total = 0;
      targets.forEach((t, n) => {
        const at = multi ? `files[${n}]: ` : "";
        if (!t || typeof t !== "object" || Array.isArray(t)) throw new Error(`${at}must be an object {path, edits}`);
        const extra = Object.keys(t).filter((k) => !["path", "edits", "expected_blob_sha"].includes(k));
        if (extra.length) throw new Error(`${at}unknown field(s) ${extra.join(", ")}; a file takes path, edits, expected_blob_sha`);
        if (typeof t.path !== "string" || !t.path) throw new Error(`${at}path must be a non-empty string`);
        checkWritePath(t.path);
        if (seen.has(t.path)) throw new Error(`${at}${t.path} given twice; put all its edits in one entry`);
        seen.add(t.path);
        if (!Array.isArray(t.edits) || !t.edits.length || t.edits.length > 50) throw new Error(`${at}edits must have 1 to 50 items`);
        total += t.edits.length;
        try { t.edits.forEach((e, i) => editKind(e, i)); } catch (e) { throw new Error(at + e.message); }
      });
      if (total > MAX_PATCH_EDITS) throw new Error(`${total} edits in all; at most ${MAX_PATCH_EDITS} per call`);
      let results = [];
      const pa = planArgs(a);
      const once = () => commitChanges(gh, {
        owner: a.owner, repo: a.repo, branch: a.branch, message: a.message, ...pa,
        build: async (head) => {
          await checkWriteTargets(gh, a.owner, a.repo, a.branch, targets.map((t) => t.path), head);
          results = [];
          const out = [];
          const rx = regexBudget(); // G25: one regex time budget for all files of this call
          for (const t of targets) {
            const at = multi ? `${t.path}: ` : "";
            let old;
            try { old = await readRaw(gh, a.owner, a.repo, t.path, head); } catch (e) {
              if (e.status === 404) throw new Error(`${t.path} not found on ${a.branch}; nothing written`);
              throw e;
            }
            if (t.expected_blob_sha && gitBlobSha(old) !== t.expected_blob_sha) {
              throw new Error(`${at}file changed: blob sha is ${gitBlobSha(old)}, not ${t.expected_blob_sha}; nothing written`);
            }
            if (!isUtf8Text(old)) throw new Error(`${t.path} is not UTF-8 text; use write_binary`);
            // text-edits.mjs: every edit kind, CRLF rules, place report and "closest line" hints (TODO #118)
            let r;
            try { r = applyEdits(old.toString("utf8"), t.edits, eolOf(old), rx); } catch (e) { throw new Error(at + e.message); }
            const bytes = Buffer.from(r.text, "utf8");
            if (bytes.equals(old)) throw new Error(`${at}the edits change nothing; nothing written`);
            results.push({ path: t.path, edits: r.report, before: old.length });
            out.push({ path: t.path, bytes });
          }
          return out;
        },
      });
      // Live 2026-12-04 (e2e-tools 47308728197): patch_text right after the write that CREATED the file said "not found":
      // GitHub can answer a branch read with the previous commit for a moment after a write. One retry after 1.5 s
      // re-reads the branch; a file that is really missing still fails (1.5 s later).
      let r;
      try { r = await once(); } catch (e) {
        if (!/ not found on /.test(String(e && e.message))) throw e;
        await sleep(1500);
        r = await once();
      }
      if (!multi) {
        const [one] = results;
        if (pa.dryRun) return { ...r, edits: one.edits };
        const f = r.files[one.path];
        return { written: true, commit: r.commit, path: one.path, edits: one.edits, bytes_before: one.before, bytes_after: f.bytes, git_blob_sha: f.blob_sha, sha256: f.sha256, attempts: r.attempts };
      }
      if (pa.dryRun) return { ...r, edits: Object.fromEntries(results.map((x) => [x.path, x.edits])) };
      return {
        written: true, commit: r.commit, attempts: r.attempts,
        files: results.map((x) => { const f = r.files[x.path]; return { path: x.path, edits: x.edits, bytes_before: x.before, bytes_after: f.bytes, git_blob_sha: f.blob_sha, sha256: f.sha256 }; }),
      };
    },
  };
}
