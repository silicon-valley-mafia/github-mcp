import { shapingConfig } from './shaping.mjs';
// custom GitHub MCP - `github_api`: one tool for any GitHub REST or GraphQL call (TODO-6 #94a).
// Covers what neither the official tools nor our own tools do (releases, webhooks, deployments, branch protection,
// Actions variables, ...). The Worker judges every call by its arguments (worker/src/profiles.js parseApiCall:
// GET/HEAD and GraphQL queries = read, POST/PUT/PATCH and GraphQL mutations = write, DELETE and .../transfer =
// destructive; optional per-connection "METHOD path" API rules). This runner side adds the server-wide guards:
//   * only api.github.com (paths only, never a full URL), no traversal or encoded separators;
//   * /repos/OWNER/... and /orgs/OWNER/... must name an owner in ALLOWED_OWNERS (reads too, like our other tools);
//   * account-wide writes only to a short list (/user/repos, /gists, /notifications, /markdown);
//   * GraphQL mutations only when the variable API_GRAPHQL_WRITES=on (their target owner can't be checked here);
//   * no writes to .github/workflows through the contents API unless the connection may (same rule as our file tools).
// Extras: query object, JSON body, accept (raw / diff / patch media types), all_pages + max_items for list GETs,
// verbosity (full | lean | minimal, shared with verbosity.mjs), fields (keep only these keys, dotted paths allowed,
// in every list item or in the single object). Unknown arguments are refused (an ignored argument looks like it
// worked). The reply budget (shaping.mjs) still applies.
import { hasGitMetadata } from './git-path-policy.mjs';
import { parseApiCall, COPY_GRAPHQL_RE, COPY_API_RE, pathMatches } from "../worker/src/profiles.js";
import { LEVELS, slim } from "./verbosity.mjs";
import { workflowsAllowed, guardedCodeDir, guardedText, deniedPathOf, uncheckableWriteRefusal, copyWriteRefusal } from "./call-context.mjs";
// TODO 376b: the Worker's API_UNCHECKABLE_PATH_RE (profiles.js): writes that change files they don't name.
const API_UNCHECKABLE_RE = /^\/repos\/[^/]+\/[^/]+\/(git\/|merges\/?$|merge-upstream\/?$|pulls\/\d+\/(merge|update-branch)\/?$|contents\/?$|generate\/?$|forks\/?$)/;
import { checkApiWorkflows } from "./workflow-guard.mjs";
import { argHint } from "./arg-hint.mjs";

export const GLOBAL_WRITES = ["/user/repos", "/gists", "/notifications", "/markdown"];
const ACCEPT_RE = /^(application\/vnd\.github(\.[a-z0-9-]+)*(\+json)?|application\/json|application\/vnd\.github\.(raw|diff|patch|html|sha|text)(\+json)?)$/i;
const MAX_PAGES = 20;
const FIELDS_MAX = 50;
const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);
const FIELD_RE = /^[A-Za-z0-9_@$-]+(\.[A-Za-z0-9_@$-]+){0,4}$/;
// Arguments the wrappers may still pass through (idempotency.mjs normally removes idempotency_key first).
const PASS_THROUGH = ["idempotency_key"];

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
      repo: { type: "string", description: "GraphQL only: OWNER/REPO the query is about, so the call uses that repository's token (another account's repo via the connect App or an extra token). Default: taken from variables owner + name (or repo) when that owner is allowed" },
      owner: { type: "string", description: "GraphQL only, together with repo: the repository owner (then repo is just the name)" },
      all_pages: { type: "boolean", description: "GET only: follow page=1,2,... and merge list results in whole pages (max_items, at most 20 pages); _auto_paging.next_page continues" },
      max_items: { type: "integer", minimum: 1, maximum: 5000, description: "With all_pages: stop after this many items (default 1000)" },
      verbosity: { type: "string", enum: LEVELS, description: "full (default) | lean: no API links, users -> login, repos -> full_name | minimal: lean + long text cut" },
      fields: { type: "array", items: { type: "string" }, description: "REST only: keep only these keys in each list item (or in the single object), dotted paths allowed, e.g. [\"number\",\"title\",\"head.sha\"]; max 50" },
      show_tokens: { type: "boolean", description: "REST only: true keeps the short-lived tokens GitHub puts in some replies (temp_clone_token, ?token= on raw download links); by default they are hidden and the reply says tokens_hidden" },
    },
    additionalProperties: false,
  },
};

