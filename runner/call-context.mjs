// Per-call context set by the Worker (TODO #122): the runner trusts these headers only on requests that carry the
// runner key (the Worker builds them; a client's own headers are never forwarded). Local mode builds its own headers
// and never sets them, so there the defaults apply.
//   x-mcp-workflows: 1  -> this connection may write .github/workflows/ for this call (admin page -> workflows).
//   x-mcp-code-guard: owner/repo:dir,dir;... | off -> G8: server code folders guarded like workflow files (Worker
//     admin page -> code guard; absent = env CODE_GUARD, else <GITHUB_REPOSITORY>:runner,scripts,worker).
//   x-mcp-tokens: * | - | a,b -> extra GitHub tokens this connection may use (#131; absent = no Worker = local mode).
//   x-mcp-token-choice: user | reserve -> set by runner/token-choice.mjs from the call's `token` argument (#152).
//   x-mcp-token-pin: user | reserve | auto -> the owner's pin for this connection (#152, Worker).
//   x-mcp-token-access: * | - | main,reserve -> which of the server's own tokens this connection may use (#155,
//     Worker; extra tokens are named in x-mcp-tokens). Absent = all (local mode, older Workers).
// Read through AsyncLocalStorage, so deep guards (checkWritePath, git_push) need no extra arguments.
//   x-mcp-deny-paths: <encodeURIComponent(JSON array)> -> the connection's protected paths (TODO 376b, deny-paths.mjs).
//   x-mcp-copy-guard: 1 -> forks / template copies / fork syncs refused (2026-12-15, copy_needs_workflows option).
//   x-mcp-read-only: 1 -> a read-only connection (2026-12-15): extra tokens are used for reads only and extra Apps
//     mint read-only installation tokens (second layer behind the Worker's own read-only check).
import { TIERS,toolVisible } from '../worker/src/profiles.js';
import { AsyncLocalStorage } from "node:async_hooks";
import { parseFullAppHeader } from "../worker/src/full-app.js";
import { DENY_PATHS_HEADER, parseDenyPaths, deniedBy, deniedText } from "./deny-paths.mjs";

const als = new AsyncLocalStorage();
export const TOKEN_CHOICE_HEADER = "x-mcp-token-choice";
export const TOKEN_PIN_HEADER = "x-mcp-token-pin";
export const TOKEN_ACCESS_HEADER = "x-mcp-token-access";
const ALL_ACCESS = Object.freeze({ main: true, reserve: true });
// "*" / absent -> both; "-" -> neither; else the listed ones ("main", "reserve").
export function parseTokenAccess(v) {
  if (typeof v !== "string") return ALL_ACCESS;
  const t = v.trim().toLowerCase();
  if (t === "" || t === "*") return ALL_ACCESS;
  const l = t === "-" ? [] : t.split(",").map((x) => x.trim());
  return { main: l.includes("main"), reserve: l.includes("reserve") };
}

function rateScope(headers){
  const raw=headers['x-mcp-rate-scope'];
  const pin=headers[TOKEN_PIN_HEADER];
  if(typeof raw!=='string'||raw.length>8192||!['user','reserve','auto'].includes(pin)||
     !headers[TOKEN_ACCESS_HEADER]||!headers['x-mcp-tokens'])return null;
  try{
    const {repos,fullApp}=JSON.parse(decodeURIComponent(raw));
    if(!Array.isArray(repos)||!repos.length||!repos.every(row=>Array.isArray(row)&&row.every(p=>typeof p==='string'&&p.length)))return null;
    return {repos,pin,fullApp};
  }catch{return null;}
}
function toolScope(raw) {
  if(typeof raw!=='string'||raw.length>8192)return null;
  try {
    const {rules,fullApp}=JSON.parse(decodeURIComponent(raw));
    const patterns=v=>Array.isArray(v)&&v.every(s=>typeof s==='string');
    if(!Array.isArray(rules)||!rules.length||!rules.every(p=>TIERS.includes(p.tier)&&
      patterns(p.allow_tools)&&patterns(p.deny_tools))||typeof fullApp!=='boolean')return null;
    return {rules,fullApp};
  } catch {return null}
}
export function visibleOwnTools(names){
  const ctx=als.getStore();
  if(ctx?.infoOwner)return names;
  if(!ctx?.toolScopes?.length)return [];
  return names.filter(name=>ctx.toolScopes.every(scope=>scope &&
    (name!=='full_app'||scope.fullApp) && scope.rules.every(p=>toolVisible(p,name))));
}

