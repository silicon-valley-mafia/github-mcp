// Per-call context set by the Worker (TODO #122): the runner trusts these headers only on requests that carry the
// runner key (the Worker builds them; a client's own headers are never forwarded). Local mode builds its own headers
// and never sets them, so there the defaults apply.
//   x-mcp-workflows: 1  -> this connection may write .github/workflows/ for this call (admin page -> workflows).
//   x-mcp-tokens: * | - | a,b -> extra GitHub tokens this connection may use (#131; absent = no Worker = local mode).
//   x-mcp-token-choice: user | reserve -> set by runner/token-choice.mjs from the call's `token` argument (#152).
//   x-mcp-token-pin: user | reserve | auto -> the owner's pin for this connection (#152, Worker).
//   x-mcp-token-access: * | - | main,reserve -> which of the server's own tokens this connection may use (#155,
//     Worker; extra tokens are named in x-mcp-tokens). Absent = all (local mode, older Workers).
// Read through AsyncLocalStorage, so deep guards (checkWritePath, git_push) need no extra arguments.
import { AsyncLocalStorage } from "node:async_hooks";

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

export function contextFromHeaders(headers = {}) {
  const t = headers["x-mcp-tokens"];
  let tokens = null;
  if (typeof t === "string") {
    const v = t.trim();
    tokens = v === "*" ? "*" : v === "-" || v === "" ? [] : v.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 50);
  }
  const c = String(headers[TOKEN_CHOICE_HEADER] || "").trim().toLowerCase();
  return { workflows: String(headers["x-mcp-workflows"] || "") === "1", tokens, tokenChoice: c === "user" || c === "reserve" ? c : "auto",
    access: parseTokenAccess(headers[TOKEN_ACCESS_HEADER]) };
}

// Wraps an http-style handler so everything it runs sees the context of its own request.
export function withCallContext(handler) {
  return (req, res) => als.run(contextFromHeaders(req.headers || {}), () => handler(req, res));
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
export function extraTokensUsed() {
  const s = als.getStore();
  return s && Array.isArray(s.usedTokens) ? [...s.usedTokens] : [];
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

export function workflowsAllowed() {
  const s = als.getStore();
  return !!(s && s.workflows);
}

export const WORKFLOW_DIR_RE = /^\.github\/workflows\//i;
export const WORKFLOWS_OFF_TEXT = "workflow files are off limits for this connection (owner: admin page -> workflows)";
