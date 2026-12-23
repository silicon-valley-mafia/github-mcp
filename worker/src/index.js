import { retryHeaders, retrySeconds, retryText, retryMeta, wakeRetry } from './retry.js';
import { rateDelay } from './profiles.js';
import { POLICY_MS } from './hot-reads.js';
import { marchBatch } from './march-batch.js';

// Includes calls waiting for wake, branch admission or a runner slot.
let serviceMs = 1000;
// Only timing data lives across invocations. Cancellation can skip finally.
const admissions = new Set();
function inFlight() {
  if (!admissions.size) return 0;
  const now = Date.now();
  for (const a of admissions) if (now - a.start >= a.ttl) admissions.delete(a);
  return admissions.size;
}
function admit(env, signal) {
  const duration = (v, fallback) => Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fallback;
  // Default 300 s: forward 110 + wake 40 + 150 (branch wait up to 105 + recovery).
  const ttl = duration(env.FORWARD_TIMEOUT_MS ?? 110000,110000) +
    duration(env.WAKE_WAIT_MS ?? 40000,40000) + 150000;
  const entry = {start:Date.now(),ttl};
  const release = () => admissions.delete(entry);
  if (!signal?.aborted) {
    signal?.addEventListener?.('abort',release,{once:true});
    admissions.add(entry);
  }
  return () => {
    release();
    signal?.removeEventListener?.('abort',release);
  };
}
// Cloudflare Quick Tunnels reject requests above 200 concurrent forwards (#79).
const QUICK_TUNNEL_CONCURRENCY = 200;
// Admission snapshot, not a reservation: leave headroom for traffic already
// past ingress. Never cancel admitted calls or throttle runner control routes.
const SHED_AT = 150;
const busyDelay = () => retrySeconds(serviceMs * Math.max(1, Math.ceil(inFlight() / QUICK_TUNNEL_CONCURRENCY)));
let wakeSamples = {};
function observeWake(role, registeredAt) {
  const mark = wakeMem[role];
  const ms = Number(registeredAt) - mark;
  if (mark && ms > 0 && ms <= WAKE_DEDUP_MS) wakeSamples[role] = { at: Number(registeredAt), ms };
}
function wakeDelay(role = 'a') {
  return wakeRetry(wakeMem[role], wakeSamples[role], Date.now());
}
function hinted(response, seconds) {
  if (seconds) response.headers.set('retry-after', String(seconds));
  return response;
}
import {resetBursts, waitShared, claimOnce, incident, listSlot, listResponse, orderedTools} from './burst.js';
import {recentSettings, runnerQuotaSettings} from './cron-state.js';
import {callCatalog, catalogChanged, resetHotReads, ProfilePending} from './hot-reads.js';
import {readFlights, readOwner, bounded} from './read-flight.js';
const settingsReads = readFlights(), runnerReads = {a:readFlights(), b:readFlights()};
import { readRpc } from './rpc-reader.js';
import { claimWrite, receipt, sweepReceipts } from './write-receipts.js';
import { quotaTick, quotaSlot, saverOn } from './cf-quota.js';
import { scrubEvent } from './admin-events.js';
import {signingStatus} from './signing-key.js';
// custom GitHub MCP - front door Worker (fixed address for any MCP client).
// - Checks the client key (Authorization: Bearer <MCP_KEY>), constant-time.
// - Dual-era (protocol.js): legacy clients use initialize as before; 2026-07-28 clients send per-request _meta
//   and may call server/discover.
// - Answers initialize / ping / tools/list itself (tool list cached from the last runner), so clients can connect
//   while the runner sleeps.
// - tools/call: forwards to the runner (GitHub Actions job behind a Quick Tunnel); wakes it when it is not running.
// - /runner/register and /runner/unregister: called by the runner with X-Runner-Key.
// - Wake-ups are deduplicated by a Durable Object lock (WakeLock): one runner start per wake, even when calls arrive
//   together at different Worker instances (KV is eventually consistent and caches "not found" reads, so it can't).
// Free plan care: 10 ms CPU per request (this file only checks keys and forwards), KV writes only on
// register / unregister / wake (never per call).

export const VERSION = "0.42.0";
import { policyOn, policyScope, seedPolicy } from './policy-copy.js';
import { flushPolicy, tracking } from './policy-follow.js';
import {rescue} from './log-rescue.js';
import {logKey,logConfig} from './admin-next/log-writes.js';
import { handleAdmin, adminCleanupTick, snapshotTick, recoverStorage, getRepoVariables } from './admin.js';
import { coordinate,validPlan } from './storage-roles.js';
import { lateFailure,storageCommand } from './storage-recovery.js';
import { logLocked as storageEvent, quotaEvent, tunnelEvent } from './admin.js';
import { eventsTick, eventsIdle, cronCalls } from "./admin-events-routes.js"; // weekly admin-event files
import { housekeepingTick } from "./housekeeping-backstop.js";
import { scheduleBackstopTick } from "./schedule-backstop.js";
import { rerunDroppedTick } from "./rerun-dropped.js";
import { scheduleWatchTick } from "./schedule-watch.js";
import { eraOf, checkModern, modernResult, discoverResult, modernMessage, MODERN_METHODS, ERR, META_CAPS, META_VERSION, answerVersion, runnerVersion } from "./protocol.js";
import { confirmGate } from "./confirm.js";
import { withIcons, promptsWithIcons, serverInfoWithIcons, iconResponse } from "./icons.js";
import { TASK_HEADER, TASKS_EXT, TASK_STALE_MS, tasksOn, taskEligible, createTask, createResult, taskMethod, finishTask, storeCall } from "./tasks.js";
import { FILES_EXT, FILE_TOOLS, filesOn, serverSettings, clientFiles, withFileArgs, fileGate, confirmedByFileState, handleUpload, downloadMeta, handleDownload } from "./files.js";
import { keyId, loadProfiles, loadProfilesForCall, profileFor, seedExistingKeys, filterTools, checkCall, rateOk, effectOf, extraTokensHeader, tokenPinHeader, tokenAccessHeader, codeGuardOf, parseCodeGuard, denyPathsHeader, readOnlyHeader, copyGuardHeader } from "./profiles.js";
import { FULL_APP_CFG_KEY, normFullAppCfg, fullAppHeader, ownersOfRepos, deploymentOwners, appOwnerProblem, catalog as appCatalog, effectiveCommand, toRequest as appRequest, publicTarget } from "./full-app.js";
import {rateScopeHeader,toolScopeHeader} from './profiles.js';
// 2026-12-15 full_app: the server-wide switch + which App (admin page -> App commands); read on every use, so Off is instant.
export async function loadFullAppCfg(env) {
  const cfg = normFullAppCfg(env.STATE ? await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null) : null);
  // baOC02 round 11: the chosen App's "user sign-in" switch, read per call, so switching it off works at once (the
  // runner's token copy refreshes only about once a minute). Unreadable = off.
  if (cfg.on && cfg.app) {
    try { const t = (await loadExtra(env)).tokens.find((x) => x.name === cfg.app && x.kind === "app"); cfg.user_signin = !!(t && t.user_signin === true); }
    catch { cfg.user_signin = false; }
  }
  return cfg;
}
const FULL_ALL = { max_risk: 5, allow: [], deny: [], tokens: true }; // profiles off = owner-only server
import { runnerTokens, saveRunnerStatus, loadExtra } from "./extra-tokens.js";
import { runnerConnect, saveConnectStatus } from "./connect.js";
import { SKILLS_EXT, SKILLS_CACHE, skillsOn, listSkills, getSkill, isSkillUri, readSkillResource, skillResourceList } from "./skills.js";
import { listingMode, listFor, searchTools, unwrapCall, unwrapPrefix, GITHUB_TOOL, GITHUB_TOOLS_TOOL, GITHUB_CALL_TOOL } from "./listing.js";
import { parseRunnerSetting, TIMED_MIRROR_SETTINGS, TIMED_MIRROR_SETTING_NAMES } from "./runner-settings.js";
import { mirrorOn, mirrorScope, flushMirror, reconcileTick, noteReconcile } from "./timed-mirror.js"; // 3d: shadow-only lifecycle mirror (off by default)
import { observe as tapObserve } from "./timed-tap.js"; // 3f-2: sampled tap of already-made classic decisions (shadow only, off by default)
import { hasWriter } from './policy-writer.js';
import { registerDeferred } from './oauth.js';
import { handleOAuth, oauthBearer, oauthOn, challenge, isOAuthKey, oauthSweep, oauthSweepRecent, liveConns, OAUTH_LABEL } from "./oauth.js";
import { runnerFetch, vpcSlot, vpcSelfTest, vpcBindings } from "./transport.js";
import { listPrompts, getPrompt } from "./prompts.js";
import { resourceCall, resourceResult, RESOURCE_TEMPLATES } from "./resources.js";
import { completionPlan, cachedList, storeList, parseList, suggest, EMPTY as EMPTY_COMPLETION, LIST_CALL } from "./completions.js";
import { acquireBranch, releaseBranch, branchLockOn, BranchBusy, noteOpen } from "./branch-lock.js";
import { fixRepoArgs, fixApiPath, fixOwnerAliases } from "./repo-args.js";
import { pcConnect, pcForward, pcError } from './pc-provider.js';
import { inboxOn, sendRefusal, unauthenticated } from './pc-inbox-client.js';
import {blocked} from './pc-fallback.js';
export { PcHub } from './pc-provider.js';
export { BranchLock } from "./branch-lock.js";
export { TaskStore } from "./tasks.js";
export { AuthGuard } from "./auth-guard.js"; // G9-G12 step 1
import { wrapState, withStateLock, seedMetadata } from "./auth-guard.js"; // G9-G12 step 2
// Cloudflare answers these when the origin did not answer in time: the request may have reached the runner.
const TIMEOUT_STATUSES = new Set([504, 524]);
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const TUNNEL_RE = /^https:\/\/(?!api\.)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com$/;
const DEAD_STATUSES = new Set([502, 503, 504, 521, 522, 523, 524, 530]);
const MEM_TTL_MS = 15000;
const WAKE_DEDUP_MS = 180000;

const enc = new TextEncoder();
// Runner state per role (#95): "a" = the only runner (single layout) or layers 1+2 (split); "b" = layers 3+4 (split).
let mems = { a: { runner: undefined, at: 0 }, b: { runner: undefined, at: 0 } };

// ---------- deployment layout (TODO-6 #95) ----------
// RUNNER_LAYOUT=single (default): one runner serves every tool. split: runner A = official MCP + our file tools,
// runner B = github_api + git sessions + gh CLI, started only when one of those is called. Both runners run the same
// code (each can serve every tool), so routing is the only difference and every result is identical. A tool always
// goes to the same runner, so each runner's idempotency store and write lock see every call of that tool.
export const LAYER_B_TOOLS = new Set(["github_api", "git_session_open", "git_session_write", "git_run", "git_push", "git_session_close", "git_branch_transfer", "gh_run"]);
export function layoutOf(env) { return String(env.RUNNER_LAYOUT || "").toLowerCase() === "split" ? "split" : "single"; }
export function roleFor(env, tool) { return layoutOf(env) === "split" && LAYER_B_TOOLS.has(String(tool || "")) ? "b" : "a"; }
const KEYS = { a: { runner: "runner", waking: "waking", lock: "wake" }, b: { runner: "runner_b", waking: "waking_b", lock: "wake-b" } };
const roleOf = (v) => (v === "b" ? "b" : "a");

export function _resetMemory() { wakeSamples = {}; serviceMs = 1000; resetBursts(); fallbackNotes = {}; auditBuffers = new WeakMap(); resetHotReads(); cronUncounted = CRON_UNCOUNTED; mems = { a: { runner: undefined, at: 0 }, b: { runner: undefined, at: 0 } }; wakeMem = { a: 0, b: 0 }; auditQueue = []; _resetSettings(); runnerReads.a.reset(); runnerReads.b.reset(); }

async function digest(s) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(s))));
}

import { safeEqual } from './auth-guard.js';
export { safeEqual };

// G7 / G31 (agent review 2026-12-13): a connection that is switched off (also by the emergency stop) or expired.
export function connectionOff(profile, now = Date.now()) {
  if (!profile) return false;
  return !profile.enabled || !!(profile.expires_at && !(Date.parse(profile.expires_at) > now));
}
// 3f-2 (timed access, shadow only): hands an ALREADY-MADE classic decision to the sampled tap (src/timed-tap.js).
// Returns nothing, is never awaited and has no way back into the reply. Off (the default) = one flag check, no other
// work. Called only after classic decided, never inside a lock. It carries the connection id, the kind, the tool name,
// allow / the refusal code and the decision's clock - never a body, header, token, argument or path.
function tapDecision(ctx, env, conn, kind, tool, allow, reason, at) {
  try { if (conn && mirrorOn(env)) tapObserve(ctx, env, { id: conn.id, generation: null, kind, tool, allow, reason, at }); } catch { /* never affects classic */ }
}
// MCP_KEY may hold several client keys separated by commas / whitespace (one per agent or platform).
export async function clientKeyOk(request, env) {
  return (await clientKeyMatch(request, env)) !== null;
}
export function clientKeys(env) {
  return String(env.MCP_KEY || "").split(/[\s,]+/).filter((k) => k.length >= 16);
}
// One configured key set per isolate. Never memoize the presented bearer
// or an authorization decision. Replace before awaiting, including on rotation.
let keyMemo;
// Returns the matching client key (to derive the connection id) or null.
export async function clientKeyMatch(request, env) {
  const h = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  if (!m) return null;
  const raw = String(env.MCP_KEY || ''), kv = env.__rawState || env.STATE;
  const revision = knownSettings.get(kv)?.updated_at;
  if (!keyMemo || keyMemo.raw !== raw || keyMemo.kv !== kv ||
      keyMemo.revision !== revision || keyMemo.scope !== knownSettings) {
    const keys = clientKeys(env);
    const entry = {raw, kv, revision, scope:knownSettings, keys, hashes:Promise.all(keys.map(digest))};
    keyMemo = entry;
    entry.hashes.catch(() => { if (keyMemo === entry) keyMemo = undefined; });
  }
  const entry = keyMemo;
  if (!entry.keys.length) return null;
  const [presented, hashes] = await Promise.all([digest(m[1].trim()), entry.hashes]);
  let hit = null;
  for (let i=0; i<hashes.length; i++) {
    let diff = 0;
    for (let j=0; j<presented.length; j++) diff |= presented[j] ^ hashes[i][j];
    if (!diff) hit = entry.keys[i];
  }
  // A rotation while WebCrypto was pending must not accept a removed key.
  return String(env.MCP_KEY || '') === raw ? hit : null;
}

// Permission profile of the calling connection (TODO #76 Part B). Rollback is only for owner keys.
const profilesUnavailable = (env) => !env.STATE || String(env.PROFILES || "on").toLowerCase() === "off";
const oauthProfileError = "OAuth access requires enabled profiles (PROFILES=on) and a STATE binding.";
function oauthBlocked(request, env, key) {
  // Without STATE, oauthBearer cannot resolve a token to a connection key.
  return profilesUnavailable(env) && (isOAuthKey(key) ||
    (!env.STATE && key === null && /^Bearer\s+gma\./i.test((request.headers.get("authorization") || "").trim())));
}
async function connectionProfile(env, key) {
  if (profilesUnavailable(env)) {
    if (isOAuthKey(key)) throw new Error(oauthProfileError);
    return null;
  }
  const id = await keyId(key);
  let data = await loadProfilesForCall(env, id);
  if (!data.seeded) data = (await seedExistingKeys(env, clientKeys(env))).data;
  if (data.paused && !Object.hasOwn(data.connections,id)) {
    return {id,profile:{...profileFor(data,id,env),enabled:false},codeGuard:codeGuardOf(data,env)};
  }
  return { id, revision:data.updated_at, profile: profileFor(data, id, env), codeGuard: codeGuardOf(data, env) }; // + G8
}

