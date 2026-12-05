// Per-call context set by the Worker (TODO #122): the runner trusts these headers only on requests that carry the
// runner key (the Worker builds them; a client's own headers are never forwarded). Local mode builds its own headers
// and never sets them, so there the defaults apply.
//   x-mcp-workflows: 1  -> this connection may write .github/workflows/ for this call (admin page -> workflows).
// Read through AsyncLocalStorage, so deep guards (checkWritePath, git_push) need no extra arguments.
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage();

export function contextFromHeaders(headers = {}) {
  return { workflows: String(headers["x-mcp-workflows"] || "") === "1" };
}

// Wraps an http-style handler so everything it runs sees the context of its own request.
export function withCallContext(handler) {
  return (req, res) => als.run(contextFromHeaders(req.headers || {}), () => handler(req, res));
}

// For tests and direct calls.
export function runWithContext(ctx, fn) {
  return als.run({ workflows: false, ...ctx }, fn);
}

export function workflowsAllowed() {
  const s = als.getStore();
  return !!(s && s.workflows);
}

export const WORKFLOW_DIR_RE = /^\.github\/workflows\//i;
export const WORKFLOWS_OFF_TEXT = "workflow files are off limits for this connection (owner: admin page -> workflows)";