export function contextFromHeaders(headers = {}) {
  const id=headers['x-mcp-conn'];
  const connectionId=typeof id==='string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(id) ? id : null;
  const t = headers["x-mcp-tokens"];
  let tokens = null;
  if (typeof t === "string") {
    const v = t.trim();
    tokens = v === "*" ? "*" : v === "-" || v === "" ? [] : v.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 50);
  }
  const c = String(headers[TOKEN_CHOICE_HEADER] || "").trim().toLowerCase();
  const cg = headers[CODE_GUARD_HEADER];
  return { workflows: String(headers["x-mcp-workflows"] || "") === "1", ...(typeof cg === "string" ? { codeGuard: parseCodeGuard(cg) } : {}), tokens, tokenChoice: c === "user" || c === "reserve" ? c : "auto",
    connectionId, infoOwner: !!connectionId && headers['x-mcp-info-owner'] === '1',
    ...(connectionId && headers['x-mcp-tool-scope'] ? {toolScopes:[
      toolScope(headers['x-mcp-tool-scope']),
      ...(headers['x-mcp-machine-scope']===undefined?[]:[toolScope(headers['x-mcp-machine-scope'])])
    ]}:{}),
    ...(connectionId && headers['x-mcp-rate-scope']?{rateScope:rateScope(headers)}:{}),
    ...(headers['x-mcp-branch-limited'] !== undefined ? { branchLimited:true } : {}),
    access: parseTokenAccess(headers[TOKEN_ACCESS_HEADER]), denyPaths: parseDenyPaths(headers[DENY_PATHS_HEADER]),
    readOnly: String(headers["x-mcp-read-only"] || "") === "1", copyGuard: String(headers["x-mcp-copy-guard"] || "") === "1", fullApp: parseFullAppHeader(headers["x-mcp-full-app"]) };
}

export const infoOwner = () => als.getStore()?.infoOwner === true;
export const infoScope = () => als.getStore()?.rateScope ?? null;

// Only direct, in-process calls have this private identity. Every transport
// context explicitly carries either a validated identity or null (fail closed).
const directGitConnection=Symbol('direct Git client');
export function gitConnection() {
  const ctx=als.getStore();
  return ctx && Object.hasOwn(ctx,'connectionId') ? ctx.connectionId : directGitConnection;
}

// Wraps an http-style handler so everything it runs sees the context of its own request.
export function withCallContext(handler) {
  return (req, res) => als.run({ ...contextFromHeaders(req.headers || {}), requests: {},
    deadline:Number(req.headers?.['x-mcp-deadline-ms']) || req.queueDeadline || Date.now()+110000,
    disconnect:req.queueSignal }, () => handler(req, res));
}
export function pacingContext() {
  const {deadline,disconnect}=als.getStore() || {};
  return {deadline,disconnect};
}

// For tests and direct calls.
export function runWithContext(ctx, fn) {
  return als.run({ workflows: false, tokens: null, tokenChoice: "auto", access: ALL_ACCESS, ...ctx }, fn);
}

// #157: GitHub calls the server makes for itself (audit log, labels, guards) run tagged with their area, so the token
// pool can apply INTERNAL_TOKEN. inherit=true keeps the caller's limits (labels / guards act for that call);
// inherit=false starts clean (the audit log is the server's own business, not the connection's).
export function runInternal(area, fn, { inherit = true } = {}) {
  const base = inherit ? als.getStore() : null;
  if (base && !base.usedTokens) base.usedTokens = []; // shared array: tokens used inside still reach the call's audit line
  if (base && !base.requests) base.requests = {}; // #160: shared too, so their GitHub requests count for the call
  return als.run({ workflows: false, tokens: null, tokenChoice: "auto", access: ALL_ACCESS, ...(base || {}), internal: area }, fn);
}
// A gh(method, path, ...) client whose every call runs as internal `area` (idempotent: wrapping twice is harmless).
export function internalGh(area, gh, opts) {
  if (!gh || gh.__internal === area) return gh;
  const w = (...a) => runInternal(area, () => gh(...a), opts);
  w.__internal = area;
  return w;
}
export function internalArea() {
  const s = als.getStore();
  return s && s.internal ? s.internal : null;
}

// #131: extra tokens this call actually ran with (names), for its audit line.
export function noteExtraTokenUsed(name) {
  const s = als.getStore();
  if (!s || !name) return;
  if (!s.usedTokens) s.usedTokens = [];
  if (!s.usedTokens.includes(name)) s.usedTokens.push(name);
}
// usage batch 2 (2026-12-15): highest full_app risk level this call ran (1-5), for its audit line (full_app risk history).
export function noteRisk(n) {
  const s = als.getStore();
  if (!s || !Number.isInteger(n) || n < 1 || n > 5) return;
  s.risk = Math.max(s.risk || 0, n);
}
export function callRisk() {
  const s = als.getStore();
  return s && s.risk ? s.risk : 0;
}
export function extraTokensUsed() {
  const s = als.getStore();
  return s && Array.isArray(s.usedTokens) ? [...s.usedTokens] : [];
}