// ---------- audit events (TODO #76 Part B) ----------
// The Worker never writes the log itself (KV allows ~1,000 writes/day). Events travel to the runner: allowed calls in
// the X-Audit header of the forwarded call, refused calls by POST /audit when a runner is up, else on the next
// forwarded call. Best effort: a Worker instance that is recycled loses its unsent refusals. AUDIT=off stops events.
let auditQueue = [];
export function _auditQueue() { return auditQueue; }
const clip = (v, n) => (v === undefined || v === null || v === "" ? undefined : String(v).slice(0, n));
export function auditEvent(connId, tool, args, decision, code) {
  const a = args && typeof args === "object" ? args : {};
  const firstFile = Array.isArray(a.files) && a.files[0] && typeof a.files[0] === "object" ? a.files[0].path : undefined;
  let effect;
  try { effect = effectOf(tool, a); } catch { effect = undefined; }
  return {
    at: new Date().toISOString(), conn: connId, tool: clip(tool, 80), effect, decision, code: clip(code, 40),
    repo: a.owner && a.repo ? clip(`${a.owner}/${a.repo}`, 140) : undefined,
    branch: clip(a.branch || a.ref || a.head, 120), path: clip(a.path || firstFile, 200),
  };
}
// F6 (MCP 2026-07-28 trace context): the trace id of a W3C traceparent ("00-<32 hex>-<16 hex>-<2 hex>") the client
// sent in params._meta.traceparent or the traceparent HTTP header. Only the trace id goes on the audit line, so the
// log can be joined with the client's own traces. Anything malformed, all-zero ids or version ff -> undefined.
export function traceIdOf(...sources) {
  for (const v of sources) {
    if (typeof v !== "string" || v.length > 200) continue;
    const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/.exec(v.trim().toLowerCase());
    if (!m || m[1] === "ff" || (m[1] === "00" && m[5]) || /^0+$/.test(m[2]) || /^0+$/.test(m[3])) continue;
    return m[2];
  }
  return undefined;
}
const metaTrace = (p) => (p && typeof p === "object" && p._meta && typeof p._meta === "object" ? p._meta.traceparent : undefined);
const auditOn = (env) => String(env.AUDIT || "on").toLowerCase() !== "off";
let auditBuffers = new WeakMap();
function bufferFor(env) {
  const binding = env.__rawState || env.STATE;
  if (!auditBuffers.has(binding)) auditBuffers.set(binding,{queue:[]});
  const buffer = auditBuffers.get(binding);
  auditQueue = buffer.queue; // last active buffer for the test accessor only
  return buffer;
}
function requeue(queue, events) {
  queue.unshift(...events);
  // Refusals are best effort across prolonged outages. Never grow the isolate unboundedly.
  if (queue.length > 4096) {
    console.warn('Refusal audit backlog full; oldest events discarded:',queue.length-4096);
    queue.splice(0,queue.length-4096);
  }
}
function queueAudit(env,ctx,ev) {
  const buffer = bufferFor(env);
  const queue = buffer.queue;
  if(/critical|security|emergency|stop|revoke|connection_off|unauthorized/i.test(ev.code||'')){
    queue.unshift(ev);
    ctx.waitUntil(sendQueuedAudit(env,queue));
    return;
  }
  queue.push(ev);
  // Local legacy deployments retain immediate delivery. Otherwise exactly one
  // invocation owns the short tail timer; a full batch need not wait for it.
  if (env.AUTH_GUARD && queue.length < 20) {
    if (buffer.timer) return;
    const ticket = buffer.timer = {};
    ctx.waitUntil((async()=>{
      // Keep ownership across a successful send: a failed concurrent POST
      // may have returned another batch while the tail was waiting.
      try {
        do {
          await new Promise(resolve=>setTimeout(resolve,250));
          if (buffer.timer !== ticket || !queue.length) return;
          if (!await sendQueuedAudit(env,queue)) return;
        } while (buffer.timer === ticket && queue.length);
      } finally {
        if (buffer.timer === ticket) buffer.timer = null;
      }
    })());
  } else {
    buffer.timer = null;
    ctx.waitUntil(sendQueuedAudit(env,queue));
  }
}
function auditHeader(events) {
  let list = events.slice(-40);
  let v = btoa(unescape(encodeURIComponent(JSON.stringify(list)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  while (v.length > 12000 && list.length > 1) {
    list = list.slice(Math.ceil(list.length / 2));
    v = btoa(unescape(encodeURIComponent(JSON.stringify(list)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  return {value:v, sent:list};
}
async function sendQueuedAudit(env, queue) {
  // Claim before awaiting anything: an allowed forward cannot take these too.
  const events = queue.splice(0,20);
  try {
    const runner = await getRunner(env);
    if (!runner) return requeue(queue,events);
    const r = await runnerFetch(env, runner, "/audit", {
      method: "POST", headers: { "content-type": "application/json", "x-runner-key": env.RUNNER_KEY },
      body: JSON.stringify({ events }), signal: AbortSignal.timeout(10000),
    });
    try { await r.body?.cancel(); } catch {}
    if (!r.ok) throw new Error(String(r.status));
    return true;
  } catch { requeue(queue,events); }
}

async function runnerKeyOk(request, env) {
  return safeEqual(request.headers.get("x-runner-key") || "", String(env.RUNNER_KEY || ""));
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}
const rpcResult = (id, result) => json({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message, status = 200, seconds) => json({ jsonrpc: '2.0', id: id ?? null,
  error: { code, message, ...(seconds ? { data: { retry_after_s: seconds, ...retryMeta(seconds) } } : {}) } }, status, retryHeaders(seconds));
const toolText = (id, text, isError) => rpcResult(id, { content: [{ type: "text", text }], isError: !!isError });

async function getRunner(env, fresh = false, role = "a") {
  const m = mems[role];
  const binding = env.__rawState || env.STATE;
  if (!fresh && m.kv === binding && m.runner !== undefined && Date.now() - m.at < MEM_TTL_MS) return m.runner;
  // Forced probes and handover checks never join an ordinary memo refill.
  // Ordinary overlapping refills share a lineage. Registration, forget and
  // forced probes replace it, so they still win against late ordinary reads.
  const lineage = m.lineage ??= {};
  const ownRunner = r => mems[role].kv === binding && mems[role].lineage !== lineage
    ? mems[role].runner : r || null;
  const publish = (r,at=Date.now()) => {
    if (mems[role] !== m && (fresh || mems[role].lineage !== lineage)) return fresh ? r : ownRunner(r);
    if (r && !sameRunner(m.runner, r)) observeWake(role, r.at);
    mems[role] = { kv: binding, runner: r || null, at, lineage:fresh ? {} : lineage };
    return mems[role].runner;
  };
  if (fresh) return publish(await readRunner(env,role));
  return runnerReads[role].read(env,MEM_TTL_MS,()=>readRunner(env,role),publish,()=>getRunner(env,false,role),lineage,ownRunner);
}
async function readRunner(env,role) {
  let r = await env.STATE.get(KEYS[role].runner, "json");
  // M4 (PR #402 review 2): KV has no compare-and-delete, so a delete racing a registration can still lose a live
  // runner's KV record. The lock (atomic, written first on register) is the backstop: no runner in KV -> ask it once
  // and put the record back. A runner it still holds but that is dead fails its first call and is forgotten (by gen).
  if (!r && env.WAKE_LOCK) {
    const c = await lockCall(env, "current", 0, role);
    if (c && c.runner && c.runner.gen) {
      r = c.runner;
      try { await env.STATE.put(KEYS[role].runner, JSON.stringify(r)); } catch {}
    }
  }
  return r;
}

// TODO 376b M4 (agent review, 2026-12-14): every registration carries a random generation id (gen). Two runners are
// "the same" only when their gen matches (records from before M4 have none: then the old url check is used).
export function sameRunner(a, b) {
  if (!a || !b) return false;
  if (a.gen && b.gen) return a.gen === b.gen;
  // PR #402 review: without gen on both sides the url alone is not enough (a new run could reuse a name): the run id
  // must match too when both have one.
  return a.url === b.url && (!a.run_id || !b.run_id || String(a.run_id) === String(b.run_id));
}

async function forgetRunner(env, dead, role = "a") {
  // M4: forgetting a dead runner used to clear this instance's cache even when a NEWER runner had registered since.
  const m = mems[role];
  if (!dead || !m.runner || sameRunner(m.runner, dead)) mems[role] = { kv: env.__rawState || env.STATE, runner: null, at: Date.now() };
  // That runner came up after our last wake, so that wake was served: allow a new one right away.
  if (dead && Number(dead.at) > wakeMem[role]) wakeMem[role] = 0;
  if (dead) await lockCall(env, "release", Number(dead.at) || 0, role);
  if (!dead) return;
  // M4: the lock (one Durable Object per role, atomic) knows the current registration. Not the dead one any more =
  // a newer runner registered: keep it, and make sure KV + the cache show it.
  const f = dead.gen ? await lockCall(env, "forget", dead.gen, role) : null;
  if (f && f.forgot === false && f.runner && !sameRunner(f.runner, dead)) {
    await restoreRunner(env, f.runner, role);
    return;
  }
  const r = await env.STATE.get(KEYS[role].runner, "json");
  if (r && sameRunner(r, dead)) {
    await env.STATE.delete(KEYS[role].runner);
    // M4: KV has no compare-and-delete. A runner that registered between the read above and this delete lost its
    // KV record; registration writes the lock FIRST, so the lock still has it: put it back.
    // (PR #402 review: also when the dead record is from before M4 and has no gen.)
    const c = await lockCall(env, "current", 0, role);
    if (c && c.runner && !sameRunner(c.runner, dead)) await restoreRunner(env, c.runner, role);
  }
}

// Make KV + the cache show `runner`, then check the lock once more (PR #402 review): if that runner signed off in the
// meantime it is taken out again (never left advertised), if yet another one registered that one is shown.
async function restoreRunner(env, runner, role) {
  const r = await env.STATE.get(KEYS[role].runner, "json");
  if (!r || !sameRunner(r, runner)) await env.STATE.put(KEYS[role].runner, JSON.stringify(runner));
  mems[role] = { kv: env.__rawState || env.STATE, runner, at: Date.now() };
  const c = await lockCall(env, "current", 0, role);
  if (!c || (c.runner && sameRunner(c.runner, runner))) return;
  if (c.runner) {
    await env.STATE.put(KEYS[role].runner, JSON.stringify(c.runner));
    mems[role] = { kv: env.__rawState || env.STATE, runner: c.runner, at: Date.now() };
    return;
  }
  const k = await env.STATE.get(KEYS[role].runner, "json");
  if (k && sameRunner(k, runner)) await env.STATE.delete(KEYS[role].runner);
  mems[role] = { kv: env.__rawState || env.STATE, runner: null, at: Date.now() };
}

// After a KV write/delete of the runner record: a registration the lock has (newer, serialized there) that KV lost
// or overwrote is put back. Only ever ADDS what the lock knows; an empty lock (no binding, or a runner registered
// before M4) changes nothing.
async function settleFromLock(env, role, mine) {
  const c = await lockCall(env, "current", 0, role);
  if (c && c.runner && !sameRunner(c.runner, mine)) await restoreRunner(env, c.runner, role);
}

// Durable Object lock: the only place where "has a wake already been sent?" is answered atomically for every
// Worker instance. One object (name "wake") holds the time of the last granted wake.
//   POST /claim?ms=N    -> { granted: true } and stores now, unless a wake was granted less than N ms ago
//   POST /release?before=T -> forgets the mark (only if it is not newer than T, when T is given)
//   POST /served?at=T  -> a runner registered at T: the mark becomes T (kept, not dropped), so an instance that still
//                         has "no runner" cached can't start a spare one; the dead-runner report / its sign-off frees it
export class WakeLock {
  constructor(state) { this.state = state; }
  alarm() { return sweepReceipts(this.state.storage); }
  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname==='/write') return receipt(this.state.storage,request);
    if (u.pathname==='/storage') return json(await coordinate(this.state.storage,await request.json()));
    const now = Date.now();
    const last = Number((await this.state.storage.get("at")) || 0);
    if (u.pathname === '/decision') {
      const value = await request.json();
      if (!Number.isFinite(Date.parse(value?.at))) return json({ok:false},400);
      const previous = await this.state.storage.get('decision');
      if (!previous || previous.at <= value.at) await this.state.storage.put('decision',value);
      return json({ok:true});
    }
    if (u.pathname === '/last') return json({decision:await this.state.storage.get('decision') || null});
    if (u.pathname === "/claim") {
      const ms = Number(u.searchParams.get("ms")) || WAKE_DEDUP_MS;
      if (last && now - last < ms) return json({ granted: false, at: last });
      await this.state.storage.put("at", now);
      return json({ granted: true, at: now });
    }
    if (u.pathname === "/release") {
      const before = Number(u.searchParams.get("before") || 0);
      if (last && (!before || last <= before)) await this.state.storage.delete("at");
      return json({ ok: true });
    }
    // M4: the current runner registration (written BEFORE KV on register), so forgetting a dead runner can tell
    // whether a newer one took its place. /forget?gen=G deletes it only when it is still G.
    if (u.pathname === "/reg") {
      let b = null;
      try { b = await request.json(); } catch {}
      if (!b || typeof b.gen !== "string" || !b.gen) return json({ error: "gen required" }, 400);
      // One id per registration loop. Never let a delayed retry take back a
      // slot from its successor, even when both use the same tunnel URL.
      if (b.retry) {
        const current = await this.state.storage.get('reg');
        if (current?.retry === b.retry) return json({ok:true, duplicate:true, runner:current,
          complete:(await this.state.storage.get('completedGen')) === current.gen});
        const recent = (await this.state.storage.get('recentRegs')) || [];
        if (recent.includes(b.retry)) return json({ok:true,replaced:true});
        await this.state.storage.put({reg:b, recentRegs:[b.retry,...recent].slice(0,32)});
        return json({ok:true});
      }
      await this.state.storage.put("reg", b);
      return json({ ok: true });
    }
    if (u.pathname === "/forget") {
      const gen = u.searchParams.get("gen") || "";
      const reg = (await this.state.storage.get("reg")) || null;
      if (reg && gen && reg.gen === gen) { await this.state.storage.delete("reg"); return json({ forgot: true }); }
      return json({ forgot: false, runner: reg });
    }
    if (u.pathname === "/current") return json({ runner: (await this.state.storage.get("reg")) || null });
    if (u.pathname === "/served") {
      const at = Number(u.searchParams.get("at") || 0);
      if (!(at > 0)) return json({ error: "at required" }, 400);
      const completed = u.searchParams.get('completed');
      if (completed) {
        const current = await this.state.storage.get('reg');
        if (current?.gen !== completed) return json({ok:true,replaced:true});
        await this.state.storage.put({at,completedGen:completed});
        return json({ok:true,at});
      }
      await this.state.storage.put("at", at);
      return json({ ok: true, at });
    }
    return json({ error: "not found" }, 404);
  }
}

// Returns the lock's JSON answer, or null when there is no WAKE_LOCK binding (or it failed): callers then fall back
// to the in-memory + KV marks.
async function lockCall(env, op, arg, role = "a") {
  if (!env.WAKE_LOCK) return null;
  try {
    const stub = env.WAKE_LOCK.get(env.WAKE_LOCK.idFromName(KEYS[role].lock));
    const q = op === "claim" ? `ms=${WAKE_DEDUP_MS}` : op === "served" ? `at=${Number(arg?.at ?? arg) || 0}${arg?.gen ? '&completed='+encodeURIComponent(arg.gen) : ''}`
      : op === "forget" ? `gen=${encodeURIComponent(String(arg || ""))}` : op === "reg" || op === "current" ? "" : `before=${Number(arg) || 0}`;
    const init = op === "reg" || op === 'decision' ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(arg) } : { method: "POST" };
    const r = await stub.fetch(`https://wake-lock/${op}?${q}`, init);
    return await r.json();
  } catch {
    return null;
  }
}

// Starts the runner workflow (at most once per WAKE_DEDUP_MS). Returns "started" | "already-starting" | "error: ..".
// Order of checks: in-memory mark (same instance), then the Durable Object lock (all instances, atomic); only when
// the lock is unavailable the KV mark "waking" is used (not atomic, may be stale). run.sh also exits at once if
// the Worker no longer shows a pending start.
let fallbackNotes = {};
let wakeMem = { a: 0, b: 0 };
// With the Durable Object lock bound, the in-memory mark only absorbs calls arriving together (20 s); after that the
// lock decides, so a release sent to ANOTHER instance (e.g. a runner reporting a failed start) takes effect everywhere.
const WAKE_MEM_MS_WITH_LOCK = 20000;
export async function wake(env, role = "a") {
  if (env.PC_PROVIDER === 'on' && await blocked(env)) return 'error: PC offline';
  if (Date.now() - wakeMem[role] < (env.WAKE_LOCK ? WAKE_MEM_MS_WITH_LOCK : WAKE_DEDUP_MS)) return "already-starting";
  const repo = env.GH_REPO; // owner/repo of this deployment, set by the deploy workflow
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return "error: GH_REPO is not set (re-run the deploy workflow)";
  // No lock binding: take this instance's mark before the first await, or calls arriving together would all pass
  // the KV check and each dispatch a runner. (With the lock, the mark is only set once the lock grants.)
  if (!env.WAKE_LOCK) wakeMem[role] = Date.now();
  const lock = env.WAKE_LOCK ? await claimOnce(env,role,()=>lockCall(env,'claim',0,role)) : null;
  if (lock) {
    if (!lock.granted) return "already-starting";
  } else {
    const w = await env.STATE.get(KEYS[role].waking, "json");
    if (w && Date.now() - w.at < WAKE_DEDUP_MS) return "already-starting";
  }
  wakeMem[role] = Date.now();
  const wf = env.RUNNER_WORKFLOW || "runner.yml";
  // #194: look at this role's active runner runs before dispatching (null = could not tell: dispatch as before).
  const plan = await wakePlan(env, repo, wf, role);
  if (plan && plan.wait) {
    // A run is already starting or waiting for a machine: a new dispatch would only replace it (same concurrency group).
    try { await env.STATE.put(KEYS[role].waking, JSON.stringify({ at: Date.now() }), { expirationTtl: 600 }); } catch {}
    await noteWake(env, role, { result: "already-starting", why: plan.why, run_id: plan.run_id || null });
    return "already-starting";
  }
  const slot = plan ? plan.slot : "";
  const inputs = { reason: "wake", ...(role === "b" ? { role: "b" } : {}), ...(slot ? { slot } : {}) };
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/dispatches`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.MCP_GH_PAT}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "custom-github-mcp",
      "content-type": "application/json",
    },
    // Only "reason" is sent: dispatch inputs are shown in the public run log, so the runner finds this Worker's
    // address itself (optional secret WORKER_URL, else Cloudflare) and masks it.
    body: JSON.stringify({ ref: env.RUNNER_REF || "main", inputs }),
    signal: AbortSignal.timeout(15000),
  });
  } catch (e) {
    wakeMem[role] = 0;
    if (lock) await lockCall(env, "release", 0, role);
    return "error: could not reach GitHub to start the runner";
  }
  if (res.status !== 204 && res.status !== 200) {
    wakeMem[role] = 0;
    if (lock) await lockCall(env, "release", 0, role);
    return `error: GitHub answered ${res.status} when starting the runner`;
  }
  try { await env.STATE.put(KEYS[role].waking, JSON.stringify({ at: Date.now() }), { expirationTtl: 600 }); } catch {}
  await noteWake(env, role, { result: "started", slot: slot || "default", ...(plan && plan.why ? { why: plan.why } : {}),
    ...(plan && plan.cancelled && plan.cancelled.length ? { force_cancelled: plan.cancelled } : {}) });
  return "started";
}

// #194 (live 2026-12-11 21:44 UTC, run 48853465512): the runner's VM died, but its job stayed "in progress" for 24 min
// (GitHub force-ended it at 22:08). It held the concurrency slot, so every wake run (#278-#283) sat Pending behind it,
// each replacing the last - clients got RUNNER_STARTING for ~25 min. wake() is only called when no runner answers, so
// an in-progress run of this role older than RUNNER_STUCK_MS is not serving anyone: start the new run on a FREE slot
// (the hand-over slot "h" exists exactly for this) and force-cancel the stuck run so it frees its slot too. A queued
// run or a young in-progress run means a start is already on its way: no new dispatch (it would only replace it).
const ACTIVE_RUN = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
// run-name in runner.yml: "runner: <reason> role=<a|b> slot=<default|h>". Older runs (no run-name) = role a, default.
export function runMeta(run) {
  const t = String((run && run.display_title) || "");
  const role = /\brole=b\b/.test(t) ? "b" : "a";
  const slot = /\bslot=h\b/.test(t) ? "h" : "";
  return { role, slot };
}
async function ghApi(env, method, path, timeout = 10000) {
  return fetch(`https://api.github.com${path}`, {
    method,
    headers: { authorization: `Bearer ${env.MCP_GH_PAT}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" },
    signal: AbortSignal.timeout(timeout),
  });
}
// Returns { wait, why, run_id } | { slot, why, cancelled } | null (could not tell).
export async function wakePlan(env, repo, wf, role, now = Date.now()) {
  if (env.PC_PROVIDER === 'on' && await blocked(env)) return null;
  // RUNNER_STUCK_MIN (Worker setting, admin page / variable + "Worker settings"): default 10 min, "off" = no check.
  // A healthy start registers within ~1-2 min.
  const stuckMin = parseRunnerSetting("RUNNER_STUCK_MIN", env.RUNNER_STUCK_MIN).value;
  if (stuckMin === Infinity) return null;
  const stuckMs = stuckMin * 60000;
  let runs;
  try {
    const r = await ghApi(env, "GET", `/repos/${repo}/actions/workflows/${wf}/runs?per_page=30&exclude_pull_requests=true`);
    if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return null; }
    const b = await r.json();
    if (!b || !Array.isArray(b.workflow_runs)) return null;
    runs = b.workflow_runs;
  } catch { return null; }
  const mine = runs.filter((x) => x && ACTIVE_RUN.has(x.status) && runMeta(x).role === role);
  const slots = { "": { live: [], queued: [] }, h: { live: [], queued: [] } };
  for (const x of mine) slots[runMeta(x).slot][x.status === "in_progress" ? "live" : "queued"].push(x);
  const startedAt = (x) => Date.parse(x.run_started_at || x.created_at || "") || now;
  // A run that already registered and stopped answering is not "starting", however young it is.
  let served = "";
  try { served = String((await env.STATE.get(role === "b" ? "last_reg_b" : "last_reg")) || ""); } catch {}
  for (const s of ["", "h"]) {
    const young = slots[s].live.find((x) => now - startedAt(x) < stuckMs && String(x.id) !== served);
    if (young) return { wait: true, why: `run ${young.id} started ${Math.round((now - startedAt(young)) / 1000)} s ago and has not registered yet`, run_id: young.id };
    if (slots[s].queued.length && !slots[s].live.length) {
      const q = slots[s].queued[0];
      return { wait: true, why: `run ${q.id} is ${q.status} (waiting for a GitHub machine)`, run_id: q.id };
    }
  }
  // Agent review G7 (2026-12-13): /wake and tools/list (no cached tool list) call wake() without first asking whether
  // a runner answers, and a REGISTERED run is never "young" - so a healthy runner was force-cancelled (in-flight writes
  // died). Before cancelling anything: if this role's registered runner answers /status, nothing is stuck.
  let reg = null;
  try { reg = await getRunner(env, true, role); } catch {}
  if (reg && (await runnerAlive(env, reg))) return { wait: true, why: "the registered runner answers; nothing to replace", run_id: reg.run_id || null };
  // Every live run left is stuck (older than stuckMs, no runner answering). Free them; start on a slot without one.
  const stuck = [...slots[""].live, ...slots.h.live];
  const cancelled = [];
  for (const x of stuck) {
    try {
      const r = await ghApi(env, "POST", `/repos/${repo}/actions/runs/${x.id}/force-cancel`);
      try { await r.body?.cancel(); } catch {}
      if (r.status === 202 || r.status === 200 || r.status === 409) cancelled.push(x.id);
    } catch {}
  }
  const slot = !slots[""].live.length ? "" : !slots.h.live.length ? "h" : "";
  const why = stuck.length ? `stuck run(s) ${stuck.map((x) => x.id).join(", ")} held the slot; starting on slot ${slot || "default"}` : null;
  return { slot, why, cancelled };
}
// Keep the expiring waking marker for admin, run.sh and the KV fallback.
// Move only the detailed decision. Old deployments still expose their KV note.
async function noteWake(env, role, o) {
  const value = {at:(env.WAKE_LOCK ? new Date(Date.now()) : new Date()).toISOString(),...o};
  if (env.WAKE_LOCK && (await lockCall(env,'decision',value,role))?.ok) return;
  const key = role === 'b' ? 'last_wake_b' : 'last_wake';
  const binding = env.__rawState || env.STATE;
  const old = fallbackNotes[role];
  const fields = JSON.stringify(o);
  if (old?.binding === binding && old.fields === fields && Date.parse(value.at)-old.at < 86400000) return;
  try {
    await env.STATE.put(key,JSON.stringify(value),{expirationTtl:86400*7});
    fallbackNotes[role] = {binding,fields,at:Date.parse(value.at)};
  } catch {}
}
async function wakeEvidence(env,role) {
  const key = role === 'b' ? 'last_wake_b' : 'last_wake';
  const [kv,lock] = await Promise.all([env.STATE.get(key,'json').catch(()=>null),lockCall(env,'last',0,role)]);
  const value = lock?.decision;
  return value && Date.now()-Date.parse(value.at)<604800000 && (!kv || value.at>=kv.at) ? value : kv;
}
async function waitForRunner(env, role = 'a', rejectedGen = null) {
  const binding = env.__rawState || env.STATE;
  return waitShared(env,role,()=>{
    const m = mems[role];
    if (m.kv !== binding || (rejectedGen && m.runner?.gen === rejectedGen)) return null;
    return m.runner;
  },()=>getRunner(env,true,role));
}

// Returned as an ERROR (isError / JSON-RPC error), never as an empty result, so a client can't mistake it for "no data".
const STARTING_TEXT =
  "RUNNER_STARTING (retryable): custom GitHub MCP - the runner (a GitHub Actions job) is starting. This is NOT an " +
  "empty result: nothing was read or changed by this call. Call wake_runner (it waits until the runner is up) or wait " +
  "about 60 seconds, then call the same tool again with the same arguments.";

const WAKE_TOOL = {
  name: "wake_runner",
  description:
    "Start the custom GitHub MCP runner ahead of time (it sleeps after 15 idle minutes and needs ~1 minute to start). " +
    "Returns whether it is up. Other tools start it automatically too.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

// #79 part 4 - request size (Cloudflare free plan: 10 ms CPU and 128 MB memory per request). Measured in V8: reading +
// parsing + re-encoding a call costs ~5 ms at 1 MB, ~18 ms at 4 MB, ~33 ms at 8 MB, so the Worker refuses calls above
// MCP_MAX_BODY_MB (default 2) BEFORE reading them (Content-Length) or while reading (no Content-Length), with a message
// that says what to do instead. The refusal names the call's id when it can be found in the first 64 KB, so a tool
// call gets a normal tool error rather than a bare HTTP 413.
export function maxBodyBytes(env) {
  const p = parseRunnerSetting("MCP_MAX_BODY_MB", env.MCP_MAX_BODY_MB);
  return p.value === Infinity ? Infinity : p.value * 1048576;
}
const PEEK_BYTES = 65536;
export async function readBodyCapped(request, max, verifyLength = false) {
  const cl = request.headers.get("content-length");
  const declared = cl !== null && /^\d+$/.test(cl.trim()) ? Number(cl) : null;
  if (!request.body) return { text: "" };
  if (!verifyLength && declared !== null && declared <= max) return { text: await request.text() };
  const reader = request.body.getReader();
  const parts = [];
  let n = 0;
  if (declared !== null && declared > max) { // too large: read just the start (for the id), then stop
    while (n < PEEK_BYTES) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.byteLength; }
    try { await reader.cancel(); } catch {}
    return { tooLarge: declared, head: joinBytes(parts, n) };
  }
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.byteLength;
    if (n > max) { try { await reader.cancel(); } catch {} return { tooLarge: n, partial: true, head: joinBytes(parts, Math.min(n, PEEK_BYTES)) }; }
  }
  return { text: new TextDecoder().decode(joinBytes(parts, n)) };
}
function joinBytes(parts, limit) {
  const out = new Uint8Array(limit);
  let o = 0;
  for (const p of parts) { if (o >= limit) break; const take = Math.min(p.byteLength, limit - o); out.set(p.subarray(0, take), o); o += take; }
  return out;
}
function peekCall(head) {
  const s = new TextDecoder().decode(head);
  const id = /"id"\s*:\s*("(?:[^"\\]|\\.){0,200}"|-?\d{1,20})/.exec(s);
  const method = /"method"\s*:\s*"([^"\\]{1,60})"/.exec(s);
  let idv = null;
  const paramsAt = s.indexOf('"params"');
  // Only an id seen before "params" is surely the call's own (an argument could be named "id" too).
  try { idv = id && (paramsAt < 0 || id.index < paramsAt) ? JSON.parse(id[1]) : null; } catch { idv = null; }
  return { id: idv, method: method ? method[1] : null };
}
function tooLargeReply(env, r) {
  const capMb = maxBodyBytes(env) / 1048576;
  const size = r.partial ? `more than ${capMb} MB` : `${(r.tooLarge / 1048576).toFixed(1)} MB`;
  const text = `REQUEST_TOO_LARGE: this call is ${size}; this server accepts up to ${capMb} MB per call (owner setting ` +
    `MCP_MAX_BODY_MB). Nothing was read or changed. Send big content in pieces: upload_chunk (e.g. up to 1 MB of base64 ` +
    `per piece), then write_binary or commit_files with the upload_id. Repeating the same call will fail the same way.`;
  const p = peekCall(r.head || new Uint8Array(0));
  if (p.id !== null && p.method === "tools/call") return rpcResult(p.id, { content: [{ type: "text", text }], isError: true });
  return json({ jsonrpc: "2.0", id: p.id, error: { code: -32600, message: text } }, 413);
}

async function forward(env, runner, bodyText, protocol, extra = {}, replayOnly=false) {
  return runnerFetch(env, runner, replayOnly ? "/mcp-replay" : "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-runner-key": env.RUNNER_KEY,
      "mcp-protocol-version": runnerVersion(protocol, PROTOCOLS), // owner rule 2026-12-14: any client version works
      ...(env.FORWARD_TIMEOUT_MS && {'x-mcp-deadline-ms':String(Date.now()+Number(env.FORWARD_TIMEOUT_MS))}),
      ...extra,
    },
    body: bodyText,
    signal: AbortSignal.timeout(Number(env.FORWARD_TIMEOUT_MS ?? 110000)),
  });
}

const INSTRUCTIONS =
  "custom GitHub MCP. Listed directly: our own tools that beat the generic ones (exact bytes, files > 1 MiB, atomic " +
  "multi-file commits, in-place edits: read_file_any_size, read_blob, list_files, grep_repo, write_binary, " +
  "upload_chunk, commit_files, append_text, patch_text, copy_path, concat_parts, update_ref, delete_branch) plus " +
  "server_info and wake_runner. EVERYTHING ELSE - every official GitHub MCP tool (writes run directly, no forms), " +
  "the REST/GraphQL API, the gh CLI, git sessions - goes through the one prefix tool `github`: {tool, arguments} | " +
  "{api:{...}} | {gh:{args:[...]}} | {find:\"words\"} | {schema:[names]}. Which extra tools are listed directly is the " +
  "owner's setting LISTED_TOOLS (admin page, or repo variable + workflow worker-settings.yml). The runner sleeps when idle; an error starting with " +
  "RUNNER_STARTING means call wake_runner (or wait ~60 s) and repeat the same call. Proven recipes: (1) change code = " +
  "update_ref {create_if_missing} a branch from the base commit, then patch_text (edits) or commit_files (new files, " +
  "many files, one commit), open the pull request (create_pull_request), wait_for_checks, merge_pull_request with " +
  "expectedHeadSha. (2) Risky writes: dry_run: true first, then repeat with the returned plan; pass an " +
  "idempotency_key for retries. Hosted keyed claims last 3 minutes, successful receipts 15 minutes. Check the destination after timeouts or handover. (3) Reading: read_file_any_size lines + numbered " +
  "before a lines edit; grep_repo searches private repos too; list replies page with next_offset / next_page - " +
  "keep calling until it is null. (4) server_info tells which runner commit is answering. (5) Fallback: if an official tool fails " +
  "(or GitHub's hosted MCP is down), the same action is one github {api:{method, path, body}} or {gh:{args}} call; " +
  "tools whose description starts with \"Same as github_api\" are thin shortcuts - prefer the api call.";
// F4: pointer to the skills (SEP-2640 allows naming skill URIs in the instructions; any client can resources/read them).
const SKILLS_HINT = " Step-by-step guides (Agent Skills, read with resources/read): skill://github-mcp/safe-code-change/SKILL.md " +
  "(any change: branch, edit, pull request, checks, merge), skill://github-mcp/read-repository/SKILL.md, " +
  "skill://github-mcp/triage-ci-failure/SKILL.md, skill://github-mcp/troubleshoot-github-mcp/SKILL.md.";
const instructionsFor = (env) => (skillsOn(env) ? INSTRUCTIONS + SKILLS_HINT : INSTRUCTIONS);
const SERVER_INFO = { name: "custom-github-mcp", version: VERSION };
// wake_runner's "up" answer also says how the Worker reaches the runner (#104: RUNNER_TUNNEL quick | named | auto).
const upText = (r) => `custom GitHub MCP runner is up (${r && r.transport === "vpc" ? `named tunnel via Workers VPC, slot ${r.slot || "default"}` : "Quick Tunnel"}).`;

function recoverFailure(env, runner, role, attempts, signal, ctx) {
  return incident(env,role,runner,attempts,()=>runnerAlive(env,runner),async()=>{
    await forgetRunner(env,runner,role);
    const current = mems[role];
    if (current.kv===(env.__rawState || env.STATE) && current.runner && !sameRunner(current.runner,runner)) return 'already-starting';
    if (!ctx) return wake(env,role);
    ctx.waitUntil(wake(env,role).catch(()=>{}));
    return 'already-starting';
  },signal);
}

async function runnerAlive(env, runner) {
  try {
    const r = await runnerFetch(env, runner, "/status", { headers: { "x-runner-key": env.RUNNER_KEY }, signal: AbortSignal.timeout(8000) });
    try { await r.body?.cancel(); } catch {}
    return r.status === 200;
  } catch { return false; }
}

// Origin check (MCP Streamable HTTP: servers MUST validate Origin, against DNS rebinding / browser pages). Server-side
// clients (Copilot Studio, ChatGPT / Claude connectors, SDKs) send no Origin and are not affected. A request WITH an
// Origin is allowed only for this Worker's own origin or one listed in the variable MCP_ALLOWED_ORIGINS
// (comma/space separated, e.g. "https://inspector.example"; "*" turns the check off). Checked before the key.
export function originAllowed(request, env) {
  const o = request.headers.get("origin");
  if (o === null) return true;
  const list = String(env.MCP_ALLOWED_ORIGINS || "").split(/[\s,]+/).filter(Boolean).map((s) => s.replace(/\/+$/, "").toLowerCase());
  if (list.includes("*")) return true;
  const origin = o.trim().replace(/\/+$/, "").toLowerCase();
  if (origin === new URL(request.url).origin.toLowerCase()) return true;
  return list.includes(origin);
}

// Bound unauthenticated work. Preserve IDs for small calls and standard
// large envelopes; never read an entire upload just to refuse it.
async function shed(request) {
  const got = await readBodyCapped(request, PEEK_BYTES, true);
  const seconds = busyDelay(), protocol = request.headers.get('mcp-protocol-version');
  const text = 'QUEUE_FULL (retryable): queue full. Nothing was read or changed. Wait a few seconds and repeat the same call.';
  const unavailable = id => {
    const hint=retryMeta(seconds);
    return json({jsonrpc:'2.0',id,error:{code:-32000,message:text,
      data:{retry_after_s:seconds,...hint._meta,...hint}}},503,retryHeaders(seconds));
  };
  const refuse = msg => {
    const result = {content:[{type:'text',text:retryText(text,seconds)}],isError:true,...retryMeta(seconds)};
    return {jsonrpc:'2.0',id:msg.id,result:eraOf(msg,protocol,PROTOCOLS)==='modern'
      ? modernResult(result,SERVER_INFO) : result};
  };
  let msg;
  if (got.head) msg = peekCall(got.head);
  else try {msg=JSON.parse(got.text)} catch {}
  if (msg?.method === 'tools/call' && (typeof msg.id === 'string' || typeof msg.id === 'number'))
    return json(refuse(msg),200,retryHeaders(seconds));
  if (Array.isArray(msg) && protocol==='2025-03-26' && got.text.length<=16384 &&
      msg.some(m=>m?.method==='tools/call')) {
    const replies=await marchBatch(msg,m=>m.method==='ping'
      ? unavailable(m.id) : json(refuse(m)));
    if (replies) return json(replies,200,retryHeaders(seconds));
  }
  if (got.head) return unavailable(msg?.id ?? null);
  // Non-tool MCP messages still undergo normal authentication and checks.
  return new Request(request.url,{method:'POST',headers:request.headers,body:got.text,signal:request.signal});
}

async function handleMcp(request, env, ctx) {
  if (!originAllowed(request, env)) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Forbidden: this Origin is not allowed (owner: add it to the variable MCP_ALLOWED_ORIGINS and redeploy)" } }, 403);
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  let clientKey = await clientKeyMatch(request, env);
  if (clientKey === null) clientKey = await oauthBearer(request, env); // OAuth sign-in (#76 A1): "oauth:<grant id>"
  if (oauthBlocked(request, env, clientKey)) return json({ error: oauthProfileError }, 403);
  if (clientKey === null && inboxOn(env)) await unauthenticated(env,request,ctx);
  if (clientKey === null && oauthOn(env)) {
    // The challenge names the resource metadata: that is how Claude / ChatGPT / Gemini / Grok start signing in.
    const hadToken = /^Bearer\s+\S/i.test((request.headers.get("authorization") || "").trim());
    return json({ error: "unauthorized: sign in with OAuth, or send an API key as a Bearer token" }, 401,
      { "www-authenticate": challenge(request, env, hadToken) });
  }
  if (clientKey === null) {
    return json({ error: "unauthorized: send Authorization: Bearer <key>" }, 401, { "www-authenticate": "Bearer" });
  }
  return authenticatedMcp(request,env,ctx,clientKey);
}

async function authenticatedMcp(request,env,ctx,clientKey,member) {
  const capture = inboxOn(env);
  // Build only the normal scalar audit projection. No client headers, request bodies or PC results.
  const record = capture ? async (code,decision,params,principal) => {
    try {
      const who = principal || await keyId(clientKey);
      const tool = typeof params?.name === 'string' ? params.name : undefined;
      let event;
      try { event = auditEvent(who,tool,params?.arguments,decision,code); }
      catch { event = auditEvent(who,undefined,{},decision,code); }
      const trace = traceIdOf(metaTrace(params),request.headers.get('traceparent'));
      if (trace) event.trace = trace;
      await sendRefusal(env,event,ctx);
    } catch { /* never change a refusal because its audit projection failed */ }
  } : null;
  const invalid = async (response,params) => {
    if (record) await record('PC_BAD_REQUEST','refuse',params);
    return response;
  };
  const observe = params => record ? code => record(code,
    code === 'OUTCOME_UNKNOWN' ? 'unknown' : code === 'PC_BAD_REQUEST' ? 'refuse' : 'offline',params) : undefined;
  const got = member ? {text:JSON.stringify(member)} : await readBodyCapped(request, maxBodyBytes(env));
  if (got.tooLarge !== undefined) return invalid(tooLargeReply(env, got));
  const bodyText = got.text;
  let msg;
  try { msg = member ?? JSON.parse(bodyText); } catch { return invalid(rpcError(null, -32700, "Parse error", 400)); }
  if (Array.isArray(msg)) {
    if (request.headers.get('mcp-protocol-version')==='2025-03-26' && env.PC_PROVIDER!=='on' && bodyText.length<=16384) {
      const batch=await marchBatch(msg,part=>authenticatedMcp(request,env,ctx,clientKey,part));
      if (batch) return json(batch);
    }
    return invalid(rpcError(null, -32600, "Batch requests are not supported", 400));
  }
  const { id } = msg || {};
  let method = (msg || {}).method; // resources/read becomes a tools/call below
  let params = (msg || {}).params;
  let bodyOut = bodyText;
  let unwrapped = false; // github / github_call: re-encoded only for a runner that can't unwrap itself (see forward below)
  const protocol = request.headers.get("mcp-protocol-version");
  const origin = new URL(request.url).origin; // F9: icons are served from this Worker (/icons/*.svg)
  // #171: the e2e scripts send "x-mcp-test: 1"; their audit lines get test:1 so the usage page can leave their deliberate
  // failures out. Otherwise checked and run like any other call, with one exception (2026-12-08): a test call never gets
  // workflow writes, so the e2e guard checks see the same refusal whatever the owner set for the shared connection
  // (e2e-tools 48121446061 failed "guard: workflow path NOT refused" after the bridge connection's workflows went on).
  const isTest = request.headers.get("x-mcp-test") === "1";

  if (typeof method !== "string") return invalid(rpcError(id, -32600, "Invalid Request", 400));
  if (id === null) return invalid(rpcError(null, -32600, "Invalid Request: id must not be null", 400));
  if (id === undefined) return new Response(null, { status: 202 }); // notification
  const pc = env.PC_PROVIDER === 'on';
  if (pc && (msg.jsonrpc !== '2.0' || 'result' in msg || 'error' in msg ||
      !(typeof id === 'string' || Number.isSafeInteger(id)) ||
      !['initialize','ping','server/discover','tools/list','tools/call'].includes(method))) return invalid(pcError(id, 'PC_BAD_REQUEST'),params);
  const modern = eraOf(msg, protocol, PROTOCOLS) === "modern";
  if (modern) {
    const bad = checkModern(msg, request.headers, PROTOCOLS);
    if (bad) return invalid(json({ jsonrpc: "2.0", id, error: { code: bad.code, message: bad.message, ...(bad.data ? { data: bad.data } : {}) } }, bad.status),params);
    if (!MODERN_METHODS.has(method)) return invalid(json({ jsonrpc: "2.0", id, error: { code: ERR.METHOD_NOT_FOUND, message: `Method not found: ${method}` } }, 404),params);
    if (method === "server/discover") {
      if (!pc) ctx.waitUntil((async () => { if (!(await getRunner(env))) await wake(env); })().catch(() => {}));
      const ext = {};
      if (!pc && tasksOn(env)) ext[TASKS_EXT] = {};
      if (!pc && filesOn(env)) ext[FILES_EXT] = serverSettings(env, maxBodyBytes(env)); // F3 (src/files.js)
      if (!pc && skillsOn(env)) ext[SKILLS_EXT] = {}; // F4 (src/skills.js), no directoryRead
      const askedV = params && params._meta && params._meta[META_VERSION];
      return rpcResult(id, discoverResult(serverInfoWithIcons(SERVER_INFO, origin, env), pc ? 'PC provider preview; no Actions fallback.' : instructionsFor(env), Object.keys(ext).length ? { extensions: ext } : null, askedV));
    }
    // F1 Tasks extension (src/tasks.js): answered from the task's Durable Object, no runner.
    if (method === "tasks/get" || method === "tasks/update" || method === "tasks/cancel") {
      const t = await taskMethod(env, method, (msg && msg.params) || {}, await keyId(clientKey));
      return t.error ? json({ jsonrpc: "2.0", id, error: t.error }, t.status || 400) : rpcResult(id, modernResult(t.result, SERVER_INFO));
    }
  }
  // Replies built here: modern results also carry resultType + serverInfo (+ ttlMs / cacheScope for lists).
  const counted = method === 'tools/call';
  const finishAdmission = counted ? admit(env,request.signal) : null;
  let stopReceiptWatch;
  try {
  const reply = (r, cache) => rpcResult(id, modern ? modernResult(r, SERVER_INFO, cache) : r);
  // F4 skills (src/skills.js): answered here for both eras, same for every connection, no runner and no GitHub call.
  if (method === "skills/list" || method === "skills/get" || (method === "resources/read" && params && isSkillUri(params.uri))) {
    if (skillsOn(env)) {
      const s = method === "skills/list" ? await listSkills(params) : method === "skills/get" ? await getSkill(params) : await readSkillResource(params.uri);
      return s.error ? json({ jsonrpc: "2.0", id, error: s.error }) : reply(s.result, SKILLS_CACHE);
    }
    if (method !== "resources/read") return json({ jsonrpc: "2.0", id, error: { code: ERR.METHOD_NOT_FOUND, message: `Method not found: ${method}` } }, modern ? 404 : 200);
  }
  // resources/read runs as a read_file_any_size tools/call (src/resources.js); its early refusals (permission, rate,
  // runner starting) must reach the client as JSON-RPC errors, not tool results.
  let resourceUri = null;
  // completion/complete (src/completions.js) may run as a github_api tools/call; any refusal or failure on that path
  // answers an empty suggestion list (a convenience must never show an error to the person typing).
  let completion = null;
  const tt = (text, isError, seconds) => hinted(completion ? reply({...EMPTY_COMPLETION,...retryMeta(seconds)})
    : resourceUri ? rpcError(id, -32603, text, 200, seconds)
    : reply({ content: [{ type: 'text', text: retryText(text, seconds) }], isError: !!isError, ...retryMeta(seconds) }), seconds);
  const refusal = (text, seconds) => method === 'tools/call' ? tt(text, true, seconds) : rpcError(id, -32603, text, 200, seconds);
  // A repo name is suggested only if this connection could read that repo (same check as a real read).
  const readable = (c) => (c ? (o, r) => checkCall(c.profile, "list_files", { owner: o, repo: r }).ok : () => true);
  const LIST_CACHE = { ttlMs: 60000, cacheScope: "private" }; // tool list depends on the connection profile
  // github_call (compact listing, #93): unwrapped here, so everything below (permissions, audit, forwarding,
  // timeouts) sees the INNER tool exactly as if it had been called by its own name.
  // github (the prefix tool, #102) is unwrapped the same way; its find/schema become a github_tools call below.
  if (method === "tools/call" && params && (params.name === GITHUB_CALL_TOOL.name || params.name === GITHUB_TOOL.name)) {
    const which = params.name;
    const u = which === GITHUB_TOOL.name ? unwrapPrefix(params) : unwrapCall(params);
    if (u.error) return invalid(tt(`${which}: ${u.error}. Nothing was read or changed.`, true),params);
    params = u.params;
    unwrapped = true;
  }
  // repo: "owner/name" -> owner + name (src/repo-args.js), before permissions / audit / forwarding. A changed call is
  // always re-encoded (the runner's own unwrap would read the caller's original bytes).
  if (method === "tools/call" && params && params.arguments) {
    const a0 = params.arguments;
    const a1 = fixRepoArgs(a0) || a0;
    const a2 = fixApiPath(params.name, a1) || a1;
    const a3 = fixOwnerAliases(params.name, a2, env) || a2; // renamed account: old owner -> new (OWNER_ALIASES)
    const fixed = a3 !== a0 ? a3 : null;
    if (fixed) {
      params = { ...params, arguments: fixed };
      unwrapped = false;
      bodyOut = JSON.stringify({ ...msg, params });
    }
  }
  if (method === "resources/read") {
    const rc = resourceCall(params);
    if (rc.error) return json({ jsonrpc: "2.0", id, error: rc.error });
    resourceUri = rc.uri;
    method = "tools/call";
    params = rc.params;
    bodyOut = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  }
  const profileError = error => {
    if (!(error instanceof ProfilePending)) throw error;
    return rpcError(id, -32000, 'Profile synchronization pending; retry shortly.', 503, retrySeconds(POLICY_MS));
  };
  if (method === "completion/complete") {
    const plan = completionPlan(params);
    if (plan.error) return json({ jsonrpc: "2.0", id, error: plan.error });
    if (plan.empty) return reply(EMPTY_COMPLETION);
    const hit = cachedList();
    if (hit) {
      let c;
      try { c = await connectionProfile(env, clientKey); } catch (error) { return profileError(error); }
      if (c && !checkCall(c.profile, LIST_CALL.name, LIST_CALL.arguments, Date.now(), {completionList:true}).ok)
        return reply(EMPTY_COMPLETION);
      return reply(suggest(plan, hit, readable(c)));
    }
    completion = { plan };
    method = "tools/call";
    params = LIST_CALL;
    bodyOut = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  }
  let conn = null;
  if (method === "tools/list" || method === "tools/call") {
    try { conn = await connectionProfile(env, clientKey); } catch (error) { return profileError(error); }
  }

  if (method === "initialize") {
    const asked = params && params.protocolVersion;
    if (pc) return rpcResult(id, { protocolVersion: answerVersion(asked, PROTOCOLS),
      capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO,
      instructions: 'PC provider preview. PC offline means no execution. Verify the target before retrying an uncertain write.' });
    // Warm the runner in the background so the first real tool call is fast.
    ctx.waitUntil((async () => { if (!(await getRunner(env))) await wake(env); })().catch(() => {}));
    return rpcResult(id, {
      protocolVersion: answerVersion(asked, PROTOCOLS), // owner rule 2026-12-14: echo any version, older or newer
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { subscribe: false, listChanged: false }, completions: {},
        ...(skillsOn(env) ? { extensions: { [SKILLS_EXT]: {} } } : {}) },
      serverInfo: serverInfoWithIcons(SERVER_INFO, origin, env),
      instructions: instructionsFor(env),
    });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "resources/list") return reply({ resources: skillsOn(env) ? await skillResourceList() : [] }, LIST_CACHE); // F4: the SKILL.md files
  if (method === "resources/templates/list") return reply({ resourceTemplates: RESOURCE_TEMPLATES }, { ttlMs: 300000, cacheScope: "public" });
  // Prompts (#83 P2, src/prompts.js): the same for every connection, answered here without the runner.
  if (method === "prompts/list") return reply({ prompts: promptsWithIcons(listPrompts(), origin, env) }, { ttlMs: 300000, cacheScope: "public" });
  if (method === "prompts/get") {
    const g = getPrompt(params || {});
    return g.error ? json({ jsonrpc: "2.0", id, error: g.error }) : reply(g.result);
  }
  if (pc && conn && connectionOff(conn.profile)) return invalid(pcError(id, 'PC_BAD_REQUEST'),params);
  if (pc && method === 'tools/list') {
    return pcForward(env, await keyId(clientKey), { jsonrpc:'2.0', id, method, params }, tools => {
      const visible = conn ? filterTools(conn.profile, tools) : tools;
      return visible.filter(t => !['full_app','github','github_call','github_tools','wake_runner'].includes(t.name));
    },observe(params));
  }
  if (pc && method === 'tools/call' && (!params || typeof params.name !== 'string' ||
      ['github','github_call','github_tools','full_app'].includes(params.name))) return invalid(pcError(id, 'PC_BAD_REQUEST'),params);
  if (method === "tools/list" || (method === "tools/call" && params && params.name === GITHUB_TOOLS_TOOL.name)) {
    const cached = await callCatalog(env);
    const listAt = Date.now(); // the clock this listing is decided at (3f-2: the tap below gets the same one)
    if (conn && mirrorOn(env)) tapDecision(ctx, env, conn, "list", method === "tools/call" ? GITHUB_TOOLS_TOOL.name : null, !connectionOff(conn.profile, listAt), "connection_off", listAt);
    // Never cache a dynamic server App switch, a search, or an unguarded catalog.
    const memo = method === 'tools/list' && env.AUTH_GUARD && cached?.hash && conn &&
      (!conn.profile.full_app || conn.profile.full_app === 'off') && !connectionOff(conn.profile,listAt)
      ? listSlot(env,cached,[conn.id,conn.revision,conn.profile,Math.floor(listAt/30000),
        listingMode(env,conn.profile),env.LISTED_TOOLS,modern,origin,env.ICONS,filesOn(env),
        modern && clientFiles(msg.params?._meta?.[META_CAPS]).declared]) : null;
    if (memo?.text) return listResponse(id,memo.text);
    const tools = orderedTools(env,cached,WAKE_TOOL);
    if (!cached) ctx.waitUntil((async () => { if (!(await getRunner(env))) await wake(env); })().catch(() => {})); // G7
    let visible = conn ? filterTools(conn.profile, tools, listAt) : tools;
    // full_app: hidden while switched off for the server or for this connection
    // (gaOA01 #11: the connection's own "off" is checked first, so connections without App commands never read KV)
    if (visible.some((t) => t.name === "full_app")) {
      const connOff = !!(conn && (!conn.profile.full_app || conn.profile.full_app === "off"));
      if (connOff || !(await loadFullAppCfg(env)).on) visible = visible.filter((t) => t.name !== "full_app");
    }
    if (method === "tools/call") {
      // github_tools: metadata only, answered here from the cached list (no runner, nothing read from GitHub).
      if (!cached) return tt(STARTING_TEXT, true, wakeDelay());
      const found = searchTools(visible, params?.arguments || {});
      return tt(JSON.stringify(found, null, 1), !!found.error);
    }
    const mode = listingMode(env, conn && conn.profile);
    // F3: a modern client that declares the files extension sees a `file` argument (x-mcp-file) on the file tools.
    const listed0 = listFor(mode, visible, env);
    // 2026-12-15 full_app: listed directly whenever it is visible (on for the server and this connection)
    const fat = visible.find((t) => t.name === "full_app");
    const listed = fat && !listed0.some((t) => t.name === "full_app") ? [...listed0, fat] : listed0;
    const outerList = (msg && msg.params) || {};
    const result = { tools: withIcons(modern ? withFileArgs(listed, outerList._meta && outerList._meta[META_CAPS], env) : listed, origin, env) };
    if (!memo) return reply(result, LIST_CACHE);
    const text = JSON.stringify(modern ? modernResult(result,SERVER_INFO,LIST_CACHE) : result);
    if (text.length <= 1048576) memo.text = text;
    return listResponse(id,text);
  }

  let workflowsOk = false; // this call may write .github/workflows/ (told to the runner as x-mcp-workflows: 1)
  let appConfig; // snapshot for this call only, never shared across batch members
  const trace = method === "tools/call"
    ? traceIdOf(metaTrace(msg && msg.params), metaTrace(params), request.headers.get("traceparent")) : undefined;
  if (method === "tools/call" && conn) {
    const name = params && params.name;
    // G8: server code is guarded like workflow files; "Lock code" (admin page) = nobody may write either, at once.
    const cg = conn.codeGuard || codeGuardOf(null, env);
    const prof = cg.lock ? { ...conn.profile, workflow_writes: "off" } : conn.profile;
    const callAt = Date.now(); // the clock this call is decided at (3f-2: the tap gets the same one)
    const args=params?.arguments||{};
    const policyOptions = {
      // Only our own object, never an equivalent caller-supplied tools/call.
      completionList: !!completion && params === LIST_CALL, codeGuard: parseCodeGuard(cg.spec), codeLocked: cg.lock,
      fullApp: name === "full_app" ? (appConfig = await loadFullAppCfg(env)) : null };
    let verdict=checkCall(prof,String(name||""),args,callAt,policyOptions);
    // Test the lower-risk policy first, without trusting any caller visibility hint.
    if(!verdict.ok && name==='full_app' && args.command==='update-a-repository' && !appOwnerProblem(deploymentOwners(env),args)){
      const cmd=appCatalog().get(args.command);
      if(effectiveCommand(cmd,args).risk===5 && effectiveCommand(cmd,args,true).risk===3){
        const lower=checkCall(prof,name,args,callAt,{...policyOptions,publicRepo:true});
        // A failed authenticated check must never retry anonymously.
        if(lower.ok && await publicTarget(fetch,appRequest(cmd,args).path,env.MCP_GH_PAT?.trim()))verdict=lower;
      }
    }
    workflowsOk = !!(verdict.ok && verdict.workflows) && !isTest;
    const refuse = (code) => {
      if (pc) return record?.(code,code === 'rate_limited' ? 'rate' : 'deny',params,conn.id);
      if (!auditOn(env)) return;
      const rev = auditEvent(conn.id, String(name || ""), (params && params.arguments) || {}, code === "rate_limited" ? "rate" : "deny", code);
      if (isTest) rev.test = "1";
      if (trace) rev.trace = trace;
      queueAudit(env,ctx,rev);
    };
    if (!verdict.ok) { const sent = refuse(verdict.code); if (sent) await sent; }
    if (!verdict.ok) tapDecision(ctx, env, conn, "call", String(name || ""), false, verdict.code, callAt); // 3f-2: a refusal is observed too
    // github_api / gh_run argument refusals already end with the sentence (profiles.js); live 2026-12-09 it was doubled.
    if (!verdict.ok) return tt(`PERMISSION_DENIED (${verdict.code}, connection ${conn.id}): ${verdict.reason}${/Nothing was read or changed\.\s*$/.test(String(verdict.reason)) ? "" : " Nothing was read or changed."}`, true);
    const rateAt = Date.now(); // 3f-3: the limiter's own clock (a settings read may lie between checkCall and here)
    if (!rateOk(conn.id, conn.profile.calls_per_minute, rateAt)) {
      const retryAt = rateAt + rateDelay(conn.id, conn.profile.calls_per_minute, rateAt);
      const sent = refuse("rate_limited"); if (sent) await sent;
      tapDecision(ctx, env, conn, "call", String(name || ""), false, "rate_limited", rateAt); // 3f-2 / 3f-3: stamped at the limiter
      return tt(`RATE_LIMITED (connection ${conn.id}): more than ${conn.profile.calls_per_minute} calls in the last minute for this connection. Wait about 60 seconds and repeat the same call. Nothing was read or changed.`, true, retrySeconds(retryAt - Date.now()));
    }
    tapDecision(ctx, env, conn, "call", String(name || ""), true, "ok", callAt); // 3f-2: allowed by checkCall and the rate limit
  }
  // F2 (src/confirm.js, MCP 2026-07-28 MRTR): a modern client that declares form elicitation gets a person's yes / no
  // before a destructive call runs (input_required + signed requestState; the retry carries inputResponses). Legacy
  // clients and clients without elicitation: unchanged (typed confirm / dry_run / expected_sha still apply).
  let userConfirmed = false;
  // F3: the retry of an out-of-band upload that a person already confirmed carries our own upload state (c: 1).
  let fileConfirmed = false;
  if (modern && method === "tools/call" && params && !completion && !resourceUri && FILE_TOOLS.has(String(params.name || ""))) {
    fileConfirmed = await confirmedByFileState({ env, name: String(params.name), args: params.arguments || {}, outer: (msg && msg.params) || {}, principal: await keyId(clientKey) });
    if (fileConfirmed) userConfirmed = true;
  }
  if (modern && method === "tools/call" && params && !completion && !resourceUri && !fileConfirmed) {
    const outer = (msg && msg.params) || {};
    const principal = conn ? conn.id : await keyId(clientKey);
    const g = await confirmGate({ env, name: String(params.name || ""), args: params.arguments || {}, outer,
      caps: outer._meta && outer._meta[META_CAPS], principal });
    if (g.error) return invalid(json({ jsonrpc: "2.0", id, error: g.error }, 400),params);
    if (g.ask) return reply(g.ask);
    if (g.cancel) {
      if (pc) {
        if (record) await record('user_declined','deny',params,principal);
        return tt(g.cancel, true);
      }
      if (auditOn(env)) {
        const ev = auditEvent(principal, String(params.name || ""), params.arguments || {}, "deny", "user_declined");
        if (trace) ev.trace = trace;
        queueAudit(env,ctx,ev);
      }
      return tt(g.cancel, true);
    }
    if (g.confirmed) {
      userConfirmed = true;
      const { inputResponses, requestState, ...rest } = params; // the runner speaks the older protocol
      params = rest;
      unwrapped = false;
      bodyOut = JSON.stringify({ ...msg, params });
    }
  }
  // Only after current policy, rate and confirmation checks. A failed
  // claim never authorizes a forward, even if the DO lost its response.
  const reserve=async generation=>{
    if (!env.WRITE_RECEIPTS || method!=='tools/call' || !params || completion || resourceUri) return;
    try {
      const key=params.arguments?.idempotency_key;
      if (key===undefined || effectOf(params.name,params.arguments||{})==='read') return;
      if (!/^[\x21-\x7e]{1,200}$/.test(String(key)))
        return tt('IDEMPOTENCY_KEY_INVALID: idempotency_key must be 1-200 printable characters without spaces. Nothing was read or changed.',true);
      const entry=await claimWrite(env,conn?.id || await keyId(clientKey),params,generation);
      if (entry.kind==='conflict') return tt('IDEMPOTENCY_CONFLICT: this key was used with different arguments or another tool. Nothing was read or changed.',true);
      return entry;
    } catch {
      return tt('IDEMPOTENCY_UNAVAILABLE: no write forwarded by this attempt. Retry with the same key.',true,5);
    }
  };
  const repeated=entry=>entry.replay ? reply({...entry.replay,_meta:{...entry.replay._meta,idempotent_replay:true}}) : entry.result
    ? reply({content:[{type:'text',text:`Write already completed. Original result SHA-256: ${entry.result}. Verify the destination for details.`}],
        _meta:{idempotent_replay:true,result_sha256:entry.result}})
    : tt('IDEMPOTENCY_IN_PROGRESS: the first write is in progress or its outcome is unknown. Check the destination. This attempt did not execute.',true,5);
  // Use only the normalized, authorized inner call. Never forward the
  // original wrapper, headers, an Actions runner session or a wake command.
  if (pc) {
    if (method !== 'tools/call') return invalid(pcError(id, 'PC_BAD_REQUEST'),params);
    if (params.name === WAKE_TOOL.name) {
      if (record) await record('PC_OFFLINE','refuse',params);
      return pcError(id);
    }
    const entry=await reserve();
    if (entry instanceof Response) return entry;
    if (entry?.kind==='duplicate') return repeated(entry);
    let refused=false;
    const note=observe(params);
    const dispatched=pcForward(env, await keyId(clientKey), { jsonrpc:'2.0', id, method, params },undefined,
      entry ? code=>{refused=code!=='OUTCOME_UNKNOWN';return note?.(code);} : note);
    stopReceiptWatch=entry?.watch(request.signal,ctx);
    const response=await dispatched;
    if (entry) {
      if (refused) await entry.settle(null,true);
      else await response.clone().json().then(m=>entry.settle(m.result,m.error)).catch(()=>entry.hold());
    }
    return response;
  }
  const confirmedNow = userConfirmed && !fileConfirmed; // this request carried the person's yes (F2 form)
  if (method === "tools/call" && params && params.name === WAKE_TOOL.name) {
    let r = await getRunner(env, true);
    // A registration can outlive its runner (a cancelled / crashed run that never signed off, or a stale KV read just
    // after a sign-off). Live 2026-12-02: wake_runner said "up" twice after a cancel while every call got
    // RUNNER_STARTING. So ask the runner itself (/status) before saying "up"; two tries so one network blip doesn't
    // replace a healthy runner.
    const w = r ? await recoverFailure(env,r,'a',2,request.signal) : await wake(env);
    if (w === null) return tt(upText(r), false);
    if (w.startsWith("error")) return tt(`Could not start the runner: ${w}`, true);
    r = await waitForRunner(env,'a',r?.gen);
    return tt(r ? upText(r) : "Runner is starting; it should be up within about 60 seconds.", false);
  }

  // Everything else needs the runner (split layout: the one serving this tool's layer).
  const role = method === "tools/call" && params ? roleFor(env, params.name) : "a";
  let runner = await getRunner(env, false, role);
  if (!runner && completion) { // never make the person typing wait for a runner start
    ctx.waitUntil(wake(env, role).catch(() => {}));
    return reply(EMPTY_COMPLETION);
  }
  if (!runner) {
    const w = await wake(env, role);
    if (w.startsWith("error")) return method === "tools/call" ? tt(`Could not start the runner: ${w}`, true) : rpcError(id, -32603, w);
    runner = await waitForRunner(env, role);
    if (!runner) return refusal(STARTING_TEXT, wakeDelay(role));
    // A wake can outlast an admin change. Recheck before any lock or receipt.
    if (method === 'tools/call' && params?.name === 'full_app') {
      appConfig = await loadFullAppCfg(env);
      if (!appConfig.on) return tt('PERMISSION_DENIED (full_app_off): full_app is switched OFF for the whole server (admin page -> App commands -> on/off). Nothing was read or changed.',true);
    }
  }
  // F3 files extension (src/files.js): a `file` argument becomes the tool's own content_base64 (inline) or upload_id
  // (out of band: upload_required first, then the retry with requestState, consumed once).
  if (modern && method === "tools/call" && params && !completion && !resourceUri && filesOn(env) && FILE_TOOLS.has(String(params.name || ""))) {
    const outer = (msg && msg.params) || {};
    const principal = await keyId(clientKey);
    const fg = await fileGate({ env, name: String(params.name), args: params.arguments || {}, outer, caps: outer._meta && outer._meta[META_CAPS],
      principal, maxBody: maxBodyBytes(env), runnerFiles: Array.isArray(runner.caps) && runner.caps.includes("files"), confirmed: confirmedNow,
      consume: async (k) => (await storeCall(env, `upload:${k}`, "create", { taskId: `upload:${k}`, principal, tool: "upload" })).status === 200 });
    if (fg.rpcError) return json({ jsonrpc: "2.0", id, error: fg.rpcError }, 400);
    if (fg.upload) return reply(fg.upload);
    if (fg.toolError) return tt(fg.toolError, true);
    if (fg.args) {
      const { requestState, inputResponses, ...rest } = params;
      params = { ...rest, arguments: fg.args };
      unwrapped = false;
      bodyOut = JSON.stringify({ ...msg, params });
    }
  }
  const appOwners = method==='tools/call' && params?.name==='full_app' ? deploymentOwners(env) : null;
  if (appOwners) {
    const problem = appOwnerProblem(appOwners, params.arguments || {});
    if (problem) return tt(`PERMISSION_DENIED: ${problem}`, true);
  }
  // #77: a write that names a branch waits for that branch's turn across ALL runners (branch-lock.js), so two runners
  // serving calls at once (hand-over overlap, split layout) can't race. Taken after the runner is known (a start can
  // take a minute) and before the audit event leaves the queue (a refusal here is not an allowed call).
  let held = null;
  if (method === "tools/call" && params && !completion && !resourceUri) {
    try {
      held = await acquireBranch(env, { method, params });
    } catch (e) {
      if (!(e instanceof BranchBusy)) throw e;
      return tt(`QUEUE_TIMEOUT (retryable): ${e.message}. Nothing was read or changed. Wait a few seconds and repeat the same call.`, true, retrySeconds(e.retryMs));
    }
    // Lock unreachable: the write goes ahead (runner lock still applies) but never silently - KV note for /status,
    // a console warning, and lock: "open" on this call's audit line.
    if (held && held.open) ctx.waitUntil(noteOpen(env, held).catch(() => {}));
  }
  const entry=await reserve(runner.gen);
  const replayOnly=entry?.kind==='duplicate';
  if (entry instanceof Response || (replayOnly && !entry.local)) {
    if (held) await releaseBranch(held);
    return replayOnly ? repeated(entry) : entry;
  }
  let auditExtra = {};
  let sent = [];
  if (method === "tools/call" && params && auditOn(env)) {
    const cid = conn ? conn.id : await keyId(clientKey);
    const ev = auditEvent(cid, String(params.name || ""), params.arguments || {}, "allow", conn ? "ok" : "profiles_off");
    if (held && held.open) ev.lock = "open";
    if (userConfirmed) ev.code = "user_confirmed";
    if (isTest) ev.test = "1";
    if (trace) ev.trace = trace;
    const queue = bufferFor(env).queue;
    // Only the runner-bound audit summary carries load. The PC inbox has a closed projection.
    ev.in_flight = inFlight();
    const header = auditHeader([...queue.slice(0,39),ev]);
    sent = header.sent;
    // auditHeader reduces to a suffix. Remove only that exact range, never
    // the whole queue or entries not represented on the wire.
    queue.splice(Math.min(queue.length,39)-(sent.length-1),sent.length-1);
    auditExtra = { 'x-audit': header.value };
  }
  // Re-encoding a big call costs about as much Worker CPU as reading it (#79 part 4), so a runner that says it can
  // unwrap (caps "unwrap", runner 0.20.0+) gets the caller's bytes unchanged plus x-mcp-unwrap and unwraps them itself
  // with the same unwrapPrefix / unwrapCall. Older runners still get the re-encoded inner call.
  if (workflowsOk) auditExtra = { ...auditExtra, "x-mcp-workflows": "1" };
  // G8: the code guard in force, so the runner's own tools (file tools, git_push, merges, ref moves) follow it too
  if (method === "tools/call") auditExtra = { ...auditExtra, "x-mcp-code-guard": ((conn && conn.codeGuard) || codeGuardOf(null, env)).spec || "off" };
  // #131: which extra GitHub tokens (other accounts' PATs, admin page / EXTRA_GH_PATS) this call may use.
  if (method === "tools/call") auditExtra = { ...auditExtra, "x-mcp-tokens": extraTokensHeader(conn ? conn.profile : null) };
  // #152: the owner's pin for this connection's GitHub identity (auto | user | reserve); the runner enforces it.
  if (method === "tools/call") auditExtra = { ...auditExtra, "x-mcp-token-pin": tokenPinHeader(conn ? conn.profile : null) };
  // #155: which of the server's own tokens (main / reserve) this connection may use; extra ones are in x-mcp-tokens.
  if (method === "tools/call") auditExtra = { ...auditExtra, "x-mcp-token-access": tokenAccessHeader(conn ? conn.profile : null) };
  // 2026-12-15: read-only connection -> extra tokens read only, extra Apps mint read-only tokens (second layer)
  if (method === "tools/call" && readOnlyHeader(conn ? conn.profile : null)) auditExtra = { ...auditExtra, "x-mcp-read-only": "1" };
  // TODO 376b: the connection's protected paths, so the runner checks the paths its tools really write (second check).
  // From the profile only; a client's own x-mcp-* headers are never forwarded.
  if (method === "tools/call") {
    const dp = denyPathsHeader(conn ? conn.profile : null);
    if (dp) auditExtra = { ...auditExtra, "x-mcp-deny-paths": dp };
    if (conn?.profile?.write_branches?.length) auditExtra = { ...auditExtra, 'x-mcp-branch-limited': '1' };
    // 2026-12-15 copy_needs_workflows: forks / template copies / fork syncs refused on the runner too (second check)
    const cpg = copyGuardHeader(conn ? conn.profile : null, !!((conn && conn.codeGuard) || codeGuardOf(null, env)).lock);
    if (cpg) auditExtra = { ...auditExtra, "x-mcp-copy-guard": cpg };
  }
  // 2026-12-15 full_app: the switch, App and this connection's policy for the runner's own second check (no header =
  // the runner refuses). Built here only; a client's own x-mcp-* headers are never forwarded.
  if (method === "tools/call" && params && params.name === "full_app") {
    const fa = appConfig ?? await loadFullAppCfg(env);
    const allowed = appOwners;
    let policy=conn ? conn.profile.full_app : FULL_ALL;
    // A non-full tier must never gain destructive access between the two checks.
    if(conn && conn.profile.tier!=='full' && policy?.max_risk===5 && params.arguments?.command==='update-a-repository')
      policy={...policy,max_risk:4};
    const h = fullAppHeader(fa, policy, !!(conn && conn.profile.tier === "read-only"), conn ? ownersOfRepos(conn.profile.repos) : null, allowed);
    if (h) auditExtra = { ...auditExtra, "x-mcp-full-app": h };
  }
  // Trusted identity for Git sessions and idempotency, including wrapped
  // calls and profiles-off requests. Never use a caller-supplied header.
  if (method === 'tools/call') {
    const connectionId=conn ? String(conn.id) : await keyId(clientKey);
    auditExtra = { ...auditExtra, 'x-mcp-conn': connectionId };
    // Profiles-off also admits secondary keys. Only the primary static key is the owner fallback.
    if (conn ? conn.profile.tier==='full' : await safeEqual(clientKey,clientKeys(env)[0])) auditExtra['x-mcp-info-owner']='1';
    // Full tier receives owner diagnostics even with repository filters. Only restricted tiers need rate scope.
    else if(params?.name==='server_info' && conn && conn.profile.tier!=='full'){
      const p=conn.profile;
      let fullApp=null;
      if(p.full_app && p.full_app!=='off' && filterTools(p,[{name:'full_app'}]).length){
        const cfg=await loadFullAppCfg(env);
        if(cfg.on && cfg.app)fullApp={name:cfg.app,owners:deploymentOwners(env)};
      }
      auditExtra['x-mcp-rate-scope']=rateScopeHeader([p],fullApp);
      auditExtra['x-mcp-tool-scope']=toolScopeHeader([p],!!fullApp);
    }
    if (env.QUEUE_SHARE_MAX) auditExtra['x-mcp-queue-share'] = String(env.QUEUE_SHARE_MAX);
  }
  if (unwrapped) {
    if (Array.isArray(runner.caps) && runner.caps.includes("unwrap")) auditExtra = { ...auditExtra, "x-mcp-unwrap": "1" };
    else bodyOut = JSON.stringify({ ...msg, params });
  }
  // F1: a long READ from a client that declared the Tasks extension runs in the background on the runner (caps
  // "tasks"); the task exists in its Durable Object before the CreateTaskResult goes out.
  let taskRec = null;
  if (modern && method === "tools/call" && params && !completion && !resourceUri && !(held && held.token)) {
    const outer = (msg && msg.params) || {};
    if (taskEligible(env, runner, String(params.name || ""), params.arguments || {}, outer._meta && outer._meta[META_CAPS])) {
      try {
        taskRec = await createTask(env, await keyId(clientKey), String(params.name));
        // The 202 handshake timeout is not the background task's lifetime.
        auditExtra = { ...auditExtra, [TASK_HEADER]: taskRec.taskId,
          'x-mcp-deadline-ms':String(Date.parse(taskRec.createdAt)+TASK_STALE_MS) };
      } catch { taskRec = null; } // store unavailable: run it the normal way
    }
  }
  let res, timedOut = false;
  try {
    const startedAt = Date.now();
    const dispatched=forward(env, runner, bodyOut, modern ? "2025-06-18" : protocol, auditExtra,replayOnly);
    stopReceiptWatch=entry?.watch(request.signal,ctx);
    res = await dispatched;
    if (res?.ok && !res.headers.get('retry-after')) serviceMs = 0.8 * serviceMs + 0.2 * Math.max(1, Date.now() - startedAt);
    // Holding a branch: read the (small) write reply fully before the turn ends, so the next write starts only after
    // this one is complete. A reply that breaks off mid-way counts as "outcome unknown" (the write may have happened).
    if (held && held.token && res) {
      try {
        const body = await res.text();
        res = new Response(body, { status: res.status, headers: res.headers });
      } catch { res = null; timedOut = true; }
    }
  } catch (e) {
    res = null;
    timedOut = !!(e && (e.name === "TimeoutError" || e.name === "AbortError"));
  } finally {
    if (held) await releaseBranch(held);
  }
  if (replayOnly && (!res?.ok || res.headers.get('x-mcp-cache-miss'))) {
    res?.body?.cancel().catch(()=>{});
    return repeated(entry);
  }
  if (entry && res && [400,401,403,405,413,429,521,522,523,530].includes(res.status))
    await entry.settle(null,true);
  else if (entry && (!res || timedOut || res.status>=500)) await entry.hold();
  if (taskRec) {
    if (res && res.status === 202) {
      try { await res.body?.cancel(); } catch {}
      return reply(createResult(taskRec));
    }
    // The runner answered in full (it ignored the header) or failed: the task is not used.
    ctx.waitUntil(storeCall(env, taskRec.taskId, "drop", {}).catch(() => {}));
  }
  if (timedOut || (res && TIMEOUT_STATUSES.has(res.status))) {
    if (res) { try { await res.body?.cancel(); } catch {} }
    await recoverFailure(env,runner,role,1,request.signal,ctx);
    const name = method === "tools/call" && params ? String(params.name || "") : method;
    let effect = "read";
    try { effect = method === "tools/call" ? effectOf(name, (params && params.arguments) || {}) : "read"; } catch { effect = "write"; }
    const text = effect === "read"
      ? `TIMEOUT (retryable): ${name} took too long and was stopped. Nothing was changed (it is a read). Repeat the call, or ask for less (smaller range / fewer items).`
      : `OUTCOME_UNKNOWN (verify before retrying): ${name} took too long; the change MAY OR MAY NOT have been made. Check the current state first (e.g. read the file / branch head). Use expected_head_sha / expected_blob_sha when possible. Keep the same idempotency_key. Unkeyed writes are not deduplicated. Verify before retrying.`;
    return refusal(text, effect === 'read' ? busyDelay() : undefined);
  }
  // #79 part 7 (live 2026-12-02, 300 calls at once): a Cloudflare quick tunnel proxies at most 200 requests in flight
  // and answers the rest with a bare 429 at the edge, before the runner sees them. Report it as a clear retryable
  // error instead of passing the empty 429 on.
  if (res && res.status === 429) {
    try { await res.body?.cancel(); } catch {}
    if (sent.length > 1) requeue(bufferFor(env).queue,sent.slice(0,-1));
    const text = "RUNNER_BUSY (retryable): too many calls in flight at once (the runner's tunnel takes at most " + QUICK_TUNNEL_CONCURRENCY + " at the " +
      "same moment). This call did not reach the runner: nothing was read or changed. Wait a few seconds and repeat it, " +
      "and send fewer calls in parallel.";
    return refusal(text, Number(res.headers.get('retry-after')) > 0 ? retrySeconds(1000 * Number(res.headers.get('retry-after'))) : busyDelay());
  }
  if (!res || DEAD_STATUSES.has(res.status)) {
    if (sent.length > 1) requeue(bufferFor(env).queue,sent.slice(0,-1)); // keep earlier refusals
    if (res) { try { await res.body?.cancel(); } catch {} }
    // Live 2026-12-09 07:43 UTC (run 48240499822): ONE failed forward made the Worker drop a healthy runner; it was never
    // asked again (it registers only at start), sat idle for 15 min holding its concurrency slot, and 4 wake runs
    // queued behind it, each replacing the last - agents got RUNNER_STARTING for 15 minutes. Like the timeout path and
    // wake_runner: ask the runner itself first; drop it only when it really does not answer.
    const w = await recoverFailure(env,runner,role,2,request.signal);
    if (w === null) {
      const name = method === "tools/call" && params ? String(params.name || "") : method;
      let effect = "read";
      try { effect = method === "tools/call" ? effectOf(name, (params && params.arguments) || {}) : "read"; } catch { effect = "write"; }
      const text = effect === "read"
        ? `RUNNER_BUSY (retryable): ${name} did not get through to the runner (a short network problem; the runner is up). Nothing was changed (it is a read). Repeat the same call.`
        : `OUTCOME_UNKNOWN (verify before retrying): ${name} did not get a reply from the runner (a short network problem; the runner is up); the change MAY OR MAY NOT have been made. Check the current state first. Use expected_head_sha / expected_blob_sha when possible. Keep the same idempotency_key. Unkeyed writes are not deduplicated. Verify before retrying.`;
      return refusal(text, effect === 'read' ? busyDelay() : undefined);
    }

    // TODO 376b M2c (gaOA01 review): a dropped connection (no response) or a 502/503 from the tunnel can come AFTER the
    // runner received the call. For a write, "nothing was read or changed, call again" could make the caller repeat a
    // write that already landed. 521/522/523/530 mean the tunnel never reached the runner: those keep RUNNER_STARTING.
    const maybeArrived = !res || res.status === 502 || res.status === 503;
    if (maybeArrived && method === "tools/call" && params) {
      const name = String(params.name || "");
      let effect = "read";
      try { effect = effectOf(name, params.arguments || {}); } catch { effect = "write"; }
      if (effect !== "read") {
        const start = w.startsWith("error") ? `A new runner could not be started (${w}).` : "A new runner is starting (about 60 s; wake_runner waits for it).";
        return tt(`OUTCOME_UNKNOWN (verify before retrying): ${name} lost its reply and the runner stopped answering; the change MAY OR MAY NOT have been made. ${start} Then check the current state first (e.g. read the file / branch head). Use expected_head_sha / expected_blob_sha when possible. Keep the same idempotency_key. Unkeyed writes are not deduplicated. Verify before retrying.`, true);
      }
    }
    const text = w.startsWith("error") ? `Runner unreachable and could not be restarted: ${w}` : STARTING_TEXT;
    return refusal(text, text === STARTING_TEXT ? wakeDelay(role) : undefined);
  }
  if (res.status === 401 || res.status === 403) {
    return rpcError(id, -32603, "Runner refused the request (runner key mismatch). Check RUNNER_KEY in both places.");
  }
  if (res.status>=400 && res.status<500) {
    res.body?.cancel().catch(()=>{});
    const reason=({400:'invalid request',405:'method not allowed',413:'request too large'})[res.status] || 'request refused';
    const message=`Runner HTTP ${res.status}: ${reason}; nothing was sent to GitHub.`;
    return method==='tools/call'?tt(message,true):rpcError(id,-32603,message);
  }
  let writing=false;
  if(method==='tools/call' && params){
    try {writing=effectOf(params.name,params.arguments||{})!=='read';} catch {writing=true;}
  }
  if(writing && res.status>=500){
    res.body?.cancel().catch(()=>{});
    return tt(`OUTCOME_UNKNOWN: runner HTTP ${res.status}. Verify the destination before retrying.`,true);
  }
  const delay = Number(res.headers.get('retry-after'));
  const retry = retryHeaders(delay > 0 ? retrySeconds(delay * 1000) : undefined);
  // No decoding or copying for classic file reads. Keep validation for
  // mutations, where a cut or mismatched 200 reply changes retry safety.
  if(!modern && !completion && !resourceUri && !writing && res.ok && !(delay>0)){
    return new Response(res.body,{status:res.status,headers:{
      ...retry,
      'content-type':res.headers.get('content-type')||'application/json','cache-control':'no-store'
    }});
  }
  let matched;
  try { matched = await readRpc(res, id); }
  catch {
    if (entry && writing) await entry.hold();
    if (completion) return reply(EMPTY_COMPLETION);
    if (writing) return tt('OUTCOME_UNKNOWN: no valid matching runner reply. Verify the destination before retrying.',true);
    return rpcError(id,-32603,`Runner answered ${res.status} without a JSON-RPC reply for this request.`);
  }
  if (entry) await entry.settle(matched.result,matched.error);
  // Older runners send seconds only. Ordinary classic reads still stream.
  if (delay>0) {
    const result=matched.result;
    if(result?.isError)Object.assign(result,retryMeta(result._meta?.retry_after_s || delay,result._meta));
    if(matched.error) {
      const data=matched.error.data??={};
      if(typeof data==='object')Object.assign(data,retryMeta(data.retry_after_s || delay,data._meta));
    }
  }
  if (completion) {
    const m = matched;
    const list = m && !m.error ? parseList(m.result) : null;
    if (!list) return reply(EMPTY_COMPLETION);
    storeList(list);
    return reply(suggest(completion.plan, list, readable(conn)));
  }
  if (resourceUri) {
    const m = matched;
    if (!m) return rpcError(id, -32603, `Runner answered ${res.status} without a JSON-RPC reply for this request.`);
    if (m.error) return json({ jsonrpc: "2.0", id, error: m.error },200,retry);
    const r = resourceResult(resourceUri, m.result);
    if(r.error && delay>0)r.error.data={...r.error.data,...retryMeta(delay,m.result?._meta)};
    return r.error ? json({ jsonrpc: "2.0", id, error: r.error },200,retry) : reply(r.result);
  }
  if (modern) {
    const m = matched;
    if (!m) return rpcError(id, -32603, `Runner answered ${res.status} without a JSON-RPC reply for this request.`);
    // F3: read_file_any_size for a client that declared download gets a download target in _meta (never in content).
    if (filesOn(env) && method === "tools/call" && params && params.name === "read_file_any_size" && m.result && !m.result.isError
      && Array.isArray(runner.caps) && runner.caps.includes("files")) {
      const outer = (msg && msg.params) || {};
      if (clientFiles(outer._meta && outer._meta[META_CAPS]).download) {
        try {
          const a = params.arguments || {};
          const facts = JSON.parse(m.result.content[0].text);
          const dm = await downloadMeta(env, await keyId(clientKey), a.owner, a.repo, { ...facts, path: facts.path || a.path });
          if (dm) m.result._meta = { ...(m.result._meta || {}), [FILES_EXT]: dm };
        } catch {}
      }
    }
    return json(modernMessage(m, SERVER_INFO), res.status === 200 ? 200 : res.status, retry);
  }
  return json(matched, res.status, retry);
  } finally {
    stopReceiptWatch?.();
    finishAdmission?.();
  }
}

// F3: <MCP address>/files/u/<token> (PUT, upload) and /files/d/<token> (GET, download). Same keys as /mcp; the signed
// token names the connection, the bytes and the expiry (src/files.js). The bytes stream through to the runner.
async function handleFilesRoute(request, env, path, ctx) {
  if (!filesOn(env)) return json({ error: "not found" }, 404);
  if (!originAllowed(request, env)) return json({ error: "Forbidden: this Origin is not allowed" }, 403);
  let clientKey = await clientKeyMatch(request, env);
  if (clientKey === null) clientKey = await oauthBearer(request, env);
  if (oauthBlocked(request, env, clientKey)) return json({ error: oauthProfileError }, 403);
  if (clientKey === null) return json({ error: "unauthorized: send the same Authorization as for the MCP address" }, 401, { "www-authenticate": "Bearer" });
  const m = /^\/mcp\/files\/(u|d)\/([A-Za-z0-9_.-]{1,3000})$/.exec(path);
  if (!m) return json({ error: "not found" }, 404);
  const up = m[1] === "u";
  if (request.method !== (up ? "PUT" : "GET")) return new Response("Method Not Allowed", { status: 405, headers: { allow: up ? "PUT" : "GET" } });
  const principal = await keyId(clientKey);
  // Agent review G31 (2026-12-13): a link issued before an emergency stop / switch-off / expiry kept working for its
  // 15 minutes. The connection's CURRENT state decides (OAuth sign-ins included: connectionProfile covers both).
  const fc = await connectionProfile(env, clientKey);
  const fAt = Date.now(); // 3f-3: ONE clock for the check and the tap (the check reads no other clock)
  const fOff = !!(fc && connectionOff(fc.profile, fAt));
  tapDecision(ctx, env, fc, "files", null, !fOff, "connection_off", fAt); // 3f-2: observes the decision just made
  if (fOff) return json({ error: "this connection is switched off or expired; the link no longer works" }, 403);
  const runner = await getRunner(env, false, roleFor(env, up ? "write_binary" : "read_file_any_size"));
  if (!runner || !Array.isArray(runner.caps) || !runner.caps.includes("files")) {
    return json({ error: "the runner is starting or changing; try again in a minute" }, 503, { "retry-after": "30" });
  }
  const pass = uploadResponse;
  try {
    if (up) {
      return await handleUpload(request, env, principal, m[2], async (k, size, body) => pass(await runnerFetch(env, runner, `/files/${k}`, {
        redirect: 'manual',
        method: "PUT", headers: { "x-runner-key": env.RUNNER_KEY, "x-mcp-file-size": String(size), "content-length": String(size) },
        body, duplex: "half", signal: AbortSignal.timeout(600000) })));
    }
    return await handleDownload(env, principal, m[2], (o, r, b) => runnerFetch(env, runner, `/files/blob/${o}/${r}/${b}`, {
      method: "GET", headers: { "x-runner-key": env.RUNNER_KEY }, signal: AbortSignal.timeout(600000) }), Date.now(), fc?.profile.repos);
  } catch (e) {
    if (up) return uploadResponse(new Response(null, {status:502}));
    return json({ error: `the runner could not be reached (${(e && e.name) || "error"}); try again` }, 502);
  }
}

export function uploadResponse(r) {
  const headers = { 'content-type':'application/json', 'x-content-type-options':'nosniff', 'cache-control':'no-store' };
  if (r.ok) return new Response(r.body, {status:r.status, headers});
  r.body?.cancel().catch(()=>{});
  const error = r.status === 413 ? 'Upload too large' : r.status >= 500 ? 'Upload service unavailable' : 'Upload refused';
  // 304 cannot carry JSON. Never relay a redirect or its Location header.
  const status = r.status >= 400 && r.status <= 599 ? r.status : 502;
  // Status only: never copy runner error fields or infer identity from text.
  const reason = ({400:'bad_request',401:'unauthorized',403:'forbidden',404:'bad_id',409:'conflict',410:'expired',413:'too_large',429:'rate_limited'})[r.status]
    || (status >= 500 ? 'unavailable' : 'refused');
  return new Response(JSON.stringify({error,status,reason}), {status,headers});
}
export function registrationMaxBytes(env = {}) {
  const raw = String(env.RUNNER_REGISTER_MAX_BYTES ?? '').trim();
  const bytes = Number(raw);
  return /^\d+$/.test(raw) && bytes >= 1 && bytes <= 16 * 1024 * 1024 ? bytes : 4 * 1024 * 1024;
}
// Compare complete catalogs independent of object key and tool order.
export function canonicalCatalog(tools) {
  const order = v => Array.isArray(v) ? v.map(order) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,order(v[k])])) : v;
  return JSON.stringify(order([...tools].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)));
}
async function handleRegister(request, env) {
  if (!(await runnerKeyOk(request, env))) return json({ error: "unauthorized" }, 401);
  // Check actual streamed bytes even when a small Content-Length is supplied.
  let b;
  try {
    const cap = registrationMaxBytes(env);
    const body = await readBodyCapped(request, cap, true);
    if (body.tooLarge) return json({error:`registration exceeds ${cap} bytes`}, 413);
    b = JSON.parse(body.text);
  } catch { return json({error:'bad json'}, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json({error:'expected a JSON object'}, 400);
  const runId = typeof b.run_id === 'string' || Number.isSafeInteger(b.run_id) ? String(b.run_id) : '';
  // run.sh uses exactly 'local' outside Actions. VPC must attest an Actions run.
  const localQuick = b.transport !== 'vpc' && runId === 'local';
  if (!localQuick && !/^[0-9]{1,20}$/.test(runId)) return json({error:'registration needs the numeric run_id'}, 400);
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools) || b.tools.length > 512) return json({error:'expected at most 512 tools'},400);
    const names = new Set();
    for (const t of b.tools) {
      if (!t || typeof t !== 'object' || Array.isArray(t) || typeof t.name !== 'string' ||
          !/^[A-Za-z0-9_.-]{1,128}$/.test(t.name) || names.has(t.name))
        return json({error:'invalid or duplicate tool name'},400);
      names.add(t.name);
    }
  }
  const role = roleOf(b.role);
  // #104: a runner on a named tunnel has no public address; the Worker reaches it through a Workers VPC binding and
  // tests that route before accepting it (refused = the runner falls back to a Quick Tunnel when RUNNER_TUNNEL=auto).
  const vpc = !!(b && b.transport === "vpc");
  const slot = vpcSlot(b && b.slot);
  let url;
  if (vpc) {
    if (role === "b") return json({ error: "transport vpc is for runner A only (layout split: runner B uses a Quick Tunnel)", vpc_unavailable: true }, 400);
    const st = await vpcSelfTest(env, slot, runId);
    if (!st.ok) return json({ error: `vpc: ${st.detail}`, vpc_unavailable: true }, st.missing ? 409 : 502);
    url = `vpc://${slot || "default"}/${runId}`;
  } else {
    url = String((b && b.url) || "").replace(/\/+$/, "");
    if (!TUNNEL_RE.test(url)) return json({ error: "url must be https://<name>.trycloudflare.com" }, 400);
  }
  const caps = Array.isArray(b && b.caps) ? b.caps.filter((c) => typeof c === "string" && /^[a-z0-9_-]{1,40}$/.test(c)).slice(0, 20) : [];
  const runner = { url, run_id: runId, at: Date.now(), gen: crypto.randomUUID(), ...(role === "b" ? { role } : {}), ...(caps.length ? { caps } : {}),
    ...(vpc ? { transport: "vpc", slot } : {}) };
  const retryId = request.headers.get('X-Registration-Id');
  if (retryId && /^[a-zA-Z0-9_-]{1,80}$/.test(retryId)) {
    runner.retry = Array.from(await digest(JSON.stringify([retryId,role,url,runId,caps,b.tools])),x=>x.toString(16).padStart(2,'0')).join('');
  }
  const claim = await lockCall(env, 'reg', runner, role);
  if (claim?.replaced) return json({ok:true,role,replaced:true});
  if (claim?.complete) return json({ok:true,role,duplicate:true,tools_saved:false,transport:vpc?'vpc':'quick'});
  const previous = runner.retry && (!claim || claim.duplicate) ? await env.STATE.get(KEYS[role].runner,'json') : null;
  const resume = claim?.duplicate ? claim.runner : previous?.retry === runner.retry && runner.retry ? previous : null;
  if (resume) Object.assign(runner,resume);
  if (!resume || previous?.gen !== runner.gen) await env.STATE.put(KEYS[role].runner, JSON.stringify(runner));
  // PR #402 review: two registrations overlapping - the older one's KV write may land last. The lock knows the order.
  if (runner.gen && env.WAKE_LOCK) {
    const c = await lockCall(env, "current", 0, role);
    if (c && c.runner && !sameRunner(c.runner, runner)) {
      await restoreRunner(env, c.runner, role);
      return json({ ok: true, role, replaced: true, note: "a newer runner registered at the same time; it is the current one" });
    }
  }
  let lastRecorded = true;
  if (runId) {
    const lastKey = role === 'b' ? 'last_reg_b' : 'last_reg';
    try {
      if (!resume || await env.STATE.get(lastKey) !== runId) await env.STATE.put(lastKey,runId,{expirationTtl:86400});
    } catch { lastRecorded = false; }
  }
  let toolsSaved = false;
  // Runner A owns the tool list cache (same code on both, so B only fills it when nothing is cached yet).
  if (Array.isArray(b.tools) && b.tools.length && (role === "a" || !(await env.STATE.get("tools", "json")))) {
    const hash = Array.from(await digest(canonicalCatalog(b.tools))).map((x) => x.toString(16).padStart(2, "0")).join("");
    const old = await env.STATE.get("tools", "json");
    if (!old || (old.hash !== hash && (!Array.isArray(old.tools) || canonicalCatalog(old.tools) !== canonicalCatalog(b.tools)))) {
      const catalog = { hash, tools: b.tools, at: Date.now() };
      await env.STATE.put("tools", JSON.stringify(catalog));
      catalogChanged(env,catalog);
      toolsSaved = true;
    }
  }
  if (!resume || await env.STATE.get(KEYS[role].waking)) await env.STATE.delete(KEYS[role].waking);
  // Keep the wake mark, stamped with this runner's time (was: released). Live 2026-12-01 (runs 47 + 48, 35 s apart;
  // earlier 37 + 38): releasing here let another Worker instance whose cache still said "no runner" (15 s) start a
  // spare run right after this one registered. The mark is freed when this runner is reported dead (forgetRunner
  // releases marks up to runner.at) or signs off, and expires after WAKE_DEDUP_MS anyway.
  await lockCall(env, 'served', runner.retry && lastRecorded ? runner : runner.at, role);
  observeWake(role, runner.at);
  wakeMem[role] = 0;
  // PR #402 review 2: a newer runner that registered on this instance meanwhile keeps the cache.
  // (Timestamps can tie within a millisecond: the lock's serialized order decides.)
  const held = mems[role] && mems[role].runner;
  if (held && held.gen && !sameRunner(held, runner)) {
    const c = await lockCall(env, "current", 0, role);
    mems[role] = { kv: env.__rawState || env.STATE, runner: (c && c.runner) || runner, at: Date.now() };
  } else mems[role] = { kv: env.__rawState || env.STATE, runner, at: Date.now() };
  return json({ ok: true, role, tools_saved: toolsSaved, transport: vpc ? "vpc" : "quick" });
}

async function handleUnregister(request, env) {
  if (!(await runnerKeyOk(request, env))) return json({ error: "unauthorized" }, 401);
  let b = {};
  try { b = await request.json(); } catch {}
  // A wake-started runner that died before registering (e.g. a failed download) reports it, so the next call starts a
  // new runner at once instead of after the 3-minute wake window. Only marks set BEFORE that run started are
  // released: a newer wake (for another run) is kept.
  const role = roleOf(b && b.role);
  if (b && b.failed_start) {
    const started = Number(b.started_at) || 0;
    if (!(started > 0)) return json({ error: "started_at (ms) required" }, 400);
    await lockCall(env, "release", started, role);
    try {
      const w = await env.STATE.get(KEYS[role].waking, "json");
      if (w && Number(w.at) <= started) await env.STATE.delete(KEYS[role].waking);
    } catch {}
    if (wakeMem[role] && wakeMem[role] <= started) wakeMem[role] = 0;
    return json({ ok: true, released: true });
  }
  // Only the CURRENT runner may sign off. Live 2026-12-01: cancelling an older, replaced run made its clean-up
  // unregister, which used to wipe this instance's cached runner as well, so the next call dispatched a spare runner
  // although the current one was up and serving.
  const r = await env.STATE.get(KEYS[role].runner, "json");
  if (r && (!b.run_id || String(b.run_id) === String(r.run_id))) {
    if (r.gen) {
      // M4: only drops the lock's record when it is still this one. PR #402 review: a newer runner registered while
      // we were here -> it stays (KV + cache), this one is gone anyway.
      const f = await lockCall(env, "forget", r.gen, role);
      if (f && f.forgot === false && f.runner && !sameRunner(f.runner, r)) {
        await lockCall(env, "release", Number(r.at) || 0, role);
        await restoreRunner(env, f.runner, role);
        return json({ ok: true, unregistered: true, replaced: true });
      }
    }
    await env.STATE.delete(KEYS[role].runner);
    mems[role] = { kv: env.__rawState || env.STATE, runner: null, at: Date.now() };
    await settleFromLock(env, role, r); // a registration that landed between the read and the delete
    // Free the wake mark this runner holds since it registered (a newer wake for another run is kept).
    await lockCall(env, "release", Number(r.at) || 0, role);
    return json({ ok: true, unregistered: true });
  }
  const m = mems[role];
  if (m.runner && b.run_id && String(m.runner.run_id) === String(b.run_id)) mems[role] = { kv: env.__rawState || env.STATE, runner: undefined, at: 0 };
  return json({ ok: true, unregistered: false, note: "not the current runner; nothing changed" });
}
export const _getRunner = (env) => getRunner(env);
export const _forgetRunner = (env, dead, role) => forgetRunner(env, dead, role);

// low list: anonymous hits (uptime checks, run.sh) read 2-4 KV keys, and at most once per 10 s per Worker instance.
export const HEALTH_MEMO_MS = 10000;
let healthMemo = null;
export function _resetHealthMemo() { healthMemo = null; }
// Persist only the two hint fields across misses, never an expired authorization overlay.
const runnerBootstrap = new WeakMap();
// One opposite poll may reuse a guard projection, never the saver decision,
// registration, credentials or authorization overlay. Age starts at dispatch.
let hintPairs = new WeakMap();
async function pairedHint(env, kv, source) {
  if (!env.AUTH_GUARD) return null;
  const at = Date.now(), old = hintPairs.get(kv);
  if ((old?.values || old?.pending) && old.source !== source && old.guard === env.AUTH_GUARD &&
      old.repo === env.GH_REPO && old.account === env.CF_ANALYTICS_ACCOUNT &&
      at >= old.at && at-old.at < (old.values ? SETTINGS_TTL_MS : 1500)) {
    hintPairs.delete(kv);
    if (old.values) return old.values;
    return bounded(old.pending, 1500-(at-old.at));
  }
  const pair = {source, at, guard:env.AUTH_GUARD, repo:env.GH_REPO, account:env.CF_ANALYTICS_ACCOUNT};
  const pending = bounded(runnerQuotaSettings(env), 1500);
  // Only share pending work if its invocation will keep it alive.
  const ctx = env[readOwner]?.ctx;
  if (ctx?.waitUntil) {
    try { ctx.waitUntil(pending.catch(() => {})); pair.pending = pending; } catch {}
  }
  hintPairs.set(kv,pair);
  try {
    pair.values = await pending;
    return pair.values;
  } finally {
    delete pair.pending;
    if (!pair.values && hintPairs.get(kv) === pair) hintPairs.delete(kv);
  }
}
// Called only after runner authentication. Reuse a warm settings document;
// on a cold isolate read just the saved quota switches from cron-state.
async function runnerSaverOn(env, source) {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ANALYTICS_ACCOUNT) return false;
  const kv = env.__rawState || env.STATE;
  const warm = () => settingsMem.kv === kv && settingsMem.v !== undefined &&
    Date.now() - settingsMem.at < SETTINGS_TTL_MS;
  let values;
  if (!warm()) {
    values = await pairedHint(env, kv, source).catch(() => undefined);
    // A settings document saved before deployment has no cron-state record.
    if (values === null && !warm() && !runnerBootstrap.has(kv)) {
      const before = settingsMem, at = Date.now();
      try {
        const doc = await kv.get('settings','json');
        if (settingsMem === before) settingsMem = {kv, v:doc || null, at};
        values = doc?.values || {};
      } catch {
        // Do not remember a failed read as an empty settings document.
        values = undefined;
      }
    }
  }
  if (warm()) values = settingsMem.v?.values || {}; // a save may have won the race
  if (values) {
    const {cf_quota_saver, cf_quota_saver_percent} = values;
    runnerBootstrap.set(kv, {cf_quota_saver, cf_quota_saver_percent});
  }
  const hints = runnerBootstrap.get(kv);
  return saverOn(hints ? Object.assign(Object.create(env), hints) : env);
}
// A retiring runner can still have an active side session. Contact both
// private bindings directly without waking a runner or trusting cached KV.
async function closeE2e(env, at, ids) {
  if (!env.RUNNER_KEY) return;
  const scope=ids?{'x-e2e-fence':'policy','x-e2e-connections':ids.join(',')}:{};
  let failed=false;
  await Promise.all(['','h','quick'].map(async slot=>{
    try {
      let runner={transport:'vpc',slot};
      if(slot==='quick'){
        runner=await bounded(env.STATE.get('runner','json'),2000);
        if(!runner || runner.transport==='vpc' || !TUNNEL_RE.test(runner.url))return;
      }else if (!(slot ? env.RUNNER_VPC_H : env.RUNNER_VPC)) return;
      const r=await runnerFetch(env,runner,'/e2e/close',{
        method:'POST',redirect:'manual',signal:AbortSignal.timeout(2000),
        headers:{'x-runner-key':env.RUNNER_KEY,'x-e2e-stop':at,...scope}});
      if(!r.ok)failed=true;
      await r.body?.cancel();
    } catch { failed=true; }
  }));
  if(ids && failed)throw Error('E2E close not confirmed');
}

function restrictedE2e(p){
  return !p || !p.enabled || p.tier!=='full' || p.expires_at || p.calls_per_minute ||
    p.token_choice!=='auto' || p.token_access!=='default' ||
    ['allow_tools','deny_tools','repos','write_branches','deny_paths','api_rules'].some(k=>p[k].length);
}
async function checkE2eSave(env,data,ids){
  if(!env.E2E_TUNNEL_KEY)return;
  const changed=new Set(ids), restricted=[];
  for(const key of clientKeys(env)){
    const id=await keyId(key);
    if(changed.has(id) && restrictedE2e(profileFor(data,id,env)))restricted.push(id);
  }
  if(restricted.length)await closeE2e(env,data.updated_at,restricted);
}

async function handleHealth(request, env, ctx) {
  // Only an authenticated E2E job may discover an Actions read endpoint.
  // Never attach this information to ordinary health, client or poll replies.
  const summary=request.headers.get('x-e2e-summary')==='1';
  if (summary || request.headers.get('x-e2e-discovery') === '1') {
    const secret=String(env.E2E_TUNNEL_KEY||'');
    const [valid,key,shared,clientCollisions]=await Promise.all([
      safeEqual(request.headers.get('x-e2e-tunnel-key')||'',secret),
      clientKeyMatch(request,env),safeEqual(secret,String(env.RUNNER_KEY||'')),
      Promise.all(clientKeys(env).map(k=>safeEqual(k,secret)))]);
    if (!secret || shared || !valid || !key || clientCollisions.some(Boolean) || request.headers.get('x-mcp-test')!=='1')
      return json({available:false},401);
    if(summary){
      // Permit the final receipt after a stop; never return runner info here.
      if(request.method!=='POST')return json({ok:false},405);
      const body=await readBodyCapped(request,8192,true);
      if(body.tooLarge)return json({ok:false},413);
      let data;
      try {data=JSON.parse(body.text)} catch {return json({ok:false},400)}
      if(typeof data?.run!=='string' || !/^\d{1,20}\.\d{1,6}$/.test(data.run) ||
        !data.counts || typeof data.counts!=='object' || Array.isArray(data.counts))return json({ok:false},400);
      const rows=Object.entries(data.counts);
      if(rows.some(([name,n])=>!(/^[a-z][a-z0-9_]{0,79}$/.test(name)) ||
         !Number.isSafeInteger(n) || n<1 || n>100000))return json({ok:false},400);
      const counts=rows.map(([name,n])=>`${name}=${n}`).join(', ') || '0';
      if(!await tunnelEvent(env,data.run,counts))return json({ok:false},400);
      ctx?.waitUntil?.(eventsIdle());
      return json({ok:true});
    }
    if(request.method!=='GET')return json({available:false},405);
    if (env.PC_PROVIDER==='on' || layoutOf(env)!=='single' || profilesUnavailable(env)) return json({available:false});
    // Never use the per-call policy memo for the stop checkpoint.
    const data=await loadProfiles(env);
    if(data.paused)return json({available:false});
    const opener=await keyId(key);
    const p=data.seeded?profileFor(data,opener,env):
      (await connectionProfile(env,key))?.profile;
    if (restrictedE2e(p))return json({available:false});
    const runner=await getRunner(env,true);
    if (!runner || !/^\d{1,20}$/.test(runner.run_id)) return json({available:false});
    const quick=runner.transport!=='vpc';
    if(quick && !TUNNEL_RE.test(runner.url))return json({available:false});
    {
      try {
        const run=String(runner.run_id);
        const r=await runnerFetch(env,runner,'/e2e/open',{method:'POST',redirect:'manual',
          signal:AbortSignal.timeout(35000),headers:{'x-runner-key':env.RUNNER_KEY,...(quick?{'x-e2e-primary':'1'}:{}),
            'x-e2e-connection':opener,'x-e2e-tunnel-key':secret,'x-e2e-run':run,'x-mcp-test':'1','x-e2e-policy':data.updated_at || ''}});
        const side=r.ok && await r.json();
        if(quick)return json(side?.primary===true && side.run===run
          ? {available:true,origin:runner.url,run} : {available:false});
        if (side?.run===run && typeof side.origin==='string' && TUNNEL_RE.test(side.origin))
          return json({available:true,origin:side.origin,run,side:true});
      } catch { /* discovery failure must not disturb production serving */ }
      return json({available:false});
    }
  }
  // run.sh only needs its own fresh registration and the saver hint. Do
  // not warm the routing memo here or repair missing records on a poll.
  const slot = request.headers.get('x-runner-poll');
  if ((slot === 'runner' || slot === 'runner_b') && await runnerKeyOk(request, env)) {
    const r = await env.STATE.get(slot, 'json');
    return json({ok:true, [slot+'_run_id']:r?.run_id ? String(r.run_id) : null,
      ...(await runnerSaverOn(env,'health') ? {cf_quota_saver:true} : {})});
  }
  const detailed = await runnerKeyOk(request, env);
  if (detailed) return json(await healthBody(env, true));
  if (healthMemo && healthMemo.kv === (env.__rawState || env.STATE) && Date.now() - healthMemo.at < HEALTH_MEMO_MS) return json(healthMemo.body);
  const body = await healthBody(env, false);
  healthMemo = { kv: env.__rawState || env.STATE, at: Date.now(), body };
  return json(body);
}
// The admin page status panel (#135) shows the detailed health record; the page itself is behind its login.
export const healthDetail = (env) => healthBody(env, true);
// Live /status of the registered runner A (version, calls served, idle time); null when none is registered. Never wakes.
export function storageMessage(op,late) {
  return op==='commit'?'Storage rollover completed; refresh sent':late?'Storage rollover failed after lease expiry; refresh sent':'Storage rollover failed; check storage status';
}
async function storageCall(env,action,role,repo,layer='a') {
  const runner=await getRunner(env,true,layer);
  if(!runner || env.PC_PROVIDER==='on')return false;
  const r=await runnerFetch(env,runner,'/storage/'+action,{method:'POST',redirect:'manual',
    headers:{'x-runner-key':env.RUNNER_KEY,...(role?{'x-storage-role':role,'x-storage-repo':repo}:{})},
    signal:AbortSignal.timeout(action==='rotate'?90000:10000)});
  await r.body?.cancel();
  return r.status===204;
}
export async function logRunners(env,flush){
  if(env.PC_PROVIDER==='on')return [];
  const rows=await Promise.all(['a','b'].map(async role=>{
    try{
      const runner=await getRunner(env,true,role);
      if(!runner)return null;
      const r=await runnerFetch(env,runner,'/log-writes',{method:flush?'POST':'GET',redirect:'manual',
        headers:{'x-runner-key':env.RUNNER_KEY},signal:AbortSignal.timeout(flush?20000:5000)});
      if(!r.ok)return null;
      const d=await r.json(),row={role,last_flush:null};
      for(const k of ['batches','files_per_batch','api_calls_saved','journal_pending']){
        if(!Number.isFinite(d[k])||d[k]<0)return null;
        row[k]=d[k];
      }
      if(d.last_flush && Number.isFinite(Date.parse(d.last_flush)))row.last_flush=new Date(d.last_flush).toISOString();
      return row;
    }catch{return null}
  }));
  return rows.filter(Boolean);
}
export async function runnerLive(env) {
  const runner = await getRunner(env);
  if (!runner) return null;
  try {
    const r = await runnerFetch(env, runner, "/status", { headers: { "x-runner-key": env.RUNNER_KEY, "x-mcp-admin-rate":"1" }, signal: AbortSignal.timeout(5000) });
    if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return { error: `HTTP ${r.status}` }; }
    return await r.json();
  } catch (e) { return { error: scrubEvent((e && e.message) || e).slice(0, 120) }; }
}
// #160 part 3: the usage rollups, served by the registered runner (it knows the log repo). Never wakes one.
// Owner request 2026-12-09: no 31-day cap. period = { days: N | "all" } or { from, to } (YYYY-MM-DD); the runner
// limits a period to USAGE_RANGE_MAX days and says so (range.clamped). A plain number is still accepted (old callers).
export const USAGE_DAYS_LIMIT = 400;
export function usageQuery(period) {
  const p = period && typeof period === "object" ? period : { days: period };
  const day = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
  if (p.from !== undefined || p.to !== undefined) {
    const f = day(p.from), t = day(p.to);
    if ((p.from && !f) || (p.to && !t) || (!f && !t)) return { error: "from / to must be dates like 2026-12-01" };
    return { q: (f ? `from=${f}` : "") + (f && t ? "&" : "") + (t ? `to=${t}` : "") };
  }
  if (String(p.days).toLowerCase() === "all") return { q: "days=all" };
  return { q: `days=${Math.min(USAGE_DAYS_LIMIT, Math.max(1, Math.round(Number(p.days)) || 1))}` };
}
// 2026-12-15 App commands page: run one full_app command on the runner as the owner (risk up to 5, no connection
// limits: the admin page is the owner). The audit log names the connection "admin".
export async function runnerFullApp(env, args, cfg) {
  const allowed = deploymentOwners(env);
  const problem = appOwnerProblem(allowed,args);
  if (problem) return {error:problem};
  const runner = await getRunner(env);
  if (!runner) { await wake(env).catch(() => {}); return { error: "runner asleep: started it, try again in about a minute" }; }
  const h = fullAppHeader(cfg, { max_risk: 5, allow: [], deny: [], tokens: true }, false, null, allowed);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "full_app", arguments: args } });
  // admin Phase 1 (gaAA01 review F1/F2, 2026-12-16): every error after the request went to the runner carries
  // outcome_unknown: true (additive field; the command may have run), and a reply with no result is an error, not "done".
  try {
    const r = await forward(env, runner, body, "2025-06-18", { "x-mcp-full-app": h, "x-mcp-conn": "admin", "x-mcp-tokens": "-", "x-mcp-token-access": "-" });
    const t = await r.text();
    const line = t.trim().startsWith("{") ? t : (t.split("\n").find((l) => l.startsWith("data:")) || "").slice(5);
    const m = JSON.parse(line || "{}");
    if (m.error) return { error: scrubEvent(m.error.message || "runner error").slice(0, 300), outcome_unknown: true };
    if (!m.result || typeof m.result !== "object") return { error: "no result from the runner (HTTP " + r.status + ")", outcome_unknown: true };
    const res = m.result;
    return { isError: !!res.isError, text: (res.content || []).map((c) => c.text || "").join("\n").slice(0, 200000) };
  } catch (e) { return { error: scrubEvent((e && e.message) || e).slice(0, 200), outcome_unknown: true }; }
}
export async function runnerUsage(env, period, tests = false, extra = {}) {
  // usage batch 2: one agent only (conn) and the period before (compare)
  const conn = typeof extra.conn === "string" && /^[A-Za-z0-9:_.@-]{1,60}$/.test(extra.conn) ? extra.conn : "";
  const more = (conn ? "&conn=" + encodeURIComponent(conn) : "") + (extra.compare ? "&compare=1" : "");
  const uq = usageQuery(period);
  if (uq.error) return { error: uq.error };
  const runner = await getRunner(env);
  if (!runner) return { error: "runner asleep: the usage page reads through the runner", asleep: true };
  try {
    const r = await runnerFetch(env, runner, `/usage?${uq.q}${tests ? "&tests=1" : ""}${more}`, { headers: { "x-runner-key": env.RUNNER_KEY }, signal: AbortSignal.timeout(55000) }); // gaAA01 B6: page waits 60 s
    if (r.status === 404) { try { await r.body?.cancel(); } catch {} return { error: "this runner is older than 0.54.0 (no /usage yet); the next hand-over brings it" }; }
    if (r.status === 400) { const b = await r.json().catch(() => ({})); return { error: scrubEvent(b.error || "bad period").slice(0, 200) }; }
    if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return { error: `runner HTTP ${r.status}` }; }
    return await r.json();
  } catch (e) { return { error: scrubEvent((e && e.message) || e).slice(0, 120) }; }
}
async function healthBody(env, detailed) {
  if (!detailed) {
    const [r, rb] = await Promise.all([env.STATE.get("runner", "json"), env.STATE.get("runner_b", "json")]);
    const [w, wb] = await Promise.all([r ? null : env.STATE.get("waking", "json"), rb ? null : env.STATE.get("waking_b", "json")]);
    return { ok: true, name: "custom-github-mcp", version: VERSION, runner: r ? "up" : (w ? "starting" : "sleeping"), runner_b: rb ? "up" : (wb ? "starting" : "sleeping") };
  }
  const [r, w, t, st, rb, wb, blo] = await Promise.all([
    env.STATE.get("runner", "json"),
    env.STATE.get("waking", "json"),
    env.STATE.get("tools", "json"),
    env.STATE.get("settings", "json"),
    env.STATE.get("runner_b", "json"),
    env.STATE.get("waking_b", "json"),
    detailed ? env.STATE.get("branch_lock_open", "json").catch(() => null) : null,
  ]);
  const state = r ? "up" : (w ? "starting" : "sleeping");
  const stateB = rb ? "up" : (wb ? "starting" : "sleeping");
  return {
    ok: true,
    name: "custom-github-mcp",
    version: VERSION,
    runner: state,
    runner_since: r ? new Date(r.at).toISOString() : null,
    // #79 part 3: an old runner sees it was replaced (another run_id registered) and stops after draining.
    ...(detailed && await saverOn(env) ? {cf_quota_saver:true} : {}),
    runner_run_id: r && r.run_id ? String(r.run_id) : null,
    // #104: how the Worker reaches runner A (quick = Quick Tunnel, vpc = named tunnel via Workers VPC) + bindings present.
    runner_transport: r ? (r.transport === "vpc" ? `vpc${r.slot ? ":" + r.slot : ""}` : "quick") : null,
    vpc_bindings: vpcBindings(env),
    layout: layoutOf(env),
    runner_b: stateB,
    runner_b_since: rb ? new Date(rb.at).toISOString() : null,
    runner_b_run_id: rb && rb.run_id ? String(rb.run_id) : null,
    tools_cached: t && Array.isArray(t.tools) ? t.tools.length : 0,
    // Runtime settings (names + when/where from; values only for the non-sensitive switches).
    settings: st && st.values ? { updated_at: st.updated_at || null, source: st.source || null, keys: Object.keys(st.values),
      default_tier: env.DEFAULT_TIER || "read-only", origins_set: !!env.MCP_ALLOWED_ORIGINS, tool_listing: listingMode(env),
      max_body_mb: maxBodyBytes(env) === Infinity ? "off" : maxBodyBytes(env) / 1048576 } : null,
    configured: { mcp_key: !!env.MCP_KEY, runner_key: !!env.RUNNER_KEY, gh_pat: !!env.MCP_GH_PAT, kv: !!env.STATE, wake_lock: !!env.WAKE_LOCK, branch_lock: branchLockOn(env), profiles: String(env.PROFILES || "on").toLowerCase() !== "off", admin_password: !!env.ADMIN_MASTER_PASSWORD, audit: String(env.AUDIT || "on").toLowerCase() !== "off", oauth: oauthOn(env) },
    // Times the cross-runner branch lock could not be reached and a write went ahead without it (null = never).
    branch_lock_open: blo || null,
    // #194: the last wake decision per role (started on which slot / waited for which run / force-cancelled runs).
    in_flight: inFlight(),
    last_wake: await wakeEvidence(env,'a'),
    last_wake_b: await wakeEvidence(env,'b'),
  };
}

