// full_app (owner 2026-12-15): one tool that runs ANY of the 1242 GitHub REST commands a GitHub App with every
// permission can call, with that App's installation token for the account the command is about. Catalog, policy and
// request building: worker/src/full-app.js (shared with the Worker, which judges each call first).
//
// Second check here (the Worker is the first): no x-mcp-full-app header from the Worker = refused (switched off for
// the server or the connection); the header's risk level and allow / deny patterns are applied again; read-only
// connections get a GitHub-limited read-only installation token; writes to .github/workflows, guarded server code,
// .git and protected paths are refused like github_api does, and merges / ref moves that would bring in workflow
// changes are checked with the same workflow guard.
import { catalog, actionOf, toRequest, accountOf, policyProblem, findCommands, schemaOf, permissionsList, row, FULL_APP_SOURCE, RISK_TEXT } from "../worker/src/full-app.js";
import { parseApiCall } from "../worker/src/profiles.js";
import { fullAppNow, workflowsAllowed, guardedCodeDir, guardedText, deniedPathOf, uncheckableWriteRefusal } from "./call-context.mjs";
import { checkApiWorkflows } from "./workflow-guard.mjs";
import { hideTokens, TOKEN_HIDDEN } from "./github-api.mjs";
// credentials some commands return (runner registration tokens, scoped / installation tokens): hidden by default too
function hideCreds(v, c, depth = 0) {
  if (v === null || typeof v !== "object" || depth > 40) return v;
  if (Array.isArray(v)) return v.map((x) => hideCreds(x, c, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) {
    if ((k === "token" || k === "encoded_jit_config") && typeof x === "string" && x) { o[k] = TOKEN_HIDDEN; c.n++; }
    else o[k] = hideCreds(x, c, depth + 1);
  }
  return o;
}
import { makeGh } from "./aggregator.mjs";

const API = "https://api.github.com";
const MAX_PAGES = 20;
const UNCHECKABLE_RE = /^\/repos\/[^/]+\/[^/]+\/(git\/|merges\/?$|merge-upstream\/?$|pulls\/\d+\/(merge|update-branch)\/?$|contents\/?$|generate\/?$|forks\/?$)/;
const ACCEPT_RE = /^(application\/vnd\.github(\.[a-z0-9-]+)*(\+json)?|application\/json|application\/vnd\.github\.(raw|diff|patch|html|sha|text)(\+json)?)$/i;

export const FULL_APP_TOOL = {
  name: "full_app",
  description:
    "Run ANY GitHub REST command the full-permission GitHub App can call (about 1240 commands over 112 repository, " +
    "organization, user and enterprise permissions), with that App's installation token. Find first: " +
    "{find: \"words\"} (optional permission, kind R/O/U/E, max_risk), {action: \"schema\", command} for its path " +
    "parameters and docs link, {action: \"accounts\"} for the accounts it is installed on. Run: {command, params: " +
    "{owner, repo, ...path params, other fields}, query?, body?, account?, dry_run?}. Path params fill the path; other " +
    "params go to the query (GET / DELETE) or the JSON body. Each command has a risk 1-5; the owner sets per " +
    "connection how far it may go, and can switch the tool off for everyone (admin page -> App commands).",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["run", "find", "schema", "permissions", "accounts"], description: "default: run when command is given, else find" },
      command: { type: "string", description: "command name from find, e.g. create-an-issue" },
      params: { type: "object", description: "path parameters (owner, repo, issue_number, ...) and other fields" },
      query: { type: "object", description: "query string values" },
      body: { description: "JSON body (object or array)" },
      account: { type: "string", description: "which installation (account login / enterprise slug) when the path has no owner / org / enterprise" },
      dry_run: { type: "boolean", description: "only show the request that would be sent" },
      all_pages: { type: "boolean", description: "GET lists: follow pages (max 20)" },
      max_items: { type: "integer", description: "with all_pages: stop after this many items" },
      accept: { type: "string", description: "GitHub media type, e.g. application/vnd.github.raw+json" },
      show_tokens: { type: "boolean", description: "show token values in the reply (hidden by default; only if the owner allowed credentials for this connection)" },
      find: { type: "string", description: "words to look for in command names, paths, categories and permissions" },
      permission: { type: "string", description: "find: only this permission, e.g. issues" },
      kind: { type: "string", description: "find: R repository, O organization, U user, E enterprise" },
      max_risk: { type: "integer", description: "find: only commands up to this risk" },
      limit: { type: "integer", description: "find: how many to show (default 50, max 300)" },
    },
    additionalProperties: false,
  },
};
export const FULL_APP_TOOLS = [FULL_APP_TOOL];

