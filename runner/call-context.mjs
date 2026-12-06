// Per-call context set by the Worker (TODO #122): the runner trusts these headers only on requests that carry the
// runner key (the Worker builds them; a client's own headers are never forwarded). Local mode builds its own headers
// and never sets them, so there the defaults apply.
//   x-mcp-workflows: 1  -> this connection may write .github/workflows/ for this call (admin page -> workflows).
//   x-mcp-tokens: * | - | a,b -> extra GitHub tokens this connection may use (#131; absent = no Worker = local mode).
// Read through AsyncLocalStorage, so deep guards (checkWritePath, git_push) need no extra arguments.
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage();

export function contextFromHeaders(headers = {}) {
  const t = headers["x-mcp-tokens"];
  let tokens = null;
  if (typeof t === "string") {
    const v = t.trim();
    tokens = v === "*" ? "*" : v === "-" || v === "" ? [] : v.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).slice(0, 50);
  }
  return { workflows: String(headers["x-mcp-workflows"] || "") === "1", tokens };
}

// Wraps an http-style handler so everything it runs sees the context of its own request.
export function withCallContext(handler) {
  return (req, res) => als.run(contextFromHeaders(req.headers || {}), () => handler(req, res));
}

// For tests and direct calls.
export function runWithContext(ctx, fn) {
  return als.run({ workflows: false, tokens: null, ...ctx }, fn);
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

export function workflowsAllowed() {
  const s = als.getStore();
  return !!(s && s.workflows);
}

export const WORKFLOW_DIR_RE = /^\.github\/workflows\//i;
export const WORKFLOWS_OFF_TEXT = "workflow files are off limits for this connection (owner: admin page -> workflows)";