// Runtime settings (TODO-6 "Worker vars via workflow call"): the workflow "Worker settings" (worker-settings.yml) sends
// the current GitHub variables to /admin/control { action: "settings" }; they are kept in KV "settings" and win over
// the deploy-time copies, so a variable change applies within ~30 s without a redeploy. An empty value means
// "unset" (built-in default), exactly like an unset variable at deploy time. No KV entry = deploy-time values.
export const SETTING_KEYS = ["admin_stop_commands", "admin_stop_code", "admin_session_minutes", "cf_quota_saver", "cf_quota_saver_percent", "cf_quota_alert_percents", "DEFAULT_TIER", "PROFILES", "AUDIT", "MCP_ALLOWED_ORIGINS", "TOOL_LISTING", "RUNNER_LAYOUT", "LISTED_TOOLS", "MCP_MAX_BODY_MB", "OAUTH", "RUNNER_STUCK_MIN", "QUEUE_SHARE_MAX", "ADMIN_UI"];
const SETTINGS_TTL_MS = 30000;
let settingsMem = { v: undefined, at: 0 };
// A failed refresh never renews the memo. Keep the last successful document
// separately, including a KV success while the settings guard was unavailable.
let knownSettings = new WeakMap();
export function _resetSettings() { settingsReads.reset(); hintPairs = new WeakMap(); knownSettings = new WeakMap(); settingsMem = { v: undefined, at: 0 }; }
export function _primeSettings(v, kv = settingsMem.kv) {
  keyMemo = undefined;
  if (kv) {
    settingsReads.invalidate(kv);
    hintPairs.delete(kv);
    knownSettings.set(kv,v || null);
  }
  settingsMem = { kv, v: v || null, at: Date.now() };
}
// 3d: one bounded reconcile pass of the timed-access shadow (only while TIMED_SHADOW_MIRROR is "on")
const TIMED_OAUTH_SETTLE_MS = 10 * 60 * 1000; // as the sign-in sweep (oauth.js): never judge a sign-in in its first minutes
async function timedReconcile(env, now = Date.now()) {
  if (!mirrorOn(env)) return null; // off: nothing is read or written
  const out = await runTimedReconcile(env, now).catch(() => null);
  await noteReconcile(env, out); // Include failures preparing the classic snapshot.
  return out;
}
async function runTimedReconcile(env, now) {
  const data = await loadProfiles(env);
  const conns = (data && data.connections) || {}, signIns = (data && data.oauth) || {};
  const known = new Set(Object.keys(conns));
  const keyIds = new Set();
  for (const k of clientKeys(env)) keyIds.add(await keyId(k));
  for (const id of keyIds) known.add(id);
  // Review item 3: rows of OAUTH sign-ins (indexed in data.oauth, or labelled "OAuth: " from before the index) are
  // not proof of a live sign-in: their ids are checked against classic's OAuth store like rowless ones. A sign-in
  // indexed less than 10 min ago is not judged yet (the row is saved just before the grant; KV list can lag ~60 s).
  // Re-review item 3: neither marker lasts (a rename drops the label; a revoke drops the index and keeps a renamed
  // row), so every row classic shows as a sign-in NOW is also handed over as oauthSeen: the reconcile remembers it
  // (its own KV key) and keeps judging the row after classic stopped marking it.
  const oauth = new Set(), oauthSeen = new Set();
  for (const id of Object.keys(conns)) {
    if (keyIds.has(id)) continue; // a client key is never an OAuth sign-in
    const e = Object.hasOwn(signIns, id) ? signIns[id] : null;
    if (!e && !String((conns[id] && conns[id].label) || "").startsWith(OAUTH_LABEL)) continue;
    oauthSeen.add(id);
    if (e && !(now - Date.parse(e && e.at) >= TIMED_OAUTH_SETTLE_MS)) continue;
    oauth.add(id);
  }
  // the validated saved value (KV settings, overlaid by withSettings while the mirror is on); anything else = default
  const batch = parseRunnerSetting("TIMED_SHADOW_RECONCILE_BATCH", env.TIMED_SHADOW_RECONCILE_BATCH, TIMED_MIRROR_SETTINGS).value;
  // 3b-3: OAuth live-ness from classic's OAuth store (a live sign-in may have no row); null = could not list -> no deletes
  return reconcileTick(env, { data, known, oauth, oauthSeen, keyIds, defaultTier: profileFor({ connections: {} }, "", env).tier, batch, now, liveOAuth: () => liveConns(env) });
}
export { timedReconcile as _timedReconcile }; // tests