function guardWrite(call) {
  if (!call.write) return null;
  const m = /^\/repos\/([^/]+)\/([^/]+)\/contents\/(.*)$/.exec(call.path);
  if (m) {
    let p;
    try { p = decodeURIComponent(m[3]).toLowerCase(); } catch { return "bad path encoding"; }
    if (p === ".git" || p.startsWith(".git/")) return "writes to .git are off limits";
    if (p.startsWith(".github/workflows/") && !workflowsAllowed()) return "writes to .github/workflows are refused: workflow files are off limits for this connection (owner: admin page -> workflows)";
    if (!workflowsAllowed() && guardedCodeDir(m[1], m[2], p)) return `writes to ${p} are refused: ${guardedText(m[1], m[2], p)}`;
    const denied = deniedPathOf(m[3]);
    if (denied) return denied;
  }
  if (UNCHECKABLE_RE.test(call.path)) { const why = uncheckableWriteRefusal(`full_app ${call.method} ${call.path}`); if (why) return why; }
  return null;
}

// appTokens: runner/extra-tokens.mjs (fullAppAccounts / fullAppToken). fetchImpl: tests.
export function makeFullAppTool({ appTokens = null, fetchImpl = fetch, env = process.env, ghFor = (tok) => makeGh(tok) } = {}) {
  const stats = { calls: 0, refused: 0, runs: 0, dry_runs: 0, by_risk: {}, last: null };
  const fail = (msg) => { stats.refused++; throw new Error(`full_app: ${msg}. Nothing was read or changed.`); };
  // Local mode without a Worker: FULL_APP_TOOL=on + FULL_APP_NAME (+ FULL_APP_MAX_RISK) in the environment.
  const context = () => {
    const c = fullAppNow();
    if (c) return c;
    if (!env.WORKER_URL && String(env.FULL_APP_TOOL || "") === "on" && env.FULL_APP_NAME) {
      const r = Math.min(Math.max(Number(env.FULL_APP_MAX_RISK) || 5, 1), 5);
      return { app: String(env.FULL_APP_NAME), policy: { max_risk: r, allow: [], deny: [] }, readOnly: false };
    }
    return null;
  };
  async function full_app(args = {}) {
    stats.calls++;
    const ctx = context();
    if (!ctx) fail("switched off for the server or for this connection (owner: admin page -> App commands)");
    const action = actionOf(args);
    if (action === "find") return { source: FULL_APP_SOURCE, your_max_risk: ctx.policy.max_risk, ...findCommands(args, ctx.policy) };
    if (action === "permissions") return { permissions: permissionsList() };
    if (action === "schema") {
      const c = catalog().get(String(args.command || ""));
      if (!c) fail(`unknown command "${String(args.command || "").slice(0, 80)}" (use find)`);
      const why = policyProblem(ctx.policy, c);
      return { ...schemaOf(c), ...(why ? { allowed_for_this_connection: false, why } : { allowed_for_this_connection: true }) };
    }
    if (action === "accounts") {
      const a = appTokens && appTokens.fullAppAccounts ? appTokens.fullAppAccounts(ctx.app) : null;
      if (!a) fail(`the App "${ctx.app || "(none chosen)"}" is not on this server (owner: admin page -> App commands -> App)`);
      return { app: ctx.app, accounts: a };
    }
    if (action !== "run") fail("action must be run, find, schema, permissions or accounts"); // baOC02 round 2
    const c = catalog().get(String(args.command || ""));
    if (!c) fail(`unknown command "${String(args.command || "").slice(0, 80)}"; find one with {find: "words"}`);
    const why = policyProblem(ctx.policy, c);
    if (why) fail(why);
    if (ctx.readOnly && c.effect !== "read") fail(`"${c.name}" is a ${c.effect} command and this connection is read-only`);
    if (!c.installation) fail(`"${c.name}" works only with a user access token (GitHub does not accept an installation token for it); not available yet`);
    const req = toRequest(c, args);
    if (req.error) fail(req.error);
    if (req.accept !== undefined && !(typeof req.accept === "string" && ACCEPT_RE.test(req.accept))) fail("accept must be a GitHub media type");
    if (req.query && Object.values(req.query).some((v) => !["string", "number", "boolean"].includes(typeof v))) fail("query values must be strings, numbers or booleans");
    const call = parseApiCall({ method: req.method, path: req.path, query: req.query, body: req.body });
    if (call.error) fail(call.error);
    const w = guardWrite({ ...call, write: c.effect !== "read" });
    if (w) fail(w);
    const account = accountOf(c, args);
    if (args.dry_run === true) {
      stats.dry_runs++;
      const accs = appTokens && appTokens.fullAppAccounts ? appTokens.fullAppAccounts(ctx.app) : null;
      return { dry_run: true, command: c.name, risk: c.risk, risk_text: RISK_TEXT[c.risk], app: ctx.app, account: account || (accs && accs.length === 1 ? accs[0].account : null),
        request: { method: req.method, path: req.path, ...(req.query ? { query: req.query } : {}), ...(req.body !== undefined ? { body: req.body } : {}) } };
    }
    if (!appTokens || !appTokens.fullAppToken) fail("no App tokens on this runner");
    const t = await appTokens.fullAppToken({ name: ctx.app, account, read: ctx.readOnly });
    if (t.problem) fail(t.problem);
    // #126 merges / ref moves that bring in workflow changes, with the App's own token
    if (c.effect !== "read") {
      const wf = await checkApiWorkflows(ghFor(t.token), { ...call, write: true }, req.body);
      if (wf) fail(wf);
    }
    stats.runs++;
    stats.by_risk[c.risk] = (stats.by_risk[c.risk] || 0) + 1;
    stats.last = { command: c.name, account: t.account, at: new Date().toISOString() };
    const headers = { authorization: `Bearer ${t.token}`, accept: req.accept || "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" };
    if (req.body !== undefined) headers["content-type"] = "application/json";
    const qs = req.query ? "?" + new URLSearchParams(Object.entries(req.query).map(([k, v]) => [k, String(v)])).toString() : "";
    let url = API + req.path + qs;
    const pages = [];
    let status = 0, last = null, items = 0;
    const maxItems = Number(req.max_items) > 0 ? Number(req.max_items) : Infinity;
    for (let n = 0; n < (req.all_pages === true && req.method === "GET" ? MAX_PAGES : 1); n++) {
      const r = await fetchImpl(url, { method: req.method, headers, ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}) });
      status = r.status;
      const text = await r.text();
      let data = text;
      try { data = text ? JSON.parse(text) : null; } catch {}
      last = data;
      if (status >= 400) break;
      pages.push(data);
      if (Array.isArray(data)) items += data.length;
      const link = (r.headers && r.headers.get && r.headers.get("link")) || "";
      const next = /<([^>]+)>;\s*rel="next"/.exec(link);
      if (!next || items >= maxItems || !next[1].startsWith(API + "/")) break;
      url = next[1];
    }
    const hidden = { n: 0 };
    // baOC02 review (PR #408): credentials only when the OWNER allowed it for this connection (policy word "tokens")
    const showTokens = args.show_tokens === true && ctx.policy.tokens === true;
    if (args.show_tokens === true && !showTokens) hidden.refused = true;
    const hide = (d) => (showTokens ? d : hideCreds(hideTokens(d, hidden), hidden));
    if (status >= 400) {
      const msg = last && typeof last === "object" && last.message ? last.message : String(last || "").slice(0, 300);
      throw new Error(`full_app: GitHub answered ${status} for ${c.name} (${req.method} ${req.path}) on ${t.account}: ${msg}`);
    }
    let data = pages.length > 1 && pages.every(Array.isArray) ? pages.flat() : pages[0];
    if (Array.isArray(data) && data.length > maxItems) data = data.slice(0, maxItems);
    return { command: c.name, risk: c.risk, app: ctx.app, account: t.account, status, ...(pages.length > 1 ? { pages: pages.length } : {}),
      data: hide(data), ...(hidden.n ? { note: hidden.refused ? `${hidden.n} token value(s) hidden; this connection may not see credentials (owner: admin page -> App commands, add the word "tokens")` : `${hidden.n} token value(s) hidden; show_tokens: true shows them` } : {}) };
  }
  return { tools: { full_app }, stats: () => ({ ...stats, commands: catalog().size }) };
}
export { row };
