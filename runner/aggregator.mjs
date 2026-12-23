// custom GitHub MCP - runner-side MCP server (Node 22, no dependencies).
// One endpoint (POST /mcp) that offers:
//   * every tool of the official github-mcp-server (forwarded to it on 127.0.0.1), and
//   * every tool that exists only on GitHub's hosted MCP server (bridged with the same token, see makeRemote), and
//   * our own exact binary / large-file tools (see CUSTOM_TOOLS), done through the GitHub REST API.
// Every request must carry X-Runner-Key (only the Worker knows it). GET /status (same key) reports idle time for
// the watchdog in run.sh. Public repo: never log file contents, tokens or the tunnel URL.

import { hasGitMetadata } from './git-path-policy.mjs';
import { COPILOT_AGENT_WRITERS, effectOf } from '../worker/src/profiles.js';
import {rememberBody,responseText} from './conditional.mjs';
import {retryMeta} from '../worker/src/retry.js';
import { workflowsAllowed, WORKFLOWS_OFF_TEXT, runSigned, guardedCodeDir, guardedText, checkDenyPath, deniedPathOf, uncheckableWriteRefusal, copyWriteRefusal, branchLimited } from "./call-context.mjs";
import { checkPullMergeWorkflows } from "./workflow-guard.mjs";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getSystemErrorMap } from 'node:util';
import { statsError, makeRedactor } from './redact.mjs';
import { uploadDir as uploadRoot, ensureUploads, scratchRoot } from "./paths.mjs";
import { pathToFileURL } from "node:url";
import { checkUploadPiece, touchUpload, markSpent, sweepUploads, deleteUploads, uploadStats, generation, advanceGeneration, uploadConfig } from './upload-store.mjs';
import { replacePiece, publishRef } from './file-integrity.mjs';
import { GIT_BLOB_MIN_BYTES, GIT_BATCH_MIN_BYTES, isTooLarge, bigBlobPusher } from "./big-blobs.mjs";
import { DRY_RUN_DOC, DRY_RUN_PROPS, parsePlan, planArgs, planMismatch, previewChanges } from "./plan.mjs";
import { nearPathsHint } from "./near-paths.mjs";
import { argHint } from "./arg-hint.mjs";
const REST_BLOB_PARALLEL = 4;

export const VERSION = "0.2.1";
const API = "https://api.github.com";
const MAX_FILE = 100 * 1024 * 1024; // GitHub hard limit per file
const DEFAULT_INLINE = 30000;
const MAX_INLINE = 200000;
const UPLOAD_DIR = uploadRoot(); // UPLOAD_DIR, else <MCP_SCRATCH_DIR or OS temp>/custom-mcp-uploads (runner/paths.mjs)

// ---------- helpers ----------
export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export const gitBlobSha = (buf) =>
  crypto.createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest("hex");

function keyEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const x = crypto.createHash("sha256").update(a).digest();
  const y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

const MIME = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tgz: "application/gzip", tar: "application/x-tar",
  "7z": "application/x-7z-compressed", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv: "text/csv", md: "text/markdown",
  txt: "text/plain", json: "application/json", yml: "application/yaml", yaml: "application/yaml", html: "text/html",
  js: "text/javascript", mjs: "text/javascript", py: "text/x-python", v: "text/x-verilog", sv: "text/x-systemverilog",
  vhd: "text/x-vhdl", tcl: "text/x-tcl", sh: "text/x-shellscript", mp4: "video/mp4", mp3: "audio/mpeg", wav: "audio/wav",
};
export function mimeOf(p) {
  const m = /\.([a-z0-9]+)$/i.exec(p || "");
  return (m && MIME[m[1].toLowerCase()]) || "application/octet-stream";
}

function isUtf8Text(buf) {
  if (buf.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(buf); return true; } catch { return false; }
}
// low list (agent review 2026-12-13): is the START of buf text? A cut at n bytes may split one character (up to 3
// bytes of it): drop that tail before checking, so a text file is not called binary because of where the cut fell.
export function isUtf8Prefix(buf, n = 65536) {
  if (buf.length <= n) return isUtf8Text(buf);
  let end = n;
  for (let k = 0; k < 3 && end > 0 && (buf[end] & 0xc0) === 0x80; k++) end--;
  return isUtf8Text(buf.subarray(0, end));
}
// low list: a ref update refused with 422 is a moved branch only when GitHub says "not a fast forward"; anything else
// (branch protection, repository rules, required PRs/checks) will refuse every retry - say so at once.
export function refRefusal(u, branch) {
  if (!u || u.status !== 422) return null;
  const m = String((u.data && (u.data.message || "")) + " " + JSON.stringify((u.data && u.data.errors) || "")).trim();
  if (/fast[ -]?forward/i.test(m)) return null;
  // only a reason that names a rule is final; an unexplained 422 stays a "maybe moved" and is retried as before
  if (!/protected branch|branch protection|repository rule|rule violation|pull request|status check|signed commit|signature|push declined|cannot (be )?(updated|pushed)/i.test(m)) return null;
  return Object.assign(new Error(`GitHub refused to move ${branch} (HTTP 422: ${m.slice(0, 240) || "no reason given"}); branch protection or repository rules may block direct commits; nothing written`), { status: 422, final: true });
}

// Line endings (TODO #114, live 2026-12-05): append_text added a bare "\n" to a CRLF file (mixed endings) and
// patch_text never matched an old string written with "\n" in a CRLF file. A file whose every line break is CRLF keeps
// CRLF: text written into it gets CRLF too. Any other file (LF, mixed, no line breaks) is left exactly as given.
export function eolOf(buf) {
  const s = buf.toString("latin1");
  const lf = (s.match(/\n/g) || []).length;
  if (!lf) return "\n";
  return (s.match(/\r\n/g) || []).length === lf ? "\r\n" : "\n";
}
export const toEol = (text, eol) => (eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text);

const OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
export function checkRepo(owner, repo) {
  // Clear words (audit 2026-12-09: 30+ calls failed with a bare "bad repo" because an agent passed repo as
  // "owner/name"; the Worker now splits that form itself, this is what is left for anything else).
  if (!OWNER_RE.test(owner || "")) {
    throw new Error(owner ? `bad owner "${String(owner).slice(0, 60)}": owner must be a GitHub user or organization name` : "bad owner: owner is required");
  }
  if (!REPO_RE.test(repo || "") || repo === "." || repo === "..") {
    if (typeof repo === "string" && repo.includes("/")) {
      throw new Error(`bad repo "${repo.slice(0, 100)}": repo must be just the repository name (e.g. "TDrive"), not owner/name; put the owner in owner`);
    }
    throw new Error(repo ? `bad repo "${String(repo).slice(0, 100)}": repo must be a repository name (letters, digits, . _ -)` : "bad repo: repo is required");
  }
  // Set by runner.yml (repository variable ALLOWED_OWNERS, else the owner of the repo it runs in). Unset = refuse.
  const allowed = String(process.env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean);
  if (!allowed.length) throw new Error("ALLOWED_OWNERS is not set; the custom tools refuse every repository");
  if (!allowed.map((a) => a.toLowerCase()).includes(owner.toLowerCase())) {
    throw new Error(`owner "${owner}" is not allowed (ALLOWED_OWNERS: ${allowed.join(", ")})`);
  }
}
// Write paths: no absolute paths, no "..", no empty segments, nothing under .git/; .github/workflows/ only when the
// Worker said this connection may write workflows for this call (admin page -> workflows, runner/call-context.mjs).
export function checkWritePath(p, owner, repo) {
  // Bug hunt 2026-12-10: these said only `refused path "t/zz/"` - now the reason is given (prefixes unchanged).
  if (typeof p !== "string" || !p) throw new Error("bad path: give a file path such as docs/a.md");
  if (p.length > 1000) throw new Error(`bad path: ${p.length} characters, at most 1000`);
  const why = p.startsWith("/") ? "must be relative: no leading /" : p.includes("\\") ? "use / between folders, not a backslash" : p.includes("\0") ? "contains a NUL character" : null;
  if (why) throw new Error(`refused path "${p}" (${why})`);
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) {
    const r = p.endsWith("/") ? "a file path can't end with /" : parts.includes("") ? "empty folder name (//)" : "\".\" and \"..\" are not allowed as path parts";
    throw new Error(`refused path "${p}" (${r})`);
  }
  const low = p.toLowerCase();
  if (hasGitMetadata(p)) throw new Error(`refused path "${p}" (.git is off limits)`);
  if (low.startsWith(".github/workflows/") && !workflowsAllowed()) throw new Error(`refused path "${p}" (${WORKFLOWS_OFF_TEXT})`);
  // G8: the server's own code folders (call-context.mjs) follow the workflow rule; every write tool reaches this with
  // owner/repo through commitChanges / copy_path, so an early check without them is only a fast path.
  if (owner && repo && !workflowsAllowed() && guardedCodeDir(owner, repo, p)) throw new Error(`refused path "${p}" (${guardedText(owner, repo, p)})`);
  checkDenyPath(p); // TODO 376b: the connection's protected paths, checked again on the runner (deny-paths.mjs)
}
export function checkReadPath(p) {
  if (typeof p !== "string" || p.length > 1000 || p.split("/").some((s) => s === "..")) throw new Error("bad path");
}
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

