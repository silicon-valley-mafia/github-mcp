// custom GitHub MCP - runner entry point (started by run.sh). Serves everything aggregator.mjs serves (official tools,
// hosted-only tools, our binary / large-file tools) plus the extra tools in extra-tools.mjs. aggregator.mjs is only
// imported here, so its own start-up block does not run.
// Audit log (TODO #76 Part B): when the secret AUDIT_LOG_REPO is set, events sent by the Worker are batched and
// appended to that private repo every AUDIT_FLUSH_MS (variable; default 30 s, 5 s..1 h). Its name is never printed.
import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { withUnwrap } from "./unwrap.mjs";
import { withTasks } from "./tasks.mjs";
import { withFiles } from "./files.mjs";
import { withCallContext, infoOwner, infoScope, noteExtraTokenUsed, internalGh, runInternal, noteRequest } from "./call-context.mjs";
import { makeLogKeeper, logKeepConfig } from "./log-keeper.mjs";
import {logRescue} from './log-rescue.mjs';
import { groupedLogs, finishLogs } from './grouped-logs.mjs';
import { makeHeartbeat, makeLiveLog } from "./live-log.mjs";
import { makeStorageWatch, storageConfig } from "./storage-watch.mjs";
import { makeRollover, workerControl } from './storage-rollover.mjs';
import { withTokenChoice } from "./token-choice.mjs";
import { refRetryStats, refRetryTries } from "./ref-retry.mjs";
import { makeUnsignedOfficialWrites } from "./commit-signing.mjs";
import { setBigBlobPusher, makeGitBlobPusher } from "./big-blobs.mjs";
import { readRpc } from '../worker/src/rpc-reader.js';
import { catalog } from './discovery.mjs';
import { dispatched } from './official-outcome.mjs';
import { officialHealth } from './official-health.mjs';
import { makeNotFoundExplainer, makeMergeChecker, CUSTOM_TOOLS, makeGh, makeRemote, makeTools, createHandler, commitChanges, argStats, makeOfficialWriteGuard, officialGuardStats, ghRetryStats, ghReadRetries, stripProtocolMeta } from "./aggregator.mjs";
import { EXTRA_TOOLS, makeExtraTools } from "./extra-tools.mjs";
import { FILE_TOOLS, makeFileTools } from "./file-tools.mjs";
import { FOLDER_TOOLS, makeFolderTools } from "./folder-tools.mjs";
import { URL_TOOLS, makeUrlTools, isPrivateHost } from "./url-tools.mjs";
import { FULL_APP_TOOLS, makeFullAppTool } from "./full-app-tool.mjs";
import { guardedFetch } from "./net-guard.mjs";
import { CI_TOOLS, makeCiTools } from "./ci-tools.mjs";
import { PR_TOOLS, makePrTools } from "./pr-tools.mjs";
import { OV_TOOLS, makeOverviewTools } from "./overview-tools.mjs";
import { RELEASE_TOOLS, makeReleaseTools } from "./release-tools.mjs";
import { ISSUE_TOOLS, makeIssueTools } from "./issue-tools.mjs";
import { RESEARCH_TOOLS, makeResearchTools } from "./research-tools.mjs";
import { runtimeId } from "./runtime-id.mjs";
import { WIKI_TOOLS, makeWikiTools } from "./wiki-tools.mjs";
import { UNDO_TOOLS, makeUndoTools } from "./undo-tools.mjs";
import { makeAuditLog, withAudit, auditSettings, makeCallTally } from "./audit.mjs";
import { auditSink, makeFileAppend } from "./audit-sink.mjs";
import { usageSnapshot } from './usage-history.mjs';
import { parseHistory } from '../worker/src/storage-roles.js';
import { makeUsageReader, withUsage, usageSettings } from "./usage-rollup.mjs";

// Fixed clients for rollover only. Normal writes still use the live pool.
export function storageProofSources(pool,extras,env,fetchImpl=fetch) {
  // Preserve quota evidence for allowed 403s without forwarding headers or bodies.
  const fixed=(token,send,credentialKind='pat')=>makeGh(token,async(url,init)=>{
    const response=await send(url,init);
    if(response.status===403 && isRateLimited(403,response.headers,''))
      throw Object.assign(Error('rate limited'),{status:429});
    return response;
  },{credentialKind,retries:0});
  return {
    internalToken:()=>extras.internalToken(),
    // Use the same clean context, write intent and precedence as pool.fetch.
    extraWriter:(role,full)=>runInternal(role,async()=>{
      const [owner,repo]=full.split('/');
      const target={owner,repo,write:true};
      const rule=pool.ruleToken?.(target);
      if(rule?.src)return null; // main and reserve already have fixed checks
      const selected=rule || await pool.extraFor?.(target);
      if(!selected)return null;
      const name=rule?.error?extras.ruleFor(owner,repo)?.token:selected.name;
      // Only a bounded administrative label may cross the alert boundary.
      const safe=typeof name==='string' && /^(?:[a-z0-9_-]{1,32}|app:[a-z0-9-]{1,39})$/i.test(name) &&
        !/(?:gh[pousr]_|github_pat_)/i.test(name) &&
        ![selected.token,env.MCP_GH_PAT,env.RESERVE_PAT,env.AUDIT_LOG_TOKEN].some(t=>t && (t===name || (name.length>=6 && t.startsWith(name))));
      const kind=rule?.error && ['main','reserve'].includes(name)?'repository rule '+name:
        safe?'extra token '+name:'extra token';
      if(rule?.error || !selected.token)return {kind,denied:true,rateLimited:rule?.rateLimited===true};
      return {kind,client:fixed(selected.token,fetchImpl)};
    },{inherit:false}),
    appLimited:()=>pool.storageAppLimited?.()===true,
    pinApp:()=>{
      const pinned=pool.pinStorageApp();
      return pinned ? fixed('',pinned,'app') : null;
    },
    userPat:fixed(env.MCP_GH_PAT,fetchImpl),
    auditPat:env.AUDIT_LOG_TOKEN ? fixed(env.AUDIT_LOG_TOKEN,fetchImpl) : null,
    reservePat:env.RESERVE_PAT ? fixed(env.RESERVE_PAT,fetchImpl) : null
  };
}