// G6: short-lived tokens GitHub puts in some REST replies (a repo's temp_clone_token, ?token= on private raw
// download links). Hidden by default so they do not end up in chat transcripts; show_tokens: true keeps them.
export const TOKEN_HIDDEN = "[hidden - show_tokens: true shows it]";
const RAW_RE = /^https:\/\/raw\.githubusercontent\.com\//i;
export function hideTokens(v, c = { n: 0 }, depth = 0) {
  if (v === null || depth > 40) return v;
  if (typeof v === "string") {
    if (RAW_RE.test(v) && /[?&]token=/i.test(v)) {
      try {
        const u = new URL(v);
        if (u.searchParams.has("token")) { u.searchParams.delete("token"); c.n++; return u.toString(); }
      } catch {}
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => hideTokens(x, c, depth + 1));
  if (typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "temp_clone_token" && typeof x === "string" && x) { o[k] = TOKEN_HIDDEN; c.n++; }
      else o[k] = hideTokens(x, c, depth + 1);
    }
    return o;
  }
  return v;
}

const REPO_ARG_RE = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;
// 2026-12-11: which repository a GraphQL call is about, for token routing (POST /graphql names none, so without this
// the call used the main token and another account's private repo looked missing). Explicit repo wins; else
// variables { owner, name | repo } when that owner is allowed; else none (main token, as before).
// The Worker turns repo "o/r" into owner "o" + repo "r" for every tool (src/repo-args.js), and agents send that form
// too: join it back. Anything else with owner is left for guard() to refuse.
export function joinRepoArgs(args = {}) {
  if (args.owner === undefined || typeof args.owner !== "string" || typeof args.repo !== "string" || args.repo.includes("/")) return args;
  const { owner, ...rest } = args;
  return { ...rest, repo: `${owner.trim()}/${args.repo.trim()}` };
}
export function graphqlRoute(args = {}, env = process.env) {
  if (typeof args.repo === "string" && args.repo.trim()) return args.repo.trim();
  const v = args.variables;
  if (!v || typeof v !== "object") return null;
  const owner = v.owner, name = typeof v.name === "string" ? v.name : v.repo;
  if (typeof owner !== "string" || typeof name !== "string") return null;
  const s = `${owner}/${name}`;
  if (!REPO_ARG_RE.test(s) || !allowedOwners(env).includes(owner.toLowerCase())) return null;
  return s;
}
const allowedOwners = (env) => String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean).map((a) => a.toLowerCase());