// ---------- GitHub API ----------
// GitHub now and then answers a READ with 502/503/504 ("No server is currently available to service your request")
// or drops the connection. Live 2026-12-10: grep_repo failed twice in a row with that 503 and the agent got the raw
// error. Reads (GET/HEAD) are now retried up to GH_READ_RETRIES (default 2) times after a short wait (0.5 s, then
// 1.5 s; Retry-After is honoured up to 5 s). Writes are never retried here: GitHub may have applied a POST/PUT/PATCH
// even when the answer was a 502, and a second try could do it twice (commitChanges has its own safe retry).
export const ghRetryStats = { retried: 0, recovered: 0, gave_up: 0, last: null };
const TRANSIENT_STATUS = new Set([502, 503, 504]);
export function ghReadRetries(env = process.env) {
  const n = Number(env.GH_READ_RETRIES);
  return env.GH_READ_RETRIES != null && env.GH_READ_RETRIES !== "" && Number.isInteger(n) && n >= 0 && n <= 5 ? n : 2;
}
export function transientWaitMs(attempt, retryAfter) {
  const ra = Number(retryAfter);
  if (retryAfter != null && retryAfter !== "" && Number.isFinite(ra) && ra >= 0) return Math.min(ra * 1000, 5000);
  return attempt === 0 ? 500 : 1500;
}
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function makeGh(token, fetchImpl = fetch, { sleep = realSleep, retries = ghReadRetries(), credentialKind } = {}) {
  return async function gh(method, url, body, opts = {}) {
    const headers = {
      authorization: `Bearer ${token}`,
      accept: opts.accept || "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "custom-github-mcp",
    };
    // opts.repo "owner/repo": routing hint for calls whose URL names no repository (POST /graphql); token-pool.mjs
    // picks the token for that repository and strips the header before GitHub sees it.
    if (typeof opts.repo === "string" && opts.repo) headers["x-mcp-route-repo"] = opts.repo;
    const rawBody = opts.rawBody !== undefined; // Buffer sent as-is (release asset uploads), with opts.contentType
    if (rawBody) { headers["content-type"] = opts.contentType || "application/octet-stream"; headers["content-length"] = String(opts.rawBody.length); }
    else if (body !== undefined) headers["content-type"] = "application/json";
    const target = url.startsWith("http") ? url : API + url;
    const read = method === "GET" || method === "HEAD";
    const tries = read ? 1 + retries : 1;
    let res;
    let used = 0;
    for (let i = 0; ; i++) {
      used = i + 1;
      let why = null;
      try {
        res = await fetchImpl(target, {
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(Number.isFinite(opts.until) ? {until:opts.until} : {}),
          method, headers, body: rawBody ? opts.rawBody : body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        if (i + 1 >= tries) { if (i) ghRetryStats.gave_up++; throw e; }
        why = "network";
        res = undefined;
      }
      if (!why) {
        if (!TRANSIENT_STATUS.has(res.status) || opts.allow?.includes(res.status)) { if (i) ghRetryStats.recovered++; break; }
        if (i + 1 >= tries) { if (i) ghRetryStats.gave_up++; break; }
        why = `HTTP ${res.status}`;
      }
      const ra = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
      if (res && typeof res.arrayBuffer === "function") await res.arrayBuffer().catch(() => {}); // free the connection
      ghRetryStats.retried++;
      const route=String(url).replace(/^https?:\/\/[^/]+/, "").split(/[?#]/)[0];
      ghRetryStats.last = { at: new Date().toISOString(), method, path: logRedactor.redact(hideRoots(route),'route').slice(0,120), why: statsError(why,32) };
      await sleep(transientWaitMs(i, ra));
    }
    // Live 2026-12-10 (GitHub answered 503s for minutes): the error said only "GitHub API 503: no healthy upstream".
    // Say a read was retried and the trouble is GitHub's; for a write, that it may still have been applied.
    const fiveXX = (e) => {
      if (TRANSIENT_STATUS.has(e.status)) {
        e.message += read ? (used > 1 ? ` (tried ${used} times; GitHub's servers are having trouble - try again in a minute)` : "")
          : " (a 5xx answer to a write: GitHub may still have done it - check before repeating)";
      }
      return e;
    };
    if (opts.raw) {
      if (!res.ok) throw fiveXX(ghError(res.status, await res.text().catch(() => ""), res.headers));
      if (opts.maxRawBytes && res.body) {
        const parts = [];
        let length = 0;
        for await (const part of res.body) {
          length += part.length;
          if (length > opts.maxRawBytes) throw new Error('Raw response exceeds size limit');
          parts.push(part);
        }
        const data=Buffer.concat(parts, length);
        rememberBody(res,data);
        return data;
      }
      const data=Buffer.from(await res.arrayBuffer());
      rememberBody(res,data);
      return data;
    }
    const text = await responseText(res);
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok && !opts.allow?.includes(res.status)) throw fiveXX(ghError(res.status, data, res.headers));
    return { status: res.status, data, ...(opts.includeCredential ?
      { credentialKind: typeof credentialKind === "function" ? credentialKind(res) :
        credentialKind ?? (String(token).startsWith("ghs_") ? "app" : "pat") } : {}) };
  };
}
// Bug hunt 2026-12-10: update_repository with a bad topic said only "GitHub API 422: Validation Failed" - GitHub's
// errors[] (which field, why) was dropped. They are appended now, as is the JSON message of raw-mode replies
// (read_blob's 404 showed the whole JSON body).
export function ghErrorDetails(errors) {
  if (!Array.isArray(errors) || !errors.length) return "";
  const parts = errors.slice(0, 5).map((x) => (typeof x === "string" ? x
    : x && (x.message || [x.resource, x.field, x.code].filter(Boolean).join(" ")))).filter(Boolean);
  return parts.length ? ` (${parts.join("; ").slice(0, 300)})` : "";
}
// F7 (token-aware errors): GitHub tells which permission an endpoint needs - x-accepted-github-permissions for GitHub
// Apps / fine-grained PATs ("contents=write; administration=write": each ; is an alternative set) and
// x-accepted-oauth-scopes (+ x-oauth-scopes = what the token has) for classic PATs. A 403 that carries them gets one
// plain sentence naming the permission, so the owner knows what to add instead of guessing. NOT on 404: GitHub sends
// the header on every reply, so a plain missing file would get a false "token may lack" hint. Rate-limit 403s and
// headers that don't look like permission lists are left alone.
const PERM_VALUE = /^[a-z0-9_:=,; -]{1,300}$/i;
const permHeader = (headers, name) => {
  const v = headers && typeof headers.get === "function" ? headers.get(name) : null;
  return typeof v === "string" && PERM_VALUE.test(v.trim()) ? v.trim() : null;
};
export function permissionHint(status, headers, msg = "") {
  if (status !== 403) return "";
  if (/rate limit|abuse detection/i.test(String(msg))) return "";
  const lead = "this needs";
  const fine = permHeader(headers, "x-accepted-github-permissions");
  if (fine) {
    const sets = fine.split(";").map((s) => s.trim().split(",").map((p) => p.trim()).filter(Boolean).join(" + ")).filter(Boolean);
    if (sets.length) return ` (${lead} the permission ${sets.join(" OR ")} - GitHub App / fine-grained token setting)`;
  }
  const want = permHeader(headers, "x-accepted-oauth-scopes");
  if (want) {
    // x-oauth-scopes may be present but EMPTY (a classic token with no scopes) - that is the most useful case to say.
    const raw = infoOwner() ? headers.get("x-oauth-scopes") : null;
    const have = typeof raw === "string" && (raw.trim() === "" || PERM_VALUE.test(raw.trim())) ? raw.trim() : null;
    return ` (${lead} the classic token scope ${want.split(",").map((s) => s.trim()).filter(Boolean).join(" or ")}${have !== null ? `; the token has: ${have || "no scopes"}` : ""})`;
  }
  return "";
}
export function ghError(status, data, headers) {
  if (typeof data === "string" && /^\s*\{/.test(data)) { try { data = JSON.parse(data); } catch {} }
  const msg = (data && (data.message || data)) || "";
  const extra = data && typeof data === "object" ? ghErrorDetails(data.errors) : "";
  const text = String(typeof msg === "string" ? msg : JSON.stringify(msg)).slice(0, 300);
  const e = new Error(`GitHub API ${status}: ${text}${extra}${permissionHint(status, headers, text)}`);
  e.status = status;
  return e;
}

// Atomic multi-file commit with retry when the branch moved (never forced).
// build(headSha) -> [{path, bytes: Buffer} | {path, delete: true}] (re-run on every attempt, so appends stay correct).
// #83 item 30: dryRun -> previewChanges() reply, nothing written (not even blobs); plan -> write only at the planned
// head and only exactly the planned changes (runner/plan.mjs).
// Write targets must be files (live 2026-12-05: a file written at a folder's path REPLACED the whole folder - write_binary,
// commit_files, append_text (which even appended to the folder's JSON listing), copy_path and concat_parts all did it).
// One contents listing per distinct parent folder. A parent that is itself a file is refused too (GitHub would answer
// 422 GitRPC::BadObjectState). Throws; returns nothing.
// `deleting`: paths deleted in the same commit. GitHub applies a change set as a whole (checked live 2026-12-05, TODO #113):
// deleting file a + creating a/b.txt turns a into a folder, and deleting every file of folder a + creating a turns it
// into a file, in either order. Those are allowed; anything that would drop a file nobody asked to delete is refused.
// Returns { emptied }: folders written over as files because every file in them is deleted here.
export async function checkWriteTargets(gh, owner, repo, branch, paths, ref, deleting = []) {
  const listings = new Map();
  const del = new Set(deleting);
  const emptied = new Set();
  const q = `?ref=${encodeURIComponent(ref)}`;
  for (const p of paths) {
    const cut = p.lastIndexOf("/");
    const dir = cut < 0 ? "" : p.slice(0, cut);
    const name = p.slice(cut + 1);
    if (!listings.has(dir)) {
      const r = await gh("GET", `/repos/${owner}/${repo}/contents${dir ? "/" + encPath(dir) : ""}${q}`, undefined, { allow: [404] });
      listings.set(dir, r.status === 404 ? null : r.data);
    }
    const l = listings.get(dir);
    if (l && !Array.isArray(l)) {
      if (del.has(dir)) continue; // the file is deleted in this commit: dir becomes a folder
      throw new Error(`${dir} is a file on ${branch}, so ${p} cannot be created inside it; nothing written`);
    }
    if (!Array.isArray(l)) continue; // parent folder does not exist yet: a new path (a file further up is caught at the tree step)
    let kind = (l.find((x) => x.name === name) || {}).type;
    if (!kind && l.length >= 1000) { // listing capped at 1,000 entries: ask for the path itself
      const r = await gh("GET", `/repos/${owner}/${repo}/contents/${encPath(p)}${q}`, undefined, { allow: [404] });
      if (r.status !== 404 && r.data) kind = Array.isArray(r.data) ? "dir" : "file";
    }
    if (kind === "dir") {
      if (await emptiedBy(gh, owner, repo, p, ref, del)) { emptied.add(p); continue; }
      throw new Error(`${p} is a folder on ${branch}; writing a file there would replace the whole folder; nothing written`);
    }
  }
  return { emptied };
}

// true = every file under folder `dir` (recursively) is in `del`.
async function emptiedBy(gh, owner, repo, dir, ref, del) {
  const pre = dir + "/";
  if (![...del].some((d) => d.startsWith(pre))) return false;
  const r = await gh("GET", `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}:${encPath(dir)}?recursive=1`, undefined, { allow: [404] });
  if (r.status === 404 || !r.data || r.data.truncated || !Array.isArray(r.data.tree)) return false;
  return r.data.tree.filter((e) => e.type !== "tree").every((e) => del.has(pre + e.path));
}

// GitHub's 422 "GitRPC::BadObjectState" when creating a tree usually means a path goes THROUGH an existing file
// (a.txt/b.txt where a.txt is a file). Find it and say so; otherwise return the original error.
export async function explainBadTree(gh, owner, repo, branch, paths, ref, err) {
  if (!(err && err.status === 422 && /BadObjectState/i.test(String(err.message)))) return err;
  const q = `?ref=${encodeURIComponent(ref)}`;
  const seen = new Set();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const pre = parts.slice(0, i).join("/");
      if (seen.has(pre)) continue;
      seen.add(pre);
      const r = await gh("GET", `/repos/${owner}/${repo}/contents/${encPath(pre)}${q}`, undefined, { allow: [404] }).catch(() => null);
      if (!r || r.status === 404) break;
      if (r.data && !Array.isArray(r.data)) return new Error(`${pre} is a file on ${branch}, so ${p} cannot be created inside it; nothing written`);
    }
  }
  return err;
}

// Official writes that build a git tree (push_files) or use the contents API (create_or_update_file) are checked the
// same way before they run (found live 2026-12-05, TODO #113): the official push_files replaced a whole folder with a
// file of the same name, silently. Only a definite "is a folder" / "is a file" answer refuses the call; any failure of
// the check itself (404 repo, 403, network) lets the call through so GitHub gives its own answer.
// #126: merge_pull_request is checked too - a merge must not bring in workflow changes for a connection without
// workflow writes (workflow-guard.mjs; this one fails CLOSED, it is a permission check).
// One call writing both "p" and "p/x": a path can't be a file and a folder at once (GitHub: bare "422
// GitRPC::BadObjectState", live 2026-12-10 for commit_files #287 AND the official push_files). Paths that are deleted in
// the same call are not passed in (deleting "p" while writing "p/x" turns a file into a folder).
const systemCodes = new Set([...getSystemErrorMap().values()].map(([code])=>code));
const rootMarkers = [[UPLOAD_DIR,'<uploads>'],[scratchRoot(),'<scratch>']]
  .flatMap(([root,label])=>[...new Set([root,path.resolve(root)].flatMap(p=>
    [p,p.replaceAll('\\','/'),p.replaceAll('\\','\\\\'),encodeURI(p)]))]
    .map(p=>[p.replace(/[\\/]+$/,''),label]))
  .filter(([root])=>root.length>1).sort(([a],[b])=>b.length-a.length);
function hideRoots(value){
  let text=String(value??'');
  for(const [root,label] of rootMarkers)if(text.includes(root))text=text.replaceAll(root,label);
  return text;
}
const logRedactor=makeRedactor({env:{...process.env,REDACT_PATTERNS:'on'}});
function failureMessage(e) {
  const code=[e?.code,e?.cause?.code].find(c=>typeof c==='string' &&
    (systemCodes.has(c)||/^ERR_(?:CHILD_PROCESS|FS|SYSTEM|STREAM|SOCKET|WORKER|OS|BUFFER|FILE|DIR)[A-Z_]*$/.test(c)));
  if(code || e?.syscall || e?.cause?.syscall || (e?.cmd && Number.isInteger(e.code))){
    const reason=code || (Number.isSafeInteger(e?.code) ? `EXIT_${e.code}` : 'SYSTEM_ERROR');
    // Keep detail in the runner log, not the RPC response. Never print raw
    // environment credentials or known secret shapes, even in local mode.
    try {console.error(logRedactor.redact(String(e?.stack||e), 'system'))}catch{}
    return `System operation failed (${reason})`;
  }
  return hideRoots(e?.message??e);
}
// Keep actionable refusals and avoid naming the tool twice.
export function failText(name, m) {
  const s = hideRoots(m);
  return `${name} failed: ${s.startsWith(`${name}: `) ? s.slice(String(name).length + 2) : s}`;
}

export function fileFolderClash(paths) {
  const set = new Set(paths);
  for (const p of set) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (set.has(dir)) return `${dir} is written as a file and is also the folder of ${p} in the same call; a path can't be both; nothing written`;
    }
  }
  return null;
}

// enable_pull_request_auto_merge (official main 2026-12-01, not yet released; args pull_number): a merge GitHub makes later.
export const GUARDED_OFFICIAL_WRITES = new Set(["push_files", "create_or_update_file", "merge_pull_request", "enable_pull_request_auto_merge"]);
export const officialGuardStats = { checked: 0, refused: 0, last: null };
// TODO 376b: official tools checked against the connection's protected paths on the runner too.
export const OFFICIAL_PATH_WRITERS = new Set(["push_files", "create_or_update_file", "delete_file"]);
export const OFFICIAL_UNCHECKABLE = new Set([...COPILOT_AGENT_WRITERS, "merge_pull_request", "enable_pull_request_auto_merge", "update_pull_request_branch",
  "fork_repository", "create_repository_from_template"]); // review baOC02: whole trees of files

// 2026-12-15 copy_needs_workflows: official tools that copy another repository's files in.
export const OFFICIAL_COPY_TOOLS = new Set(["fork_repository", "create_repository_from_template", "update_pull_request_branch"]);