// #160 part 3: where the day rollups are read from - the same place the audit log writes them (repo or file sink).
// null when the audit log or USAGE_ROLLUP is off (the page then says so).
export function makeServerUsageReader(audit, sink, auditGh, env = process.env, live) {
  const usage = usageSettings(env);
  if (!audit || !audit.enabled || !usage.on) return null;
  const rel = (day) => `${usage.dir}/${day.slice(0, 7)}/${day}.json`;
  if (sink.mode === "file") {
    return makeUsageReader({ readDay: async (day) => {
      const file=path.join(sink.dir,...rel(day).split('/'));
      try { await fs.promises.access(file.replace(/\.json$/,'.rebuild.json'));return {rollup:null,issue:'rebuild'}; }
      catch(e){if(e.code!=='ENOENT')throw e;}
      try { return await fs.promises.readFile(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    }, listDays: async () => {
      const root = path.join(sink.dir, ...usage.dir.split("/"));
      const out = [];
      let months = [];
      try { months = await fs.promises.readdir(root); } catch (e) { if (e.code === "ENOENT") return []; throw e; }
      for (const m of months.filter((x) => /^\d{4}-\d{2}$/.test(x))) {
        for (const f of await fs.promises.readdir(path.join(root,m))) { const d=/^(\d{4}-\d{2}-\d{2})(?:\.rebuild)?\.json$/.exec(f);if(d)out.push(d[1]); }
      }
      return out;
    } });
  }
  const m = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(String(env.AUDIT_LOG_REPO || "").trim());
  if (!m) return null;
  return makeUsageReader({snapshot:()=>usageSnapshot(auditGh,env,live,usage,auditSettings(env))});
}

export function oldLogRepos(env,current='') {
  return parseHistory('audit',env.AUDIT_LOG_REPOS_OLD,current).old.slice(0,5);
}
import { uploadDir, scratchRoot, ensureUploads } from "./paths.mjs";
import { makeQueue, withQueue, queueConfig } from "./queue.mjs";
import { makeIdempotencyStore, withIdempotency, replayRoute } from "./idempotency.mjs";
import { makeShaper } from "./shaping.mjs";
import { makeListFiles, useListFilesV2 } from "./list-files.mjs";
import { makePager } from "./pager.mjs";
import { addFieldSchemas, withFields } from "./fields.mjs";
import { makeVerbosity } from "./verbosity.mjs";
import { withModePreserve } from "./filemode.mjs";
import { GITHUB_API_TOOL, makeGithubApi } from "./github-api.mjs";
import { GIT_TOOLS, makeGitSessions } from "./git-sessions.mjs";
import { gitRunAs } from "./git-user.mjs";
import { GH_RUN_TOOL, makeGhCli } from "./gh-cli.mjs";
import { sweepUploads, uploadStats } from "./upload-store.mjs";
import { makeMemoryGuard, withMemoryGuard } from "./memory-guard.mjs";
import { makeTokenPool, isUserScoped, isRateLimited } from "./token-pool.mjs";
import { makeExtraTokens } from "./extra-tokens.mjs";
import {rateSummary,countedFetch} from './rate.mjs';
import { makeConnectApp, withConnect } from "./connect-app.mjs";
import { effectOf } from "../worker/src/profiles.js";
import {createSideTunnel} from './e2e-side.mjs';
import { workflowGuardStats, checkGhWorkflows } from "./workflow-guard.mjs";
import { makeRedactor, withRedaction } from "./redact.mjs";
import { makeLabeler } from "./ifc.mjs";
import { parseRunnerSetting } from "../worker/src/runner-settings.js";
import fs from "node:fs";
import path from "node:path";

export const SERVER_VERSION = "0.59.0";
// How long the last audit flush may take on shutdown (AUDIT_SHUTDOWN_MS, 1-60 s, default 20 s).
export function shutdownMs(env = {}) {
  const n = Number(env.AUDIT_SHUTDOWN_MS);
  return Number.isFinite(n) && n >= 1000 && n <= 60000 ? Math.round(n) : 20000;
}
const STARTED_AT = new Date().toISOString();
// Same folder the upload tools use (aggregator.mjs UPLOAD_DIR).
const UPLOADS_ROOT = uploadDir(); // #82 step 1: UPLOAD_DIR, else <MCP_SCRATCH_DIR or OS temp>/custom-mcp-uploads
// TODO 376b step 2 review (baOC02): the upload folder (often under /tmp) is readable by the runner user only.
ensureUploads(UPLOADS_ROOT);

// #79 part 3: when this runner stops or hands over. run.sh exports RUNNER_T0 (job start, seconds) and uses the same
// MAX_MINUTES / HANDOVER_MINUTES rules (runner/print-setting.mjs).
export function lifecycle(env = process.env, now = Date.now()) {
  // #82 step 2: a local server (runner/local.mjs) has no job time limit and never hands over.
  if (env.MCP_MODE === "local") {
    return { mode: "local", max_minutes: "off", handover_minutes: "off", started_by: "local", ends_by: null, handover_at: null,
      minutes_left: null, note: "Local server: runs until its client closes it. Uploads and git sessions are kept until then." };
  }
  const t0 = Number(env.RUNNER_T0) > 0 ? Number(env.RUNNER_T0) * 1000 : Date.parse(STARTED_AT);
  const max = parseRunnerSetting("MAX_MINUTES", env.MAX_MINUTES).value;
  const ho = parseRunnerSetting("HANDOVER_MINUTES", env.HANDOVER_MINUTES).value;
  const endsAt = t0 + max * 60000;
  const handoverAt = ho > 0 ? endsAt - ho * 60000 : null;
  const next = handoverAt || endsAt;
  return {
    max_minutes: max, handover_minutes: ho > 0 ? ho : "off", slot: env.RUNNER_SLOT === "h" ? "h" : "default",
    started_by: env.RUN_REASON || "manual", ends_by: new Date(endsAt).toISOString(),
    handover_at: handoverAt ? new Date(handoverAt).toISOString() : null,
    minutes_left: Math.max(0, Math.floor((next - now) / 60000)),
    note: "Uploads and git sessions live on this runner only; they are not carried to the next runner.",
  };
}
// Adds a warning to upload_chunk replies in the last 20 minutes before a hand-over / stop.
export function withLifecycleWarning(fn, env = process.env, now = () => Date.now()) {
  return async (a) => {
    const r = await fn(a);
    const l = lifecycle(env, now());
    if (!r || typeof r !== "object" || l.mode === "local" || l.minutes_left >= 20) return r;
    const what = l.handover_at ? "hands over to a new runner" : "stops";
    return { ...r, warning: `This runner ${what} in about ${l.minutes_left} min and uploads are not carried over: finish this upload and use it (write_binary / commit_files) before then.` };
  };
}

// server_info: lets a client with several GitHub connections confirm that THIS server answered.
const infoViews = ['summary','rate','apps','tokens','health','logs','usage','tools','full'];
const infoChoice = {type:'string',enum:infoViews};
const infoSections = {
  health: ['memory','queue','uploads','git_sessions','lifecycle','idempotency','strict_args','ref_retry',
    'gh_read_retry','official_write_guard','workflow_merge_guard','redaction','ifc_labels'],
  usage: ['github_api','gh_cli','download_folder','fetch_url','full_app','wait_for_checks','read_pull_requests',
    'repo_overview','upload_release_asset','issue_tools','research_tools','wiki','undo_commit','output_budget','auto_paging','verbosity'],
  logs: ['audit_log'],
};
export const INFO_TOOL = {
  name: "server_info",
  description:
    "Identify this MCP server: returns server = \"custom-github-mcp\", runner version, the commit it runs, when it " +
    "started and its own tool names. Call it to confirm which GitHub connection answered when several expose the same " +
    "tool names. Rate shows GitHub core calls per hour, calls left and reset for permitted identities. Full access includes runner usage. Costs no GitHub API call.",
  inputSchema: { type: "object", properties: {
    view: {type:'array',items:infoChoice,minItems:1,
      description:`Choose one or more views: ${infoViews.join(', ')}. Omit for full plus views. Use summary for a short health and quota check.`}
  }, additionalProperties: false },
};

// Adds the extra tool definitions to the list createHandler offers (once; existing names win).
export function addExtraTools() {
  for (const t of [...EXTRA_TOOLS, ...FILE_TOOLS, ...FOLDER_TOOLS, ...URL_TOOLS, ...CI_TOOLS, ...PR_TOOLS, ...OV_TOOLS, ...RELEASE_TOOLS, ...ISSUE_TOOLS, ...RESEARCH_TOOLS, ...WIKI_TOOLS, ...UNDO_TOOLS, GITHUB_API_TOOL, ...GIT_TOOLS, GH_RUN_TOOL, INFO_TOOL, ...FULL_APP_TOOLS]) if (!CUSTOM_TOOLS.some((c) => c.name === t.name)) CUSTOM_TOOLS.push(t);
  useListFilesV2(CUSTOM_TOOLS); // list_files v2: offset paging + nested folders (list-files.mjs)
  addFieldSchemas(CUSTOM_TOOLS); // `fields` projection on list_files / grep_repo (fields.mjs)
  return CUSTOM_TOOLS.map((t) => t.name);
}

// Adds git_blob_sha + bytes to an append_text result (one metadata read at the new commit), so every write tool reports
// the blob it wrote. Never turns a successful append into an error.
export function withBlobSha(gh, appendText) {
  return async (a) => {
    const r = await appendText(a);
    if (!r || r.git_blob_sha || !r.commit) return r;
    try {
      const p = String(a.path).split("/").map(encodeURIComponent).join("/");
      const m = await gh("GET", `/repos/${a.owner}/${a.repo}/contents/${p}?ref=${r.commit}`);
      if (m && m.data && m.data.sha) return { ...r, git_blob_sha: m.data.sha, bytes: m.data.size };
    } catch {}
    return r;
  };
}

export function runnerKeyMatches(runnerKey) {
  const want = crypto.createHash("sha256").update(String(runnerKey || "")).digest();
  return (req) => {
    const got = req.headers["x-runner-key"];
    if (typeof got !== "string" || !got || !runnerKey) return false;
    return crypto.timingSafeEqual(crypto.createHash("sha256").update(got).digest(), want);
  };
}

// ---------- review hardening 2026-12-01 (wrappers, so aggregator.mjs stays unchanged) ----------
// write_binary url downloads: every hop https and never a local / private address (redirects followed by hand, max 5),
// 120 s timeout, body read with a hard 100 MB cap before anything else sees it.
const PRIVATE_HOST_RE = /^(localhost|.*\.localhost|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[.*\])$/i;
// Agent review G27 (2026-12-13): the default is guardedFetch (net-guard.mjs: every address checked when connecting,
// IPv6 / NAT64 / 6to4 / CGNAT ranges included), and the host check is fetch_url's isPrivateHost - was a regex only.
export function makeSafeFetch(fetchImpl = guardedFetch, maxBytes = 100 * 1024 * 1024) {
  return async (url, init = {}) => {
    let cur = String(url), res;
    for (let hop = 0; ; hop++) {
      let u;
      try { u = new URL(cur); } catch { throw new Error("bad url"); }
      if (u.protocol !== "https:") throw new Error("url (and every redirect) must be https://");
      if (PRIVATE_HOST_RE.test(u.hostname) || isPrivateHost(u.hostname.replace(/^\[|\]$/g, ""))) throw new Error("url points to a local or private address");
      res = await fetchImpl(cur, { ...init, redirect: "manual", signal: AbortSignal.timeout(120000) });
      const loc = res.status >= 300 && res.status < 400 && res.headers.get("location");
      if (!loc) break;
      if (hop >= 5) throw new Error("too many redirects");
      try { await res.body?.cancel(); } catch {}
      cur = new URL(loc, cur).href;
    }
    if (!res.ok || !res.body || typeof res.body.getReader !== "function") return res;
    const reader = res.body.getReader();
    const parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (got > maxBytes) { try { await reader.cancel(); } catch {} throw new Error(`download is over ${maxBytes} bytes`); }
      parts.push(Buffer.from(value));
    }
    return new Response(Buffer.concat(parts), { status: res.status, headers: res.headers });
  };
}

// Official server calls: same as aggregator's, but a failed tools/list THROWS instead of returning no tools (the
// aggregator caches the list for the runner's lifetime, so a transient error would hide every official tool).
// #103: rate-limit text from the official server's tool errors.
const RATE_LIMIT_TEXT = /API rate limit exceeded|secondary rate limit|rate limit exceeded/i;
export function makeCallOfficial(fetchImpl = fetch, pool = null) {
  const once0 = makeCallOfficialOnce(fetchImpl);
  if (!pool) return once0;
  // #160: one hosted-server call counted per token source as "<source>/mcp" (its own API calls are not visible).
  const once = (gmsUrl, tok, body) => {
    if (body && body.method === "tools/call") {
      noteRequest(`${(pool.nameOf && pool.nameOf(tok)) || "unknown"}/mcp`);
      pool.noteDispatch?.(tok);
    }
    return once0(gmsUrl, tok, body);
  };
  return async (gmsUrl, token, body) => {
    const tool = body && body.params && String(body.params.name || "");
    // #131: a call on a repository an extra token should serve runs with that token (no reserve logic: other account).
    // #274: a user-scoped tool (star, watch, gists, notifications ...) acts as the owner's own account: a repository
    // rule or another account's extra token must not pick its token (the App always gets 403; an extra PAT would
    // star / watch as that other person). pool.current(tool) below keeps it on the owner's token (#124).
    if (pool.extraFor && tool && body.method === "tools/call" && !isUserScoped({ tool })) {
      const a = (body.params && body.params.arguments) || {};
      if (a.owner && a.repo) {
        let eff = "write";
        try { eff = effectOf(tool, a); } catch {}
        // #156: a repository rule comes first (an "only" rule that cannot run refuses here: nothing sent).
        const rt = pool.ruleToken ? pool.ruleToken({ owner: String(a.owner), repo: String(a.repo), write: eff !== "read" }) : null;
        if (rt && rt.error) return { jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: rt.error }] } };
        if (rt) { if (rt.src) noteExtraTokenUsed(rt.src.name); return once(gmsUrl, rt.token, body); }
        const ex = await pool.extraFor({ owner: String(a.owner), repo: String(a.repo), write: eff !== "read" });
        if (ex) return once(gmsUrl, ex.token, body);
      }
    }
    // #125: resolve the token once and blame the source that was really used (user-scoped tools use the primary).
    const tok = typeof token === "function" ? token(tool || undefined) : token;
    const name = (pool.nameOf && pool.nameOf(tok)) || pool.currentName();
    const m = await once(gmsUrl, tok, body);
    const r = m && m.result;
    const text = r && r.isError && Array.isArray(r.content) ? r.content.map((c) => c && c.text || "").join(" ") : "";
    if (!text || !RATE_LIMIT_TEXT.test(text)) return m;
    if (pool.confirmLimited) {
      const c = await pool.confirmLimited(name, text);
      if (!c.limited) {
        r.content.push({ type: "text", text: `Note: GitHub answered "rate limit", but the ${name === "primary" ? "main" : name} token still has ${c.remaining} calls left this hour, so this is a refusal (often something this token may not do), not a rate limit. The token was not switched.` });
        return m;
      }
    }
    // #167: a secondary limit is not exhaustion: no fake "0 left"; observe() parks the token for the Retry-after in the text.
    pool.observe(name, /secondary rate limit/i.test(text) ? {} : { "x-ratelimit-remaining": "0" }, 403, text);
    // Reads are repeated once with the reserve. Writes are not (a tool may make several GitHub calls); the caller is
    // told the next call uses the reserve.
    // #125: a user-scoped read is not repeated with the App (it could not do it; the real error is the limit)
    // #152: an explicit token choice is never switched: report the limit as it is.
    if (pool.choice && pool.choice() !== "auto") return m;
    if (pool.currentName() !== name && /^(get|list|search)_/.test(tool) && !isUserScoped({ tool })) return once(gmsUrl, typeof token === 'function' ? token(tool) : token, body);
    const next = pool.currentName();
    if (next !== name) r.content.push({ type: "text", text: `The ${name === "primary" ? "main GitHub" : `reserve (${name})`} token is rate limited; the next call uses ${next === "primary" ? "the main token" : `the reserve token (${next})`}. Check whether this write happened before repeating it.` });
    return m;
  };
}
function makeCallOfficialOnce(fetchImpl = fetch) {
  return async (gmsUrl, token, body) => {
    // A 2026-07-28 client's (ChatGPT) call carries params._meta["io.modelcontextprotocol/protocolVersion"]; the official
    // server refuses it when it differs from our MCP-Protocol-Version header ("[id] header ... does not match request
    // [id] ...", audit 2026-12-14/15: get_repository_tree, list_commits). Same strip as makeRemote.
    body = stripProtocolMeta(body);
    // #124: the tool name lets the token pool keep user-scoped tools (get_me, ...) on the primary token
    if (typeof token === "function") token = token(body && body.params && body.params.name);
    return dispatched(body, () => fetchImpl(gmsUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: "Bearer " + token, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(110000),
    }), async res => {
    const m = await readRpc(res, body.id, 'official server');
    if (body && body.method === "tools/list" && !(m && m.result && Array.isArray(m.result.tools))) {
      throw new Error(`official server tools/list failed: ${String((m && m.error && m.error.message) || "no tool list").slice(0, 200)}`);
    }
    return m;
    });
  };
}