const independentPoll = Symbol('settings-independent runner poll');
async function runtimeSettings(env) {
  const before = settingsMem, kv = env.STATE;
  if (before.kv === kv && before.v !== undefined && Date.now()-before.at < SETTINGS_TTL_MS) return before.v;
  const fallback = () => knownSettings.has(kv) ? knownSettings.get(kv) : before.kv === kv ? before.v : null;
  const resolve = ([stored,recent],at,cache=true) => {
    const doc = stored.status === 'fulfilled' ? stored.value : fallback();
    const guard = recent.value;
    const v = guard && (!doc?.updated_at || guard.updated_at >= doc.updated_at) ? guard : doc;
    if (cache && (stored.status === 'fulfilled' || guard)) knownSettings.set(kv,v || null);
    if (cache && stored.status === 'fulfilled' && recent.status === 'fulfilled' &&
        (settingsMem === before || settingsMem.kv === kv))
      settingsMem = {kv, v:v || null, at};
    return v || null;
  };
  return settingsReads.read(env,SETTINGS_TTL_MS,()=>Promise.allSettled([
    Promise.resolve().then(()=>kv.get('settings','json')),
    bounded(recentSettings(env),1500),
  ]), resolve, () => runtimeSettings(env), !!env.AUTH_GUARD,
  (result,at) => resolve(result,at,false)).catch(fallback);
}
async function withSettings(env) {
  if (!env.STATE || env[independentPoll]) return env;
  const s = await runtimeSettings(env);
  if (!s || !s.values) return env;
  const out = Object.create(env); // bindings and secrets stay on the prototype
  if (s.adminUiSince) out.adminUiSince = s.adminUiSince;
  for (const k of SETTING_KEYS) if (k in s.values) out[k] = s.values[k] === "" ? undefined : s.values[k];
  // 3d: the timed-mirror rows are overlaid only while the mirror is on (off: exactly SETTING_KEYS, as before 3d)
  if (mirrorOn(env)) for (const k of TIMED_MIRROR_SETTING_NAMES) if (k in s.values) out[k] = s.values[k] === "" ? undefined : s.values[k];
  return out;
}

