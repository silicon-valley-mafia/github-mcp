// full_app (owner 2026-12-15): one tool that runs ANY of the 1242 GitHub REST commands a GitHub App with every
// permission can call, with that App's installation token for the account the command is about. Catalog, policy and
// request building: worker/src/full-app.js (shared with the Worker, which judges each call first).
//
// Second check here (the Worker is the first): no x-mcp-full-app header from the Worker = refused (switched off for
// the server or the connection); the header's risk level and allow / deny patterns are applied again; read-only
// connections get a GitHub-limited read-only installation token; writes to .github/workflows, guarded server code,
// .git and protected paths are refused like github_api does, and merges / ref moves that would bring in workflow
// changes are checked with the same workflow guard.
import { deploymentOwners, catalog, actionOf, toRequest, accountOf, policyProblem, findCommands, schemaOf, permissionsList, row, FULL_APP_SOURCE, RISK_TEXT, accountVisible, missingPerms, missingForApp, graphqlCommand, effectiveCommand, publicTarget, fieldHints } from "../worker/src/full-app.js";
import { parseApiCall, graphqlIsWrite, COPY_API_RE, pathMatches } from "../worker/src/profiles.js";
import { noteRisk, fullAppNow, workflowsAllowed, guardedCodeDir, guardedText, deniedPathOf, uncheckableWriteRefusal } from "./call-context.mjs";
import { checkApiWorkflows } from "./workflow-guard.mjs";
import { hideTokens, TOKEN_HIDDEN } from "./github-api.mjs";
// credentials some commands return (runner registration tokens, scoped / installation tokens, the leaked value in a
// secret-scanning alert - gaOA01 #1 -, App client secrets / keys): hidden by default too
const CRED_KEYS = new Set(["token", "access_token", "refresh_token", "password", "encoded_jit_config", "secret", "client_secret", "private_key", "pem", "webhook_secret"]);
function hideCreds(v, c, depth = 0) {
  if (v === null || typeof v !== "object" || depth > 40) return v;
  if (Array.isArray(v)) return v.map((x) => hideCreds(x, c, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) {
    if (CRED_KEYS.has(k.toLowerCase()) && typeof x === "string" && x && !/^\*+$/.test(x)) { o[k] = TOKEN_HIDDEN; c.n++; }
    else o[k] = hideCreds(x, c, depth + 1);
  }
  return o;
}
import {scrubEvent} from '../worker/src/admin-events.js';
import {statsError} from './redact.mjs';
import { makeGh } from "./aggregator.mjs";

const API = "https://api.github.com";
const MAX_PAGES = 20;
const MAX_TEXT = 8_000_000;
const requestOptions=method=>({signal:AbortSignal.timeout(30000),redirect:method==='GET'?'follow':'manual'});
const cleanError=value=>statsError(scrubEvent(String(value)),300);
function graphqlErrors(errors){
  // Keep the GraphQL path, locations and extension codes, even for partial success.
  const hidden=hideCreds(errors,{n:0});
  return JSON.parse(JSON.stringify(hidden,(_,v)=>typeof v==='string'?cleanError(v):v));
}
function redirectCheck(r,method){
  if(method==='GET'||r.status<300||r.status>=400)return;
  void r.body?.cancel?.().catch(()=>{});
  let where='(location unavailable)';
  const location=r.headers?.get?.('location');
  if(location)try{
    const url=new URL(location,API);
    if(url.protocol==='https:')where=scrubEvent(url.origin+url.pathname);
  }catch{}
  throw Error(`full_app: GitHub redirected ${method} (HTTP ${r.status}) to ${where}. Not followed; verify the destination and retry there.`);
}
async function readReply(r,binary=false){
  const length=r.headers?.get?.('content-length');
  const declared=/^\d+$/.test(length??'')?Number(length):null;
  if(binary && declared!==null && !r.headers.get('content-encoding')){
    void r.body?.cancel?.().catch(()=>{});
    return declared;
  }
  if(!r.body)return binary?0:{text:'',cut:false};
  const reader=r.body.getReader(),decoder=new TextDecoder();
  let bytes=0,text='';
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      const remaining=MAX_TEXT-bytes;
      bytes+=value.byteLength;
      if(binary)continue; // count and discard; no binary data is retained
      text+=decoder.decode(value.subarray(0,remaining),{stream:true});
      if(bytes>MAX_TEXT){
        void reader.cancel().catch(()=>{});
        // Do not flush an incomplete UTF-8 character at the boundary.
        return {text,cut:true};
      }
    }
    return binary?bytes:{text:text+decoder.decode(),cut:false};
  }finally{reader.releaseLock()}
}
function partialText(text,show){
  // A cut JSON object can't go through the normal recursive credential mask.
  if(!show){
    const key=/"(?:token|access_token|refresh_token|password|encoded_jit_config|secret|client_secret|private_key|pem|webhook_secret|temp_clone_token)"\s*:\s*"/ig;
    let m,from=0,out='';
    while((m=key.exec(text))){
      out+=text.slice(from,key.lastIndex)+TOKEN_HIDDEN+'"';
      let i=key.lastIndex;
      while(i<text.length && text[i]!=='"')i+=text[i]==='\\'?2:1;
      from=key.lastIndex=i+1;
    }
    text=out+text.slice(from);
  }
  return {truncated:true,truncated_text:text,note:`reply cut at ${MAX_TEXT} bytes`};
}
// Only complete, independently filterable rows may leave a cut App list.
function completeRows(text){
  if(!text.trimStart().startsWith('['))return [];
  const end=text.lastIndexOf('}');
  if(end<0)return [];
  // Track strings and nesting so a partial row cannot become a top-level row.
  let depth=0,quoted=false,last=0;
  for(let i=0;i<=end;i++){
    const ch=text[i];
    if(quoted && ch==='\\'){i++;continue}
    if(ch==='"')quoted=!quoted;
    if(quoted)continue;
    if(ch==='['||ch==='{')depth++;
    if(ch===']'||ch==='}')depth--;
    if(ch==='}' && depth===1)last=i+1;
  }
  try{return last?JSON.parse(text.slice(0,last)+']'):[]}catch{return []}
}
// the list in a reply: the array itself, or the one array field of an object page ({total_count, items: [...]})
function listKey(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const ks = Object.keys(d).filter((k) => Array.isArray(d[k]));
  return ks.length === 1 ? ks[0] : null;
}
function listOf(d) { if (Array.isArray(d)) return d; const k = listKey(d); return k ? d[k] : []; }
function setList(d, l) { if (Array.isArray(d)) return l; const k = listKey(d); return k ? { ...d, [k]: l } : d; }
export function mergePages(pages) {
  if (pages.length <= 1) return pages[0];
  if (pages.every(Array.isArray)) return pages.flat();
  const k = listKey(pages[0]);
  if (k && pages.every((p) => listKey(p) === k)) return { ...pages[0], [k]: pages.flatMap((p) => p[k]) };
  return pages[0];
}
const UNCHECKABLE_RE = /^\/repos\/[^/]+\/[^/]+\/(git\/|merges\/?$|merge-upstream\/?$|pulls\/\d+\/(merge|update-branch)\/?$|contents\/?$|generate\/?$|forks\/?$)/;
const ACCEPT_RE = /^(application\/vnd\.github(\.[a-z0-9-]+)*(\+json)?|application\/json|application\/vnd\.github\.(raw|diff|patch|html|sha|text)(\+json)?)$/i;

