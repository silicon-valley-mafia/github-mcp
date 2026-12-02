// custom GitHub MCP - `github_api`: one tool for any GitHub REST or GraphQL call (TODO-6 #94a).
// Covers what neither the official tools nor our own tools do (releases, webhooks, deployments, branch protection,
// Actions variables, ...). The Worker judges every call by its arguments (worker/src/profiles.js parseApiCall:
// GET/HEAD and GraphQL queries = read, POST/PUT/PATCH and GraphQL mutations = write, DELETE and .../transfer =
// destructive; optional per-connection "METHOD path" API rules). This runner side adds the server-wide guards:
//   * only api.github.com (paths only, never a full URL), no traversal or encoded separators;
//   * /repos/OWNER/... and /orgs/OWNER/... must name an owner in ALLOWED_OWNERS (reads too, like our other tools);
//   * account-wide writes only to a short list (/user/repos, /gists, /notifications, /markdown);
//   * GraphQL mutations only when the variable API_GRAPHQL_WRITES=on (their target owner can't be checked here);
//   * no writes to .github/workflows through the contents API (same rule as our file tools).
// Extras: query object, JSON body, accept (raw / diff / patch media types), all_pages + max_items for list GETs,
// verbosity (full | lean | minimal, shared with verbosity.mjs). The reply budget (shaping.mjs) still applies.
import { parseApiCall } from "../worker/src/profiles.js";
import { LEVELS, slim } from "./verbosity.mjs";

export const GLOBAL_WRITES = ["/user/repos", "/gists", "/notifications", "/markdown"];
const ACCEPT_RE = /^(application\/vnd\.github(\.[a-z0-9-]+)*(\+json)?|application\/json|application\/vnd\.github\.(raw|diff|patch|html|sha|text)(\+json)?)$/i;
const MAX_PAGES = 20;

export const GITHUB_API_TOOL = {
  name: "github_api",
  description:
    "Call any GitHub REST endpoint (method + path) or GraphQL (graphql + variables) with this server's token, for " +
    "things no other tool covers: releases, webhooks, deployments/environments, branch protection, Actions " +
    "variables, collaborators, milestones, commit statuses, compare, merges... Paths only (e.g. " +
    "/repos/OWNER/REPO/releases), never full URLs. GET/HEAD and GraphQL queries are reads; POST/PUT/PATCH are " +
    "writes; DELETE is destructive - this connection's permission level decides. /repos and /orgs paths must " +
    "belong to an allowed owner. Use all_pages for long GET lists.",
  inputSchema: {
    type: "object",
    properties: {
      method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"], description: "HTTP method (default GET)" },
      path: { type: "string", description: "REST path starting with /, e.g. /repos/OWNER/REPO/releases" },
      query: { type: "object", description: "Query parameters (string / number / boolean values), e.g. {\"per_page\": 100, \"state\": \"open\"}" },
      body: { type: "object", description: "JSON request body for POST / PUT / PATCH / DELETE" },
      accept: { type: "string", description: "Optional media type, e.g. application/vnd.github.raw+json or application/vnd.github.diff" },
      graphql: { type: "string", description: "A GraphQL document (instead of method + path). Mutations need API_GRAPHQL_WRITES=on on the server." },
      variables: { type: "object", description: "GraphQL variables" },
      all_pages: { type: "boolean", description: "GET only: follow page=1,2,... and merge list results in whole pages (max_items, at most 20 pages); _auto_paging.next_page continues" },
      max_items: { type: "integer", minimum: 1, maximum: 5000, description: "With all_pages: stop after this many items (default 1000)" },
      verbosity: { type: "string", enum: LEVELS, description: "full (default) | lean: no API links, users -> login, repos -> full_name | minimal: lean + long text cut" },
    },
    additionalProperties: false,
  },
};

const allowedOwners = (env) => String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean).map((a) => a.toLowerCase());