// Server-wide checks on a parsed call. Returns an error message or null.
export function guard(call, args, env = process.env) {
  if (call.error) return call.error;
  const known = Object.keys(GITHUB_API_TOOL.inputSchema.properties);
  const unknown = Object.keys(args).filter((k) => !known.includes(k) && !PASS_THROUGH.includes(k));
  if (unknown.length) {
    // REST parameters (per_page, state, ...) belong in query or the path, not next to it (audit 2026-12-12).
    const hint = argHint(unknown, known) || ` (REST parameters go in query, e.g. query: {"${unknown[0]}": ...}, or in the path after ?)`;
    return `unknown argument(s) ${unknown.join(", ")}${hint}; github_api takes ${known.join(", ")}`;
  }
  if (args.fields !== undefined) {
    if (call.graphql) return "fields works with REST paths only; a GraphQL query already picks its fields";
    let err; try { parseApiFields(args.fields); } catch (e) { err = e.message; }
    if (err) return err;
  }
  if (args.show_tokens !== undefined && typeof args.show_tokens !== "boolean") return "show_tokens must be true or false";
  if (args.show_tokens !== undefined && call.graphql) return "show_tokens works with REST paths only; GraphQL replies hold only the fields the query asks for";
  if (args.owner !== undefined) return "owner works only together with repo (GraphQL routing); a REST path already names its owner";
  if (args.repo !== undefined) {
    if (!call.graphql) return "repo works with graphql only; a REST path already names its repository (/repos/OWNER/REPO/...)";
    const m = typeof args.repo === "string" ? REPO_ARG_RE.exec(args.repo.trim()) : null;
    if (!m) return "repo must be OWNER/REPO";
    const allowed = allowedOwners(env);
    if (!allowed.includes(m[1].toLowerCase())) return `owner "${m[1]}" is not allowed (ALLOWED_OWNERS: ${allowed.join(", ")})`;
  }
  if (call.graphql) {
    // TODO 376b review (baOC02): mutations name their files in variables (createCommitOnBranch) - not checkable
    if (call.write) { const why = uncheckableWriteRefusal("a GraphQL mutation"); if (why) return why; }
    // copy_needs_workflows (baOC02 PR #409 round 1): cloneTemplateRepository & co. copy a repository in
    // round 7: every mutation (a name list such as COPY_GRAPHQL_RE is never complete: enqueuePullRequest ...)
    if (call.write) { const why = copyWriteRefusal(COPY_GRAPHQL_RE.test(String(args.graphql || "")) ? "a GraphQL mutation that brings another branch or repository in (template copy / fork / merge / migration)" : "a GraphQL mutation (it can copy, merge or migrate without naming files)"); if (why) return why; }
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
      if (hasGitMetadata(p)) return "writes to .git are off limits";
      if (p.startsWith(".github/workflows/") && !workflowsAllowed()) return "writes to .github/workflows are refused: workflow files are off limits for this connection (owner: admin page -> workflows)";
      if (!workflowsAllowed() && guardedCodeDir(call.owner, call.repo, p)) return `writes to ${p} are refused: ${guardedText(call.owner, call.repo, p)}`; // G8
      const denied = deniedPathOf(m[1]); // TODO 376b (the raw path: deny-paths.mjs decodes %xx itself)
      if (denied) return denied;
    }
    if (pathMatches(API_UNCHECKABLE_RE, call.path) || pathMatches(COPY_API_RE, call.path)) { // round 6: every copy route
      const why = uncheckableWriteRefusal(`github_api ${call.method} ${call.path}`);
      if (why) return why;
    }
    if (pathMatches(COPY_API_RE, call.path)) {
      const why = copyWriteRefusal(`github_api ${call.method} ${call.path}`);
      if (why) return why;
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

// fields: array or comma text -> list of dotted paths (deduplicated). Throws on bad input.
export function parseApiFields(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!list) throw new Error("fields must be a list of key names, e.g. [\"number\", \"title\", \"head.sha\"]");
  const names = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
  if (!names.length) throw new Error("fields is empty; leave it out to get every key");
  if (names.length > FIELDS_MAX) throw new Error(`fields: at most ${FIELDS_MAX} names`);
  const bad = names.filter((n) => !FIELD_RE.test(n) || n.split(".").some((p) => UNSAFE.has(p)));
  if (bad.length) throw new Error(`fields: bad name(s) ${bad.join(", ")} (letters, digits, _ - @ $, up to 5 dotted levels)`);
  return names;
}

// Keep only `paths` of one object. A path that is missing is simply left out; arrays on the way are mapped.
export function pick(obj, paths) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const out = {};
  for (const p of paths) {
    const [head, ...rest] = p.split(".");
    if (!Object.hasOwn(obj, head)) continue; // own keys only (never inherited ones)
    const v = obj[head];
    if (!rest.length) { out[head] = v; continue; }
    const sub = rest.join(".");
    const prev = out[head];
    if (Array.isArray(v)) out[head] = v.map((x, i) => merge(prev && prev[i], pick(x, [sub])));
    else if (v && typeof v === "object") out[head] = merge(prev, pick(v, [sub]));
    else if (!Object.hasOwn(out, head)) out[head] = v; // asked for a.b but a is a plain value (e.g. null): show it
  }
  return out;
}
function merge(a, b) {
  if (!a || typeof a !== "object" || !b || typeof b !== "object" || Array.isArray(b)) return b;
  const o = { ...a };
  for (const [k, v] of Object.entries(b)) o[k] = Object.hasOwn(o, k) ? merge(o[k], v) : v;
  return o;
}