export const FULL_APP_TOOL = {
  name: "full_app",
  description: "Run an allowed GitHub App command. Discover with find, inspect action:schema and action:accounts, then choose command and params or action:graphql. Account access and risk policy apply. Verify uncertain writes first.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["run", "find", "schema", "permissions", "accounts", "graphql"], description: "default: run when command is given, else find; graphql = run graphql (+ variables) with the App's token" },
      graphql: { type: "string", description: "action graphql: the GraphQL document (query = risk 2, mutation = risk 5)" },
      variables: { type: "object", description: "action graphql: GraphQL variables" },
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
  // baOC02 PR #409 round 6: every copy route also changes files it does not name
  if (pathMatches(UNCHECKABLE_RE, call.path) || pathMatches(COPY_API_RE, call.path)) { const why = uncheckableWriteRefusal(`full_app ${call.method} ${call.path}`); if (why) return why; }
  return null;
}

// appTokens: runner/extra-tokens.mjs (fullAppAccounts / fullAppToken). fetchImpl: tests.
export function makeFullAppTool({ appTokens = null, fetchImpl = fetch, env = process.env, allowedOwners = env.ALLOWED_OWNERS, ghFor = (tok) => makeGh(tok) } = {}) {
  const stats = { calls: 0, refused: 0, runs: 0, dry_runs: 0, by_risk: {}, last: null };
  const fail = (msg) => { stats.refused++; throw new Error(`full_app: ${msg}. Nothing was read or changed.`); };
  // Never use the pool's extra-owner expansion as deployment authorization.
  const base = new Set(deploymentOwners({ALLOWED_OWNERS: allowedOwners, GH_REPO: env.GH_REPO}));
  const allowed = (ctx, login) => {
    const id = String(login || '').toLowerCase();
    return base.has(id) && (!ctx.deployment || ctx.deployment.includes(id));
  };
  const visible = (ctx,login) => allowed(ctx,login) && accountVisible(ctx.owners,login);
  function checkTarget(ctx, account) {
    if (!allowed(ctx,account)) fail('target account is not in ALLOWED_OWNERS');
    if (!accountVisible(ctx.owners,account)) fail('account is not one of this connection’s repository owners');
  }
  function select(ctx, target, user=false) {
    if (target) { checkTarget(ctx,target); return String(target).toLowerCase(); }
    if (ctx.owners) fail('say which account; this connection is limited to listed repositories');
    const list = user ? appTokens?.fullAppUsers?.(ctx.app) : appTokens?.fullAppAccounts?.(ctx.app);
    const names = (list || []).map(x=>user ? x.login : x.account).filter(x=>visible(ctx,x));
    if (names.length !== 1) fail(user ? 'say which signed in user (argument account)' : 'say which account (argument account) with an approved installation');
    return String(names[0]).toLowerCase();
  }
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
  // GraphQL with the App's installation token (second pass, gaAA01 #2): graphql-query risk 2 / graphql-mutation risk 5
  async function graphql(ctx, args) {
    if (typeof args.graphql !== "string" || !args.graphql.trim()) fail("graphql: give graphql (the document) and optional variables");
    if (args.graphql.length > 100000) fail("graphql: the document is longer than 100,000 characters");
    if (args.variables !== undefined && (args.variables === null || typeof args.variables !== "object" || Array.isArray(args.variables))) fail("variables must be an object");
    const write = graphqlIsWrite(args.graphql);
    const c = graphqlCommand(write);
    const why = policyProblem(ctx.policy, c);
    if (why) fail(why);
    if (ctx.readOnly && write) fail("a GraphQL mutation is a write and this connection is read-only");
    if (write) { const w = uncheckableWriteRefusal("full_app graphql-mutation"); if (w) fail(w); }
    // baOC02 round 8: a mutation can write workflow files / guarded code it does not name (second check)
    if (write && !workflowsAllowed()) fail("a GraphQL mutation can write any file, including workflow files and guarded server code; it needs workflow writes ON for this connection (owner: admin page -> workflows)");
    let account = args.account ? String(args.account).toLowerCase() : null;
    if (account) checkTarget(ctx,account);
    if (args.dry_run === true) { stats.dry_runs++; return { dry_run: true, command: c.name, risk: c.risk, risk_text: RISK_TEXT[c.risk], app: ctx.app, account, request: { method: "POST", path: "/graphql", body: { query: args.graphql, ...(args.variables ? { variables: args.variables } : {}) } } }; }
    if (!appTokens || !appTokens.fullAppToken) fail("no App tokens on this runner");
    account = select(ctx,account);
    const t = await appTokens.fullAppToken({ name: ctx.app, account, read: ctx.readOnly });
    if (t.problem) fail('no approved installation available for the requested account');
    checkTarget(ctx,t.account);
    stats.runs++; stats.by_risk[c.risk] = (stats.by_risk[c.risk] || 0) + 1; noteRisk(c.risk); stats.last = { command: c.name, account: t.account, at: new Date().toISOString() };
    const r = await fetchImpl(API + "/graphql", { ...requestOptions("POST"), method: "POST", headers: { authorization: `Bearer ${t.token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "custom-github-mcp" },
      body: JSON.stringify({ query: args.graphql, ...(args.variables ? { variables: args.variables } : {}) }) });
    redirectCheck(r,'POST');
    const {text,cut}=await readReply(r);
    let data = text; try { data = JSON.parse(text); } catch {}
    if (r.status >= 400) throw new Error(`full_app: GitHub answered ${r.status} for ${c.name} on ${t.account}: ${cleanError(data?.message || text)}`);
    if(Array.isArray(data?.errors))data.errors=graphqlErrors(data.errors);
    const hidden = { n: 0 };
    const showTokens = args.show_tokens === true && ctx.policy.tokens === true;
    if(cut)return {command:c.name,risk:c.risk,app:ctx.app,account:t.account,status:r.status,truncated:true,data:partialText(text,showTokens)};
    const out = showTokens ? data : hideCreds(hideTokens(data, hidden), hidden);
    return { command: c.name, risk: c.risk, app: ctx.app, account: t.account, status: r.status, data: out, ...(hidden.n ? { note: `${hidden.n} token value(s) hidden` } : {}) };
  }
  // App-level commands (kind A, gaAA01 #14): signed with the App's key. Never for repo-limited connections.
  async function appLevel(ctx, c, args) {
    if (ctx.owners) fail(`"${c.name}" is about the App itself, and this connection is limited to listed repositories`);
    const req = toRequest(c, args);
    if (req.error) fail(req.error);
    if (req.query && Object.values(req.query).some((v) => !["string", "number", "boolean"].includes(typeof v))) fail("query values must be strings, numbers or booleans");
    const installations=appTokens?.fullAppAccounts?.(ctx.app) || [];
    const approved=installations.filter(x=>visible(ctx,x.account));
    const installation = req.path.match(/^\/app\/installations\/([^/]+)/);
    if (installation && !approved.some(x=>String(x.installation)===installation[1])) fail('installation not approved for ALLOWED_OWNERS');
    const qs = req.query ? "?" + new URLSearchParams(Object.entries(req.query).map(([k, v]) => [k, String(v)])).toString() : "";
    if (args.dry_run === true) { stats.dry_runs++; return { dry_run: true, command: c.name, risk: c.risk, risk_text: RISK_TEXT[c.risk], app: ctx.app, signed_with: "the App's key", request: { method: req.method, path: req.path + qs, ...(req.body !== undefined ? { body: req.body } : {}) } }; }
    if (!appTokens || !appTokens.fullAppJwtFetch) fail("no App keys on this runner");
    // risk history (PR #413 review): counted when the request is really sent (even if it then fails), not for a refusal
    const o = await appTokens.fullAppJwtFetch({ name: ctx.app, method: req.method, path: req.path + qs, body: req.body, onDispatch: () => noteRisk(c.risk) });
    if (o.problem) fail(o.problem);
    stats.runs++; stats.by_risk[c.risk] = (stats.by_risk[c.risk] || 0) + 1; stats.last = { command: c.name, account: "(App)", at: new Date().toISOString() };
    redirectCheck(o.response,req.method);
    const {text,cut}=await readReply(o.response);
    let data = text; try { data = text ? JSON.parse(text) : null; } catch {}
    if (o.response.status >= 400) throw new Error(`full_app: GitHub answered ${o.response.status} for ${c.name} (${req.method} ${req.path}): ${cleanError(data?.message || text)}`);
    const list=['/app/installation-requests','/app/hook/deliveries','/app/installations'].includes(req.path);
    if(cut && list)data=completeRows(text);
    if(req.path==='/app/installation-requests'){
      if(!Array.isArray(data))fail('invalid App list');
      // Requests precede installation. Match an allowed or explicitly approved
      // account, never the requester or a not-yet-assigned installation ID.
      const accounts=new Set(installations.map(a=>String(a.account).toLowerCase()));
      data=data.filter(x=>{
        const login=x?.account?.login;
        return typeof login==='string' && !!login && (visible(ctx,login)||accounts.has(login.toLowerCase()));
      });
    }
    if(req.path==='/app/hook/deliveries'){
      if(!Array.isArray(data))fail('invalid App list');
      data=data.filter(x=>approved.some(a=>{
        const id=x?.installation_id??x?.installation?.id;
        const login=x?.account?.login??x?.repository?.owner?.login;
        return id!=null && String(a.installation)===String(id) &&
          (!login || String(a.account).toLowerCase()===String(login).toLowerCase());
      }));
    }
    if (req.path === '/app/installations') {
      if (!Array.isArray(data)) fail('invalid installation list');
      data = data.filter(x=>approved.some(a=>String(a.installation)===String(x.id) && String(a.account).toLowerCase()===String(x.account?.login).toLowerCase()));
    }
    const hidden = { n: 0 };
    const showTokens = args.show_tokens === true && ctx.policy.tokens === true;
    return { command: c.name, risk: c.risk, app: ctx.app, signed_with: "the App's key", status: o.response.status, ...(cut?{truncated:true}:{}), data: cut&&!list ? partialText(text,showTokens) : showTokens ? data : hideCreds(hideTokens(data, hidden), hidden), ...(hidden.n ? { note: `${hidden.n} credential value(s) hidden` } : {}) };
  }
  async function full_app(args = {}) {
    stats.calls++;
    const ctx = context();
    if (!ctx) fail("switched off for the server or for this connection (owner: admin page -> App commands)");
    const action = actionOf(args);
    if (args.account) checkTarget(ctx,args.account);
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
      // gaOA01 #8: a repo-limited connection sees only the accounts of its own repositories
      // gaAA01 #1: what each installation is missing compared with the catalog (null = GitHub did not say)
      const accounts = a.filter((x) => visible(ctx, x.account)).map(({ permissions, ...x }) => {
        const miss = missingForApp(permissions);
        return { ...x, ...(miss ? { missing_permissions: miss.length, missing: miss.slice(0, 200) } : {}) };
      });
      const users = !ctx.owners && appTokens.fullAppUsers ? appTokens.fullAppUsers(ctx.app).filter(x=>visible(ctx,x.login)) : [];
      return { app: ctx.app, accounts, ...(users.length ? { signed_in_users: users } : {}), ...(ctx.owners ? { limited_to: ctx.owners } : {}) };
    }
    if (action === "graphql") return graphql(ctx, args);
    if (action !== "run") fail("action must be run, find, schema, permissions, accounts or graphql"); // baOC02 round 2
    const c0 = catalog().get(String(args.command || ""));
    if (!c0) fail(`unknown command "${String(args.command || "").slice(0, 80)}"; find one with {find: "words"}`);
    let c = effectiveCommand(c0,args);
    const lower = c.name==='update-a-repository' && c.risk===5 ? effectiveCommand(c0,args,true) : c;
    const verifyPublic = lower.risk<c.risk;
    // Preflight policy before minting. Only the authenticated read below can lower risk.
    if(verifyPublic)c=lower;
    const why = policyProblem(ctx.policy, c);
    if (why) fail(why);
    if (ctx.readOnly && c.effect !== "read") fail(`"${c.name}" is a ${c.effect} command and this connection is read-only`);
    if (c.jwt) return appLevel(ctx, c, args);
    const req = toRequest(c, args);
    if (req.error) fail(req.error);
    if (req.accept !== undefined && !(typeof req.accept === "string" && ACCEPT_RE.test(req.accept))) fail("accept must be a GitHub media type");
    if (req.query && Object.values(req.query).some((v) => !["string", "number", "boolean"].includes(typeof v))) fail("query values must be strings, numbers or booleans");
    const call = parseApiCall({ method: req.method, path: req.path, query: req.query, body: req.body });
    if (call.error) fail(call.error);
    const w = guardWrite({ ...call, write: c.effect !== "read" });
    if (w) fail(w);
    let account = accountOf(c, args);
    if (account) checkTarget(ctx, account);
    if(c.name==='create-a-repository-using-a-template' && req.body?.owner)checkTarget(ctx,req.body.owner);
    if (args.dry_run === true) {
      if(verifyPublic){
        // A preview never mints a token or sends the proposed change.
        c=effectiveCommand(c0,args,await publicTarget(fetchImpl,req.path));
        if(policyProblem(ctx.policy,c))throw Error('full_app: risk 5 unless public visibility is confirmed. Nothing changed.');
      }
      stats.dry_runs++;
      const accs = (appTokens && appTokens.fullAppAccounts ? appTokens.fullAppAccounts(ctx.app) || [] : []).filter((x) => visible(ctx, x.account));
      const acc = account || (accs.length === 1 ? accs[0].account : null);
      const inst = acc ? accs.find((x) => x.account === String(acc).toLowerCase()) : null;
      const miss = inst ? missingPerms(c, inst.permissions) : [];
      return { dry_run: true, command: c.name, risk: c.risk, risk_text: RISK_TEXT[c.risk], app: ctx.app, account: acc,
        permissions_needed: c.perms.map((p) => `${p.perm}:${p.access}`), ...(miss.length ? { installation_lacks: miss } : {}), ...fieldHints(c, req),
        request: { method: req.method, path: req.path, ...(req.query ? { query: req.query } : {}), ...(req.body !== undefined ? { body: req.body } : {}) } };
    }
    if (!appTokens || !appTokens.fullAppToken) fail("no App tokens on this runner");
    // commands GitHub accepts only with a user token: the signed-in user's token of the App (app-device.js); never
    // for repo-limited connections (they are about a user account, not a repository)
    if (!c.installation && ctx.owners) fail(`"${c.name}" acts as a signed-in user, and this connection is limited to listed repositories`);
    account = select(ctx,account,!c.installation);
    const t = c.installation ? await appTokens.fullAppToken({ name: ctx.app, account, read: ctx.readOnly })
      : appTokens.fullAppUserToken ? appTokens.fullAppUserToken({ name: ctx.app, login: account }) : { problem: "user sign-ins are not supported by this runner" };
    // gaOA01 #8: never name other approved accounts to a repo-limited connection
    if (t.problem) fail(c.installation ? `no approved installation on "${account}"` : 'user is not signed in or user sign-ins unavailable');
    checkTarget(ctx,t.account);
    if(verifyPublic){
      c=effectiveCommand(c0,args,await publicTarget(fetchImpl,req.path,t.token));
      const reason=policyProblem(ctx.policy,c);
      if(reason)throw Error(`full_app: ${reason}. Public visibility not confirmed; nothing changed.`);
    }
    // #126 merges / ref moves that bring in workflow changes, with the App's own token
    if (c.effect !== "read") {
      // baOC02 rounds 13-14: fork sync / fork / template copy bring in another repository's files (workflows included)
      if (pathMatches(COPY_API_RE, req.path) && !workflowsAllowed()) fail("syncing a fork, forking or copying a template can bring in workflow files from another repository; it needs workflow writes ON for this connection (owner: admin page -> workflows)");
      const body=req.body ?? {};
      const wf = await checkApiWorkflows(ghFor(t.token), { ...call, write: true }, body);
      if(body.sha)req.body=body;
      if (wf) fail(wf);
    }
    stats.runs++;
    stats.by_risk[c.risk] = (stats.by_risk[c.risk] || 0) + 1; noteRisk(c.risk);
    stats.last = { command: c.name, account: t.account, at: new Date().toISOString() };
    const headers = { authorization: `Bearer ${t.token}`, accept: req.accept || "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" };
    if (req.body !== undefined) headers["content-type"] = "application/json";
    const qs = req.query ? "?" + new URLSearchParams(Object.entries(req.query).map(([k, v]) => [k, String(v)])).toString() : "";
    let url = API + req.path + qs;
    const pages = [];
    let partial=null;
    let status = 0, last = null, items = 0, more = null, binary = null;
    const maxItems = Number(req.max_items) > 0 ? Number(req.max_items) : Infinity;
    const paging = req.all_pages === true && req.method === "GET";
    for (let n = 0; n < (paging ? MAX_PAGES : 1); n++) {
      const r = await fetchImpl(url, { ...requestOptions(req.method), method: req.method, headers, ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}) });
      redirectCheck(r,req.method);
      status = r.status;
      const hget = (k) => (r.headers && r.headers.get && r.headers.get(k)) || "";
      // gaAA01 #7: archives, artifacts, logs and other binary replies are not text - report size and type only
      const ctype = hget("content-type");
      if (status < 400 && ctype && !/json|^text\/|xml|diff|patch/i.test(ctype)) {
        const bytes=await readReply(r,true);
        binary = { content_type: ctype, bytes, note: "binary reply not returned as text; save it with fetch_url (link from the redirect) or a github_api download" };
        break;
      }
      const {text,cut}=await readReply(r);
      let data=text;
      try { data=text?JSON.parse(text):null; } catch {}
      last = data;
      if (status >= 400) break;
      if(cut){
        partial=partialText(text,args.show_tokens===true && ctx.policy.tokens===true);
        more=null;
        break;
      }
      pages.push(data);
      items += listOf(data).length;
      const next = /<([^>]+)>;\s*rel="next"/.exec(hget("link"));
      more = next && next[1].startsWith(API + "/") ? next[1] : null;
      if (!more || items >= maxItems) break;
      url = more;
    }
    const hidden = { n: 0 };
    // baOC02 review (PR #408): credentials only when the OWNER allowed it for this connection (policy word "tokens")
    const showTokens = args.show_tokens === true && ctx.policy.tokens === true;
    if (args.show_tokens === true && !showTokens) hidden.refused = true;
    const hide = (d) => (showTokens ? d : hideCreds(hideTokens(d, hidden), hidden));
    const errMsg = () => cleanError(last?.message || (typeof last==='object'?JSON.stringify(last):last));
    if (status >= 400 && !pages.length) {
      const miss = (status === 403 || status === 404) ? missingPerms(c, t.perms) : [];
      throw new Error(`full_app: GitHub answered ${status} for ${c.name} (${req.method} ${req.path}) on ${t.account}: ${errMsg()}` +
        (miss.length ? ` - the App's installation on ${t.account} lacks ${miss.join(", ")} (App settings -> Permissions, then the installation accepts the new permissions)` : ""));
    }
    if (binary) return { command: c.name, risk: c.risk, app: ctx.app, account: t.account, status, binary };
    // gaAA01 #6: object pages ({total_count, workflow_runs: [...]}) are merged on their list field too
    let data = pages.length ? mergePages(pages) : partial;
    const list = listOf(data);
    let cutItems = false;
    if (list.length > maxItems) { cutItems = true; data = setList(data, list.slice(0, maxItems)); }
    const paging_info = paging ? { pages: pages.length+(partial?1:0), ...(status >= 400 ? { stopped_by_error: `${status}: ${errMsg()}` } : {}),
      ...(more && !cutItems && items < maxItems ? { truncated: true, next: more.slice(API.length), note: `stopped after ${MAX_PAGES} pages` } : {}) } : {};
    return { command: c.name, risk: c.risk, app: ctx.app, account: t.account, status, ...paging_info,
      ...(partial?{truncated:true,...(pages.length?{partial_page:partial}:{})}:{}),
      data: hide(data), ...(hidden.n ? { note: hidden.refused ? `${hidden.n} token value(s) hidden; this connection may not see credentials (owner: admin page -> App commands, add the word "tokens")` : `${hidden.n} token value(s) hidden; show_tokens: true shows them` } : {}) };
  }
  return { tools: { full_app }, stats: () => ({ ...stats, commands: catalog().size }) };
}
export { row };