export function makeOfficialWriteGuard(gh, stats = officialGuardStats) {
  return async (name, args, schema) => {
    // TODO 376b: protected paths, checked again here for the official file writers and merges (the Worker checks
    // their arguments first). Unnamed-file writers (merges) are refused like the Worker does.
    if (args && typeof args === "object" && OFFICIAL_PATH_WRITERS.has(name)) {
      const named = name === "push_files" ? (Array.isArray(args.files) ? args.files.map((f) => f && f.path) : []) : [args.path];
      for (const p of named) {
        const why = hasGitMetadata(p) ? '.git is off limits' : typeof p === "string" && p ? deniedPathOf(p) : null;
        if (why) { stats.checked++; stats.refused++; stats.last = { tool: name, at: new Date().toISOString() }; return `${why}; nothing written`; }
      }
    }
    if (OFFICIAL_UNCHECKABLE.has(name)) {
      const why = uncheckableWriteRefusal(name) || (COPILOT_AGENT_WRITERS.has(name) && branchLimited() ?
        'This connection may write only to listed branches. The Copilot agent chooses its own branch. Nothing was changed.' : null) || (OFFICIAL_COPY_TOOLS.has(name) ? copyWriteRefusal(name) : null);
      if (why) { stats.checked++; stats.refused++; stats.last = { tool: name, at: new Date().toISOString() }; return why; }
    }
    if (!GUARDED_OFFICIAL_WRITES.has(name) || !args || typeof args !== "object") return null;
    // same rule as checkMessage (own tools): a message of only spaces is refused before GitHub sees it
    if ((name === "push_files" || name === "create_or_update_file") && typeof args.message === "string" && args.message && !args.message.trim()) {
      stats.checked++; stats.refused++; stats.last = { tool: name, at: new Date().toISOString() };
      return "message is required: give a commit message (it is only spaces); nothing written";
    }
    if (name === "merge_pull_request" || name === "enable_pull_request_auto_merge") {
      const { owner, repo } = args;
      const pullNumber = args.pullNumber ?? args.pull_number;
      if (typeof owner !== "string" || typeof repo !== "string" || !owner || !repo || !Number.isInteger(Number(pullNumber))) return null;
      return checkPullMergeWorkflows(gh, owner, repo, Number(pullNumber),undefined,async sha=>{
        if(name==='merge_pull_request'){
          if(args.expectedHeadSha && args.expectedHeadSha!==sha)return 'Pull request head changed. Nothing was changed';
          if(schema?.properties?.expectedHeadSha)args.expectedHeadSha=sha;
          else {
            const read=internalGh('guards',gh);
            const pr=await read('GET',`/repos/${owner}/${repo}/pulls/${Number(pullNumber)}`,undefined,{allow:[404]});
            if(pr.status===404)return 'pull request not found';
            if(pr.data?.head?.sha!==sha)return 'Pull request head changed. Nothing was changed';
            delete args.expectedHeadSha;
          }
        }
        return null;
      });
    }
    const { owner, repo, branch } = args;
    if (typeof owner !== "string" || typeof repo !== "string" || typeof branch !== "string" || !owner || !repo || !branch) return null;
    const raw = name === "push_files" ? (Array.isArray(args.files) ? args.files.map((f) => f && f.path) : []) : [args.path];
    const paths = [...new Set(raw.filter((p) => typeof p === "string").map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean))];
    if (!paths.length) return null;
    stats.checked++;
    // live 2026-12-10: push_files with t/dup.txt twice committed only the LAST content, silently (commit_files refuses
    // this as "given twice"). Same wording here.
    let twice = null;
    if (name === "push_files") {
      const norm = raw.filter((p) => typeof p === "string").map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);
      twice = norm.find((p, i) => norm.indexOf(p) !== i) || null;
    }
    const clash = twice ? `${twice} is given twice; give each path once; nothing written` : name === "push_files" ? fileFolderClash(paths) : null;
    if (clash) {
      stats.refused++;
      stats.last = { tool: name, at: new Date().toISOString() };
      return clash;
    }
    try {
      await checkWriteTargets(gh, owner, repo, branch, paths, branch);
      return null;
    } catch (e) {
      const m = String((e && e.message) || "");
      if (!/; nothing written$/.test(m)) return null;
      stats.refused++;
      stats.last = { tool: name, at: new Date().toISOString() };
      return m;
    }
  };
}

// Read-after-write lag (e2e-tools 48321443520, 2026-12-09: patch_text right after a commit_files on the same branch read
// the OLD file and said "old text found 0 time(s)"): for a moment after a write GitHub can still answer the branch with
// the previous commit. The runner remembers the commit each of its writes made (per branch, 60 s). When a later read
// returns a different head, one compare call decides: our commit is AHEAD of what was read -> GitHub is lagging, use
// ours; anything else (someone else wrote after us) -> keep what GitHub said.
const RECENT_HEAD_MS = 60000;
const recentHeads = new Map(); // "owner/repo" (lower case) + "#branch" (exact case) -> { sha, at }
// agent review 2026-12-13: owner / repo names are case-insensitive on GitHub, branch names are not ("Feature" and
// "feature" are two branches). Lower-casing the branch too let a write take its parent from the other branch.
const headKey = (owner, repo, branch) => `${owner}/${repo}`.toLowerCase() + `#${branch}`;
export const recentHeadStats = { lag_fixed: 0 };
export function _resetRecentHeads() { recentHeads.clear(); recentHeadStats.lag_fixed = 0; }
export function noteHead(owner, repo, branch, sha, now = Date.now()) {
  const k = headKey(owner, repo, branch);
  recentHeads.delete(k);
  recentHeads.set(k, { sha, at: now });
  while (recentHeads.size > 500) recentHeads.delete(recentHeads.keys().next().value);
}
export async function freshHead(gh, owner, repo, branch, readSha, now = Date.now()) {
  const r = recentHeads.get(headKey(owner, repo, branch));
  if (!r || r.sha === readSha || now - r.at > RECENT_HEAD_MS) return readSha;
  try {
    const c = await gh("GET", `/repos/${owner}/${repo}/compare/${readSha}...${r.sha}`, undefined, { allow: [404] });
    if (c && c.status === 200 && c.data && c.data.status === "ahead") { recentHeadStats.lag_fixed++; return r.sha; }
  } catch {}
  return readSha;
}

// Bug hunt 2026-12-10 (live): commit_files with message "   " passed the dry run (only a missing message was refused).
// Used by every tool that commits through commitChanges, and by copy_path (which creates its commit itself).
export function checkMessage(message) {
  if (typeof message !== "string" || !message.trim()) {
    throw new Error(`message is required: give a commit message${typeof message === "string" && message ? " (it is only spaces)" : ""}`);
  }
}