// Apply fields to a REST reply: every item of its list (the reply itself or its one array property), else the object.
export function projectReply(data, paths) {
  if (!paths) return data;
  const l = listOf(data);
  if (!l) return pick(data, paths);
  // One object with one array property is either a list wrapper ({total_count, items}) or a single object that
  // happens to carry one list (a release and its assets). When every path names one of the object's own keys, the
  // object is meant: project it (seen live 2026-12-03: fields ["id","tag_name"] on a new release came back whole).
  if (l.key !== null && paths.every((x) => Object.hasOwn(data, x.split(".")[0]))) return pick(data, paths);
  const items = l.items.map((it) => pick(it, paths));
  return l.key === null ? items : { ...data, [l.key]: items };
}

// Live 2026-12-10: keep_fields ["nubmer","titel"] answered [{},{}] - a typo looked like empty data. Paths whose first
// key is in none of the projected objects are reported, with the keys that are there. null = every path matched.
export function missingFields(data, paths) {
  if (!paths) return null;
  const l = listOf(data);
  const targets = !l || (l.key !== null && paths.every((x) => Object.hasOwn(data, x.split(".")[0]))) ? [data] : l.items;
  const objs = targets.filter((o) => o && typeof o === "object" && !Array.isArray(o));
  if (!objs.length) return null; // empty list: nothing to judge
  const missing = paths.filter((p) => !objs.some((o) => Object.hasOwn(o, p.split(".")[0])));
  return missing.length ? { missing, available: Object.keys(objs[0]).slice(0, 40) } : null;
}