// S8: cron jobs whose calls to other servers cannot be counted (they call the global fetch and take no fetch
// parameter). While this list is not empty, what a cron run has left is not known and the event files are not
// written from the cron.
// (oauthSweep only reads and writes KV: no call to another server, nothing to count.)
// Today: none - every job that calls out takes net.fetch. A job added later that does not must be named here.
export const CRON_UNCOUNTED = [];
let cronUncounted = CRON_UNCOUNTED;
export function _setCronUncounted(v) { cronUncounted = Array.isArray(v) ? v : CRON_UNCOUNTED; } // tests only
export async function scheduledOAuthSweep(env) {
  if (await oauthSweepRecent(env)) return { skipped: 'ran recently' };
  return withStateLock(env, (e) => oauthSweep(e));
}
export default {
  async fetch(request, rawEnv, ctx) {
    if (request.method === 'POST' && /^\/mcp\/*$/.test(new URL(request.url).pathname) && inFlight() >= SHED_AT) {
      try {
        const admission = await shed(request);
        if (admission instanceof Response) return admission;
        request = admission;
      } catch { return rpcError(null,-32700,'Parse error',400); }
    }
    if (rawEnv.PC_PROVIDER === 'on' && new URL(request.url).pathname === '/pc/connect') {
      const response = await pcConnect(request,rawEnv);
      if (inboxOn(rawEnv) && [401,403].includes(response.status)) await unauthenticated(rawEnv,request,ctx,'pc_connect');
      return response;
    }
    rawEnv = policyScope(rawEnv);
    // Unguarded deployments retain their request-local reads and lifetime.
    if (rawEnv.AUTH_GUARD) rawEnv = Object.assign(Object.create(rawEnv),{[readOwner]:{ctx}});
    const u = new URL(request.url);
    const path = u.pathname.replace(/\/+$/, "") || "/";
    // Authenticate before reading the body. Only a parsed coordinator read
    // can skip settings; mutations keep the ordinary wrapped environment.
    if(path==='/runner/log-rescue' && request.method==='POST'){
      if(!rawEnv.RUNNER_KEY || !await runnerKeyOk(request,rawEnv))return json({},401);
      const body=await readBodyCapped(request,1048576,true);
      if(body.tooLarge)return json({},413);
      let data;
      try{data=JSON.parse(body.text)}catch{return json({},400)}
      return rescue(rawEnv,data,text=>storageEvent(rawEnv,text)).catch(()=>json({},503));
    }
    const storagePost = (path==='/runner/storage' || path==='/runner/storage/drill') && request.method==='POST';
    let storageData, storageError;
    if (storagePost) {
      if (!(await runnerKeyOk(request,rawEnv))) return json({error:'unauthorized'},401);
      if (!rawEnv.WAKE_LOCK) return json({error:'storage lock unavailable'},503);
      try {
        const body=await request.text();
        if(body.length>64000)return json({error:'too large'},413);
        try {storageData=JSON.parse(body);} catch {}
      } catch (e) { storageError=e; } // use the normal scrubbed error path
    }
    // These routes use deployment bindings and their own fresh documents,
    // not the settings overlay. Never apply this shortcut to MCP or admin.
    const independent = ['/runner/tokens','/runner/connect','/runner/tokens/status','/runner/connect/status'].includes(path) ||
      (path === '/health' && ['runner','runner_b'].includes(request.headers.get('x-runner-poll')) && await runnerKeyOk(request,rawEnv));
    if (independent || storageData?.op === 'read') rawEnv = Object.assign(Object.create(rawEnv),{[independentPoll]:true});
    const env = wrapState(await withSettings(rawEnv));
    try {
      if (path.startsWith("/icons/") && (request.method === "GET" || request.method === "HEAD")) return iconResponse(path); // F9
      // A broken separate configuration must never skip confirmation or use transport credentials.
      if (path === '/mcp' || path.startsWith('/mcp/files/') || path.startsWith('/oauth/')) {
        const {error} = signingStatus(env);
        if (error) return json({error:'Worker signing unavailable. Check admin signing status.'},503);
      }
      if (path === "/mcp") return await handleMcp(request, env, ctx);
      if (env.PC_PROVIDER === 'on' && (path.startsWith('/mcp/files/') ||
          ((path === '/admin/api/wake' || path === '/admin/api/handover') && await blocked(env)))) {
        if (inboxOn(env)) {
          const key = await clientKeyMatch(request,env);
          if (key) await sendRefusal(env,auditEvent(await keyId(key),'pc_route',{},'refuse','PC_OFFLINE'),ctx);
          else await sendRefusal(env,{at:new Date().toISOString(),code:'unmapped'},ctx);
        }
        return pcError(null);
      }
      if (path.startsWith("/mcp/files/")) return await handleFilesRoute(request, env, path, ctx); // F3
      if (storagePost) {
        if (storageError) throw storageError;
        const data=storageData;
        if(typeof data?.op!=='string'||!['read','claim','renew','plan','commit','fail','dropWriterRetry','unlock'].includes(data.op))
          return json({error:'Expected a JSON object with a valid storage op'},400);
        const {op}=data,drill=path==='/runner/storage/drill';
        if(op==='plan'&&!validPlan(data.plan,drill))return json({error:'Invalid storage plan: check source, next, before, after, vars and changes'},400);
        const stub=env.WAKE_LOCK.get(env.WAKE_LOCK.idFromName(drill?'storage-rollover-drill':'storage-rollover'));
        let result=await (await stub.fetch('https://lock/storage',{method:'POST',body:JSON.stringify({...data,workerManaged:!drill})})).json();
        if(!drill&&op==='fail'&&result.stale&&data.lease)result=await lateFailure(storageCommand(env),env,data,getRepoVariables);
        // Same coordinator implementation, separate lease, history and plan.
        // Do not broadcast, hand over or invalidate a real writer during a drill.
        if(drill)return json({...result,drill:true});
        if (!result.stale && (op==='commit'||op==='fail')) {
          ctx.waitUntil(Promise.allSettled(['a','b'].map(layer=>storageCall(env,'refresh',null,null,layer))));
          ctx.waitUntil(storageEvent(env,storageMessage(op,result.late)).catch(()=>{}));
        }
        return json(result);
      }
      if (path === "/runner/register" && request.method === "POST") return await handleRegister(request, env);
      if (path === "/runner/unregister" && request.method === "POST") return await handleUnregister(request, env);
      if (path === "/runner/task" && request.method === "POST") { // F1: a runner reports a finished task
        if (!(await runnerKeyOk(request, env))) return json({ error: "unauthorized" }, 401);
        let b = null;
        try { b = await request.json(); } catch { return json({ error: "invalid JSON" }, 400); }
        const r = await finishTask(env, b);
        return json(r.body, r.status);
      }
      if (path === "/runner/tokens" && request.method === "GET") {
        if (!(await runnerKeyOk(request, env))) return json({ error: "unauthorized" }, 401);
        const headers=await runnerSaverOn(env,'tokens') ? {'x-cf-quota-saver':'on'} : {};
        if(request.headers.get('x-log-settings')==='1'){
          try{
            const saved=await env.STATE.get(logKey,'json');
            if(saved)headers['x-log-settings']=JSON.stringify(logConfig(saved));
          }catch{} // A failed settings read must not interrupt credential refresh.
        }
        return json(await runnerTokens(env),200,headers);
      }
      if (path === "/runner/tokens/status" && request.method === "POST") {
        if (!(await runnerKeyOk(request, env))) return json({ error: "unauthorized" }, 401);
        const { text: txt, tooLarge } = await readBodyCapped(request, 65536, true);
        if (tooLarge) return json({ error: "too large" }, 413);
        let b;
        try { b = JSON.parse(txt); } catch { return json({ error: "bad json" }, 400); }
        const r = await saveRunnerStatus(env, b);
        if (r.deferred) return json(r, 202);
        return r.error ? json({ error: r.error }, r.status) : json(r);
      }
      // #187 connect App: the runner reports installations (no tokens) and pulls the approval list.
      if (path === "/runner/connect" && request.method === "GET") {
        if (!(await runnerKeyOk(request, env))) return json({ error: "unauthorized" }, 401);
        return json(await runnerConnect(env));
      }
      if (path === "/runner/connect/status" && request.method === "POST") {
        if (!(await runnerKeyOk(request, env))) return json({ error: "unauthorized" }, 401);
        const { text: txt, tooLarge } = await readBodyCapped(request, 262144, true);
        if (tooLarge) return json({ error: "too large" }, 413);
        let b;
        try { b = JSON.parse(txt); } catch { return json({ error: "bad json" }, 400); }
        const r = await saveConnectStatus(env, b);
        if (r.deferred) return json(r, 202);
        return r.error ? json({ error: r.error }, r.status) : json(r);
      }
      if (path === "/wake" && request.method === "POST") {
        const wk = await clientKeyMatch(request, env);
        if (wk === null) {
          if (inboxOn(env)) await unauthenticated(env,request,ctx);
          return json({ error: "unauthorized" }, 401);
        }
        // G7 (agent review 2026-12-13): a switched-off or expired connection may not start (or replace) runners.
        const wc = await connectionProfile(env, wk);
        const wAt = Date.now(); // 3f-3: ONE clock for the check and the tap (the check reads no other clock)
        let wOff = true;
        try {
          if (inboxOn(env) && wc && connectionOff(wc.profile, wAt)) await sendRefusal(env,auditEvent(wc.id,'wake_runner',{},'deny','connection_off'),ctx);
          if (wc && connectionOff(wc.profile, wAt)) return json({ error: "this connection is switched off or expired" }, 403);
          wOff = false;
        } finally { tapDecision(ctx, env, wc, "wake", null, !wOff, "connection_off", wAt); } // 3f-2: observes the decision just made
        if (env.PC_PROVIDER === 'on' && await blocked(env)) {
          if (inboxOn(env)) await sendRefusal(env,auditEvent(await keyId(wk),'wake_runner',{},'refuse','PC_OFFLINE'),ctx);
          return pcError(null);
        }
        return json({ result: await wake(env) });
      }
      if (path === "/admin" || path.startsWith("/admin/")) {
        const menv = mirrorScope(env); // 3d: per-request env owning the mirror queue (= env itself when the mirror is off)
        const res = await handleAdmin(request, menv, path, { safeEqual, clientKeys, runnerKeyOk, closeE2e, checkE2eSave, onSettings: doc => _primeSettings(doc,rawEnv.STATE), health: healthDetail, runnerLive, logRunners, storageCall, runnerUsage, runnerFullApp, wake: (e) => wake(e), version: VERSION });
        flushMirror(menv, ctx); // 3d: after the classic answer and outside every lock; handed to waitUntil, never awaited
        try { ctx.waitUntil(eventsIdle()); } catch {} // the event outbox write of this save finishes after the answer
        return res;
      }
      if (path === "/health" || path === "/") return await handleHealth(request, env,ctx);
      if (path.startsWith("/.well-known/") || path.startsWith("/oauth/")) {
        const r = await handleOAuth(request, env, path); // null when OAUTH is off -> 404 as before
        if (r) return r;
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      if (e instanceof ProfilePending && (path === '/wake' || path.startsWith('/mcp/files/'))) {
        return json({error:'Profile synchronization pending; retry shortly.'},503,retryHeaders(retrySeconds(POLICY_MS)));
      }
      // low list: say what broke (Workers logs / wrangler tail), and answer /mcp in JSON-RPC so clients show it
      try { console.error("unhandled", scrubEvent(request.method), scrubEvent(path), scrubEvent(e?.stack || e)); } catch {}
      if (path === "/mcp") return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "internal error in the Worker (logged)" } }, 500);
      return json({ error: "internal error" }, 500);
    } finally {
      flushPolicy(env, ctx);
    }
  },
  // Cron trigger (wrangler.toml [triggers]): turns the admin page off when its auto-off timer ran out even if nobody
  // opens it, and starts "admin page - DISABLE" so the passcode file is deleted (retried until GitHub accepts it).
  async scheduled(event, rawEnv, ctx) {
    rawEnv = policyScope(rawEnv);
    const env = wrapState(await withSettings(rawEnv)); // low list: cron jobs see the runtime settings like fetch does
    // S8: ONE counter of calls to other servers for this run. Its fetch is handed to the jobs as a parameter -
    // nothing global is changed, and requests served at the same time are not counted. The event files run last
    // and use only what the jobs before them left (Cloudflare Free: 50 per run).
    const net = cronCalls();
    const jobs = [];
    const ctx0 = ctx;
    ctx = { waitUntil: (p) => { jobs.push(p); ctx0.waitUntil(p); } }; // the job lines below stay as they are; their promises are also kept
    ctx.waitUntil(adminCleanupTick(env, net.fetch).catch(() => {}));
    ctx.waitUntil(snapshotTick(env, net.fetch).catch(() => {}));
    if (policyOn(env)) ctx0.waitUntil(seedPolicy(env, true).catch(() => {})); // independent, one KV read and one internal RPC
    if (mirrorOn(env)) ctx0.waitUntil(timedReconcile(env).catch(() => {})); // 3d: bounded shadow reconcile (off by default; not a counted call)
    if (oauthOn(env)) ctx0.waitUntil(seedMetadata(env).catch(()=>{}));
    if (hasWriter(env)) ctx0.waitUntil(registerDeferred(env).catch(() => {}));
    const sweep = scheduledOAuthSweep(env).catch(() => {});
    ctx.waitUntil(tracking(env) ? sweep.finally(() => flushPolicy(env, ctx0)) : sweep); // rows of ended OAuth sign-ins (at most every 6 h)
    ctx.waitUntil(housekeepingTick(env, undefined, net.fetch).catch(() => {})); // weekly housekeeping.yml if GitHub's schedule missed it
    if(env.WAKE_LOCK)ctx.waitUntil(recoverStorage(env,storageCall).catch(()=>{}));
    ctx.waitUntil(scheduleBackstopTick(env, undefined, net.fetch).catch(() => {})); // e2e / platform-e2e / token-expiry if GitHub's schedule missed them
    ctx.waitUntil(scheduleWatchTick(env, undefined, net.fetch).catch(() => {})); // other repos: admin page > Repos > Schedule watch
    ctx.waitUntil(rerunDroppedTick(env, undefined, net.fetch).catch(() => {})); // CI jobs GitHub dropped for lack of a runner (macOS): re-run
    // Run after existing work and before events so all external calls share the same budget.
    const scheduledAt=event.scheduledTime ?? Date.now();
    if (env.CF_ANALYTICS_TOKEN && quotaSlot(scheduledAt)) {
      net.quotaAt=scheduledAt;
      ctx.waitUntil(Promise.allSettled(jobs).then(()=>quotaTick(env,net)).then(error=>{if(error)quotaEvent(env,error);},()=>quotaEvent(env,'Snapshot storage failed. Check LOG_KEEP_REPO and Contents permissions.')).catch(()=>{}));
    }
    // weekly admin-event files: queue -> repository (at most once per 10 min; never throws). AFTER the other jobs,
    // with the calls they left. CRON_UNCOUNTED (empty today): jobs that do not take the counting fetch - while
    // there are any, what is left is not known and the event files are NOT written from the cron (maxCalls: null).
    ctx0.waitUntil(Promise.allSettled(jobs).then(() => eventsTick(env, { maxCalls: cronUncounted.length ? null : net.left() })).catch(() => {}));
    ctx0.waitUntil(Promise.allSettled(jobs).then(() => eventsIdle()).catch(() => {})); // background offers started by the jobs above belong to this run
  },
};