// #152: calls that asked for an identity (server_info.tokens.choice).
export const tokenChoiceStats = { user: 0, reserve: 0, refused: 0 };

export function buildHandler({ runnerKey, token, gmsUrl, remote, gh = makeGh(token), liveStorage, audit = null, queue = null, idem = null, shaper = makeShaper(),
  pager = makePager(undefined, () => (shaper && shaper.config.enabled ? shaper.config.maxChars : 0)),
  verbosity = makeVerbosity(), git = null, wikiGit = null, ghcli = null, memory = null, pool = null, callOfficial = null, extras = [], redactor = null, tally = null, logKeeper = null, storageWatch = null, heartbeat = null, liveLog = null, appTokens = null, fullAppOwners = process.env.ALLOWED_OWNERS }) {
  // #83 item 34: every reply is scanned for this server's own secrets (+ secret shapes per REDACT_PATTERNS).
  // #83 item 33: _meta.ifc labels on our own tools' results (official tools are labelled by the official server).
  const ifcL = makeLabeler({ gh });
  const red = redactor || makeRedactor({ extraSecrets: () => [...(pool ? pool.secrets() : []), ...(typeof token === "string" ? [token] : [])] });
  // extras: tools only some modes offer, e.g. run_command in local mode (#85): [{ tool, tools, stats? , enabled }].
  for (const x of extras) if (x && x.enabled && x.tool && !CUSTOM_TOOLS.some((c) => c.name === x.tool.name)) CUSTOM_TOOLS.push(x.tool);
  const names = addExtraTools();
  // Writes through aggregator / extra tools keep an existing executable bit (filemode.mjs); copy_path in
  // file-tools sets modes itself, so it gets the plain client.
  const ghKeepMode = withModePreserve(gh);
  const tools = withFields({ ...makeTools({ gh: ghKeepMode, fetchImpl: makeSafeFetch() }), ...makeExtraTools({ gh: ghKeepMode, archiveOptions:{live:liveStorage} }), ...makeFileTools({ gh }), list_files: makeListFiles({ gh }) });
  if (tools.append_text) tools.append_text = withBlobSha(gh, tools.append_text);
  // download_folder (TODO-6 #101): a whole folder in one call (zip slices / file pages / save_to).
  const folderT = makeFolderTools({ gh });
  Object.assign(tools, folderT.tools);
  // fetch_url (owner 2026-12-12): download an https link -> save to a repo (split into < 100 MB parts) / send back / both.
  const urlT = makeUrlTools({ gh, liveStorage, hooks: memory });
  Object.assign(tools, urlT.tools);
  // full_app (owner 2026-12-15): any REST command of the full-permission App (admin page -> App commands).
  const appFetch=(url,init)=>countedFetch(appTokens?.rateTarget?.(String(new Headers(init.headers).get('authorization')||'').replace(/^Bearer /i,'')),Date.now,fetch,url,init);
  const faT = makeFullAppTool({ appTokens, allowedOwners: fullAppOwners || '',fetchImpl:appFetch,ghFor:tok=>makeGh(tok,appFetch) });
  Object.assign(tools, faT.tools);
  // wait_for_checks (research #83 items 24-25): server-side CI waiter + failed-job log triage.
  // #164: its polls are internal area "polling" (default: the reserve App), keeping the caller's token limits.
  // rerun_cancelled (2026-12-15): the re-run itself is a write by the caller, so it runs with the caller's token choice.
  const ciT = makeCiTools({ gh: internalGh("polling", gh), writeGh: gh });
  Object.assign(tools, ciT.tools);
  // read_pull_requests (research #83 item 22): many PRs of one repo in one call, per-item errors.
  const prT = makePrTools({ gh });
  Object.assign(tools, prT.tools);
  // repo_overview (research #83 item 26): what a repository is, in one call.
  const ovT = makeOverviewTools({ gh });
  Object.assign(tools, ovT.tools);
  // upload_release_asset (research #83 item 20): release asset upload to uploads.github.com.
  const relT = makeReleaseTools({ gh, fetchImpl: makeSafeFetch() });
  Object.assign(tools, relT.tools);
  // milestones / read_issue_comments / create_repository_from_template (research #83 items 19, 21, 23).
  const issT = makeIssueTools({ gh });
  Object.assign(tools, issT.tools);
  // search / fetch (research #83 item 27): the ChatGPT deep research / company knowledge interface.
  const resT = makeResearchTools({ gh });
  Object.assign(tools, resT.tools);
  // undo_commit (research #83 item 31): one new commit that puts back what a commit changed, where nobody changed it since.
  const undoT = makeUndoTools({ gh });
  Object.assign(tools, undoT.tools);
  // github_api (TODO-6 #94a): any REST / GraphQL call, judged per call by the Worker and guarded here.
  const api = makeGithubApi({ gh, maxChars: shaper?.config?.maxChars ?? 0 });
  tools.github_api = api.tools.github_api;
  // Real git (TODO-6 #94b): private clones on the runner; only git_push changes GitHub.
  // #131: git sessions / gh CLI on a repository an extra token serves use that token.
  const tokenFor = pool && pool.extraFor ? async (owner, repo, write) => { const ex = await pool.extraFor({ owner, repo, write }); return ex ? ex.token : null; } : null;
  const sourceOf=pool?.nameOf ? tok=>pool.noteDispatch ? pool.noteDispatch(tok) : pool.nameOf(tok) : null;
  const gitS = git || makeGitSessions({ token, gh, secrets: pool ? () => pool.secrets() : null,
    // Keep the pool entry name and current secret together; gh CLI still takes a bare token.
    tokenFor: pool?.extraFor ? (owner, repo, write) => pool.extraFor({ owner, repo, write }) : null, sourceOf });
  Object.assign(tools, gitS.tools);
  // wiki (research #83 item 18): a repository's wiki through its own git sessions on <repo>.wiki.git.
  // TODO 376b step 2: with git as a separate user its sessions live in the shared folder (git-user.mjs)
  const gitUser = gitRunAs();
  const wikiRoot = path.join(gitUser ? gitUser.root : scratchRoot(), "wiki-sessions");
  const wikiG = wikiGit || makeGitSessions({ token, gh, secrets: pool ? () => pool.secrets() : null, root: wikiRoot,
    remoteUrl: (o, r) => `https://github.com/${o}/${r}.wiki.git`, sourceOf });
  const wikiT = makeWikiTools({ git: wikiG, root: wikiRoot, gh });
  Object.assign(tools, wikiT.tools);
  // GitHub CLI (TODO-6 #94c): one allow-listed gh command per call, fixed to owner/repo.
  const ghC = ghcli || makeGhCli({ token, secrets: pool ? () => pool.secrets() : null, tokenFor, sourceOf,
    guard: (call, args) => checkGhWorkflows(gh, call, args) });
  Object.assign(tools, ghC.tools);
  for (const x of extras) if (x && x.enabled && x.tools) Object.assign(tools, x.tools);
  if (tools.upload_chunk) tools.upload_chunk = withLifecycleWarning(tools.upload_chunk);
  const identity = () => ({
    server: "custom-github-mcp", runner_version: SERVER_VERSION, commit: process.env.GITHUB_SHA || null,
    // #82 step 2: "local" = runner/local.mjs on the user's own machine (stdio), "runner" = behind the Worker.
    mode: process.env.MCP_MODE === "local" ? "local" : "runner",
    run_id: process.env.GITHUB_RUN_ID || null, started_at: STARTED_AT,
    // Platform P2 (additive; mode and run_id above are unchanged): this start of the server. On Actions the run id,
    // elsewhere "local-<12 hex>", new at every start.
    boot: runtimeId(),
    // #95: "a" = the only runner or layers 1+2; "b" = layers 3+4 (split layout). Same code and tools either way.
    runner_role: process.env.RUNNER_ROLE === "b" ? "b" : "a",
  });
  const diagnostics = () => {
    // Allowlist public fields before consulting extensible diagnostics providers.
    if (!infoOwner()) {
      const { idle_minutes, max_open, max_total_mb, min_free_mb, open, bytes, refused } = uploadStats(UPLOADS_ROOT);
      const { peak_pct, refused: memRefused, restarts } = memory?.stats() || {};
      const http = extras.find(x=>x?.tool?.name==='http')?.stats?.();
      const scope=infoScope();
      return { ...identity(), rate:scope && pool?.visibleRate ? pool.visibleRate(scope) : rateSummary([]),
        uploads: { idle_minutes, max_open, max_total_mb, min_free_mb, open, bytes, refused },
        memory: { peak_pct, refused:memRefused, restarts }, gh_cli:ghC.stats(),
        ...(http ? {http:{enabled:http.enabled}} : {}), own_tools: names };
    }
    return ownerInfo();
  };
  const ownerRate = (inventory=false) => {
    const report=pool?.rate?.({inventory})??rateSummary([]);
    return inventory ? report : {...report,identities:report.identities.map(({permissions,...row})=>row)};
  };
  const ownerInfo = () => ({
    ...identity(),
    rate:ownerRate(),
    allowed_owners: String(process.env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean),
    audit_log: { ...(audit ? (({ enabled, sink, buffered, written, failures, dropped, last_error, last_flush }) => ({ enabled, sink, buffered, written, failures, dropped, last_error, last_flush }))(audit.stats()) : { enabled: false, sink: "off" }),
      ...audit?.groupStats?.(), ...(auditSink().warning ? { warning: auditSink().warning } : {}) },
    // #82 step 1: where this server keeps its files (MCP_SCRATCH_DIR / UPLOAD_DIR / AUDIT_FILE_DIR change them).
    storage: { scratch_dir: scratchRoot(), upload_dir: UPLOADS_ROOT, ...(auditSink().mode === "file" ? { audit_dir: auditSink().dir } : {}) },
    queue: queue ? { ...queue.config, ...queue.stats() } : { enabled: false },
    idempotency: idem ? idem.stats() : null,
    output_budget: shaper ? shaper.stats() : { enabled: false },
    auto_paging: pager ? pager.stats() : { enabled: false },
    verbosity: verbosity ? verbosity.stats() : { enabled: false },
    github_api: api.stats(),
    git_sessions: gitS.stats(),
    gh_cli: ghC.stats(),
    download_folder: folderT.stats(),
    fetch_url: urlT.stats(),
    full_app: faT.stats(),
    wait_for_checks: ciT.stats(),
    read_pull_requests: prT.stats(),
    repo_overview: ovT.stats(),
    upload_release_asset: relT.stats(),
    issue_tools: issT.stats(),
    research_tools: resT.stats(),
    wiki: { ...wikiT.stats(), sessions_open: wikiG.stats().open },
    undo_commit: undoT.stats(),
    strict_args: { ...argStats },
    ref_retry: { tries: refRetryTries(), ...refRetryStats },
    gh_read_retry: { retries: ghReadRetries(), statuses: [502, 503, 504], ...ghRetryStats },
    official_write_guard: { ...officialGuardStats },
    workflow_merge_guard: { ...workflowGuardStats },
    ...Object.fromEntries(extras.filter((x) => x && x.tool && x.stats).map((x) => [x.tool.name, x.stats()])),
    uploads: uploadStats(UPLOADS_ROOT),
    memory: memory ? memory.stats() : { enabled: false },
    lifecycle: lifecycle(),
    tokens: { ...(pool ? pool.stats() : { reserve: "not set up" }), choice: { argument: "token: auto | user | reserve", ...tokenChoiceStats } },
    redaction: red.stats(),
    ifc_labels: ifcL.stats(),
    own_tools: names, note: "Official GitHub MCP tools are also served (writes run directly, no forms).",
  });
  tools.server_info = async ({view}) => {
    if(view===undefined)return {...diagnostics(),views:infoViews};
    const wanted=new Set(typeof view==='string'?view.split(',').map(v=>v.trim()):Array.isArray(view)?view:[]);
    if(!wanted.size || [...wanted].some(v=>!infoViews.includes(v)))return {views:infoViews};

    // Project from the existing tier-specific response. Never merge a private
    // block into a restricted response merely because a section was requested.
    const data=diagnostics(), out=wanted.has('full')?{...data}:{};
    const pick=keys=>{for(const key of keys)if(Object.hasOwn(data,key))out[key]=data[key];};
    for(const [section,keys] of Object.entries(infoSections))if(wanted.has(section))pick(keys);
    if(wanted.has('usage'))pick(extras.map(x=>x?.tool?.name).filter(Boolean));
    if(wanted.has('rate'))out.rate=data.rate;
    if(wanted.has('summary')){
      const {runner_version,commit,memory:m,queue:q,audit_log:a,rate}=data;
      const lowest=rate.identities.reduce((low,row)=>Number.isFinite(row.remaining)&&
        (!low||row.remaining<low.remaining)?row:low,null);
      Object.assign(out,{runner_version,commit,slot:data.lifecycle?.slot??null,minutes_left:data.lifecycle?.minutes_left??null,
        health:{audit_failures:a?a.failures??0:null,memory_refused:m?.refused??null,peak_pct:m?.peak_pct??null,
          queue_waiting:q?.waiting??null,queue_refused:q?.refused_full??null,queue_timeouts:q?.timed_out??null},
        rate_totals:rate.totals,lowest_remaining:lowest});
    }
    if(wanted.has('apps')){
      // Only trusted owners receive the installation inventory.
      const rows=infoOwner()?ownerRate(true).identities:data.rate.identities;
      out.apps=rows.filter(x=>x.kind!=='pat');
    }
    if(wanted.has('tokens')){
      const sources=[],tokens=[];
      if(data.tokens)out.tokens=data.tokens;
      else {
        for(const row of data.rate.identities)
          (['primary','reserve_pat','app'].includes(row.name)?sources:tokens).push(row);
        out.tokens={sources,extra:{tokens}};
      }
    }
    if(wanted.has('tools')){
      out.own_tools=data.own_tools;
      // Never initiate discovery on a diagnostic read.
      if(infoOwner())out.official_tools=h.state.officialTools?.map(t=>t.name)??[];
    }
    return out;
  };
  // Output shaping (shaping.mjs): every tool reply fits OUTPUT_MAX_CHARS, trimmed honestly with a note.
  // Auto-paging (pager.mjs) sits INSIDE the budget: it adds whole pages only while they fit, so the shaper rarely cuts.
  // Detail levels (verbosity.mjs) sit outside the pager (slim the merged pages) and inside the budget.
  // callOfficial: local mode (#82 step 2) passes its own (hosted GitHub MCP or none) when no official binary runs.
  const baseOfficial = callOfficial || makeCallOfficial(fetch, pool);
  let official = pager ? pager.official(baseOfficial) : baseOfficial;
  let rem = pager ? pager.remote(remote) : remote;
  if (verbosity) { official = verbosity.official(official); rem = verbosity.remote(rem); }
  // /status in_flight: run.sh waits for running calls to finish before a hand-over stop (#79 part 3).
  // run_id (#104): the Worker checks that GET /status through a Workers VPC binding reached THIS run.
  // version / started_at / max_minutes (#135): the admin page status panel shows them (no secrets).
  const startedAt = new Date().toISOString();
  let watchdog;
  const extraStatus = includeRate => ({ ...(includeRate && pool?.rate ? {rate:pool.rate({inventory:true})} : {}),
    ...(watchdog ? {official_health:watchdog.stats()} : {}), in_flight: memory ? memory.stats().in_flight : null, run_id: process.env.GITHUB_RUN_ID || null,
    ...(audit?.stats?.().rerouted?{log_rerouted:audit.stats().rerouted}:{}),
    version: SERVER_VERSION, started_at: startedAt, max_minutes: Number(process.env.MAX_MINUTES) || null,
    ...(tally ? { calls: tally.summary() } : {}), ...(logKeeper ? { log_keeper: logKeeper.stats() } : {}), ...(storageWatch ? { storage: storageWatch.stats() } : {}),
    ...(heartbeat ? { heartbeat: heartbeat.stats() } : {}), ...(liveLog ? { live_log: liveLog.stats() } : {}) });
  const officialWriteGuard = makeOfficialWriteGuard(gh);
  // Unsigned bot commits (commit-signing.mjs): official commit writes that would use the app token run as our own.
  const officialCommitRoute = pool ? makeUnsignedOfficialWrites({ gh, pool, commitChanges }) : null;
  const explainNotFound = makeNotFoundExplainer(gh);
  const checkMerge = makeMergeChecker(gh);
  const invalidateReads=pool?.invalidateReads;
  const h = !shaper ? createHandler({ runnerKey, token, gmsUrl, tools, invalidateReads, remote: rem, callOfficialImpl: official, extraStatus, ifcLabel: ifcL.labelFor, officialWriteGuard, officialCommitRoute, explainNotFound, checkMerge })
    : createHandler({ runnerKey, token, gmsUrl, tools, invalidateReads, shapeResult: shaper.object, remote: shaper.remote(rem),
      callOfficialImpl: shaper.official(official), extraStatus, ifcLabel: ifcL.labelFor, officialWriteGuard, officialCommitRoute, explainNotFound, checkMerge });
  const watchDir = process.env.GMS_WATCH_DIR;
  if (watchDir && gmsUrl === 'http://127.0.0.1:8082/' && !callOfficial) {
    watchdog = officialHealth({
      generation() {
        const pid = Number(fs.readFileSync(`${watchDir}/pid`, 'utf8'));
        if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('missing official PID');
        process.kill(pid, 0);
        return pid;
      },
      async probe(signal) {
        let once = makeCallOfficialOnce((url, opts) => fetch(url, {...opts, signal, redirect:'error'}));
        if (pager) once = pager.official(once);
        if (verbosity) once = verbosity.official(once);
        return catalog(m => once(gmsUrl, token, m), 'local-health');
      },
      refresh(list) {
        // Refresh through the regular decorators, preserving hosted-only routes.
        h.refreshDiscovery(list);
      },
      requestRestart: () => fs.writeFileSync(`${watchDir}/restart`, 'restart')
    });
    setInterval(watchdog.tick, 20000).unref();
  }
  return { ...h, watchdog, downloads: urlT, http: withRedaction(h.http, red) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runnerKey = process.env.RUNNER_KEY;
  const token = process.env.MCP_GH_PAT;
  if (!runnerKey || runnerKey.length < 16 || !token) {
    console.error("RUNNER_KEY (>= 16 chars) and MCP_GH_PAT are required");
    process.exit(1);
  }
  // #103 reserve token: primary MCP_GH_PAT, reserve = GitHub App (GH_APP_*) and/or RESERVE_PAT of another account.
  // #131 extra tokens: secret EXTRA_GH_PATS (B) + the admin page list fetched from the Worker (A).
  // Reuse the authenticated poll; never slow revocation or App approval checks.
  let saverUntil = 0;
  let applyLogSettings,initialLogs;
  const saving = () => Date.now() < saverUntil;
  const quotaFetch = async (url, init) => {
    if(String(url).endsWith('/runner/tokens'))init={...init,headers:{...init.headers,'x-log-settings':'1'}};
    const response = await fetch(url, init);
    if (response.ok && String(url).endsWith('/runner/tokens')) {
      const raw=response.headers.get('x-log-settings');
      if(raw)try{
        const values=JSON.parse(raw);
        if(applyLogSettings)applyLogSettings(values);else initialLogs=values;
      }catch{console.warn('Invalid log settings; keeping previous values')}
      const now = Date.now();
      saverUntil = response.headers.get('x-cf-quota-saver') === 'on'
        ? Math.min(now + 180000, (Math.floor(now / 86400000) + 1) * 86400000) : 0;
    }
    return response;
  };
  const extras0 = makeExtraTokens({ fetchImpl: quotaFetch, primary: token, envText: process.env.EXTRA_GH_PATS || "", workerUrl: process.env.WORKER_URL || "",
    runnerKey, log: (m) => console.log(m) });
  // #187 connect App (public GitHub App other accounts install): used only for installations approved on the admin
  // page, never for the owners in ALLOWED_OWNERS (snapshot before extra owners are merged in). Off without GH_CONNECT_APP_*.
  const ownOwnersSnap = String(process.env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean);
  const connect = makeConnectApp({ appId: process.env.GH_CONNECT_APP_ID || "", appKey: process.env.GH_CONNECT_APP_PRIVATE_KEY || "",
    workerUrl: process.env.WORKER_URL || "", runnerKey, ownOwners: () => ownOwnersSnap, log: (m) => console.log(m) });
  const extras = withConnect(extras0, connect);
  const pool = makeTokenPool({ primary: token, reservePat: process.env.RESERVE_PAT || "", appId: process.env.GH_APP_ID || "",
    appKey: process.env.GH_APP_PRIVATE_KEY || "", appInstallationId: process.env.GH_APP_INSTALLATION_ID || "", log: (m) => console.log(m), extras });
  await Promise.race([pool.init().catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);
  // Owners an extra token reaches are allowed too (ALLOWED_OWNERS + them), kept in sync with the token list.
  const baseOwners = String(process.env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean);
  const syncOwners = () => { const all = [...new Set([...baseOwners, ...pool.extraOwners()].map((x) => x.toLowerCase()))]; process.env.ALLOWED_OWNERS = all.join(","); };
  syncOwners();
  setInterval(() => { pool.refresh().then(syncOwners, () => {}); }, 60000).unref();
  const tokenNow = (tool) => pool.current(tool);
  const gh = makeGh(token, (url, init) => pool.fetch(url, init), { credentialKind: pool.credentialKind });
  // Files GitHub's REST blob API refuses as too large (>= ~30 MB) are pushed with git instead (big-blobs.mjs).
  setBigBlobPusher(makeGitBlobPusher({ token: tokenNow }));
  const remote = process.env.REMOTE_MCP_URL === "off" ? null : makeRemote({ token: tokenNow, sourceName: pool.noteDispatch });
  // The log repo may belong to any account: optional secret AUDIT_LOG_TOKEN (a token of that account with Contents RW
  // on that repo only) is used for the log; without it the server token MCP_GH_PAT is used.
  // #157: without it the log writes are internal area "audit" (INTERNAL_TOKEN), in a clean context (no caller limits).
  const rescue=process.env.WORKER_URL?logRescue(process.env):null;
  const monitored=client=>async(url,init)=>{
    const response=await client(url,init);
    if(init.method!=='GET')writer.observe(response.headers);
    return response;
  };
  const logGh=makeGh(token,monitored((url,init)=>pool.fetch(url,init)),{credentialKind:pool.credentialKind});
  const auditGh = process.env.AUDIT_LOG_TOKEN ? makeGh(process.env.AUDIT_LOG_TOKEN,monitored(fetch)) : internalGh("audit", logGh, { inherit: false });
  const logsGh = internalGh("logs", logGh, { inherit: false });
  const adminGh=makeGh(token);
  const liveStorage=process.env.GITHUB_ACTIONS==='true' && process.env.WORKER_URL &&
    !storageConfig().off && String(process.env.STORAGE_ROLLOVER||'auto').toLowerCase()==='auto'
    ? makeRollover({env:process.env,control:workerControl(process.env),admin:adminGh,
      credential:role=>role==='audit'?auditGh:role==='logs'?logsGh:adminGh,
      ...storageProofSources(pool,extras,process.env),
      writeMarker:()=>fs.writeFileSync(path.join(process.env.RUNNER_TEMP||'/tmp',`.storage-handover-${process.env.GITHUB_RUN_ID}`),'1',{mode:0o600}),
      notify:result=>console.log('storage rollover: '+result)}) : undefined;
  // #82 step 1: AUDIT_SINK = repo (AUDIT_LOG_REPO) | file (AUDIT_FILE_DIR, default <MCP_DATA_DIR>/audit) | off;
  // unset = repo when AUDIT_LOG_REPO is set, else off (existing deployments unchanged).
  const sink = auditSink();
  if (sink.warning) console.log(`audit log: ${sink.warning}`);
  const writer=groupedLogs({clients:{audit:auditGh,logs:logsGh},live:liveStorage,commit:commitChanges,
    alert:()=>rescue?.alert(),
    quarantine:(count,ids)=>rescue?.quarantine(count,ids),
    env:{...process.env,AUDIT_LOG_REPO:sink.mode==='repo'?process.env.AUDIT_LOG_REPO:''},
    // #160 part 2b: last known calls left per token source, from GitHub's own reply headers
    rateSample: () => (pool.stats().sources || []).filter((s) => s.enabled && Number.isFinite(s.remaining))
      .map((s) => ({ source: s.name, remaining: s.remaining, limit: s.limit })),
  });
  applyLogSettings=writer.configure;
  if(initialLogs)try{writer.configure(initialLogs)}catch{console.warn('Invalid initial log settings')}
  const audit = sink.mode === "file" ? makeAuditLog({ local: true, appendText: makeFileAppend(sink.dir) }) : writer.audit;
  audit.groupStats=()=>{
    const {batches,files_per_batch,api_calls_saved,journal_pending,skipped,rerouted=0}=writer.metrics();
    return {batches,files_per_batch,api_calls_saved,journal_pending,skipped,rerouted,settings:writer.settings()};
  };
  const interval=sink.mode==='file'?auditSettings().flushMs:writer.interval;
  writer.flush();
  if(rescue && (writer.audit.enabled || process.env.LOG_KEEP_REPO)){
    const recover=()=>rescue.recover(writer).catch(()=>console.warn('Log journal recovery deferred'));
    recover();
    // The successor may already be running when the old VM drains.
    for(const ms of [90000,300000])setTimeout(recover,ms).unref();
  }
  // TODO #77 queue: OFF unless QUEUE=on (then QUEUE_CONCURRENCY / QUEUE_MAX_PENDING / QUEUE_MAX_WAIT_MS apply).
  const queue = makeQueue(queueConfig());
  const idem = makeIdempotencyStore();
  // #79 part 6: memory guard. Refuses new calls above MEM_REFUSE_PCT; above MEM_RESTART_PCT with nothing running it
  // exits 75 and runner/supervise.mjs starts a fresh server (audit flushed first when the log is on).
  let finalLogs=()=>writer.close();
  const memory = makeMemoryGuard({ onRestart: () => {
    console.log("memory above MEM_RESTART_PCT with no call running: restarting the runner server");
    const done = () => process.exit(75);
    Promise.race([finalLogs(5000),new Promise(r=>setTimeout(r,5000))]).finally(()=>{
      if(writer.metrics().journal_pending)console.error('Memory restart: pending log journal will replay on restart');
      done();
    });
  } });
  // After a planned restart the old git sessions / gh scratch folders belong to nobody: delete them (#79 part 5).
  if (Number(process.env.RUNNER_RESTARTS) > 0) {
    for (const d of ["git-sessions", "wiki-sessions", "gh-cli"]) { try { fs.rmSync(path.join(scratchRoot(), d), { recursive: true, force: true }); } catch {} }
  }
  const tally = makeCallTally(); // #172 (a): per-tool counts, in /status and in run.sh's stop summary
  // #172 (b): copy finished runner job logs to LOG_KEEP_REPO (internal area "logs", default the reserve App).
  const logKeeper = makeLogKeeper({ gh: logsGh, live:liveStorage, config: logKeepConfig(), log: (m) => console.log(m),
    writer });
  const stopKeeper=logKeeper.start();
  // #162 step 1: size of the repositories the server writes (audit log, LOG_KEEP_REPO) -> /status -> admin page alert.
  const storageWatch = makeStorageWatch({ saving, gh: logsGh, rollover:liveStorage, config: storageConfig(), log: (m) => console.log(m) });
  storageWatch.start();
  // #194 (c)+(d): heartbeat note in the audit every HEARTBEAT_MIN min; live log tail to LOG_KEEP_REPO every
  // LIVE_LOG_EVERY_MIN min and on stop (a runner whose VM dies leaves an EMPTY GitHub log).
  const heartbeat = makeHeartbeat({ saving, audit, memory, log: (m) => console.log(m) });
  if (heartbeat.start()) heartbeat.beat();
  const liveRedactor = makeRedactor({ extraSecrets: () => [...pool.secrets(), ...(typeof token === "string" ? [token] : [])] });
  const liveLog = makeLiveLog({ gh: logsGh, redact: (t) => liveRedactor.redact(t, "live_log"), log: (m) => console.log(m),
    commit: writer.upload });
  liveLog.start();
  const h = buildHandler({ runnerKey, token: tokenNow, gmsUrl: process.env.GMS_URL || "http://127.0.0.1:8082/", remote, gh, liveStorage, audit, queue, idem, memory, pool, tally, logKeeper, storageWatch, heartbeat, liveLog, appTokens: extras0, fullAppOwners: baseOwners.join(',') });
  finalLogs=ms=>finishLogs(writer,heartbeat,stopKeeper,liveLog,logKeeper,sink.mode==='file'?audit:null,ms);
  // Order: audit -> key check -> idempotency -> queue -> tool. Audit outside so recorded durations include waiting;
  // idempotency before the queue so a repeat is answered at once without taking a slot. Unauthorised requests go
  // straight to h, which refuses them.
  const keyOk = runnerKeyMatches(runnerKey);
  // Innermost: the tool runs inside its own request's context (x-mcp-workflows), however the queue schedules it.
  const queued = withQueue(withCallContext((req, res) => h.http(req, res)), queue);
  // #152: the per-call `token` argument is taken off here (after idempotency: a different choice is a different call).
  let deduped = withIdempotency(withTokenChoice(queued, pool, tokenChoiceStats), idem);
  if (process.env.MCP_RULE_SOURCES !== undefined) {
    try {
      const { sourceNames } = await import('./rule-sources.mjs');
      if (sourceNames(process.env).includes('file')) {
        const { machineRules } = await import('./machine-rules.mjs');
        deduped = machineRules(deduped, process.env);
      }
    } catch { console.error('rules: invalid machine source or file; refusing to start'); process.exit(1); }
  }
  const guarded = withMemoryGuard(deduped, memory);
  // Unwrap FIRST so memory, machine policy, idempotency and queue see the inner tool.
  const unwrapped = withUnwrap(guarded);
  const gated = (req, res) => (keyOk(req) ? unwrapped(req, res) : h.http(req, res));
  // #160 part 3: GET /usage serves the daily rollups to the admin page (the Worker does not know the log repo).
  const usageReader = makeServerUsageReader(audit, sink, auditGh,process.env,liveStorage);
  const serve = withUsage(withAudit(gated, audit, keyOk, tally), usageReader, keyOk);
  const port = Number(process.env.PORT || 8090);
  // F1 MCP Tasks (tasks.mjs): an x-mcp-task call is answered 202 and re-sent to this server itself (full pipeline);
  // counted as in flight (memory guard) until its result is reported, so a hand-over waits for it.
  const tasked = withTasks(serve, { selfUrl: `http://127.0.0.1:${port}`, workerUrl: process.env.WORKER_URL || "", runnerKey, keyOk,
    hooks: { enter: () => memory.enter(), leave: () => memory.leave() }, log: (m) => console.log(m) });
  // #79: delete idle uploads every 5 minutes even when nobody uploads (frees disk in long runner sessions).
  setInterval(() => { try { sweepUploads(UPLOADS_ROOT); } catch {} }, 300000).unref();
  setInterval(() => { try { memory.tick(); } catch {} }, 10000).unref();
  // F3 files extension (files.mjs): PUT /files/<id> stores an out-of-band upload, GET /files/blob/... streams a blob.
  const filed = withFiles(tasked, { root: UPLOADS_ROOT, keyOk, hooks: { enter: () => memory.enter(), leave: () => memory.leave() },
    ownerAllowed: (o) => String(process.env.ALLOWED_OWNERS || "").toLowerCase().split(",").filter(Boolean).includes(String(o).toLowerCase()),
    fetchBlob: (o, r, sha) => pool.fetch(`https://api.github.com/repos/${o}/${r}/git/blobs/${sha}`, { headers: { accept: "application/vnd.github.raw", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" } }) });
  const e2e={key:process.env.E2E_TUNNEL_KEY,runnerKey,runId:process.env.GITHUB_RUN_ID,hasTool:h.hasTool};
  const side=createSideTunnel(filed,{...e2e,keyOk});
  http.createServer((req, res) => {
    if(req.url==='/e2e/open' || req.url==='/e2e/close'){
      side.control(req,res).catch(()=>res.destroy());
      return;
    }
    if(req.headers['x-e2e-tunnel-key']!==undefined){
      side.primary(req,res).catch(()=>{try{res.writeHead(500);res.end()}catch{}});
      return;
    }
    if(req.url==='/log-writes'){
      if(!keyOk(req)){res.writeHead(401);res.end();return}
      if(!['GET','POST'].includes(req.method)){res.writeHead(405);res.end();return}
      const send=()=>{
        const {batches,files_per_batch,api_calls_saved,journal_pending,last_flush}=writer.metrics();
        res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
        res.end(JSON.stringify({batches,files_per_batch,api_calls_saved,journal_pending,last_flush}));
      };
      if(req.method==='GET')send();
      else Promise.all([writer.flush(),sink.mode==='file'?audit.flush():null]).then(send,()=>{res.writeHead(503);res.end()});
      return;
    }
    if(req.method==='POST' && ['/storage/rotate','/storage/refresh'].includes(req.url)) {
      if(!keyOk(req)){res.writeHead(401);res.end();return;}
      if(!liveStorage){res.writeHead(409);res.end();return;}
      const task=req.url==='/storage/refresh' ? liveStorage.broadcast().then(()=>true) :
        liveStorage.rotateNow(req.headers['x-storage-role'],req.headers['x-storage-repo']);
      task.then(ok=>{res.writeHead(ok?204:409);res.end();},()=>{res.writeHead(503);res.end();});
      return;
    }
    replayRoute(req);
    filed(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} });
  })
    .listen(port, "127.0.0.1", () => console.log(`custom GitHub MCP runner ${SERVER_VERSION} listening on 127.0.0.1:${port} (audit log ${audit.enabled ? `on, every ${interval / 1000} s` : "off"}, queue ${queue.config.enabled ? `on: ${queue.config.concurrency} at once, ${queue.config.maxPending} waiting, ${queue.config.maxWaitMs} ms` : queue.mode === "branch_lock" ? "off, branch lock on" : "off"})`));
  if(writer.audit.enabled || process.env.LOG_KEEP_REPO)writer.start();
  if(sink.mode==='file')setInterval(()=>audit.flush().catch(()=>{}),interval).unref();
  { // Accepted background work must drain even with audit and live logs off.
    // Last audit flush (+ #194 last live log) on shutdown. 8 s was too short for a full batch to the log repo (several
    // GitHub calls); run.sh waits AUDIT_SHUTDOWN_MS + 5 s for this process before killing it.
    let leaving = null;
    const last = () => leaving || (leaving = Promise.race([
      Promise.allSettled([h.downloads.drain(),rescue?
        rescue.stop(writer,finalLogs(shutdownMs(process.env)),shutdownMs(process.env)).catch(()=>console.error('Log journal transfer failed')):
        finalLogs(shutdownMs(process.env))]),
      new Promise((r) => setTimeout(r, shutdownMs(process.env)))]).finally(() => {
        const pending = h.downloads.pending();
        const remaining=writer.metrics().journal_pending;
        if(remaining)console.error(`Shutdown deadline: ${remaining} journal records not confirmed; retain the runner disk`);
        if (pending.length) console.error('Download shutdown deadline; verify unresolved saves before retrying', JSON.stringify(pending));
        process.exit(0);
      }));
    process.on("SIGTERM", side.stop);
    process.on("SIGINT", side.stop);
    process.on("exit", side.stop);
    process.on("SIGTERM", last);
    process.on("SIGINT", last);
  }
}