// #160 (usage page): GitHub requests by token source name ("primary", "app", an extra token's name; "<name>/mcp" =
// one call to the hosted official server, whose own API calls are not visible here). Inside a tool call they count
// for that call (its audit line gets src + gh). Work outside any call (audit flush, background) counts per internal
// area until the audit log takes it (takeInternalRequests). Names only, never tokens.
const internalTally = new Map(); // "<area>\u0000<source>" -> count
const INTERNAL_TALLY_MAX = 500;
export function noteRequest(name) {
  if (!name) return;
  const s = als.getStore();
  if (s && s.requests) { s.requests[name] = (s.requests[name] || 0) + 1; return; }
  const k = `${(s && s.internal) || "other"}\u0000${name}`;
  if (!internalTally.has(k) && internalTally.size >= INTERNAL_TALLY_MAX) return;
  internalTally.set(k, (internalTally.get(k) || 0) + 1);
}
export function callRequests() {
  const s = als.getStore();
  return s && s.requests ? { ...s.requests } : {};
}
// "primary=3,app=1" (sorted by name) and the total.
export function requestSummary(r) {
  const e = Object.entries(r || {}).filter(([, n]) => n > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { src: e.map(([k, n]) => `${k}=${n}`).join(","), gh: e.reduce((t, [, n]) => t + n, 0) };
}
// Returns and clears the outside-a-call tally: [{ area, requests: { source: n } }].
export function takeInternalRequests() {
  const by = new Map();
  for (const [k, n] of internalTally) {
    const [area, src] = k.split("\u0000");
    if (!by.has(area)) by.set(area, {});
    by.get(area)[src] = n;
  }
  internalTally.clear();
  return [...by].map(([area, requests]) => ({ area, requests }));
}

// 2026-12-15: true when the Worker marked this call's connection read-only.
// 2026-12-15 full_app: { app, policy, readOnly } from the Worker's x-mcp-full-app, or null (switched off / not allowed).
export function fullAppNow() {
  const s = als.getStore();
  return (s && s.fullApp) || null;
}
export function readOnlyNow() {
  const s = als.getStore();
  return !!(s && s.readOnly);
}

// Extra tokens this call may use: "*" (all), [names], or null (no context / no Worker header).
export function allowedExtraTokens() {
  const s = als.getStore();
  return s && s.tokens !== undefined ? s.tokens : null;
}

// #152: the identity this call asked for: "auto" (default, also outside any call), "user" or "reserve".
export function tokenChoice() {
  const s = als.getStore();
  return s && (s.tokenChoice === "user" || s.tokenChoice === "reserve") ? s.tokenChoice : "auto";
}

// #155: may this call use the main token / the reserve? { main, reserve } (both true outside a Worker call).
export function tokenAccess() {
  const s = als.getStore();
  return s && s.access ? s.access : ALL_ACCESS;
}

// Commit signing (commit-signing.mjs): a call with `signed: true` runs inside runSigned; its bot commits are left for
// GitHub to sign. Everything else stays as the caller's context.
export function runSigned(fn) {
  const s = als.getStore();
  return als.run({ workflows: false, tokens: null, tokenChoice: "auto", access: ALL_ACCESS, ...(s || {}), sign: true }, fn);
}
export function commitSigningRequested() {
  const s = als.getStore();
  return !!(s && s.sign === true);
}

export function workflowsAllowed() {
  const s = als.getStore();
  return !!(s && s.workflows);
}

export const WORKFLOW_DIR_RE = /^\.github\/workflows\//i;
export const WORKFLOWS_OFF_TEXT = "workflow files are off limits for this connection (owner: admin page -> workflows)";

// ---- G8 (owner yes 2026-12-14): server code guarded like workflow files ----
// runner.yml runs runner/run.sh and scripts/*.sh of the server's own repository with every secret, and the Worker is
// deployed from worker/. So in the repositories named here, these top-level folders follow the SAME rule as
// .github/workflows/: only a connection allowed to write workflows (admin page -> workflows) may change them, and the
// admin page's one-click "Lock code" refuses them (and workflows) for EVERY connection. Spec: "owner/repo:dir,dir;..."
// (top-level folder names, case-insensitive), "off" = nothing extra. The Worker sends its setting per call
// (x-mcp-code-guard); without it the runner uses env CODE_GUARD, else <GITHUB_REPOSITORY>:runner,scripts,worker.
export const CODE_GUARD_HEADER = "x-mcp-code-guard";
export const DEFAULT_CODE_DIRS = ["runner", "scripts", "worker"];
const CG_REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const CG_DIR_RE = /^[A-Za-z0-9._-]{1,100}$/;
// -> Map("owner/repo" lower-case -> Set(dirs lower-case)); bad entries are dropped (a typo must not unguard the rest).
export function parseCodeGuard(spec) {
  const out = new Map();
  const t = String(spec ?? "").trim();
  if (!t || /^(off|none|-)$/i.test(t)) return out;
  for (const part of t.split(";").slice(0, 50)) {
    const i = part.indexOf(":");
    const repo = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
    if (!CG_REPO_RE.test(repo)) continue;
    const dirs = (i < 0 ? DEFAULT_CODE_DIRS.join(",") : part.slice(i + 1)).split(",").map((d) => d.trim().replace(/\/+$/, "").toLowerCase())
      .filter((d) => CG_DIR_RE.test(d) && d !== "." && d !== "..").slice(0, 50);
    if (dirs.length) out.set(repo, new Set([...(out.get(repo) || []), ...dirs]));
  }
  return out;
}
export function defaultCodeGuardSpec(env = process.env) {
  if (typeof env.CODE_GUARD === "string" && env.CODE_GUARD.trim()) return env.CODE_GUARD;
  return env.GITHUB_REPOSITORY ? `${env.GITHUB_REPOSITORY}:${DEFAULT_CODE_DIRS.join(",")}` : "off";
}
let envGuard = null;
export function _resetCodeGuard() { envGuard = null; }
export function codeGuard() {
  const s = als.getStore();
  if (s && s.codeGuard instanceof Map) return s.codeGuard;
  if (!envGuard) envGuard = parseCodeGuard(defaultCodeGuardSpec());
  return envGuard;
}
// The guarded server-code folder `p` falls in for owner/repo, or null.
export function guardedCodeDir(owner, repo, p) {
  if (!owner || !repo || typeof p !== "string") return null;
  const dirs = codeGuard().get(`${owner}/${repo}`.toLowerCase());
  if (!dirs) return null;
  const top = p.replace(/^\/+/, "").split("/")[0].toLowerCase();
  return dirs.has(top) && p.includes("/") ? top : null;
}
// Workflow file OR guarded server code (G8): refused unless this call may write workflows.
export function isGuardedPath(owner, repo, p) {
  return WORKFLOW_DIR_RE.test(String(p || "")) || !!guardedCodeDir(owner, repo, p);
}
export function guardedText(owner, repo, p) {
  const d = guardedCodeDir(owner, repo, p);
  return d ? `${d}/ of ${owner}/${repo} is server code, guarded like workflow files (${WORKFLOWS_OFF_TEXT}; admin page -> code guard)` : WORKFLOWS_OFF_TEXT;
}

// TODO 376b: this call's protected paths (from the Worker; [] outside a call / local mode).
export function denyPaths() {
  const s = als.getStore();
  return s && Array.isArray(s.denyPaths) ? s.denyPaths : [];
}
export function hasDenyPaths() { return denyPaths().length > 0; }
// Refusal text when p is protected for this call, else null.
export function deniedPathOf(p) {
  const by = deniedBy(denyPaths(), p);
  return by ? deniedText(p, by) : null;
}
// Throws when p is protected for this call.
export function checkDenyPath(p) {
  const by = deniedBy(denyPaths(), p);
  if (by) throw new Error(deniedText(p, by));
}
// 2026-12-15 copy_needs_workflows (x-mcp-copy-guard: 1 from the Worker): forks, repositories made from a template and
// fork syncs copy another repository's files in (workflow files included) without naming them. Refusal text or null.
export function copyWriteRefusal(what) {
  const s = als.getStore();
  return s && s.copyGuard ? `${what} is refused: it copies another repository's files in (workflow files included) without naming them, and this connection has "copies need workflow writes" on; it needs workflow writes ON (owner: admin page -> connection -> workflows). Nothing was changed` : null;
}
// Refusal text for a write that changes files it does not name (git push, ref moves, merges); null when allowed.
export const branchLimited = () => !!als.getStore()?.branchLimited;
export function uncheckableWriteRefusal(what) {
  return hasDenyPaths() ? `${what} is refused: this connection has protected paths, and it changes files it does not name, so they can't be checked file by file; use the file tools (admin page -> protected paths). Nothing was changed` : null;
}