// Server-wide checks on a parsed call. Returns an error message or null.
export function guard(call, args, env = process.env) {
  if (call.error) return call.error;
  if (call.graphql) {
    if (call.write && String(env.API_GRAPHQL_WRITES || "").toLowerCase() !== "on") {
      return "GraphQL mutations are off on this server (variable API_GRAPHQL_WRITES=on turns them on); use a REST path, which is checked against ALLOWED_OWNERS";
    }
    return null;
  }
  const allowed = allowedOwners(env);
  if (call.scope === "repo" || call.scope === "org") {
    if (!allowed.length) return "ALLOWED_OWNERS is not set; github_api refuses /repos and /orgs paths";
    if (!/^[A-Za-z0-9-]{1,39}$/.test(call.owner) || !allowed.includes(call.owner.toLowerCase())) {
      return `owner "${call.owner}" is not allowed (ALLOWED_OWNERS: ${allowed.join(", ")})`;
    }
    if (call.scope === "repo" && !/^[A-Za-z0-9._-]{1,100}$/.test(call.repo)) return "bad repository name in path";
  }
  if (call.write && call.scope === "global" && !GLOBAL_WRITES.some((p) => call.path === p || call.path.startsWith(`${p}/`))) {
    return `account-wide writes are limited to ${GLOBAL_WRITES.join(", ")}; use a /repos/OWNER/REPO/... path`;
  }
  if (call.write && call.scope === "repo") {
    const m = /^\/repos\/[^/]+\/[^/]+\/contents\/(.*)$/.exec(call.path);
    if (m) {
      const p = decodeURIComponent(m[1]).toLowerCase();
      if (p.startsWith(".github/workflows/") || p === ".git" || p.startsWith(".git/")) return "writes to .github/workflows or .git are off limits";
    }
  }
  if (args.accept !== undefined && !(typeof args.accept === "string" && ACCEPT_RE.test(args.accept))) {
    return "accept must be a GitHub media type such as application/vnd.github.raw+json, application/vnd.github.diff or application/json";
  }
  if (args.query !== undefined && (typeof args.query !== "object" || args.query === null || Array.isArray(args.query) ||
    Object.values(args.query).some((v) => !["string", "number", "boolean"].includes(typeof v)))) {
    return "query must be an object of string / number / boolean values";
  }
  if (args.body !== undefined && (args.body === null || typeof args.body !== "object")) return "body must be a JSON object or array";
  if (args.body !== undefined && (call.method === "GET" || call.method === "HEAD")) return "GET / HEAD take no body; use query";
  if (args.all_pages && call.method !== "GET") return "all_pages works with GET only";
  if (args.verbosity !== undefined && !LEVELS.includes(String(args.verbosity).toLowerCase())) return `verbosity must be one of ${LEVELS.join(", ")}`;
  return null;
}

function withQuery(path, query) {
  const [base, q0] = path.split("?");
  const sp = new URLSearchParams(q0 || "");
  for (const [k, v] of Object.entries(query || {})) sp.set(k, String(v));
  const s = sp.toString();
  return s ? `${base}?${s}` : base;
}

// The list inside a GET reply: the reply itself, or its single array property ({total_count, items} etc.).
function listOf(data) {
  if (Array.isArray(data)) return { key: null, items: data };
  if (data && typeof data === "object") {
    const keys = Object.keys(data).filter((k) => Array.isArray(data[k]));
    if (keys.length === 1) return { key: keys[0], items: data[keys[0]] };
  }
  return null;
}

export function makeGithubApi({ gh, env = process.env }) {
  const stats = { calls: 0, refused: 0, pages: 0 };
  async function github_api(args = {}) {
    const call = parseApiCall(args);
    const why = guard(call, args, env);
    if (why) { stats.refused++; throw new Error(`github_api: ${why}. Nothing was read or changed.`); }
    stats.calls++;
    const level = args.verbosity === undefined ? "full" : String(args.verbosity).toLowerCase();
    const opts = args.accept ? { accept: args.accept } : {};
    if (call.graphql) {
      const r = await gh("POST", "/graphql", { query: args.graphql, variables: args.variables || {} }, opts);
      const d = r.data || {};
      if (Array.isArray(d.errors) && d.errors.length && !d.data) {
        throw new Error(`github_api: GraphQL error: ${d.errors.map((e) => e && e.message).filter(Boolean).join("; ").slice(0, 500)}`);
      }
      return { status: r.status, graphql: call.write ? "mutation" : "query", data: slim(d.data ?? d, level), ...(d.errors ? { errors: d.errors } : {}) };
    }
    const query = { ...(args.query || {}) };
    if (!args.all_pages) {
      const r = await gh(call.method, withQuery(args.path, query), args.body, opts);
      return { status: r.status, method: call.method, path: call.path, data: slim(r.data, level) };
    }
    const per = Math.min(100, Math.max(1, Number(query.per_page) || 100));
    const max = Math.min(5000, Math.max(1, Number(args.max_items) || 1000));
    let page = Math.max(1, Number(query.page) || 1);
    let merged = null, key = null, items = [], pages = 0, next = null, stopped = "end";
    for (;;) {
      const r = await gh("GET", withQuery(args.path, { ...query, per_page: per, page }), undefined, opts);
      stats.pages++; pages++;
      const l = listOf(r.data);
      if (!l) { if (pages === 1) return { status: r.status, method: "GET", path: call.path, data: slim(r.data, level), note: "not a list reply; all_pages ignored" }; break; }
      if (pages === 1) { merged = r.data; key = l.key; }
      items.push(...l.items);
      if (l.items.length < per) break; // a short page is the last one
      // Whole pages only, so next_page continues exactly where this reply ends (may pass max_items by < 1 page).
      if (items.length >= max) { next = page + 1; stopped = "max_items"; break; }
      if (pages >= MAX_PAGES) { next = page + 1; stopped = "max_pages"; break; }
      page++;
    }
    const data = key ? { ...merged, [key]: items } : items;
    return { status: 200, method: "GET", path: call.path, data: slim(data, level),
      _auto_paging: { pages, items: items.length, per_page: per, stopped, next_page: next } };
  }
  return { tools: { github_api }, stats: () => ({ ...stats, graphql_writes: String(env.API_GRAPHQL_WRITES || "").toLowerCase() === "on" }) };
}