export async function commitChanges(gh, { owner, repo, branch, message, build, signal, until, expectedHead, attempts = 4, dryRun = false, plan = null, skipUnchanged = false }) {
  if (!branch || /[\s~^:?*[\\]|\.\.|^\/|\/$|@\{/.test(branch)) throw new Error("bad branch name");
  checkMessage(message);
  const planned = plan ? parsePlan(plan) : null;
  if (planned) {
    if (expectedHead && expectedHead !== planned.head) throw new Error(`expected_head_sha ${expectedHead} differs from the plan's head ${planned.head}; nothing written`);
    expectedHead = planned.head;
  }
  let lastErr;
  // Big files go through git (big-blobs.mjs): pushed once per call to a throwaway ref, which is deleted at the end.
  const carried = new Set(); // git blob shas already on GitHub through a carrier ref
  const staged = new Map(); // verified disk-backed blobs, scoped to this commit and its retries
  const carriers = [];
  const viaGit = async (bufs) => {
    const p = bigBlobPusher();
    if (!p) throw new Error("file too large for GitHub's REST blob API and no git pusher is set up");
    signal?.throwIfAborted();
    const c = await p({ owner, repo, blobs: bufs, ...(signal ? {signal,until} : {}) });
    carriers.push(c);
    for (const b of bufs) carried.add(gitBlobSha(b));
  };
  try {
  for (let i = 0; i < attempts; i++) {
    let ref;
    try { ref = await gh("GET", `/repos/${owner}/${repo}/git/ref/heads/${encPath(branch)}`); }
    catch (e) { throw await explainBranch404(gh, owner, repo, branch, e); }
    const head = await freshHead(gh, owner, repo, branch, ref.data.object.sha);
    if (expectedHead && head !== expectedHead) {
      if (planned) throw new Error(`stale plan: branch ${branch} moved to ${head} after the plan was made at ${planned.head}; nothing written - run dry_run again`);
      throw new Error(`branch ${branch} is at ${head}, not the expected ${expectedHead}; nothing written`);
    }
    if (dryRun) {
      const files = checkedFiles(await build(head));
      for (const f of files) checkWritePath(f.path, owner, repo);
      // The same folder / file-inside-file check as the real write, so a dry run never promises what the write refuses.
      const { emptied } = await checkWriteTargets(gh, owner, repo, branch, files.filter((f) => !f.delete).map((f) => f.path), head, files.filter((f) => f.delete).map((f) => f.path));
      return previewChanges(gh, { owner, repo, branch, head, message, files, emptied });
    }
    const commit = await gh("GET", `/repos/${owner}/${repo}/git/commits/${head}`);
    const files = checkedFiles(await build(head));
    const mismatch = planned && planMismatch(planned, message, files);
    if (mismatch) throw new Error(mismatch);
    const writePaths = files.filter((f) => !f.delete).map((f) => f.path);
    await checkWriteTargets(gh, owner, repo, branch, writePaths, head, files.filter((f) => f.delete).map((f) => f.path));
    const tree = [];
    const blobs = {};
    const deleted = [];
    const notFound = [];
    // Disk-backed downloads: stage one part at a time. Never hold the full
    // split file in memory or allow an unverified blob into the tree.
    for (const f of files) {
      if (!f.loadBytes || staged.has(f)) continue;
      checkWritePath(f.path,owner,repo);
      const bytes=f.loadBytes();
      if(bytes.length>MAX_FILE || bytes.length!==f.length || sha256(bytes)!==f.sha256) throw Error(`staged part mismatch: ${f.path}`);
      const want=gitBlobSha(bytes);
      if(!carried.has(want)) {
        if(bigBlobPusher() && bytes.length>=GIT_BLOB_MIN_BYTES) await viaGit([bytes]);
        else {
          let result;
          try {result=await gh('POST',`/repos/${owner}/${repo}/git/blobs`,{content:bytes.toString('base64'),encoding:'base64'});}
          catch(e) {if(!isTooLarge(e)||!bigBlobPusher()) throw e; await viaGit([bytes]);}
          if(!carried.has(want) && result?.data?.sha!==want) throw Error(`${f.path}: blob sha mismatch after upload`);
        }
      }
      staged.set(f,{blob_sha:want,bytes:f.length,sha256:f.sha256});
    }
    // Which blobs go through git (big-blobs.mjs): every file >= GIT_BLOB_MIN_BYTES, and ALL pending files when together
    // they are >= GIT_BATCH_MIN_BYTES (#79 part 7, live: 30 files / 409 MB one by one through REST took over the
    // Worker's 110 s window). One git push carries them as one pack.
    const pending = files.filter((f) => !f.delete && f.bytes && f.bytes.length <= MAX_FILE && !carried.has(gitBlobSha(f.bytes)));
    const pendingBytes = pending.reduce((n, f) => n + f.bytes.length, 0);
    const toGit = bigBlobPusher() ? (pendingBytes >= GIT_BATCH_MIN_BYTES ? pending : pending.filter((f) => f.bytes.length >= GIT_BLOB_MIN_BYTES)) : [];
    if (toGit.length) await viaGit(toGit.map((f) => f.bytes));
    // The rest through the REST blob API, REST_BLOB_PARALLEL at a time (was one by one).
    const restShas = new Map();
    const restFiles = files.filter((f) => !f.delete && f.bytes && f.bytes.length <= MAX_FILE && !carried.has(gitBlobSha(f.bytes)));
    let next = 0;
    const fallback = [];
    await Promise.all(Array.from({ length: Math.min(REST_BLOB_PARALLEL, restFiles.length) }, async () => {
      while (next < restFiles.length) {
        const f = restFiles[next++];
        try {
          restShas.set(f, (await gh("POST", `/repos/${owner}/${repo}/git/blobs`, { content: f.bytes.toString("base64"), encoding: "base64" })).data.sha);
        } catch (e) {
          if (!isTooLarge(e) || !bigBlobPusher()) throw e;
          fallback.push(f);
        }
      }
    }));
    if (fallback.length) await viaGit(fallback.map((f) => f.bytes));
    for (const f of files) {
      checkWritePath(f.path, owner, repo);
      if (f.delete) {
        // GitHub answers 422 BadObjectState when a deleted path does not exist: skip and report those instead.
        const kind = await pathKind(gh, owner, repo, f.path, head);
        if (kind === "dir") throw new Error(`${f.path} is a folder; delete its files one by one`);
        if (kind === "none") { notFound.push(f.path); continue; }
        tree.push({ path: f.path, mode: "100644", type: "blob", sha: null });
        deleted.push(f.path);
        continue;
      }
      if(staged.has(f)) {
        blobs[f.path]=staged.get(f);
        tree.push({path:f.path,mode:'100644',type:'blob',sha:blobs[f.path].blob_sha});
        continue;
      }
      if (f.bytes.length > MAX_FILE) throw new Error(`${f.path}: ${f.bytes.length} bytes is over GitHub's 100 MB file limit`);
      const want = gitBlobSha(f.bytes);
      const sha = carried.has(want) ? want : restShas.get(f);
      if (sha !== want) throw new Error(`${f.path}: blob sha mismatch after upload`);
      blobs[f.path] = { blob_sha: sha, bytes: f.bytes.length, sha256: sha256(f.bytes), ...(carried.has(want) ? { via: "git" } : {}) };
      tree.push({ path: f.path, mode: "100644", type: "blob", sha });
    }
    if (!tree.length) {
      if (notFound.length) return { commit: null, parent: head, branch, files: blobs, deleted, not_found: notFound, attempts: i + 1, nothing_to_do: true };
      throw new Error("no files to commit");
    }
    let t;
    try { t = await gh("POST", `/repos/${owner}/${repo}/git/trees`, { base_tree: commit.data.tree.sha, tree }); }
    catch (e) { throw await explainBadTree(gh, owner, repo, branch, writePaths, head, e); }
    // Same tree as the head = every file already has these bytes: no empty commit (it would only add noise / CI runs).
    if (skipUnchanged && t.data.sha === commit.data.tree.sha) return { commit: null, parent: head, branch, files: blobs, deleted, not_found: notFound, attempts: i + 1, nothing_to_do: true, unchanged: true };
    const c = await gh("POST", `/repos/${owner}/${repo}/git/commits`, { message, tree: t.data.sha, parents: [head] });
    const u = await publishRef(gh, `/repos/${owner}/${repo}`, encPath(branch), c.data.sha);
    if (u.status === 200) {
      noteHead(owner, repo, branch, u.tip || c.data.sha);
      return { commit: c.data.sha, parent: head, branch, files: blobs, deleted, not_found: notFound, attempts: i + 1 };
    }
    const refused = refRefusal(u, branch);
    if (refused) throw refused;
    lastErr = new Error(`branch ${branch} moved while writing (GitHub ${u.status})`);
    if (expectedHead) throw lastErr;
  }
  throw lastErr || new Error("could not update the branch");
  } finally {
    for (const c of carriers) await c.cleanup().catch(() => false);
  }
}

// "file" | "dir" | "none" for a path at a commit, via the parent folder listing (does not download the file).
export async function pathKind(gh, owner, repo, p, ref) {
  const cut = p.lastIndexOf("/");
  const dir = cut < 0 ? "" : p.slice(0, cut);
  const name = p.slice(cut + 1);
  const url = `/repos/${owner}/${repo}/contents${dir ? "/" + encPath(dir) : ""}?ref=${encodeURIComponent(ref)}`;
  const r = await gh("GET", url, undefined, { allow: [404] });
  if (r.status === 404 || !Array.isArray(r.data)) return "none";
  const e = r.data.find((x) => x.name === name);
  if (e) return e.type === "dir" ? "dir" : "file";
  if (r.data.length < 1000) return "none";
  // Listing capped at 1,000 entries: ask for the path itself. agent review 2026-12-13: this used to answer "file"
  // here, so download_folder save_to said "already exists" for a zip that was not there.
  const x = await gh("GET", `/repos/${owner}/${repo}/contents/${encPath(p)}?ref=${encodeURIComponent(ref)}`, undefined, { allow: [404] });
  if (x.status === 404 || !x.data) return "none";
  return Array.isArray(x.data) ? "dir" : "file";
}

// GitHub answers a raw read of a FOLDER with 200 and the folder's JSON listing, not an error. Live 2026-12-09:
// read_file_any_size path "docs" returned that listing as if it were a 15 KB file (size, sha256, a made-up blob sha).
// A listing is a non-empty JSON array whose every entry is {name, path = <folder>/<name>, type, _links}; a real file
// with exactly that content is not a practical worry (git has no empty folders, so [] is never a listing).
export function isFolderListing(buf, p) {
  if (!buf || buf.length < 2 || buf[0] !== 0x5b) return false;
  let j;
  try { j = JSON.parse(Buffer.from(buf).toString("utf8")); } catch { return false; }
  if (!Array.isArray(j) || !j.length) return false;
  const base = String(p || "").replace(/^\/+|\/+$/g, "");
  return j.every((e) => e && typeof e === "object" && typeof e.name === "string" && e._links && typeof e._links === "object"
    && ["file", "dir", "symlink", "submodule"].includes(e.type) && e.path === (base ? base + "/" + e.name : e.name));
}

export async function readRaw(gh, owner, repo, p, ref) {
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const buf = await gh("GET", `/repos/${owner}/${repo}/contents/${encPath(p)}${q}`, undefined, { accept: "application/vnd.github.raw", raw: true });
  if (isFolderListing(buf, p)) {
    throw Object.assign(new Error(`${String(p).replace(/\/+$/, "")} is a folder, not a file; use list_files (or download_folder)`), { status: 400 });
  }
  return buf;
}

// GitHub's own blob sha for a file, from its folder listing (null if it can't be found).
// GitHub's 404 says nothing about WHAT is missing: the repository, the branch/tag/commit, or the path (TODO #114, live
// 2026-12-05: a misspelt branch gave "GitHub API 404: Not Found"). Only after a 404: ask, and name the missing part.
// Every write (commit_files, append_text, patch_text, write_binary, ...) starts by reading the branch. Live 2026-12-09:
// a misspelt branch or repository came back as the bare "GitHub API 404: Not Found" from all of them (copy_path already
// said which part was missing). Name it, and say nothing was written.
export async function explainBranch404(gh, owner, repo, branch, err) {
  if (!err || err.status !== 404) return err;
  let why = `branch ${branch} not found in ${owner}/${repo}`;
  try {
    const r = await gh("GET", `/repos/${owner}/${repo}`, undefined, { allow: [404] });
    if (r.status === 404) why = `repository ${owner}/${repo} not found (or the token cannot see it)`;
  } catch { return err; }
  const hint = why.startsWith("branch") ? " (check the name with list_branches, or create it with update_ref create_if_missing)" : "";
  return Object.assign(new Error(`${why}; nothing written${hint}`), { status: 404 });
}

// Any own tool whose error is GitHub's bare "404: Not Found" (bug hunt 2026-12-09: repo_overview, grep_repo,
// download_folder, wait_for_checks on a misspelt repository): name the missing repository or ref. Returns null when
// both exist (the 404 was about something else - the tool's own wording stays). At most two reads, only after a 404.
export function makeNotFoundExplainer(gh) {
  return async (args) => {
    const owner = typeof args.owner === "string" ? args.owner : null;
    const repo = typeof args.repo === "string" ? args.repo : null;
    if (!owner || !repo) return null;
    const r = await gh("GET", `/repos/${owner}/${repo}`, undefined, { allow: [404] });
    if (r.status === 404) return Object.assign(new Error(`repository ${owner}/${repo} not found (or the token cannot see it)`), { status: 404 });
    const ref = typeof args.ref === "string" && args.ref ? args.ref : typeof args.branch === "string" && args.branch ? args.branch : null;
    if (ref) {
      const c = await gh("GET", `/repos/${owner}/${repo}/commits/${encPath(ref)}`, undefined, { allow: [404, 422] });
      if (c.status === 404 || c.status === 422) return Object.assign(new Error(`branch, tag or commit "${ref}" not found in ${owner}/${repo}`), { status: 404 });
    }
    // Bug hunt 2026-12-10: read_blob on a missing sha answered GitHub's raw 404 JSON, read_issue_comments on a missing
    // issue the bare "404: Not Found". The repository exists here, so name the missing blob / issue.
    if (typeof args.blob_sha === "string" && args.blob_sha) {
      return Object.assign(new Error(`blob ${args.blob_sha} not found in ${owner}/${repo} (a blob sha is a file's git_blob_sha from list_files or a tree, not a commit sha)`), { status: 404 });
    }
    const n = Number(args.issue_number);
    if (Number.isInteger(n) && n > 0) {
      const i = await gh("GET", `/repos/${owner}/${repo}/issues/${n}`, undefined, { allow: [404, 410] });
      if (i.status === 404 || i.status === 410) return Object.assign(new Error(`issue or pull request #${n} not found in ${owner}/${repo}${i.status === 410 ? " (deleted, or issues are turned off)" : ""}`), { status: 404 });
    }
    return null;
  };
}

// Usage audit 2026-12-11: 3 of 48 merges on 2026-12-10 got GitHub's bare "500 []" (a short GitHub outage), which says
// nothing about whether the merge happened. After a 5xx the runner reads the pull request once and reports the truth.
export function makeMergeChecker(gh) {
  return async (owner, repo, n) => {
    const r = await gh("GET", `/repos/${owner}/${repo}/pulls/${n}`, undefined, { allow: [404] });
    if (!r || r.status === 404 || !r.data) return null;
    return { merged: !!r.data.merged, merge_commit_sha: r.data.merge_commit_sha || null, state: r.data.state, head_sha: (r.data.head && r.data.head.sha) || null };
  };
}

export async function explain404(gh, owner, repo, ref, path, err) {
  if (!err || err.status !== 404) return err;
  try {
    const r = await gh("GET", `/repos/${owner}/${repo}`, undefined, { allow: [404] });
    if (r.status === 404) return new Error(`repository ${owner}/${repo} not found (or the token cannot see it)`);
    if (ref) {
      const c = await gh("GET", `/repos/${owner}/${repo}/commits/${encPath(ref)}`, undefined, { allow: [404, 422] });
      if (c.status === 404 || c.status === 422) return new Error(`branch, tag or commit "${ref}" not found in ${owner}/${repo}`);
    }
    // Usage audit 2026-12-11: name close real paths (other letter case, same name elsewhere, similar name) - one tree read.
    if (path) return new Error(`${path} not found at ${ref || "the default branch"} in ${owner}/${repo}${await nearPathsHint(gh, owner, repo, ref, path)}`);
  } catch {}
  return err;
}

async function githubBlobSha(gh, owner, repo, p, ref) {
  try {
    const i = p.lastIndexOf("/"); const dir = i < 0 ? "" : p.slice(0, i); const name = p.slice(i + 1);
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const r = await gh("GET", `/repos/${owner}/${repo}/contents${dir ? "/" + encPath(dir) : ""}${q}`);
    const e = Array.isArray(r && r.data) ? r.data.find((x) => x.name === name && x.type === "file") : null;
    return e && e.sha ? e.sha : null;
  } catch { return null; }
}

// ---------- uploads (chunked, for clients that can only send small arguments) ----------
function uploadDir(id) {
  if (!/^[a-f0-9]{16,64}$/.test(id || "")) throw new Error("bad upload_id");
  return path.join(ensureUploads(UPLOAD_DIR), id);
}
// After a successful use the upload is marked spent (#79: may be deleted first when room is needed).
const snapshots = new WeakMap();
export function markUploadSpent(id, bytes) {
  const dir=uploadDir(id), snap=snapshots.get(bytes);
  if (snap?.dir===dir && snap.version===generation(dir) && fs.existsSync(dir)) markSpent(dir);
}
function requireUpload(dir,id,now) {
  if (!fs.existsSync(dir) || now-fs.statSync(dir).mtimeMs>uploadConfig().idleMs || !fs.readdirSync(dir).some(n=>/^\d{6}$/.test(n)))
    throw Error(`upload ${id} not found or expired (UPLOAD_IDLE_MS); start again with seq 0 and no upload_id`);
}
export function readUpload(id) {
  const dir = uploadDir(id);
  requireUpload(dir,id,Date.now());
  touchUpload(dir);
  const names = fs.readdirSync(dir).filter((n) => /^\d{6}$/.test(n)).sort();
  names.forEach((n, i) => { if (Number(n) !== i) throw new Error(`upload ${id}: chunk ${i} is missing`); });
  const bytes=Buffer.concat(names.map(n=>fs.readFileSync(path.join(dir,n))));
  snapshots.set(bytes,{dir,version:generation(dir)});
  return bytes;
}

function decodeBase64Strict(s, what) {
  const clean = String(s || "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) throw new Error(`${what} is not valid base64`);
  return Buffer.from(clean, "base64");
}

async function fetchUrl(url, maxBytes, fetchImpl = fetch) {
  if (!/^https:\/\//i.test(url || "")) throw new Error("url must start with https://");
  const res = await fetchImpl(url, { redirect: "follow", headers: { "user-agent": "custom-github-mcp" } });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") || 0);
  if (len && len > maxBytes) throw new Error(`download is ${len} bytes, over max_bytes ${maxBytes}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`download is ${buf.length} bytes, over max_bytes ${maxBytes}`);
  return buf;
}

export async function sourceBytes(args, fetchImpl) {
  const given = ["content_base64", "url", "upload_id"].filter((k) => args[k] !== undefined && args[k] !== null && args[k] !== "");
  if (given.length !== 1) throw new Error("give exactly one of content_base64, url, upload_id");
  if (args.content_base64 !== undefined && given[0] === "content_base64") return decodeBase64Strict(args.content_base64, "content_base64");
  if (given[0] === "url") return fetchUrl(args.url, Math.min(Number(args.max_bytes) || MAX_FILE, MAX_FILE), fetchImpl);
  return readUpload(args.upload_id);
}

// ---------- custom tools ----------
const S = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const bool = (description) => ({ type: "boolean", description });
const num = (description) => ({ type: "integer", description });
const OWNER = str("Repository owner (user or organization), e.g. octocat");
const REPO = str("Repository name");

export const CUSTOM_TOOLS = [
  {
    name: "read_file_any_size",
    description: "Read exact bytes, checksums, numbered lines or an image by path (100 MiB file; 1 MiB image). UTF-8 text or base64. Inline: 30000 bytes by default, max 200000. Follow pinned read_calls and read_calls_next_offset for larger slices. Use read_file_padded only for bulk transfer.",
    inputSchema: S({
      owner: OWNER, repo: REPO, path: str("File path in the repo"), ref: str("Branch, tag or commit (default: default branch)"),
      offset: num("Start byte (default 0); negative counts back from the end, e.g. -2000 = the last 2000 bytes"), length: num("Number of bytes to return (default: rest of file)"),
      lines: str("Instead of offset/length: whole lines, 1-based: \"120\", \"120-160\" or \"120-\" (to the end)"),
      numbered: bool("With lines: prefix every line with its number and a tab (for patch_text lines edits)"),
      max_inline_bytes: num("Largest slice returned inline (default 30000, max 200000)"),
      as: { type: "string", enum: ["auto", "text", "base64", "none", "link", "image"], description: "auto (default): text if UTF-8, else base64; none: facts only; link: facts + a resource_link instead of the content; image: an MCP image item (PNG/JPEG/GIF/WebP, whole file, max 1 MiB)" },
    }, ["owner", "repo", "path"]),
  },
  {
    name: "write_binary",
    description: "Write one exact file (up to 100 MiB) from content_base64, HTTPS url or upload_id. Check expected_sha256 before committing. For several files use commit_files. After a lost reply verify the destination hash first.",
    inputSchema: S({
      owner: OWNER, repo: REPO, path: str("Destination path"), branch: str("Branch to commit to"), message: str("Commit message"),
      content_base64: str("File bytes as base64"), url: str("https link to download"), upload_id: str("id returned by upload_chunk"),
      expected_sha256: str("SHA-256 (hex) the bytes must have"), max_bytes: num("Download size limit for url (default 100 MB)"),
    }, ["owner", "repo", "path", "branch", "message"]),
  },
  {
    name: "upload_chunk",
    description: "Stage a file up to 100 MiB when one input cannot fit. Start at seq 0 without upload_id, then reuse the ID with increasing seq. Finish with write_binary, commit_files or upload_release_asset. Runner-local, not a commit: lost on shutdown (15 min idle by default); unused uploads expire after 60 min by default (UPLOAD_IDLE_MS).",
    inputSchema: S({
      upload_id: str("Leave empty for the first piece"), seq: num("Piece number, starting at 0"),
      data_base64: str("This piece as base64"), chunk_sha256: str("Optional SHA-256 (hex) of this piece's bytes"),
    }, ["seq", "data_base64"]),
  },
  {
    name: "delete_upload",
    description:
      "Delete uploads made with upload_chunk from the runner (nothing on GitHub changes). Give upload_id or upload_ids " +
      "(up to 100) to delete those, or idle_minutes to delete every upload not touched for that many minutes. Use it " +
      "to clear an upload you abandoned (e.g. after a failed run) so it stops counting toward the runner's upload " +
      "limits. Unknown ids are listed in not_found, so repeating the call is safe. Uploads already used by a commit " +
      "are cleared automatically when room is needed; you don't have to delete those.",
    inputSchema: S({
      upload_id: str("One upload to delete"),
      upload_ids: { type: "array", items: { type: "string" }, maxItems: 100, description: "Several uploads to delete" },
      idle_minutes: num("Delete every upload idle at least this many minutes (1 or more)"),
    }, []),
  },
  {
    name: "commit_files",
    description: "Commit up to 200 paths atomically: text, content_base64, upload_id or deletion. Pin expected_head_sha to refuse a race. Preview with dry_run:true; apply with plan and a unique idempotency_key. Verify the branch after a lost reply.",
    inputSchema: S({
      owner: OWNER, repo: REPO, branch: str("Branch to commit to"), message: str("Commit message"),
      expected_head_sha: str("Optional: only commit if the branch is exactly at this commit"),
      ...DRY_RUN_PROPS,
      files: {
        type: "array", minItems: 1, maxItems: 200,
        items: S({
          path: str("File path"), text: str("New content as text (UTF-8)"), content_base64: str("New content as base64"),
          upload_id: str("Content from upload_chunk"), delete: { type: "boolean", description: "Delete this path" },
        }, ["path"]),
      },
    }, ["owner", "repo", "branch", "message", "files"]),
  },
  {
    name: "append_text",
    description: "Append UTF-8 text or create a missing file. Prefer patch_text for edits within a file. Preview with dry_run:true, apply with plan and an idempotency_key. Check the tail before retrying an uncertain append.",
    inputSchema: S({
      owner: OWNER, repo: REPO, path: str("File path"), branch: str("Branch"), message: str("Commit message"),
      text: str("Text to append"), expected_blob_sha: str("Optional: refuse if the file's current blob sha differs"),
      ...DRY_RUN_PROPS,
    }, ["owner", "repo", "path", "branch", "message", "text"]),
  },
  {
    name: "list_files",
    description: "List paths, sizes and git blob SHAs, not content. Page with next_offset as offset (500 default, 2000 max); narrow the path if github_tree_truncated. Use read_file_any_size with as:\"none\" for SHA-256.",
    inputSchema: S({
      owner: OWNER, repo: REPO, path: str("Folder (default: repo root)"), ref: str("Branch, tag or commit (default: default branch)"),
      recursive: { type: "boolean", description: "Include sub-folders (default true)" },
      limit: num("Max entries returned (default 500, max 2000)"),
    }, ["owner", "repo"]),
  },
];

// #83 P2 (Coach review 2026-12-04): some clients (Copilot Studio agents) cannot call resources/read, so a bare
// resource_link is a dead end for them. Every reply that leaves content out therefore also lists the exact tool
// calls that return it inline: parts of at most `part` bytes covering [offset, offset+length), at most READ_CALLS_MAX
// calls; read_calls_next_offset says where to continue when the list was cut short.
export const READ_CALLS_MAX = 8;
// Start byte of a slice: a negative offset counts back from the end (-2000 = the last 2000 bytes), clamped to the
// file; before 0.58.0 a negative offset was silently read as 0 (the whole file).
export function startByte(raw, size) {
  const n = Number(raw) || 0;
  return n < 0 ? Math.max(0, size + n) : n;
}

// Slice length: missing = rest of the file; negative is refused (it used to give an empty slice silently).
export function sliceLength(raw) {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw) || 0;
  if (n < 0) throw new Error(`length ${raw}: give 0 or more bytes (to read the end of a file use a negative offset, e.g. offset -2000)`);
  return n;
}

// Note for a slice that starts at or past the end of a non-empty file (otherwise it looks like an empty file).
export function pastEndNote(rawOffset, size) {
  const n = Number(rawOffset) || 0;
  return size > 0 && n >= size ? `offset ${rawOffset} is at or past the end of the file (${size} bytes): nothing to read` : null;
}

export function readCalls(tool, args, offset, length, part) {
  const step = Math.max(1, Math.min(MAX_INLINE, Math.floor(Number(part) || DEFAULT_INLINE)));
  const end = offset + Math.max(0, Number(length) || 0);
  const calls = [];
  let o = offset;
  while (o < end && calls.length < READ_CALLS_MAX) {
    const n = Math.min(step, end - o);
    calls.push({ tool, arguments: { ...args, offset: o, length: n, max_inline_bytes: n } });
    o += n;
  }
  return { read_calls: calls, read_calls_next_offset: o < end ? o : null };
}

// A github:// resource uri for one part (<= MAX_INLINE bytes) of a file, as served by the Worker's resources/read
// (worker/src/resources.js). Returns null for an empty part.
export function fileLink({ owner, repo, path, ref, offset = 0, length, mime, size }) {
  const part = Math.min(MAX_INLINE, Math.max(0, Number(length) || 0));
  if (!part) return null;
  const enc = String(path).split("/").map(encodeURIComponent).join("/");
  const q = [ref ? `ref=${encodeURIComponent(ref)}` : "", `offset=${offset}`, `length=${part}`].filter(Boolean).join("&");
  const more = Number(length) > part;
  return {
    uri: `github://${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${enc}?${q}`,
    name: String(path).split("/").pop() || String(path),
    mimeType: mime || "application/octet-stream",
    description: `${path} bytes ${offset}-${offset + part - 1} of ${size}` + (more ? `; next part: offset=${offset + part}` : ""),
    size: part,
  };
}

// as="image": the picture travels as an MCP image content item (handler below), not as base64 inside the JSON text,
// so vision-capable clients see it and text-only clients are not flooded. Symbol keys are skipped by JSON.stringify.
export const IMAGE_ITEM = Symbol("image item");
export const IMAGE_MAX_BYTES = 1048576;
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
// The real type from the first bytes (a wrong extension must not reach a client as the wrong mimeType).
export function imageMime(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

// Whole lines "N", "N-M", "N-" (to the end), N or [N, M] of a file -> byte offset/length (line breaks included).
// An end past the last line is cut to it (a read, not an edit); a start past it is an error.
export function lineRange(buf, v) {
  if (Array.isArray(v) && (v.length === 1 || v.length === 2) && v.every((x) => /^\s*\d+\s*$/.test(String(x)))) v = v.map(String).join("-");
  const m = /^\s*(\d+)\s*(?:-\s*(\d*)\s*)?$/.exec(typeof v === "number" || typeof v === "string" ? String(v) : "");
  if (!m) throw new Error(`lines must be "N", "N-M", "N-" (to the end), N or [N, M] (1-based), got ${JSON.stringify(v)}`);
  const starts = [0];
  for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) starts.push(i + 1);
  if (starts[starts.length - 1] === buf.length) starts.pop(); // no empty "line" after a final break
  const total = starts.length;
  const from = Number(m[1]);
  const want = m[2] === undefined ? from : m[2] === "" ? total : Number(m[2]);
  // Bug hunt 2026-12-10 (live): "0" said "lines 0-0: give 1-based lines with start <= end"; same wording as patch_text now.
  if (from < 1) throw new Error(`lines start at 1 (got ${from})`);
  if (want < from) throw new Error(`lines ${from}-${want} is backwards (the first line comes after the last; did you mean ${want}-${from}?)`);
  if (from > total) throw new Error(`lines start at ${from} but the file has ${total} line(s)`);
  const to = Math.min(want, total);
  const offset = starts[from - 1];
  const stop = to < total ? starts[to] : buf.length;
  return { from, to, total, offset, length: stop - offset };
}

function checkedFiles(files) {
  for (const f of files) {
    const n = f.loadBytes ? f.length : f.bytes?.length;
    if (!f.delete && n > MAX_FILE) throw Error(`${f.path}: ${n} bytes is over GitHub's 100 MB file limit`);
  }
  return files;
}

export function makeTools({ gh, fetchImpl = fetch }) {
  return {
    async read_file_any_size(a) {
      checkRepo(a.owner, a.repo); checkReadPath(a.path);
      // Resolve before both contents calls. If commits are unavailable use the
      // actual bytes' immutable blob identity, never a floating continuation.
      let pin = /^[a-f0-9]{40}$/i.test(a.ref || '') ? a.ref : null;
      if (!pin) {
        try {
          const q = a.ref ? `&sha=${encodeURIComponent(a.ref)}` : '';
          const sha = (await gh('GET', `/repos/${a.owner}/${a.repo}/commits?per_page=1${q}`)).data?.[0]?.sha;
          if (/^[a-f0-9]{40}$/i.test(sha || '')) pin = sha;
        } catch { /* contents-only fallback */ }
      }
      if (pin) a = { ...a, ref: pin };
      const ghSha = await githubBlobSha(gh, a.owner, a.repo, a.path, a.ref);
      let buf;
      try { buf = await readRaw(gh, a.owner, a.repo, a.path, a.ref); } catch (e) { throw await explain404(gh, a.owner, a.repo, a.ref, a.path, e); }
      // lines (TODO #118 round 2): read whole lines by number - the partner of patch_text's lines edits
      const lr = a.lines === undefined || a.lines === null ? null : lineRange(buf, a.lines);
      if (lr && (a.offset !== undefined || a.length !== undefined)) throw new Error("give lines or offset/length, not both");
      if (a.numbered !== undefined && !lr) throw new Error("numbered only with lines");
      const offset = lr ? lr.offset : startByte(a.offset, buf.length);
      const len = lr ? undefined : sliceLength(a.length);
      const end = lr ? lr.offset + lr.length : len === undefined ? buf.length : Math.min(buf.length, offset + len);
      const slice = buf.subarray(Math.min(offset, buf.length), end);
      const maxInline = Math.min(MAX_INLINE, Math.max(0, Number(a.max_inline_bytes) || DEFAULT_INLINE));
      const out = {
        path: a.path, ref: a.ref || "(default branch)", size: buf.length, sha256: sha256(buf), git_blob_sha: gitBlobSha(buf),
        github_blob_sha: ghSha, matches_github: ghSha ? ghSha === gitBlobSha(buf) : null,
        mime: mimeOf(a.path), is_text: isUtf8Prefix(buf), over_1mib: buf.length > 1048576,
        slice: { offset: Math.min(offset, buf.length), length: slice.length, sha256: sha256(slice) },
        ...(lr ? { lines: { from: lr.from, to: lr.to, total: lr.total } } : {}),
      };
      const as = a.as || "auto";
      const link = () => fileLink({ owner: a.owner, repo: a.repo, path: a.path, ref: a.ref, offset: out.slice.offset, length: slice.length, mime: out.mime, size: buf.length });
      if (!pin && ghSha && ghSha !== out.git_blob_sha) throw Error('file changed during read; retry with a commit SHA');
      const source = pin ? { path: a.path, ref: pin } : { blob_sha: out.git_blob_sha, name_hint: a.path };
      const calls = () => Object.assign(out, readCalls(pin ? 'read_file_any_size' : 'read_blob',
        { owner: a.owner, repo: a.repo, ...source, ...(as === 'base64' ? { as } : {}) }, out.slice.offset, slice.length, maxInline || DEFAULT_INLINE));
      if (as === "image") {
        const kind = imageMime(buf);
        if (!kind || !IMAGE_MIMES.has(kind)) {
          out.content_note = `not a PNG/JPEG/GIF/WebP image (by its bytes; extension says ${out.mime}); use as=auto or as=base64`;
        } else if (out.slice.offset !== 0 || slice.length !== buf.length) {
          out.content_note = "as=image needs the whole file: leave out offset/length";
        } else if (buf.length > IMAGE_MAX_BYTES) {
          out.content_note = `image is ${buf.length} bytes, over the ${IMAGE_MAX_BYTES}-byte image limit; take a smaller ` +
            "or scaled screenshot, or read it as base64 with the read_calls";
          calls();
        } else {
          out.image = { mime: kind, bytes: buf.length, note: "the picture follows as an MCP image content item" };
          out[IMAGE_ITEM] = { type: "image", data: buf.toString("base64"), mimeType: kind };
        }
      } else if (!pin && slice.length && (as === 'link' || (as !== 'none' && slice.length > maxInline))) {
        out.content_note = 'commit unavailable; use pinned blob slices in read_calls';
        calls();
      } else if (as === "none") out.content_note = "content not requested";
      else if (as === "link") {
        const l = link();
        out.content_note = l ? "content not inlined (as=link): run the read_calls in order (or resources/read on resource_links[0].uri)"
          : "content not inlined (as=link): the slice is empty";
        if (l) { out.resource_links = [l]; calls(); }
      } else if (slice.length > maxInline) {
        out.content_note = `slice is ${slice.length} bytes, over max_inline_bytes ${maxInline}; read it in slices: run the read_calls in order` +
          " (or resources/read on resource_links[0].uri)";
        out.resource_links = [link()];
        calls();
      } else if (as === "base64" || (as === "auto" && !isUtf8Text(slice))) {
        out.content_base64 = slice.toString("base64");
      } else if (!isUtf8Text(slice)) {
        out.content_note = "slice is not valid UTF-8 text (it may cut a character, or the file is binary); use as=base64";
      } else {
        out.text = slice.toString("utf8");
        if (lr && a.numbered === true) {
          // "N<TAB>line" per line (like cat -n); the prefixes are not part of the file, so slice.sha256 is of the raw text
          const body = out.text.endsWith("\n") ? out.text.slice(0, -1) : out.text;
          out.text = body === "" && lr.length === 0 ? "" : body.split("\n").map((l, k) => `${lr.from + k}\t${l}`).join("\n");
          out.numbered = true;
        }
      }
      const past = lr ? null : pastEndNote(a.offset, buf.length);
      if (past && !out.content_note) out.content_note = past;
      return out;
    },

    async write_binary(a) {
      checkRepo(a.owner, a.repo); checkWritePath(a.path, a.owner, a.repo);
      const bytes = await sourceBytes(a, fetchImpl);
      const h = sha256(bytes);
      if (a.expected_sha256 && a.expected_sha256.toLowerCase() !== h) {
        return { written: false, refused: true, reason: "sha256 mismatch, nothing written", expected_sha256: a.expected_sha256, actual_sha256: h, bytes: bytes.length };
      }
      const r = await commitChanges(gh, { owner: a.owner, repo: a.repo, branch: a.branch, message: a.message, build: async () => [{ path: a.path, bytes }] });
      if (a.upload_id) markUploadSpent(a.upload_id,bytes);
      return {
        written: true, commit: r.commit, branch: a.branch, path: a.path, bytes: bytes.length, sha256: h,
        sha256_match: a.expected_sha256 ? true : null, git_blob_sha: r.files[a.path].blob_sha, attempts: r.attempts,
        html_url: `https://github.com/${a.owner}/${a.repo}/blob/${encodeURIComponent(a.branch)}/${encPath(a.path)}`,
      };
    },

    async upload_chunk(a) {
      const id = a.upload_id || crypto.randomBytes(16).toString("hex");
      const dir = uploadDir(id);
      const seq = Number(a.seq);
      if (!Number.isInteger(seq) || seq < 0 || seq > 99999) throw new Error("seq must be an integer from 0 through 99999");
      if (!a.upload_id && seq !== 0) throw new Error("start a new upload with seq 0 and no upload_id");
      const now=Date.now();
      sweepUploads(UPLOAD_DIR,{now});
      if (a.upload_id) requireUpload(dir,id,now);
      const bytes = decodeBase64Strict(a.data_base64, "data_base64");
      if (a.chunk_sha256 && a.chunk_sha256.toLowerCase() !== sha256(bytes)) {
        if (!a.upload_id) return { stored: false, refused: true, seq, reason: 'chunk_sha256 mismatch; resend seq 0 without upload_id' };
        return { stored: false, refused: true, reason: "chunk_sha256 mismatch, piece not stored; send it again", upload_id: id, seq };
      }
      const piece = path.join(dir, String(seq).padStart(6, "0"));
      const old = fs.existsSync(piece) ? fs.statSync(piece).size : 0;
      const own = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^\d{6}$/.test(n) && n !== String(seq).padStart(6, "0"))
        .reduce((s, n) => s + fs.statSync(path.join(dir, n)).size, 0) : 0;
      const total = own + bytes.length;
      if (total > MAX_FILE) throw new Error("upload would be over 100 MB");
      // #79: limits over ALL uploads (count, bytes, free disk) + idle expiry, checked before anything is written.
      checkUploadPiece(UPLOAD_DIR,{ id, isNew: !a.upload_id, addBytes: bytes.length, replacesBytes: old, now, swept:true });
      if (!a.upload_id) {
        fs.mkdirSync(UPLOAD_DIR,{recursive:true,mode:0o700});
        fs.mkdirSync(dir,{mode:0o700}); // exclusive: never recreate a continuation
      }
      try {
        fs.rmSync(`${dir}.spent`,{force:true}); // do not publish into an evictable generation
        replacePiece(piece,bytes);
        advanceGeneration(dir);
      } catch(e) {
        if(!a.upload_id) {try {fs.rmdirSync(dir);} catch {}}
        throw e;
      }
      touchUpload(dir);
      const names=fs.readdirSync(dir).filter(n=>/^\d{6}$/.test(n));
      return { stored: true, upload_id: id, seq, chunk_bytes: bytes.length, chunk_sha256: sha256(bytes), pieces: names.length, total_bytes: total };
    },

    async delete_upload(a) {
      const ids = [...(a.upload_id ? [a.upload_id] : []), ...(Array.isArray(a.upload_ids) ? a.upload_ids : [])];
      const hasIdle = a.idle_minutes !== undefined && a.idle_minutes !== null && a.idle_minutes !== "";
      if (ids.length && hasIdle) throw new Error("give upload_id / upload_ids OR idle_minutes, not both");
      if (!ids.length && !hasIdle) throw new Error("give upload_id, upload_ids or idle_minutes");
      if (ids.length > 100) throw new Error("at most 100 upload ids per call");
      let r;
      if (ids.length) {
        for (const id of ids) uploadDir(id); // validates the id format
        r = deleteUploads(UPLOAD_DIR, { ids: [...new Set(ids)] });
      } else {
        const m = Number(a.idle_minutes);
        if (!Number.isFinite(m) || m < 1) throw new Error("idle_minutes must be a number of at least 1");
        r = deleteUploads(UPLOAD_DIR, { idleMinutes: m });
      }
      const u = uploadStats(UPLOAD_DIR);
      return { ...r, uploads_now: { open: u.open, spent: u.spent, bytes: u.bytes, max_open: u.max_open, max_total_mb: u.max_total_mb } };
    },

    async commit_files(a) {
      checkRepo(a.owner, a.repo);
      if (!Array.isArray(a.files) || !a.files.length) throw new Error("files is empty");
      if (a.files.length > 200) throw new Error('commit_files requires 1..200 files');
      const seenPaths = new Set();
      const files = a.files.map((f) => {
        checkWritePath(f.path);
        if (seenPaths.has(f.path)) throw new Error(`${f.path} is given twice; give each path once; nothing written`);
        seenPaths.add(f.path);
        const src = ["text", "content_base64", "upload_id"].filter((k) => f[k] !== undefined && f[k] !== null);
        if (f.delete) { if (src.length) throw new Error(`${f.path}: delete cannot have content`); return { path: f.path, delete: true }; }
        if (src.length !== 1) throw new Error(`${f.path}: give exactly one of text, content_base64, upload_id`);
        const bytes = src[0] === "text" ? Buffer.from(String(f.text), "utf8")
          : src[0] === "content_base64" ? decodeBase64Strict(f.content_base64, `${f.path} content_base64`) : readUpload(f.upload_id);
        return { path: f.path, bytes };
      });
      // One call writing both "p" and "p/x": a path can't be a file and a folder at once. The dry run promised both
      // and the real call got GitHub's bare "422 GitRPC::BadObjectState" (live 2026-12-10). Deleting "p" while
      // writing "p/x" stays allowed (that is how a file becomes a folder).
      const clash = fileFolderClash(files.filter((f) => !f.delete).map((f) => f.path));
      if (clash) throw new Error(clash);
      const pa = planArgs(a);
      const r = await commitChanges(gh, {
        owner: a.owner, repo: a.repo, branch: a.branch, message: a.message, expectedHead: a.expected_head_sha, build: async () => files, skipUnchanged: true, ...pa,
      });
      if (pa.dryRun) return r; // uploads stay usable for the real call
      for (const [i,f] of a.files.entries()) if (f.upload_id && !f.delete) markUploadSpent(f.upload_id,files[i].bytes);
      return {
        written: !r.nothing_to_do, commit: r.commit, parent: r.parent, branch: a.branch, files: r.files,
        deleted: r.deleted, not_found: r.not_found, attempts: r.attempts,
        ...(r.nothing_to_do ? { note: r.unchanged ? "nothing to commit: every file already has this content" : "nothing to commit: every path to delete was already absent" } : {}),
        ...(r.unchanged ? { unchanged: true } : {}),
      };
    },

    async append_text(a) {
      checkRepo(a.owner, a.repo); checkWritePath(a.path, a.owner, a.repo);
      if (a.text === undefined || a.text === null || String(a.text) === "") throw new Error("text is empty; nothing written");
      let before = 0;
      const pa = planArgs(a);
      const r = await commitChanges(gh, {
        owner: a.owner, repo: a.repo, branch: a.branch, message: a.message, ...pa,
        build: async (head) => {
          await checkWriteTargets(gh, a.owner, a.repo, a.branch, [a.path], head);
          let old = Buffer.alloc(0);
          try { old = await readRaw(gh, a.owner, a.repo, a.path, head); } catch (e) {
            if (e.status !== 404) throw e;
            if (a.expected_blob_sha !== undefined) throw Error('file changed: expected_blob_sha requires an existing file; nothing written');
          }
          if (a.expected_blob_sha !== undefined && gitBlobSha(old) !== a.expected_blob_sha) {
            throw new Error(`file changed: blob sha is ${gitBlobSha(old)}, not ${a.expected_blob_sha}; nothing written`);
          }
          if (!isUtf8Text(old)) throw new Error(`${a.path} is not UTF-8 text; appending text would corrupt it - use write_binary; nothing written`);
          before = old.length;
          const eol = eolOf(old);
          const sep = old.length && old[old.length - 1] !== 0x0a ? eol : "";
          return [{ path: a.path, bytes: Buffer.concat([old, Buffer.from(sep + toEol(String(a.text), eol), "utf8")]) }];
        },
      });
      if (pa.dryRun) return r;
      return { written: true, commit: r.commit, path: a.path, bytes_before: before, bytes_after: r.files[a.path].bytes, sha256: r.files[a.path].sha256, attempts: r.attempts };
    },

    async list_files(a) {
      checkRepo(a.owner, a.repo);
      const prefix = String(a.path || "").replace(/^\/+|\/+$/g, "");
      if (prefix) checkReadPath(prefix);
      let ref = a.ref;
      if (!ref) ref = (await gh("GET", `/repos/${a.owner}/${a.repo}`)).data.default_branch;
      const recursive = a.recursive !== false;
      const t = await gh("GET", `/repos/${a.owner}/${a.repo}/git/trees/${encodeURIComponent(ref)}${recursive ? "?recursive=1" : ""}`);
      let entries = t.data.tree;
      if (prefix && !recursive) {
        const sub = entries.find((e) => e.path === prefix && e.type === "tree");
        if (!sub) throw new Error(`folder ${prefix} not found`);
        entries = (await gh("GET", `/repos/${a.owner}/${a.repo}/git/trees/${sub.sha}`)).data.tree.map((e) => ({ ...e, path: `${prefix}/${e.path}` }));
      } else if (prefix) {
        entries = entries.filter((e) => e.path.startsWith(prefix + "/"));
      }
      const limit = Math.min(2000, Math.max(1, Number(a.limit) || 500));
      const files = entries.slice(0, limit).map((e) => (e.type === "blob"
        ? { path: e.path, type: e.mode === "120000" ? "symlink" : "file", size: e.size, git_blob_sha: e.sha, mime: mimeOf(e.path), over_1mib: e.size > 1048576 }
        : { path: e.path, type: e.type === "tree" ? "folder" : e.type }));
      return { ref, path: prefix || "/", count: entries.length, returned: files.length, truncated_by_limit: entries.length > limit, github_tree_truncated: !!t.data.truncated, files };
    },
  };
}

// ---------- MCP plumbing ----------
import { dispatched, isMutation } from './official-outcome.mjs';
import { callWithRefRetry } from "./ref-retry.mjs";
async function callOfficial(gmsUrl, token, body) {
  body = stripProtocolMeta(body); // see stripProtocolMeta: modern clients' per-request protocol keys
  // #124: the tool name lets the token pool keep user-scoped tools (get_me, ...) on the primary token
  if (typeof token === "function") token = token(body && body.params && body.params.name);
  return dispatched(body, () => fetch(gmsUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`, "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(110000),
  }), res => readRpc(res, body.id, 'official server'));
}

// One MCP reply from a fetch Response (shared with the Worker).
import { readRpc } from '../worker/src/rpc-reader.js';
import { discovery } from './discovery.mjs';
import { noteRequest, internalGh, infoOwner } from './call-context.mjs';

// GitHub's hosted MCP server (api.githubcopilot.com). It is built from the same code plus GitHub-internal parts, so
// it has tools the open-source binary cannot have (create_pull_request_with_copilot, Copilot Spaces, support docs
// search). We bridge to it with the same PAT for every tool the local server lacks, so ours is never a subset.
export const REMOTE_URL = process.env.REMOTE_MCP_URL || "https://api.githubcopilot.com/mcp/";
export const REMOTE_TOOLSETS = process.env.REMOTE_TOOLSETS || "all,copilot,copilot_spaces,github_support_docs_search";
// Official server features: writes run directly (no MCP Apps form) + IFC labels on results unless IFC_LABELS=off.
// F8 (2026-12-11): plus optional official tools that github-mcp-server 2.3.0 keeps OFF by default - issue artifacts
// (issue_artifact_read/_write), pull request artifacts (pull_request_artifact_read/_write), get_file_blame,
// find_duplicate. GMS_EXTRA_FEATURES overrides the list ("none" or "" = none). Left off on purpose: issues_granular /
// pull_requests_granular (~30 tools that repeat issue_write / pull_request_*) and issue_dependencies (repeats ours).
// run.sh builds the same list for the local server.
export const EXTRA_FEATURES_DEFAULT = "issue_artifacts,pull_request_artifacts,file_blame,duplicate_detection";
export function extraFeatures(env = process.env) {
  const v = env.GMS_EXTRA_FEATURES === undefined ? EXTRA_FEATURES_DEFAULT : String(env.GMS_EXTRA_FEATURES).trim();
  if (!v || v.toLowerCase() === "none") return [];
  return v.split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9_]{1,60}$/.test(s));
}
export const gmsFeatures = (env = process.env) => [
  "mcp_apps_disable_form_deferral",
  ...(String(env.IFC_LABELS ?? "").trim().toLowerCase() === "off" ? [] : ["ifc_labels"]),
  ...extraFeatures(env),
].join(",");
// The Worker answers 2026-07-28 ("modern") clients itself and talks 2025-06-18 to the runner, but such a client's
// call still carries params._meta["io.modelcontextprotocol/protocolVersion"] (and its siblings). The hosted server's
// SDK refuses a request whose _meta version differs from the MCP-Protocol-Version header we send ("MCP-Protocol-Version
// header ... does not match request io.modelcontextprotocol/protocolVersion ..."), which failed every official tool a
// modern client (ChatGPT) called directly. Drop those per-request protocol keys; any other _meta (progressToken, ...) stays.
export function stripProtocolMeta(msg) {
  const meta = msg && msg.params && msg.params._meta;
  if (!meta || typeof meta !== "object") return msg;
  const keys = Object.keys(meta);
  if (!keys.some((k) => k.startsWith("io.modelcontextprotocol/"))) return msg;
  const kept = Object.fromEntries(keys.filter((k) => !k.startsWith("io.modelcontextprotocol/")).map((k) => [k, meta[k]]));
  const params = { ...msg.params };
  if (Object.keys(kept).length) params._meta = kept; else delete params._meta;
  return { ...msg, params };
}
export function makeRemote({ token, url = REMOTE_URL, toolsets = REMOTE_TOOLSETS, fetchImpl = fetch, sourceName = () => 'hosted' }) {
  const sessions = new Map();
  const post = (body, sid, credential) => fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: "Bearer " + credential, "mcp-protocol-version": "2025-06-18",
      "x-mcp-toolsets": toolsets, "x-mcp-features": gmsFeatures(),
      ...(sid ? { "mcp-session-id": sid } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(110000),
  });
  async function init(credential) {
    const res = await post({ jsonrpc: "2.0", id: "init", method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "custom-github-mcp", version: VERSION } } }, undefined, credential);
    if (!res.ok) { await res.text().catch(() => {}); throw new Error(`hosted GitHub MCP: initialize HTTP ${res.status}`); }
    const sid = res.headers.get('mcp-session-id') || null;
    const hello = await readRpc(res, 'init', 'hosted GitHub MCP');
    if (!hello?.result || typeof hello.result !== 'object' || Array.isArray(hello.result) || hello.error) throw Error('hosted GitHub MCP: initialize refused');
    const n = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid, credential);
    const ack = await n.text();
    if (ack.trim() && n.headers.get('content-type')?.includes('application/json') && JSON.parse(ack)?.error) throw Error('hosted GitHub MCP: initialized notification refused');
    if (!n.ok) throw Error('hosted GitHub MCP: initialized notification refused');
    return sid;
  }
  return {
    async call(msg) {
      msg = stripProtocolMeta(msg);
      const credential = typeof token === 'function' ? token(msg.params?.name) : token;
      const key = crypto.createHash('sha256').update(String(credential)).digest('hex');
      function handshake() {
        if (!sessions.has(key)) {
          if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
          const pending = init(credential).catch(e => {
            if (sessions.get(key) === pending) sessions.delete(key);
            throw e;
          });
          sessions.set(key,pending);
        }
        return sessions.get(key);
      }
      const active = handshake();
      const sentSession = await active;
      const send = sid => {
        if (msg.method === 'tools/call') noteRequest(`${sourceName(credential) || 'hosted'}/mcp`);
        return post(msg,sid,credential);
      };
      const refusal = text => ({jsonrpc:'2.0', id:msg.id, result:{isError:true,content:[{type:'text',text}]}});
      return dispatched(msg, () => send(sentSession), async res => {
        // Only discovery and effectOf-confirmed reads may be resent. Reuse
        // the chosen identity and count each real dispatch, including retries.
        let session = active;
        for (let attempt = 0; res.status === 400 || res.status === 404; attempt++) {
          if (sessions.get(key) === session) sessions.delete(key);
          res.body?.cancel().catch(()=>{});
          if (attempt) return refusal(`Hosted HTTP ${res.status}: read refused after one session retry. Check arguments.`);
          if (msg.method !== 'tools/list' && (msg.method !== 'tools/call' || isMutation(msg))) {
            return refusal(`Hosted HTTP ${res.status}: session expired or request refused; nothing was sent again. Check arguments and retry to establish a new session.`);
          }
          session = handshake();
          res = await send(await session);
        }
        if (res.status === 401 || res.status === 403) {
          await res.text().catch(() => {});
          const text = `hosted GitHub MCP refused the token (HTTP ${res.status})`;
          if (isMutation(msg)) return refusal(text);
          throw new Error(text);
        }
        return readRpc(res,msg.id,'hosted GitHub MCP');
      });
    },
  };
}

// Own tools declare additionalProperties:false; until now only github_api enforced it, so a misspelt or invented
// argument (e.g. gh_run {grep}) was silently ignored and the caller trusted a result it did not ask for.
// Arguments owned by the wrapper layers (idempotency, verbosity, fields, auto-paging) are never refused here.
// Only arguments a wrapper layer really consumes on that path: own tools get idempotency (fields lives in the
// list_files / grep_repo schemas); verbosity + auto-paging wrap official / hosted calls only (verbosity.mjs, pager.mjs).
// Letting e.g. `verbosity` through on an own tool was a silent ignore again (found live 2026-12-04, wait_for_checks).
export const OWN_PASS_ARGS = ["idempotency_key"];
export const OFFICIAL_PASS_ARGS = ["idempotency_key", "verbosity", "all_pages", "max_items", "keep_fields"];
export const WRAPPER_ARGS = OFFICIAL_PASS_ARGS;
// official = a tool of GitHub's server: its schemas leave additionalProperties out, so only an explicit `true` opts out.
// Live 2026-12-09: a misspelt tool name came back as GitHub's bare "unknown tool \"x\"". The closest real names (edit
// distance, or one name inside the other) are added to that message; the error itself is unchanged.
function editDistance(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}
export function closestNames(name, names, n = 3) {
  const want = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!want) return [];
  const scored = [];
  for (const real of new Set(names)) {
    const r = String(real).toLowerCase();
    const dist = editDistance(want, r);
    const inside = want.length >= 4 && (r.includes(want) || want.includes(r));
    if (dist <= Math.max(2, Math.floor(want.length / 3)) || inside) scored.push([inside && dist > 2 ? 2.5 : dist, real]);
  }
  return scored.sort((x, y) => x[0] - y[0] || String(x[1]).localeCompare(String(y[1]))).slice(0, n).map((x) => x[1]);
}

export function unknownArgs(tool, args, { official = false } = {}) {
  const s = tool && tool.inputSchema;
  if (!s || !s.properties || typeof s.properties !== "object" || !args || typeof args !== "object" || Array.isArray(args)) return null;
  if (official ? s.additionalProperties === true : s.additionalProperties !== false) return null;
  const known = Object.keys(s.properties);
  const pass = official ? OFFICIAL_PASS_ARGS : OWN_PASS_ARGS;
  const unknown = Object.keys(args).filter((k) => !known.includes(k) && !pass.includes(k));
  if (!unknown.length) return null;
  return `unknown argument(s) ${unknown.join(", ")}${argHint(unknown, known)}; ${tool.name} takes ${known.length ? known.join(", ") : "no arguments"}. Nothing was read or changed.`;
}
// STRICT_ARGS (repo variable): all (default) = own + official tools | own = own tools only | off = no check.
export function strictArgsMode(v) {
  const m = String(v || "").trim().toLowerCase();
  return m === "off" || m === "own" ? m : "all";
}
export const argStats = { mode: strictArgsMode(process.env.STRICT_ARGS), refused_own: 0, refused_official: 0, last_refused: null };

import { parseRunnerSetting } from '../worker/src/runner-settings.js';

export function runnerMcpMaxBytes(env = process.env) {
  const raw = String(env.RUNNER_MCP_MAX_BYTES || '').trim();
  const bytes = Number(raw);
  // Explicit local/hosted safety override takes precedence over automatic sizing.
  if (/^\d+$/.test(raw) && bytes >= 1 && bytes <= 64 * 1024 * 1024) return bytes;
  const {value: workerMiB} = parseRunnerSetting('MCP_MAX_BODY_MB', env.MCP_MAX_BODY_MB);
  // Includes Infinity for off. Allow space for the Worker's forwarding envelope.
  return Math.max(8, workerMiB + 1) * 1048576;
}
export function createHandler({ runnerKey, token, gmsUrl, tools, invalidateReads, shapeResult = null, callOfficialImpl = callOfficial, remote = null, extraStatus = null, ifcLabel = null, officialWriteGuard = null, officialCommitRoute = null, explainNotFound = null, checkMerge = null, mergeCheckDelayMs = 2000 }) {
  const maxBytes = runnerMcpMaxBytes();
  const state = { last: Date.now(), requests: 0, officialTools: null, remoteNames: new Set(), remoteNote: "off" };
  const custom = new Map(CUSTOM_TOOLS.map((t) => [t.name, t]));

  async function officialTools() {
    return routes.get();
  }
  const routes = discovery({state,custom,local:m=>callOfficialImpl(gmsUrl,token,m),hosted:remote && (m=>remote.call(m))});

  async function handle(msg) {
    const { id, method, params } = msg;
    // Commit signing (commit-signing.mjs): `signed: true` asks GitHub to sign this call's bot commits. No tool declares
    // it, so it is taken off the arguments first and the call runs with the flag set (only that call).
    if (method === "tools/call" && params && params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      && Object.prototype.hasOwnProperty.call(params.arguments, "signed")) {
      const { signed, ...rest } = params.arguments;
      const next = { ...msg, params: { ...params, arguments: rest } };
      return signed === true ? runSigned(() => handle(next)) : handle(next);
    }
    if (method === "initialize") {
      return { jsonrpc: "2.0", id, result: {
        protocolVersion: (params && params.protocolVersion) || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "custom-github-mcp-runner", version: VERSION },
      } };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: [...(await officialTools()), ...CUSTOM_TOOLS], ...(state.incomplete ? {_meta:{catalog_incomplete:true}} : {}) } };
    if (method === "tools/call" && params && custom.has(params.name)) {
      const bad = argStats.mode !== "off" && unknownArgs(custom.get(params.name), params.arguments);
      if (bad) {
        argStats.refused_own++; argStats.last_refused = params.name;
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${failText(params.name, bad)}` }], isError: true } };
      }
      try {
        const raw = await tools[params.name](params.arguments || {});
        const uncertain = !!(raw?.outcome_unknown || raw?.partly_saved);
        const isError = uncertain || raw?.refused === true || raw?.failed === true;
        const out = shapeResult ? shapeResult(raw, params.name) : raw;
        // Bug hunt 2026-12-10: a refused write (write_binary / upload_chunk / upload_release_asset checksum mismatch, asset
        // name taken) answered isError: false, so a client that only checks the flag saw success. Tools mark such
        // replies refused: true; the body stays the same, only the flag changes. Real no-ops (dry runs, nothing to undo)
        // are not refusals.
        // A subprocess can return stderr without throwing. Do not edit fields
        // of a successful GitHub response merely because they share a name.
        let payload=out;
        if(out && typeof out==='object' && !Array.isArray(out)){
          const fields=['error','errors','last_error'];
          if(['git_run','gh_run','run_command'].includes(params.name))fields.push('stderr','stdout');
          for(const k of fields){
            const v=out[k];
            if(typeof v!=='string' && !Array.isArray(v))continue;
            if(payload===out)payload={...out};
            payload[k]=Array.isArray(v)?v.map(s=>typeof s==='string'?hideRoots(s):s):hideRoots(v);
          }
        }
        const result = { content: [{ type: "text", text: JSON.stringify(payload, null, 1) }], isError };
        if (uncertain) result._meta = { outcome_unknown:true };
        // #83 P2 resources: links a tool hands out also travel as MCP resource_link items (Copilot Studio reads those
        // with resources/read; the Worker serves github:// uris). The JSON copy stays for text-only clients.
        if (out && Array.isArray(out.resource_links)) {
          for (const l of out.resource_links) if (l && typeof l.uri === "string") result.content.push({ type: "resource_link", ...l });
        }
        // read_file_any_size as=image: the picture itself (MCP ImageContent), after the facts.
        if (out && out[IMAGE_ITEM]) result.content.push(out[IMAGE_ITEM]);
        // A tool that declares an outputSchema (search / fetch) also returns the value as structuredContent (MCP spec).
        if (custom.get(params.name).outputSchema && payload && typeof payload === "object") result.structuredContent = payload;
        // #83 item 33: information-flow label (runner/ifc.mjs), same schema as the official server's ifc_labels.
        if (ifcLabel) { try { const l = await ifcLabel(params.name, params.arguments || {}, out); if (l) result._meta = { ...result._meta, ifc: l }; } catch {} }
        return { jsonrpc: "2.0", id, result };
      } catch (e0) {
        if(e0?.code==='QUEUE_TIMEOUT' && Number.isSafeInteger(e0.retry_after_s))
          return {jsonrpc:'2.0',id,result:{isError:true,...retryMeta(e0.retry_after_s,{retry_after_s:e0.retry_after_s}),content:[{type:'text',text:hideRoots(e0.message)}]}};
        if (e0?.outcome_unknown) return {jsonrpc:'2.0',id,result:{isError:true,_meta:{outcome_unknown:true,commit:e0.commit},content:[{type:'text',text:hideRoots(e0.message)}]}};
        let e = e0;
        // 404, or GitHub's 422 "No commit found for SHA: x" (wait_for_checks / commit reads on a missing branch)
        if (explainNotFound && /^GitHub API (404\b|422: No commit found)/.test(String(e && e.message))) { try { e = (await explainNotFound(params.arguments || {})) || e0; } catch {} }
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${failText(params.name, failureMessage(e))}` }], isError: true } };
      }
    }
    let routeHosted = false;
    if (method === 'tools/call' && params && remote) {
      const known = await officialTools();
      routeHosted = state.remoteNames.has(params.name);
      if (!state.incomplete && !known.some(t=>t.name===params.name)) {
        const near=closestNames(params.name,[...known.map(t=>t.name),...custom.keys()]);
        return {jsonrpc:'2.0',id,error:{code:-32602,message:`unknown tool "${String(params.name).slice(0,128)}"${near.length?`; did you mean ${near.join(', ')}?`:''} (github {find: "words"} searches every tool)`}};
      }
      if (state.incomplete && !known.some(t=>t.name===params.name)) {
        return {jsonrpc:'2.0', id, result:{isError:true,content:[{type:'text',text:'Tool routing temporarily unavailable; retry after discovery. Nothing was sent.'}]}};
      }
    }
    // Official / hosted tools: the same check against the schema GitHub's server lists (a silently ignored argument -
    // e.g. a filter the tool does not have - returns more or different data than the caller believes it asked for).
    if (method === "tools/call" && params && typeof params.name === "string" && argStats.mode === "all") {
      let def = null;
      // Uses the cached list; loads it at most once a minute when missing (an empty list is never cached).
      let list = state.officialTools;
      if (!list && Date.now() - (state.argListTried || 0) > 60000) {
        state.argListTried = Date.now();
        try { list = await officialTools(); } catch {}
      }
      if (list) def = list.find((t) => t.name === params.name) || null;
      const bad = def && unknownArgs(def, params.arguments, { official: true });
      if (bad) {
        argStats.refused_official++; argStats.last_refused = params.name;
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${failText(params.name, bad)}` }], isError: true } };
      }
    }
    // #113: an official write that would replace a folder with a file (or put a file inside a file) is refused first.
    if (method === "tools/call" && params && officialWriteGuard && (GUARDED_OFFICIAL_WRITES.has(params.name)
      || OFFICIAL_PATH_WRITERS.has(params.name) || OFFICIAL_UNCHECKABLE.has(params.name))) {
      const schema=state.officialTools?.find(t=>t.name===params.name)?.inputSchema;
      const bad = await officialWriteGuard(params.name, params.arguments || {},schema);
      if (bad) return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${failText(params.name, bad)}` }], isError: true } };
    }
    // Unsigned bot commits: an official push_files / create_or_update_file / delete_file that would run with the app
    // token is written by our own commit code instead - GitHub would sign it (commit-signing.mjs).
    if (method === "tools/call" && params && officialCommitRoute) {
      const routed = await officialCommitRoute(params.name, params.arguments || {});
      if (routed) return { jsonrpc: "2.0", id, result: routed };
    }
    if (method === "tools/call" && params && routeHosted) {
      try {
        return await remote.call(msg);
      } catch (e) {
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${failText(params.name, failureMessage(e))}` }], isError: true } };
      }
    }
    // #111: a ref-moving official write refused because GitHub served a stale branch head is repeated (ref-retry.mjs).
    const out = await callWithRefRetry((m) => callOfficialImpl(gmsUrl, token, m), msg);
    // Bug hunt 2026-12-10 (live): official tools answered raw API lines like "PUT https://api.github.com/repos/o/r/pulls/
    // 99999/merge: 404 Not Found []". Own tools already name what is missing; official 404s now get the same (at most
    // two reads, only after a 404). GitHub's line is kept at the end. create_branch's `branch` is the NEW name, so only
    // its from_branch is checked.
    if (method === "tools/call" && params && explainNotFound && out && out.result && out.result.isError) {
      const c = Array.isArray(out.result.content) ? out.result.content[0] : null;
      const text = c && typeof c.text === "string" ? c.text : "";
      if (/\b404 Not Found\b/.test(text)) {
        const a = params.arguments || {};
        const str = (v) => (typeof v === "string" && v ? v : null);
        const ea = { owner: a.owner, repo: a.repo, ref: str(a.ref) || str(a.sha) || str(a.from_branch) || (params.name === "create_branch" ? null : str(a.branch)),
          issue_number: a.issue_number ?? a.issueNumber ?? a.pullNumber ?? a.pull_number };
        try {
          const e = await explainNotFound(ea);
          if (e) c.text = `${failText(params.name, failureMessage(e))} (GitHub: ${text.slice(0, 300)})`;
        } catch { /* keep GitHub's text */ }
      }
    }
    if (method === "tools/call" && params && params.name === "merge_pull_request" && checkMerge && out && out.result && out.result.isError) {
      const c = Array.isArray(out.result.content) ? out.result.content[0] : null;
      const text = c && typeof c.text === "string" ? c.text : "";
      const st = /: (5\d\d)\b/.exec(text);
      const a = params.arguments || {};
      const n = Number(a.pullNumber ?? a.pull_number);
      if (st && typeof a.owner === "string" && typeof a.repo === "string" && Number.isInteger(n) && n > 0) {
        try {
          if (mergeCheckDelayMs > 0) await new Promise((r) => setTimeout(r, mergeCheckDelayMs));
          const p = await checkMerge(a.owner, a.repo, n);
          if (p && p.merged) {
            out.result = { content: [{ type: "text", text: JSON.stringify({ sha: p.merge_commit_sha, merged: true, message: "Pull Request successfully merged",
              note: `GitHub answered ${st[1]}, but reading the pull request afterwards shows it IS merged - do not merge again.` }) }] };
          } else if (p) {
            c.text = `${text} - checked afterwards: #${n} is NOT merged (state ${p.state}); nothing was changed. GitHub had a short server error: repeat the merge in a minute${p.head_sha ? ` (pass expectedHeadSha ${p.head_sha} to be safe)` : ""}.`;
          }
        } catch { /* keep GitHub's text */ }
      }
    }
    if (method === "tools/call" && params && out && out.error && out.error.code === -32602 && /^unknown tool/i.test(String(out.error.message || ""))) {
      const names = [...((state.officialTools || []).map((t) => t.name)), ...CUSTOM_TOOLS.map((t) => t.name), ...state.remoteNames];
      const near = closestNames(params.name, names);
      out.error.message = `${out.error.message}${near.length ? `; did you mean ${near.join(", ")}?` : ""} (github {find: "words"} searches every tool)`;
    }
    return out;
  }

  return {
    state,
    // Same custom dispatch map and current local + hosted discovery as tools/list.
    // Missing discovery is not evidence that an official tool exists.
    hasTool(name) {
      return custom.has(name) || !!state.officialTools?.some(t=>t.name===name);
    },
    refreshDiscovery(local) { routes.refresh(local); },
    async http(req, res) {
      const send = (status, obj) => {
        const retry=obj?.result?.isError && obj.result._meta?.retry_after_s;
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store",
          ...(Number.isSafeInteger(retry)&&retry>0?{'retry-after':String(retry)}:{}) });
        // Includes returned (not thrown) official/hosted failures and nested
        // partial-write diagnostics. Never rewrite a successful file payload.
        const failed=obj?.result?.isError || obj?.error;
        function scrub(key,value){
          if(this===obj && key==='id')return value;
          return typeof value==='string'?hideRoots(value):value;
        }
        res.end(obj === undefined ? '' : JSON.stringify(obj,failed?scrub:null));
      };
      if (!keyEqual(req.headers["x-runner-key"] || "", runnerKey)) return send(401, { error: "unauthorized" });
      const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
      if (req.method === "GET" && url === "/status") {
        return send(200, { idle_seconds: Math.round((Date.now() - state.last) / 1000), requests: state.requests, hosted: state.remoteNote, ...(extraStatus ? extraStatus(req.headers['x-mcp-admin-rate']==='1') : {}) });
      }
      if (url !== "/mcp" || req.method !== "POST") return send(405, { error: "POST /mcp only" });
      state.last = Date.now();
      state.requests++;
      const tooLarge = () => {
        // Do not destroy the socket before the 413 can be flushed.
        res.setHeader?.('connection', 'close');
        send(413, { error: 'MCP request too large' });
        req.resume?.();
      };
      if (Number(req.headers['content-length']) > maxBytes) return tooLarge();
      const chunks = [];
      let bytes = 0;
      for await (const c of req.iterator?.({destroyOnReturn:false}) ?? req) {
        bytes += Buffer.byteLength(c);
        if (bytes > maxBytes) return tooLarge();
        chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
      }
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
      if (!msg || typeof msg.method !== "string") return send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      if (msg.id === undefined || msg.id === null) return send(202);
      try {
        // Also fence writes outside pool.fetch (official, hosted, git, App,
        // CLI), even when their outcome is ambiguous.
        let fence=false;
        if (invalidateReads && msg.method==='tools/call') {
          try { fence=effectOf(msg.params?.name,msg.params?.arguments)!=='read'; }
          catch { fence=true; }
        }
        if (fence) invalidateReads();
        let out;
        try { out=await handle(msg); }
        finally { if (fence) invalidateReads(); }
        state.last = Date.now();
        return send(200, out);
      } catch (e) {
        return send(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: failureMessage(e).slice(0, 300) } });
      }
    },
  };
}

// ---------- main ----------
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runnerKey = process.env.RUNNER_KEY;
  const token = process.env.MCP_GH_PAT;
  if (!runnerKey || runnerKey.trim().length < 16 || !token) {
    console.error("RUNNER_KEY (>= 16 chars after trimming) and MCP_GH_PAT are required");
    process.exit(1);
  }
  const gh = makeGh(token);
  const remote = process.env.REMOTE_MCP_URL === "off" ? null : makeRemote({ token });
  const h = createHandler({ runnerKey, token, gmsUrl: process.env.GMS_URL || "http://127.0.0.1:8082/", tools: makeTools({ gh }), remote, officialWriteGuard: makeOfficialWriteGuard(gh) });
  const port = Number(process.env.PORT || 8090);
  http.createServer((req, res) => { h.http(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} }); })
    .listen(port, "127.0.0.1", () => console.log(`custom GitHub MCP runner listening on 127.0.0.1:${port}`));
}