function withQuery(path, query) {
  const i = path.indexOf('?');
  const [base,q0] = i < 0 ? [path,''] : [path.slice(0,i),path.slice(i+1)];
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

export function makeGithubApi({ gh, env = process.env, maxChars = shapingConfig(env).maxChars }) {
  const stats = { calls: 0, refused: 0, pages: 0 };
  async function github_api(args0 = {}) {
    const args = joinRepoArgs(args0);
    const call = parseApiCall(args);
    const why = guard(call, args, env);
    if (why) { stats.refused++; throw new Error(`github_api: ${why}. Nothing was read or changed.`); }
    // #126: merges and ref moves that would bring in workflow changes (connection without workflow writes)
    const body=call.write && !Array.isArray(args.body) ? {...args.body} : args.body;
    const wf = call.write ? await checkApiWorkflows(gh, call, body) : null;
    if (wf) { stats.refused++; throw new Error(`github_api: ${wf}`); }
    stats.calls++;
    const level = args.verbosity === undefined ? "full" : String(args.verbosity).toLowerCase();
    const paths = args.fields === undefined ? null : parseApiFields(args.fields);
    const hidden = { n: 0 };
    const hide = (d) => (args.show_tokens === true ? d : hideTokens(d, hidden));
    const shape = (d) => projectReply(slim(hide(d), level), paths);
    const told = () => (hidden.n ? { tokens_hidden: hidden.n } : {});
    const miss = (d) => { const m = missingFields(d, paths); return m ? { fields_not_found: m.missing, keys_available: m.available } : {}; };
    const opts = args.accept ? { accept: args.accept } : {};
    if (call.graphql) {
      const route = graphqlRoute(args, env);
      const r = await gh("POST", "/graphql", { query: args.graphql, variables: args.variables || {} }, route ? { ...opts, repo: route } : opts);
      const d = r.data || {};
      if (Array.isArray(d.errors) && d.errors.length && !d.data) {
        throw new Error(`github_api: GraphQL error: ${d.errors.map((e) => e && e.message).filter(Boolean).join("; ").slice(0, 500)}`);
      }
      return { status: r.status, graphql: call.write ? "mutation" : "query", data: slim(d.data ?? d, level), ...(d.errors ? { errors: d.errors } : {}) };
    }
    const query = { ...(args.query || {}) };
    if (!args.all_pages) {
      const r = await gh(call.method, withQuery(args.path, query), args.body===undefined && !body?.sha ? undefined : body, opts);
      return { status: r.status, method: call.method, path: call.path, data: shape(r.data), ...(paths ? { fields: paths } : {}), ...miss(r.data), ...told() };
    }
    const split = args.path.indexOf('?');
    const basePath = split < 0 ? args.path : args.path.slice(0,split);
    const params = new URLSearchParams(split < 0 ? '' : args.path.slice(split+1));
    for (const [k,v] of Object.entries(query)) params.set(k,String(v));
    const skip = Number(params.get('mcp_page_offset') || 0);
    if (!Number.isSafeInteger(skip) || skip < 0) throw Error('invalid mcp_page_offset');
    params.delete('mcp_page_offset');
    query.per_page=params.get('per_page');query.page=params.get('page');
    const per = Math.min(100, Math.max(1, Number(query.per_page) || 100));
    const max = Math.min(5000, Math.max(1, Number(args.max_items) || 1000));
    let page = Math.max(1, Number(query.page) || 1);
    let merged = null, key = null, items = [], pages = 0, next = null, stopped = "end";
    for (;;) {
      params.set('per_page',String(per));params.set('page',String(page));
      let r;
      try { r = await gh('GET', `${basePath}?${params}`, undefined, opts); }
      catch (e) { if (!pages) throw e; next=page; stopped='error'; break; }
      stats.pages++; pages++;
      const l = listOf(r.data);
      if (!l) { if (pages === 1) return { status: r.status, method: "GET", path: call.path, data: shape(r.data), note: "not a list reply; all_pages ignored", ...(paths ? { fields: paths } : {}), ...miss(r.data), ...told() }; pages--; next=page; stopped='error'; break; }
      if (pages === 1) { merged = r.data; key = l.key; }
      if (key !== l.key) { pages--; next=page; stopped='error'; break; }
      const offset=pages===1?skip:0;
      if(offset>l.items.length)throw Error('mcp_page_offset exceeds page length');
      const rows=l.items.slice(offset);
      if (maxChars && rows.length) {
        const candidate=n=>{
          const slice=items.concat(rows.slice(0,n));
          const raw=key ? {...merged,[key]:slice} : slice;
          const before=hidden.n;
          const data=shape(raw);
          const result={status:200,method:'GET',path:call.path,data,...(paths?{fields:paths}:{}),...miss(raw),...told(),
            _auto_paging:{pages:pages-1,items:slice.length,per_page:per,complete:false,stopped:'reply_budget',next_page:page,
              next:{page,per_page:per,mcp_page_offset:offset+n}}};
          hidden.n=before;
          return result;
        };
        if(JSON.stringify(candidate(rows.length),null,1).length>maxChars-256) {
          let lo=0, hi=rows.length;
          while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(JSON.stringify(candidate(mid),null,1).length<=maxChars-256)lo=mid;else hi=mid-1;}
          if (!lo && !items.length && JSON.stringify(candidate(1),null,1).length<=maxChars) lo=1;
          if(lo<rows.length){const out=candidate(lo);if(!out._auto_paging.items)out._auto_paging.error='Single item exceeds reply budget; narrow fields.';return out;}
        }
      }
      items.push(...rows);
      if (l.items.length < per) break; // a short page is the last one
      // Whole pages only, so next_page continues exactly where this reply ends (may pass max_items by < 1 page).
      if (items.length >= max) { next = page + 1; stopped = "max_items"; break; }
      if (pages >= MAX_PAGES) { next = page + 1; stopped = "max_pages"; break; }
      page++;
    }
    const data = key ? { ...merged, [key]: items } : items;
    return { status: 200, method: "GET", path: call.path, data: shape(data), ...(paths ? { fields: paths } : {}), ...miss(data), ...told(),
      _auto_paging: { pages, items: items.length, per_page: per, stopped, next_page: next, complete:stopped==='end',
        ...(next?{next:{page:next,per_page:per,mcp_page_offset:0}}:{}), ...(stopped==='error'?{error:'Could not read the next page'}:{}) } };
  }
  return { tools: { github_api }, stats: () => ({ ...stats, graphql_writes: String(env.API_GRAPHQL_WRITES || "").toLowerCase() === "on" }) };
}
