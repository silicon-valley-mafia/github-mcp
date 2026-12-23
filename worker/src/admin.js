import {logConfig,logFields,logKey,cardScript} from './admin-next/log-writes.js';
import { home, minutes as sessionMinutes, scope as stopScope, rememberChecks } from './admin-next/home.js';
import { homeQuota } from './cf-quota.js';
import {readCron,recentSettings} from './cron-state.js';
import { nextPage, nextAsset } from './admin-next/page.js';
import { cachedQuota, quotaStatus, quotaRules, quotaSettings } from './cf-quota.js';
import {signingStatus} from './signing-key.js';
import {overWildcardLimit,APP_PATTERN_ERROR} from './full-app.js';
// Admin page for per-connection permissions (TODO #76 Part B). Owner rulings 2026-12-01:
// - Off by default. Turned on only by the workflow admin-enable.yml and off by admin-disable.yml.
// - Login = one-time passcode (from the enable run) + master password (secret ADMIN_MASTER_PASSWORD).
//   Mode "both" (default) needs both; "either" accepts one. Mode from the page, else var ADMIN_LOGIN_MODE.
//   Weakening to "either" on the page needs both, once.
// - Auto-off timer set on the page; default none (stays on until admin-disable.yml runs).
// - The Worker keeps only a salted hash of the passcode. Nothing here returns a key, secret or runner address.
import { guard, GuardUnavailable, clientIp, withStateLock, withNamedLock, profileNotice } from "./auth-guard.js"; // G9-G12 step 1
import { PolicyError, hasWriter, replayPolicy, publishing, bookBase } from './policy-writer.js';
import { policyOn, followOn, policyPath, policyResponse, policyArchive, policyControl, policyRevision, policyPanel, writerControls, policyScript } from './policy-copy.js';
import { rulesPreview, panel as rulesPanel, script as rulesScript } from './rules-preview.js';
import { graphqlIsWrite } from "./profiles.js";
import { TIERS, normalizeProfile, keyId, loadProfiles, loadForWrite, policyTxn, profileFor, seedExistingKeys, parseIdleDays, OAUTH_IDLE_DAYS_MAX, parseWorkflowWrites, parseExtraTokens, parseTokenChoice, parseTokenAccess, tokenAccessProblem, checkCall, codeGuardOf, normCodeGuardSpec, defaultCodeGuardSpec } from "./profiles.js";
import { loadExtra, publicView, extraAdmin, loadRunnerStatus } from "./extra-tokens.js";
import { FULL_PERMISSIONS } from "./app-manifest.js";
import { rerunConfig, RERUN_KEY } from "./rerun-dropped.js";
import { connectView, connectAdmin, loadApprovals } from "./connect.js";
import { readCapped } from "./oauth.js"; // low list: capped bodies
import { parseListed, listedExtras, DEFAULT_LISTED } from "./listing.js";
import { restoreFor, applyRestore, dismissRestore, applyIdleLimit, idleInfo, resetRow } from "./oauth.js";
import { RUNNER_SETTINGS, RUNNER_SETTING_NAMES, WORKER_SCOPED_SETTINGS, canonicalRunnerSetting, TIMED_MIRROR_SETTINGS, TIMED_MIRROR_SETTING_NAMES, settingsTable } from "./runner-settings.js";
import { noteLifecycle, mirrorOn } from "./timed-mirror.js"; // 3d: post-commit lifecycle mirror (sync, off by default, never awaited)
import { timedAdminOn, timedStatus, timedPreview, timedGrants, timedFeature, hasTimedTrustFields, TIMED_STATUS_PATH, TIMED_PREVIEW_PATH, TIMED_GRANTS_PATH, TIMED_FEATURE_PATH } from "./timed-admin.js"; // 3e: shadow-only diagnostics (exist only while the mirror is on)
import { REPO_SETTINGS, REPO_SETTING_NAMES, canonicalRepoSetting, configuredAuditBranch, rolledOver, repoOptions } from "./repo-settings.js";
import {connectionDraft,pageBuild} from './connection-draft.js';
import {roles,registry,historyKey,unique,eq,validRepo} from './storage-roles.js';
import {storageCommand,reconcile,withOwner} from './storage-recovery.js';
export function recoverStorage(env,call,request) {
  return reconcile({command:storageCommand(env),read:keys=>getRepoVariables(env,keys),
    write:(k,v)=>setRepoVariable(env,k,v),event:text=>logLocked(env,text),
    refresh:()=>Promise.allSettled(['a','b'].map(layer=>call?.(env,'refresh',null,null,layer)))},request);
}
import { housekeepingWindow } from './housekeeping-week.js';
export function backstopAlerts(state, now=new Date()) {
  const alerts=[];
  if(state?.week && state.week!==housekeepingWindow(now).week)return alerts;
  if(state?.partial){
    const counts=Object.entries(state.reason_counts||{}).map(([reason,n])=>reason+': '+n);
    alerts.push({level:'warn',text:'Weekly housekeeping partial — '+(counts.join(', ')||'see the run summary')});
  }
  if(state?.last&&state.failed_at)alerts.push({level:state.done?'info':'warn',text:'Weekly housekeeping backstop last failure at '+state.failed_at+': '+state.last});
  return alerts;
}
import {archiveAccess} from './pc-inbox-archive.js';
const pcRotationReason='Rotate now requires a hosted Actions runner; PC_PROVIDER=on disables runner rotation.';
const storageNames=[...REPO_SETTING_NAMES,'ALLOWED_OWNERS',...Object.keys(roles).map(historyKey)];
function storageRows(env,vars,live,audit) {
  const view=registry({ALLOWED_OWNERS:env.GH_REPO?.split('/')[0],...vars});
  const storage=live?.storage;
  return Object.entries(roles).map(([role,name])=>{
    const active=storage?.roles?.[role];
    const current=(role==='audit' && audit) || view[role].repo || null;
    const measured=storage?.repos?.find(r=>eq(r.repo,current));
    const last=storage?.rollover?.lastByRole?.[role];
    return {role,name,current,old:unique([...view[role].old,...(active?.old||[])]).filter(x=>!eq(x,current)),
      size:Number.isFinite(measured?.size_mb)?measured.size_mb:null,level:measured?.level||'unchecked',
      last:last && Number.isSafeInteger(last.at)?new Date(last.at).toISOString():null,
      ...(env.PC_PROVIDER==='on'?{rotation_reason:pcRotationReason}:{}),
      ready:!!(env.PC_PROVIDER!=='on' && current && eq(active?.repo,current) && !storage?.rollover?.pending && !storage?.off)};
  });
}
import { adminAlerts, statusView, rateView, handoverSlot, wideningChanges, riskyChanges, HANDOVER_GAP_MS, BUILTIN_PRESETS, PRESETS_MAX, presetFields, applyPreset, PRESET_NOTES, PICK_FIELDS, pickList, pickToggle, PICK_STATIC, TEST_SUITES, TEST_GAP_MS, runView, pushHistory, historyFor, noRunnerOnly } from "./admin-status.js";
import { usageView, USAGE_VIEW_CSS } from "./usage-view.js";
import { assessChange } from "./assess-change.js"; // admin Phase 2 (gaAA01 spec 2026-12-16): one shared change assessment
import { parseFullAppPolicy, policyText, policyWidening, policyProblem as policyProblemOf, allCatalogPermissions, FULL_APP_CFG_KEY, normFullAppCfg, findCommands, schemaOf, catalog as faCatalog, permissionsList, commandCount, RISK_TEXT } from "./full-app.js";
// 2026-12-15 (owner): the admin page split into pages (one HTML, sections hidden by page: every element id the page
// script uses stays in the document, so nothing breaks; class A agent gaAA01 checked the dependencies).
export const ADMIN_VIEWS = [["overview", "Overview"], ["connections", "Connections"], ["tokens", "Tokens & routing"], ["apps", "GitHub Apps"],
  ["commands", "App commands"], ["server", "Server settings"], ["maintenance", "Backups & security"], ["usage", "Usage"]];
// "all" (second pass): every section except Usage on one page, as before the split (/admin/all; browser check uses it)
const VIEW_NAMES = [...ADMIN_VIEWS.map((v) => v[0]), "all"];
export const ADMIN_BOOKMARKS = Object.freeze({
  overview:'/admin/next/home', connections:'/admin/next/agents',
  tokens:'/admin/next/access', apps:'/admin/next/access/apps',
  commands:'/admin/next/commands', server:'/admin/next/more/server',
  maintenance:'/admin/next/more/backups', usage:'/admin/next/more/usage', all:'/admin/next/home'
});
export function retirementDue(env, now=Date.now()) {
  const start = Date.parse(env.adminUiSince);
  return env.ADMIN_UI === 'new' && Number.isFinite(start) && now-start >= 14*86400000;
}

import { BACKSTOPS } from "./schedule-backstop.js";
import { backupsView, backupsAdmin, storeCatalog, restoreState, applyProfileRows, BACKUP_WORKFLOW, validSaveName, presetNameError, checkedPreset } from "./backups.js";
import { queueEvents, eventsGet, eventsPost, newEventId, notePending, prunePending, lastOffer, carryReceipts } from "./admin-events-routes.js";
import { scrubEvent, eventLimit } from "./admin-events.js"; // weekly admin-event files (wiring)
import {inboxOn} from './pc-inbox-client.js';
import {blocked,runnerBlocked,fallbackAdmin,fallbackPanel,fallbackScript} from './pc-fallback.js';
import {inboxAdmin,inboxPanel,inboxScript,inboxStyle} from './pc-inbox-admin.js';

const sessionCookie = (token, seconds) => `gm_admin=${token}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}`;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_MAX = 5;
const LOG_MAX = 50;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export async function sha256hex(s) { return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)))); }
function randomHex(n = 32) { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a); }

function j(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
}
const notFound = () => j({ error: "not found" }, 404);

// Use the latest session for preflight without acquiring a write lease.
// As in the locked STATE view, a cold or unavailable guard falls back to KV.
async function tokenSession(env) {
  const guard = env.AUTH_GUARD;
  if (guard) try {
    const r = await guard.get(guard.idFromName("auth")).fetch("https://auth-guard/", {
      method:"POST",body:JSON.stringify({op:"doc_get",name:"admin"})
    });
    const d = r.ok && await r.json();
    if (d.has) return d.gone ? null : JSON.parse(d.text);
  } catch {}
  return env.STATE.get("admin","json");
}
async function loadState(env) {
  const s = env.__tokenPreflight ? await tokenSession(env) : await env.STATE.get("admin", "json");
  if (!s || !s.enabled) return null;
  if (s.expires_at && Date.parse(s.expires_at) <= Date.now()) {
    await expireAdmin(env, s);
    return null;
  }
  return s;
}

// The newest admin doc decides (read under the state lock, where the lock object's copy is used); the lock is held
// for that one read only. Expired -> no access, and the page is deleted as in loadState, WITHOUT the lock.
async function loadStateFresh(env) {
  const s = await withStateLock(env, (e) => e.STATE.get("admin", "json"));
  if (!s || !s.enabled) return null;
  if (s.expires_at && Date.parse(s.expires_at) <= Date.now()) { await expireAdmin(env, s); return null; }
  return s;
}

// Auto-off timer ran out: the page is off at once, and the passcode file in the private repo must go too (it would
// otherwise stay there, dead but readable). The Worker does not know that repo (secret AUDIT_LOG_REPO lives only in
// GitHub), so it starts the workflow "admin page - DISABLE", which deletes the file. A KV mark "admin_cleanup" keeps
// the job until the dispatch succeeded; the cron trigger (wrangler.toml) retries it and also catches timers that
// run out while nobody opens the page.
// The timer of the admin doc `s` ran out: main's two KV writes, in main's order, and nothing else - `delete admin`,
// then `put admin_cleanup`. No state lock is taken here (piece 8d: exactly as on main 9db92a5d; a caller that
// already holds the lock - a save - keeps it, as on main). A page that is switched on again while this delete is on
// its way is not protected, as on main; that guard is on the list for the full version.
// Event files: the page's receipts are not kept across this (smaller version). The copy this request had in hand
// anyway is offered to the queue once more - AFTER main's two writes, never waited for, no KV call, no lock (with
// the lock held: after it was given back; without an after-lock list it is left out). What does not get there is
// counted as dropped when the queue can be told, else only logged.
async function deleteExpired(env, s) {
  await env.STATE.delete("admin");
  await env.STATE.put("admin_cleanup", JSON.stringify({ at: new Date().toISOString(), expired_at: s.expires_at, tries: 0 }));
  if (!env.__stateLocked) lastOffer(env, s);
  else if (Array.isArray(env.__afterLock)) env.__afterLock.push((e) => lastOffer(e, s));
}
async function expireAdmin(env, s) {
  await deleteExpired(env, s);
  // B6 (review of PR #435): starting the workflow is a call to GitHub (up to 15 s). While the sign-in lock is held
  // it must not be waited for - every other sign-in and save would wait behind it. The page is off already and the
  // mark is stored, so the call runs right after the lock is given back, or (no such list) at the next cron run.
  if (env.__stateLocked) {
    if (Array.isArray(env.__afterLock) && !env.__afterLock.includes(adminCleanupTick)) env.__afterLock.push(adminCleanupTick);
    return;
  }
  await adminCleanupTick(env);
}

// Returns "none" | "dispatched" | "error: ..". Safe to call often: does nothing without a mark.
export async function adminCleanupTick(env, f = fetch) { // f: the cron hands in a fetch that counts its calls (S8)
  const s = await env.STATE.get("admin", "json");
  if (s && s.enabled && s.expires_at && Date.parse(s.expires_at) <= Date.now()) await deleteExpired(env, s);
  const mark = await env.STATE.get("admin_cleanup", "json");
  if (!mark) return "none";
  if(await runnerBlocked(env,env.ADMIN_DISABLE_WORKFLOW||'admin-disable.yml'))return 'error: PC offline';
  const repo = env.GH_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.MCP_GH_PAT) return "error: GH_REPO / MCP_GH_PAT not set";
  let status = 0;
  try {
    const r = await f(`https://api.github.com/repos/${repo}/actions/workflows/${env.ADMIN_DISABLE_WORKFLOW || "admin-disable.yml"}/dispatches`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.MCP_GH_PAT}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28",
        "user-agent": "custom-github-mcp", "content-type": "application/json" },
      body: JSON.stringify({ ref: env.RUNNER_REF || "main" }),
      signal: AbortSignal.timeout(15000),
    });
    status = r.status;
    try { await r.body?.cancel(); } catch {}
  } catch {}
  if (status === 204 || status === 200) { await env.STATE.delete("admin_cleanup"); return "dispatched"; }
  mark.tries = (Number(mark.tries) || 0) + 1;
  mark.last_status = status;
  // Give up after a day of 5-minute retries (288): the owner can still run DISABLE by hand.
  if (mark.tries >= 288) { await env.STATE.delete("admin_cleanup"); return `error: gave up after ${mark.tries} tries (HTTP ${status})`; }
  await env.STATE.put("admin_cleanup", JSON.stringify(mark));
  return `error: GitHub answered ${status || "no response"}`;
}
// ---------- profile snapshots (TODO-6 #91) ----------
// Every change of the permission profiles (admin page save / reset, PROFILES_CONFIG import) or of the runtime settings
// is copied, versioned by git history, to the PRIVATE config repo (github-mcp-config: profiles/profiles.json +
// profiles/settings.json). The Worker does not know that repo (its name lives only in GitHub as CONFIG_REPO), so it
// starts the workflow "profiles - snapshot", which reads the state back through /admin/control {action:
// "export_profiles"} with the runner key and commits it only when it changed. A KV mark "profiles_snapshot" keeps
// the request until the dispatch succeeded; the cron trigger retries it. Many saves in a row = one pending run
// (concurrency group in the workflow).
export const SNAPSHOT_KEY = "profiles_snapshot";
async function dispatchWorkflow(env, file, inputs = null, f = fetch) {
  if(await runnerBlocked(env,file))return -1;
  const repo = env.GH_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.MCP_GH_PAT) return -1;
  try {
    const r = await f(`https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`, {
      method: "POST",
      headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp", "content-type": "application/json" },
      body: JSON.stringify(inputs ? { ref: env.RUNNER_REF || "main", inputs } : { ref: env.RUNNER_REF || "main" }),
      signal: AbortSignal.timeout(15000),
    });
    try { await r.body?.cancel(); } catch {}
    return r.status;
  } catch { return 0; }
}
// Latest run of a workflow in this repo (read-only; #139 self-check). null = none yet; { error } on failure.
async function latestRun(env, file) {
  const repo = env.GH_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.MCP_GH_PAT) return { error: "GH_REPO / MCP_GH_PAT not set" };
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${file}/runs?per_page=1`, {
      headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" },
      signal: AbortSignal.timeout(10000),
    });
    if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return { error: `GitHub answered ${r.status}` }; }
    const d = await r.json();
    return runView(d && Array.isArray(d.workflow_runs) ? d.workflow_runs[0] : null);
  } catch (e) { return { error: scrubEvent((e && e.message) || e).slice(0, 120) }; }
}
// Scheduled checks shown as alerts (2026-12-14): every workflow the schedule backstop covers + housekeeping.yml (it has
// its own backstop). Read-only, one GitHub call each. Off: Worker variable SCHEDULED_ALERTS=off.
export const SCHEDULED_ALERT_FILES = [...new Set([...BACKSTOPS.map((b) => b.file), "housekeeping.yml"])];
async function scheduledRuns(env) {
  if (String(env.SCHEDULED_ALERTS || "on").toLowerCase() === "off") return [];
  return Promise.all(SCHEDULED_ALERT_FILES.map(async (file) => {
    const last = await latestRun(env, file);
    // Only for a failed run (rare): one more read to tell "no runner" apart from a real failure. Errors -> plain warning.
    if (last && !last.error && last.id && last.status === "completed" && last.conclusion === "failure") {
      try {
        const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/runs/${encodeURIComponent(last.id)}/jobs?filter=latest&per_page=100`, {
          headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" },
          signal: AbortSignal.timeout(10000),
        });
        if (r.status === 200) { const d = await r.json(); last.no_runner = noRunnerOnly(d && d.jobs); }
        else { try { await r.body?.cancel(); } catch {} }
      } catch {}
    }
    return { file, last };
  }));
}

async function markSnapshot(env, reason) {
  const old = await env.STATE.get(SNAPSHOT_KEY, "json").catch(() => null);
  await env.STATE.put(SNAPSHOT_KEY, JSON.stringify({ at: new Date().toISOString(), reason: String(reason).slice(0, 120),
    first_at: (old && old.first_at) || new Date().toISOString(), tries: 0 }));
}
export async function requestSnapshot(env, reason) {
  // (PROFILE_SNAPSHOTS=off is handled by snapshotTick: the mark is dropped at once and "off" returned.)
  await markSnapshot(env, reason);
  // Phase 0b (gaAA01 S4): inside an admin request that holds the state lock, the workflow start (a GitHub call, up
  // to 15 s) runs right AFTER the lock is released (handleAdmin), so an agent's sign-in never waits for it.
  if (env.__stateLocked && Array.isArray(env.__afterLock)) {
    if (!env.__afterLock.includes(snapshotTick)) env.__afterLock.push(snapshotTick);
    return "queued";
  }
  return snapshotTick(env);
}
// Returns "none" | "off" | "dispatched" | "error: ..". Safe to call often (cron): does nothing without a mark.
export async function snapshotTick(env, f = fetch) { // f: the cron hands in a fetch that counts its calls (S8)
  const mark = await env.STATE.get(SNAPSHOT_KEY, "json").catch(() => null);
  if (!mark) return "none";
  if (String(env.PROFILE_SNAPSHOTS || "on").toLowerCase() === "off") { await env.STATE.delete(SNAPSHOT_KEY); return "off"; }
  const status = await dispatchWorkflow(env, env.SNAPSHOT_WORKFLOW || "profiles-snapshot.yml", null, f);
  if (status < 0) return "error: GH_REPO / MCP_GH_PAT not set";
  if (status === 204 || status === 200) { await env.STATE.delete(SNAPSHOT_KEY); return "dispatched"; }
  mark.tries = (Number(mark.tries) || 0) + 1;
  mark.last_status = status;
  if (mark.tries >= 288) { await env.STATE.delete(SNAPSHOT_KEY); return `error: gave up after ${mark.tries} tries (HTTP ${status})`; }
  await env.STATE.put(SNAPSHOT_KEY, JSON.stringify(mark));
  return `error: GitHub answered ${status || "no response"}`;
}
// What the snapshot workflow stores: the profiles exactly as kept in KV, and the settings VALUES (not their
// timestamps, so a redeploy with unchanged variables does not make a new version).
async function exportState(env) {
  const profiles = await loadProfiles(env);
  const settings = await env.STATE.get("settings", "json").catch(() => null);
  // 2026-12-11 (owner question "is it not the config repo?"): the token page and the connect-App approvals were not
  // backed up at all. Exported without ANY secret: no token, no sealed blob, no 8-character hint (a git history keeps
  // everything for ever); names, accounts, preferences, expiry, the rules text as typed and the approval list.
  const ex = await loadExtra(env);
  const v = publicView(ex);
  const tokens = { prefer_default: v.prefer_default, internal_token: v.internal_token, repo_rules_text: v.repo_rules_text, groups_text: v.groups_text,
    tokens: v.tokens.map(({ hint, ...t }) => t) };
  const ap = await loadApprovals(env);
  const connect = { approved: Object.entries(ap.approved || {}).map(([id, a]) => ({ id, account: a.account, at: a.at || null })) };
  // 2026-12-15 second pass (gaAA01 #16): the App commands switch + chosen App (per-connection levels are in profiles)
  const fa = normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null));
  return { profiles, settings: settings && settings.values ? settings.values : {}, tokens, connect, full_app: { on: fa.on, app: fa.app } };
}

// ---------- runtime settings (KV "settings") ----------
// Each key sent is stored; "" = unset (built-in default). Invalid values are refused as a whole (nothing saved). Keys
// the sender did not mention keep their stored value (an older sender, e.g. deploy.yml before TOOL_LISTING existed,
// must not wipe a newer setting); a key sent as "" is cleared. Only a real change is snapshotted (#91).
export const SETTING_RULES = {
  DEFAULT_TIER: (x) => x === "" || TIERS.includes(x),
  PROFILES: (x) => ["", "on", "off"].includes(x),
  AUDIT: (x) => ["", "on", "off"].includes(x),
  TOOL_LISTING: (x) => ["", "prefix", "full", "compact"].includes(x),
  RUNNER_LAYOUT: (x) => ["", "single", "split"].includes(x),
  MCP_ALLOWED_ORIGINS: (x) => x.length <= 2000 && x.split(/[\s,]+/).filter(Boolean).every((o) => o === "*" || /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?\/?$/i.test(o)),
  LISTED_TOOLS: (x) => !parseListed(x).error,
  MCP_MAX_BODY_MB: (x) => !canonicalRunnerSetting("MCP_MAX_BODY_MB", x).error,
  RUNNER_STUCK_MIN: (x) => !canonicalRunnerSetting("RUNNER_STUCK_MIN", x).error, // #194
  OAUTH: (x) => ["", "on", "off"].includes(x), // #76 A1 sign-in for chat apps; "" = off
  ...quotaRules,
  admin_stop_commands: x => ['on','off'].includes(x),
  admin_stop_code: x => ['on','off'].includes(x),
  admin_session_minutes: x => /^\d+$/.test(x) && +x >= 5 && +x <= 480,
  QUEUE_SHARE_MAX: x => !canonicalRunnerSetting('QUEUE_SHARE_MAX', x).error,
  ADMIN_UI: x => x === '' || x === 'classic' || x === 'new',
};
// opts.defer (Phase 0b): only mark the snapshot (snapshot: "pending"); the caller starts it with snapshotTick() after
// it released the state lock (the start is a GitHub call).
// Who applied settings: one of a few known labels, never the caller's own words. The label goes into the stored
// settings, the snapshot reason, Recent admin events and the event files, so free text (an address, a credential)
// must not get in. Callers in this repository: the admin page, the workflows deploy / worker-settings /
// e2e-layout (through /admin/control), and a restore ("restore latest", "restore save:<name>", "restore commit:<sha>").
export const SETTINGS_SOURCES = ["admin page", "workflow", "deploy", "worker-settings workflow", "layout test", "layout test restore"];
export function settingsSource(source) {
  const s = typeof source === "string" ? source.trim() : "";
  if (SETTINGS_SOURCES.includes(s)) return s;
  const m = /^restore (latest|save:(.+)|commit:[a-f0-9]{40})$/.exec(s);
  if (m && (!m[2] || validSaveName(m[2]))) return s;
  return "workflow (other)";
}
// 3d (review item 1): the timed-mirror rows are known ONLY while the mirror is on; off = exactly SETTING_RULES (same
// accepted names, same "unknown setting" text, same stored document as before 3d).
const TIMED_RULES = Object.fromEntries(TIMED_MIRROR_SETTING_NAMES.map((n) => [n, (x) => !canonicalRunnerSetting(n, x, TIMED_MIRROR_SETTINGS).error]));
export async function applySettings(env, values, source, onSettings, opts = {}) {
  const v = values && typeof values === "object" && !Array.isArray(values) ? values : null;
  if (!v) return { error: "values (object) required" };
  const mirror = mirrorOn(env);
  const RULES = mirror ? { ...SETTING_RULES, ...TIMED_RULES } : SETTING_RULES;
  const table = settingsTable(mirror);
  const workerScoped = mirror ? [...WORKER_SCOPED_SETTINGS, ...TIMED_MIRROR_SETTING_NAMES] : WORKER_SCOPED_SETTINGS;
  const out = {};
  for (const [k, raw] of Object.entries(v)) {
    if (!RULES[k]) return { error: `unknown setting ${k} (allowed: ${Object.keys(RULES).join(", ")})` };
    const x = String(raw ?? "").trim();
    let val = k === "MCP_ALLOWED_ORIGINS" ? x : x.toLowerCase();
    if (k === 'ADMIN_UI' && val === '') val = 'classic';
    if (!RULES[k](val)) return { error: k === "LISTED_TOOLS" ? parseListed(val).error : workerScoped.includes(k) ? canonicalRunnerSetting(k, val, table).error : `${k}: invalid value` };
    if (k === "LISTED_TOOLS") val = parseListed(val).value; // canonical: "", "none" or "a,b,c"
    if (workerScoped.includes(k)) val = canonicalRunnerSetting(k, val, table).value; // "", "off" or the number
    out[k] = val;
  }
  // A quota-only save must not overwrite unrelated settings after a failed read.
  const prev = opts.quotaOnly || opts.uiOnly ? await env.STATE.get("settings", "json")
    : await env.STATE.get("settings", "json").catch(() => null);
  const keep = prev && prev.values && typeof prev.values === "object" ? prev.values : {};
  for (const k of Object.keys(RULES)) if (!(k in out) && k in keep) out[k] = keep[k];
  if (opts.quotaOnly && out.cf_quota_saver === '') delete out.cf_quota_saver;
  const doc = { values: opts.uiOnly ? {...keep,...out} : out, updated_at: new Date().toISOString(), source: settingsSource(source || "workflow") };
  if (out.ADMIN_UI === 'new') {
    doc.adminUiSince = keep.ADMIN_UI === 'new' && Number.isFinite(Date.parse(prev?.adminUiSince))
      ? prev.adminUiSince : doc.updated_at;
  }
  await env.STATE.put("settings", JSON.stringify(doc));
  if (onSettings) onSettings(doc);
  let publishError;
  if (env.AUTH_GUARD) {
    try {
      const receipt = await recentSettings(env,doc);
      if (receipt?.ok !== true) throw Error('Missing runtime settings receipt');
    } catch {
      publishError = 'Settings saved to KV, but publishing runtime settings failed. Runner hints may be outdated. Retry Save shortly.';
      console.error(publishError);
    }
  }
  const s = await env.STATE.get("admin", "json");
  if (s) { logEvent(s, `settings applied (${doc.source}): ${Object.entries(out).map(([k, x]) => `${k}=${k === "MCP_ALLOWED_ORIGINS" ? (x ? "[set]" : "") : x}`).join(" ")}`); await saveState(env, s); }
  const canon = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
  const changed = canon(doc.values) !== canon(keep);
  const snapshot = !changed ? "unchanged" : opts.defer ? (await markSnapshot(env, `settings (${doc.source})`), "pending") : await requestSnapshot(env, `settings (${doc.source})`);
  return { applied: out, updated_at: doc.updated_at, snapshot,
    ...(publishError ? {error:publishError, saved:true} : {}) };
}

// The repo variable is the source of truth for every setting (worker-settings.yml and each deploy re-send it), so an
// admin-page change also writes the variable; otherwise the next settings run would undo it. "" = delete the variable.
// Returns "updated" | "created" | "deleted" | "unchanged" | "error: ...".
export async function setRepoVariable(env, name, value) {
  const repo = env.GH_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.MCP_GH_PAT) return "error: GH_REPO / MCP_GH_PAT not set";
  const base = `https://api.github.com/repos/${repo}/actions/variables`;
  const h = { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp", "content-type": "application/json" };
  const go = async (url, method, body) => {
    try {
      const r = await fetch(url, { method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
      try { await r.body?.cancel(); } catch {}
      return r.status;
    } catch { return 0; }
  };
  if (value === "") {
    const st = await go(`${base}/${name}`, "DELETE");
    return st === 204 ? "deleted" : st === 404 ? "unchanged" : `error: GitHub answered ${st || "no response"}`;
  }
  const st = await go(`${base}/${name}`, "PATCH", { name, value });
  if (st === 204 || st === 200) return "updated";
  if (st === 404) {
    const c = await go(base, "POST", { name, value });
    return c === 201 ? "created" : `error: GitHub answered ${c || "no response"}`;
  }
  return `error: GitHub answered ${st || "no response"}`;
}

// Reads the current values of the given repo variables (one list call per 100 variables, at most 3 pages).
// Returns { values: {NAME: "text"} (missing = not set), error? }.
export async function getRepoVariables(env, names) {
  const repo = env.GH_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.MCP_GH_PAT) return { values: {}, error: "GH_REPO / MCP_GH_PAT not set" };
  const h = { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" };
  const want = new Set(names), values = {};
  for (let page = 1; page <= 3; page++) {
    let d;
    try {
      const r = await fetch(`https://api.github.com/repos/${repo}/actions/variables?per_page=100&page=${page}`, { headers: h, signal: AbortSignal.timeout(15000) });
      if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return { values, error: `GitHub answered ${r.status}` }; }
      d = await r.json();
    } catch { return { values, error: "no answer from GitHub" }; }
    const vars = Array.isArray(d && d.variables) ? d.variables : [];
    if(!Array.isArray(d?.variables)||vars.some(v=>typeof v?.name!=='string'||typeof v.value!=='string')||
       (page===3&&vars.length===100&&d.total_count!==300)|| (vars.length<100&&d.total_count>(page-1)*100+vars.length))return {values,error:'Incomplete Actions variable listing'};
    for (const v of vars) if (want.has(v.name)) values[v.name] = v.value;
    if (vars.length < 100) break;
  }
  return { values };
}

// 2026-12-13 (🗂️ Repos): where a SECRET of this name lives (repository level and/or environments). Names only - a
// secret's value can't be read. -> { at: ["repository", "environment custom-github-mcp", ...], error? }
async function secretPlaces(env, name) {
  const repo = env.GH_REPO;
  if (!repo || !env.MCP_GH_PAT) return { at: [], error: "GH_REPO / MCP_GH_PAT not set" };
  const h = { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" };
  const get = async (u) => { try { const r = await fetch(u, { headers: h, signal: AbortSignal.timeout(10000) }); const d = r.status === 200 ? await r.json().catch(() => null) : (await r.body?.cancel().catch(() => {}), null); return { st: r.status, d }; } catch { return { st: 0, d: null }; } };
  const at = [];
  const top = await get(`https://api.github.com/repos/${repo}/actions/secrets/${name}`);
  if (top.st === 200) at.push({ where: "repository", url: `https://api.github.com/repos/${repo}/actions/secrets/${name}` });
  const envs = await get(`https://api.github.com/repos/${repo}/environments?per_page=100`);
  for (const e of (envs.d && envs.d.environments) || []) {
    const n = String(e && e.name || "");
    if (!n) continue;
    const u = `https://api.github.com/repos/${repo}/environments/${encodeURIComponent(n)}/secrets/${name}`;
    if ((await get(u)).st === 200) at.push({ where: `environment ${n}`, url: u });
  }
  return { at, ...(envs.st && envs.st !== 200 ? { error: `environments: GitHub answered ${envs.st}` } : {}) };
}
// Can the main token write this repository? -> "" | reason
// G30 (agent review 2026-12-13): mustBePrivate - log / audit repositories hold call details; a public one is refused.
export async function repoWritable(env, full, mustBePrivate = false) {
  if (!env.MCP_GH_PAT) return "MCP_GH_PAT not set";
  try {
    const r = await fetch(`https://api.github.com/repos/${full}`, { redirect:"manual", headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" }, signal: AbortSignal.timeout(10000) });
    if (r.status === 404 || r.status === 403) { try { await r.body?.cancel(); } catch {} return `${full}: not found or no access with the main token (create it first, or check the name)`; }
    if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return `${full}: GitHub answered ${r.status}`; }
    const d = await r.json().catch(() => ({}));
    if (d && d.archived) return `${full} is archived`;
    if (d && d.permissions && d.permissions.push === false) return `${full}: the main token can only read it`;
    if (mustBePrivate && d?.private !== true) return `${full} is public: this setting keeps logs of every call, so it must be a private repository`;
    return "";
  } catch { return `${full}: no answer from GitHub`; }
}

let repoCache = null; // { at, repos, error }
export function _resetSuggestCache() { repoCache = null; }
async function listRepos(env) {
  if (repoCache && Date.now() - repoCache.at < 300000) return repoCache;
  if (!env.MCP_GH_PAT) return (repoCache = { at: Date.now(), repos: [], error: "MCP_GH_PAT not set" });
  const repos = [];
  let error = null;
  try {
    for (let page = 1; page <= 3; page++) {
      const r = await fetch(`https://api.github.com/user/repos?per_page=100&sort=pushed&page=${page}`, {
        headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" },
        signal: AbortSignal.timeout(10000),
      });
      if (r.status !== 200) { error = `GitHub answered HTTP ${r.status}`; try { await r.body?.cancel(); } catch {} break; }
      const list = await r.json();
      if (!Array.isArray(list)) break;
      for (const x of list) if (x && typeof x.full_name === "string") repos.push(x.full_name);
      if (list.length < 100) break;
    }
  } catch (e) { error = "could not reach GitHub"; }
  return (repoCache = { at: Date.now(), repos, error });
}
async function suggestions(env) {
  const [rc, tools, extra] = await Promise.all([
    listRepos(env),
    env.STATE.get("tools", "json").catch(() => null),
    loadExtra(env).then(publicView).catch(() => null),
  ]);
  const owners = [...new Set(rc.repos.map((r) => r.split("/")[0]))].map((o) => `${o}/*`);
  const toolNames = tools && Array.isArray(tools.tools) ? [...new Set(tools.tools.map((t) => t && t.name).filter((n) => typeof n === "string"))].sort() : [];
  return {
    repos: [...owners, ...rc.repos], repos_error: rc.error,
    workflows: [...rc.repos, ...rc.repos.map((r) => "!" + r)],
    // 2026-12-15: + @groups and <App>:<account> for approved installations of extra Apps
    tokens: extra ? [...extra.tokens.map((t) => t.name), ...Object.keys(extra.groups || {}).map((g) => "@" + g),
      ...extra.tokens.filter((t) => t.kind === "app" && t.approved && typeof t.approved === "object").flatMap((t) => Object.values(t.approved).map((a) => `${t.name}:${String(a.account).toLowerCase()}`))] : [],
    tools: toolNames,
    branches: PICK_STATIC.branches, paths: PICK_STATIC.paths, api: PICK_STATIC.api,
  };
}

// Weekly admin-event files: every log line gets an id that never changes. The line is saved with the change it
// describes (this one KV write, as before); it is the receipt the event queue is filled from. saveState offers the
// log to the queue after the doc is saved: in the background, never awaited, never throwing, no KV write
// (admin-events-routes.js).
async function saveState(env, s) {
  const notice=env[profileNotice];
  if(notice?.warning && !notice.logged){
    logEvent(s,notice.warning);
    notice.logged=true;
  }
  prunePending(s); await env.STATE.put("admin", JSON.stringify(s)); queueEvents(env, s);
}
// arch (optional): what goes to the event files instead of `what` - a typed summary, for lines that show text the owner typed
function logEvent(s, what, arch) { const e = { at: new Date().toISOString(), what: scrubEvent(what).slice(0, 2000), id: newEventId() }; s.log = [e, ...(s.log || [])].slice(0, LOG_MAX); notePending(s, typeof arch === "string" ? { ...e, arch: scrubEvent(arch) } : e); }

export function loginMode(s, env) {
  const m = (s && s.mode) || String(env.ADMIN_LOGIN_MODE || "both").toLowerCase();
  return m === "either" ? "either" : "both";
}

function cookieOf(request) {
  const m = /(?:^|;\s*)gm_admin=([a-f0-9]{64})/.exec(request.headers.get("cookie") || "");
  return m ? m[1] : null;
}
async function sessionOk(request, s) {
  const c = cookieOf(request);
  if (!c) return false;
  const h = await sha256hex(c);
  const now = Date.now();
  return (s.sessions || []).some((x) => x.h === h && x.exp > now);
}

// Checks the credentials against the current mode. Returns { ok, passOk, pwOk, reason }.
async function checkCreds(env, s, passcode, password, safeEqual, mode) {
  const passOk = !!passcode && !!s.pass_hash && (await safeEqual(await sha256hex(s.salt + String(passcode)), s.pass_hash));
  const pwOk = !!password && !!env.ADMIN_MASTER_PASSWORD && (await safeEqual(String(password), String(env.ADMIN_MASTER_PASSWORD)));
  if (mode === "both" && !env.ADMIN_MASTER_PASSWORD) return { ok: false, passOk, pwOk, reason: "login mode is 'both' but the secret ADMIN_MASTER_PASSWORD is not set" };
  return { ok: mode === "both" ? passOk && pwOk : passOk || pwOk, passOk, pwOk };
}

// low list: admin bodies are small JSON (restore files are read by the Worker itself); 2 MB is far above any of them
export const ADMIN_BODY_MAX = 2000000;
class AdminBodyError extends Error {}
async function readBody(request) { try { const t = await readCapped(request.body, ADMIN_BODY_MAX);
    if (t === null) throw new AdminBodyError('too large');
    const value = JSON.parse(t);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdminBodyError('invalid JSON object');
    return value;
  } catch (error) {
    if (error instanceof AdminBodyError) throw error;
    throw new AdminBodyError('invalid JSON object');
  }
}

// Classic is authoritative. Never use a potentially lagging shadow counter
// to authorize a live edit. Bind each row, not the entire bulk snapshot.
function connectionRevision(data,id) {
  if(!Object.hasOwn(data.connections,id))return "absent";
  const history=data.history?.[id];
  return sha256hex(JSON.stringify([id,data.connections[id],history?.length,history?.[0]?.profile]));
}
async function connectionsView(env, clientKeys, snapshot) {
  const data = snapshot ?? (await seedExistingKeys(env, clientKeys(env))).data;
  const present = new Set();
  const rows = [];
  for (const k of clientKeys(env)) {
    const id = await keyId(k);
    present.add(id);
    rows.push({ id, present: true, stored: !!data.connections[id], profile: profileFor(data, id, env), history: historyFor(data, id) });
  }
  for (const id of Object.keys(data.connections)) {
    if (present.has(id)) continue;
    const profile = profileFor(data, id, env);
    // OAuth sign-ins (#76 A1) have no MCP_KEY entry; they are labelled "OAuth: <app>" when the app first signs in.
    const oauth = /^OAuth: /.test(profile.label);
    const restore = oauth ? restoreFor(data, id, env) : null;
    const via = oauth && data.oauth && data.oauth[id] ? data.oauth[id].via || "" : "";
    let idle = null;
    if (oauth) { try { idle = await idleInfo(env, data, id); } catch {} } // display only
    rows.push({ id, present: false, stored: true, profile, history: historyFor(data, id), ...(oauth ? { oauth: true, via } : {}), ...(idle ? { idle } : {}), ...(restore ? { restore } : {}) });
  }
  await Promise.all(rows.map(async row=>{row.row_rev=await connectionRevision(data,row.id);}));
  return { rows, seeded: data.seeded || null, updated_at: data.updated_at || null, paused: data.paused || null, code_guard: codeGuardOf(data, env),
    presets: data.presets && typeof data.presets === "object" ? data.presets : {}, builtin_presets: BUILTIN_PRESETS, preset_notes: PRESET_NOTES };
}

// An unchanged import may match a Book head that never reached KV. Never
// credit a later, different publication to this deployment.
async function importPublication(data, expected, commit) {
  const base = bookBase(data);
  if (!base && !expected) return { published: true, publish_pending: false };
  const publication_id = expected || base.digest;
  let published = false;
  if (base && publication_id && base.digest === publication_id) {
    try {
      const state = commit || await base.book.status();
      published = state.digest === publication_id && state.publish_pending === false &&
        (commit ? state.published === true : state.mode === 'book' && state.fenced === false && state.behind === false);
    } catch { /* Publication is still unconfirmed. */ }
  }
  return { publication_id, published, publish_pending: !published };
}

// Workflow control: POST /admin/control with the runner key. { action: "enable", pass_hash, salt } | { action: "disable" }
async function control(request, env, runnerKeyOk, clientKeys, onSettings, checkE2eSave) {
  if (!(await runnerKeyOk(request, env))) return j({ error: "unauthorized" }, 401);
  const b = await readBody(request);
  if (b.action === "disable") {
    // Exactly as before the event files: three deletes, no read, no write. Receipts of this page that the event
    // queue had not taken yet go with it (not kept across switching off in this version; docs/ADMIN.md).
    await env.STATE.delete("admin");
    await env.STATE.delete("admin_fail");
    await env.STATE.delete("admin_cleanup"); // this IS the clean-up run (or a manual one): nothing left to start
    return j({ ok: true, enabled: false });
  }
  if (env.__reduceOnly) throw new GuardUnavailable();
  if (b.action === "enable") {
    if (!/^[a-f0-9]{64}$/.test(String(b.pass_hash || "")) || !/^[a-f0-9]{16,}$/.test(String(b.salt || ""))) return j({ error: "pass_hash (sha256 hex) and salt (hex) required" }, 400);
    const old = await env.STATE.get("admin", "json");
    if (b.mode !== undefined && b.mode !== "" && !["both", "either"].includes(b.mode)) return j({ error: "mode must be both or either" }, 400);
    // The ENABLE workflow sends the current value of the GitHub variable ADMIN_LOGIN_MODE. It wins over the Worker's
    // deploy-time copy (only refreshed on redeploy) and over an earlier page choice; without it the old choice stays.
    const wanted = b.mode === "both" || b.mode === "either" ? b.mode : null;
    // A pending clean-up from an earlier expiry must not run now: it would delete the passcode this run just wrote.
    await env.STATE.delete("admin_cleanup");
    const s = { enabled: true, enabled_at: new Date().toISOString(), pass_hash: b.pass_hash, salt: b.salt, expires_at: null, mode: wanted || (old && old.mode) || null, sessions: [], log: (old && old.log) || [] };
    carryReceipts(s, old); // B3: the unconfirmed receipts of the doc before (no KV work, nothing awaited)
    logEvent(s, `enabled by workflow (new passcode; earlier sessions ended; login mode: ${loginMode(s, env)})`);
    await saveState(env, s);
    await env.STATE.delete("admin_fail");
    return j({ ok: true, enabled: true, mode: loginMode(s, env), master_password_set: !!env.ADMIN_MASTER_PASSWORD });
  }
  if (b.action === 'import_profiles_status') {
    if (typeof b.publication_id !== 'string' || !/^[a-f0-9]{64}$/.test(b.publication_id)) return j({ error: 'publication_id required' }, 400);
    // Normal writer reads recover the pending outbox, never reapply config.
    return j({ ok: true, ...await importPublication(await loadForWrite(env), b.publication_id) });
  }
  if (b.action === "import_profiles") {
    // Config-file route (owner ruling: config file AND admin page, same store). The deploy workflow sends the JSON in
    // the optional secret PROFILES_CONFIG: { "default_tier"?: tier, "connections": { "<16-hex id>": profile, ... } }.
    // Listed connections are replaced; others are left as they are. Works whether the admin page is on or off.
    const cfg = b.config && typeof b.config === "object" ? b.config : null;
    if (!cfg || !cfg.connections || typeof cfg.connections !== "object" || Array.isArray(cfg.connections)) return j({ error: "config.connections (object) required" }, 400);
    const ids = Object.keys(cfg.connections);
    const bad = ids.filter((id) => !/^[a-f0-9]{16}$/.test(id));
    if (bad.length) return j({ error: `connection ids must be 16-hex: ${bad.slice(0, 3).join(", ")}` }, 400);
    for (const id of ids) {
      const row = cfg.connections[id];
      if (!row || typeof row !== "object" || Array.isArray(row)) return j({ error: `${id}: profile object required` }, 400);
      if (overWildcardLimit(row.full_app)) return j({error:APP_PATTERN_ERROR},400);
      const t = row.tier;
      if (t !== undefined && !TIERS.includes(t)) return j({ error: `${id}: tier must be one of ${TIERS.join(", ")}` }, 400);
    }
    const result = { ok: true, accepted: true, imported: ids.length, published: true, publish_pending: false };
    if (!ids.length) return j({ ...result, changed: 0, snapshot: null });
    const data = clientKeys ? (await seedExistingKeys(env, clientKeys(env))).data : await loadForWrite(env);
    if (data.paused && !Array.isArray(data.paused.ids)) return j({ error: "invalid emergency stop state" }, 409);
    const { widened, heldOff, changed } = applyProfileRows(data, cfg.connections, ids, env, "before PROFILES_CONFIG import", true);
    if (heldOff.length) result.held_off_by_emergency_stop = heldOff;
    if (!changed) return j({ ...result, ...await importPublication(data), changed: 0, snapshot: null });
    const wider = Object.entries(widened);
    if (wider.length) result.widened = widened;
    data.imported_at = new Date().toISOString();
    const commit = await policyTxn(env, "import", data);
    await checkE2eSave?.(env,data,ids);
    Object.assign(result, await importPublication(data, null, commit));
    const s = await env.STATE.get("admin", "json") || (wider.length ? { enabled: false, sessions: [], log: [] } : null);
    if (s) {
      // Do not copy user-supplied rule values into the event archive.
      const summary = wider.map(([id, reasons]) => `${id} (${reasons.map(r => r.split(':')[0]).join('; ')})`).join(', ');
      logEvent(s, `profiles imported from PROFILES_CONFIG: ${ids.length} connection(s)` +
        (heldOff.length ? `; held off by emergency stop: ${heldOff.length}` : '') +
        (wider.length ? `; WIDENED ${wider.length}: ${summary}` : ''));
      await saveState(env, s);
    }
    const snapshot = await requestSnapshot(env, `PROFILES_CONFIG import (${ids.length})`);
    return j({ ...result, changed, snapshot });
  }
  if (b.action === "settings") {
    // Runtime settings sent by the workflow "Worker settings" (and by every deploy): the current GitHub variables.
    // B4: "restore ..." is the label of a real restore (backups.js makes it from the restore it runs); a caller
    // of this route cannot give it
    const r = await applySettings(env, b.values, /^\s*restore\b/i.test(String(b.source || "")) ? "workflow (other)" : String(b.source || "workflow"), onSettings);
    if (r.error) return j({ error: r.error }, 400);
    return j({ ok: true, applied: r.applied, updated_at: r.updated_at, snapshot: r.snapshot });
  }
  if (b.action === "export_profiles") {
    // Read back by the snapshot workflow only (runner key). Never printed there.
    return j({ ok: true, exported_at: new Date().toISOString(), ...(await exportState(env)) });
  }
  if (b.action === "restore_state") {
    // Owner request 2026-12-11: a backup read from the private config repo by profiles-backups.yml (backups.js).
    const r = await restoreState(env, b, { applySettings: (e, v, src) => applySettings(e, v, src, onSettings), setRepoVariable,
      settingRules: SETTING_RULES, clientKeys, checkE2eSave });
    if (r.error) return j({ error: r.error }, r.status || 400);
    if (r.dry_run) return j(r); // G15b preview: nothing changed, no snapshot
    const s = await env.STATE.get("admin", "json");
    if (s) { logEvent(s, `restored from ${r.from}: ${r.parts.join(", ")}${r.problems.length ? ` (${r.problems.length} problem(s))` : ""}`); await saveState(env, s); }
    const snapshot = await requestSnapshot(env, `restore ${r.from}`);
    return j({ ...r, snapshot });
  }
  if (b.action === "backups_catalog") return j(await storeCatalog(env, b));
  return j({ error: "action must be enable, disable, import_profiles, import_profiles_status, settings, export_profiles, restore_state or backups_catalog" }, 400);
}

// Phase 0b (gaOA01 review R2, 2026-12-16; owner: admin changes must never interrupt live work): routes that mostly
// WAIT on GitHub or the runner do not hold the state lock for the whole request - a new agent's OAuth sign-in waits
// on that lock (up to 12 s). Their own KV changes take the lock only around the read-modify-write (logLocked,
// applySettings under withStateLock); the GitHub / runner calls run outside it.
const LOCK_FREE_PATHS = new Set(["/admin/api/listed", "/admin/api/runner-settings", "/admin/api/repos", "/admin/api/wake", "/admin/api/events"]);
const LOCK_FREE_FULLAPP = new Set(["run", "graphql", "accounts", "find", "schema", "count"]);
export async function adminLockFree(request, path) {
  if (request.method !== "POST") return false;
  // gaAA01 S1: only well-formed page requests can be lock-free (anything else takes the normal locked path, which
  // refuses it); the body is peeked only when it is small enough, never before these checks.
  if (request.headers.get("x-admin") !== "1" || !/json/.test(request.headers.get("content-type") || "")) return false;
  if (LOCK_FREE_PATHS.has(path)) return true;
  if (path !== "/admin/api/fullapp") return false;
  const len = Number(request.headers.get("content-length"));
  if (!Number.isFinite(len) || len <= 0 || len > 200000) return false;
  try { const b = await readBody(request.clone()); return !!b && typeof b.action === "string" && LOCK_FREE_FULLAPP.has(b.action); } catch { return false; }
}
async function eventsFlushRequest(request, path) {
  if (path !== "/admin/api/events" || !(await adminLockFree(request, path))) return false;
  const cl = request.headers.get("content-length");
  if (cl !== null && !(Number(cl) > 0 && Number(cl) <= 2000)) return false; // a flush request is a few bytes
  try { const t = await readCapped(request.clone().body,2000); if (t === null) return false; const b = JSON.parse(t); return !!b && b.action === "flush"; } catch { return false; }
}
// Offer a scrubbed receipt directly; do not save the admin KV document.
export function quotaEvent(env,reason){
  const s={log:[]};
  logEvent(s,'Cloudflare quota: '+reason);
  queueEvents(env,s);
}
// One receipt per Actions run attempt. Preserve the archive offer even
// when the interactive admin page is off, without enabling it.
export async function tunnelEvent(env,run,counts){
  const prefix=`E2E reads ${run}: `;
  const text=prefix+counts;
  if(text.length>2000)return false;
  await withStateLock(env,async e=>{
    const state=await e.STATE.get('admin','json');
    const s=state?.enabled ? state : {log:[]};
    if(s.log?.some(event=>event.what?.startsWith(prefix)))return;
    logEvent(s,text);
    if(state?.enabled)await saveState(e,s);
    else queueEvents(e,s);
  });
  return true;
}
export async function logLocked(env, text) {
  await withStateLock(env, async (e) => {
    const s2 = await e.STATE.get("admin", "json");
    if (s2 && s2.enabled) {
      // Only a validated overflow report may exceed the normal admin text limit.
      if(eventLimit(text)>2000){
        const entry={at:new Date().toISOString(),what:scrubEvent(text),id:newEventId()};
        s2.log=[entry,...(s2.log||[])].slice(0,LOG_MAX);
        notePending(s2,entry);
      }else logEvent(s2,text);
      await saveState(e, s2);
    }
  });
}
export async function handleAdmin(request, env, path, deps) {
  try {
    const notice={};
    const scope=Object.create(env);
    scope.__adminWrite = request.method !== 'GET' && request.method !== 'HEAD';
    scope[profileNotice]=notice;
    let closeFailed=false,priorWarning;
    const response=await dispatchAdmin(request,scope,path,{...deps,async checkE2eSave(...args){
      try { await deps.checkE2eSave?.(...args); }
      catch {
        // Join the existing single-put event path, not a second admin write.
        closeFailed=true;
        priorWarning=notice.warning;
        notice.warning=[priorWarning,'E2E policy saved; listener close not confirmed.'].filter(Boolean).join(' ');
      }
    }});
    if(notice.warning && !notice.logged){
      // Some routes (for example first-read seeding) have no admin put.
      const events={};
      logEvent(events,notice.warning);
      queueEvents(scope,events);
    }
    if(closeFailed)notice.warning=priorWarning;
    if(!notice.warning || !response.headers.get('content-type')?.includes('application/json'))return response;
    const body=await response.json();
    body.warning=body.warning && body.warning!==notice.warning ? `${body.warning}; ${notice.warning}` : notice.warning;
    if(path==='/admin/api/stop' && body.stopped)body.note=notice.warning;
    const headers=new Headers(response.headers);
    headers.delete('content-length');
    return new Response(JSON.stringify(body),{status:response.status,headers});
  }
  catch (error) {
    if (error instanceof GuardUnavailable) return j({error:'State lock unavailable. Please retry.', retryable:true},503);
    if (!(error instanceof AdminBodyError)) throw error;
    return error.message === 'too large' ? j({error:'admin body exceeds 2000000 bytes'},413) : j({error:'invalid JSON object'},400);
  }
}
async function dispatchAdmin(request, env, path, deps) {
  // Stop and Resume share a route. Only a confirmed Stop may run without a token.
  // Start one budget before reading the bounded body, including on KV-only policy deployments.
  if (path === '/admin/api/stop' && request.method === 'POST') {
    const deadline = Date.now() + 5000;
    const body = await readBody(request.clone());
    if (body.action === 'stop' && body.confirm === 'stop') env = Object.assign(Object.create(env), {__stopDeadline:deadline});
  }
  if (!hasWriter(env)) return adminAttempt(request,env,path,deps);
  // Each attempt gets its own request body, admin document and after-lock list.
  // Only an explicit pre-commit CAS refusal can trigger a replay.
  try {
    const response=await replayPolicy(env,attempt=>{
      const scope=attempt===3 ? Object.assign(Object.create(env),{__lastPolicyAttempt:true}) : env;
      return adminAttempt(request.clone(),scope,path,deps);
    });
    if (publishing(env) && response.ok && response.headers.get('content-type')?.includes('application/json')) {
      const body = await response.json();
      if (body.accepted === true) body.published = false;
      return j({...body,publish_pending:true,warning:'saved, not yet in force (publishing)'});
    }
    return response;
  } catch (e) {
    if (e instanceof PolicyError) return j({error:e.message},e.status);
    throw e;
  }
}
async function adminAttempt(request, env, path, deps) {
  // Fresh session check only under the lock: Book I/O cannot delay sign-ins.
  if (path.startsWith(policyPath)) {
    if (!policyOn(env)) return notFound();
    return handleAdminLocked(request, env, path, { ...deps, lockFree: true });
  }
  // G9-G12 step 2: every changing admin request (login, saves, restore, control) runs under the state lock
  if (request.method === "GET" || request.method === "HEAD") return handleAdminLocked(request, env, path, deps);
  // Phase 0b: slow page saves skip the state lock but stay in order with each other (lock "admin-slow", S3)
  // B5 (re-review of PR #435): "Write now" for the event files does not wait in line behind another slow save. Only
  // one write runs at a time anyway (the queue hands out one job); a second request joins that job and gets ITS
  // result. The login is checked against the newest admin doc as for every lock-free request.
  // 3e (mirror on only; off = this line is skipped and the path is an unknown route as before): the shadow preview
  // holds NO lock while the shadow object is asked - neither the state lock nor "admin-slow". Its login is checked
  // against the newest admin doc like every lock-free request (the state lock is held for that read only).
  if (timedAdminOn(env) && (path === TIMED_PREVIEW_PATH || path === TIMED_GRANTS_PATH || path === TIMED_FEATURE_PATH) && request.method === "POST") return handleAdminLocked(request, env, path, { ...deps, lockFree: true });
  if (path === '/admin/next-data/agent-review' && request.method === 'POST') return handleAdminLocked(request, env, path, { ...deps, lockFree: true });
  if(path==='/admin/api/log-writes' && request.method==='POST' && request.headers.get('x-log-flush')==='1')
    return handleAdminLocked(request,env,path,{...deps,lockFree:true});
  if (await eventsFlushRequest(request, path)) return handleAdminLocked(request, env, path, { ...deps, lockFree: true });
  if (await adminLockFree(request, path)) return withNamedLock(env, "admin-slow", () => handleAdminLocked(request, env, path, { ...deps, lockFree: true }));
  // Check login and the capped body before any external validation. Replay the
  // same request under lock for a fresh login, name, class and account check.
  if (path === '/admin/api/tokens' && request.method === 'POST') {
    const scope = Object.assign(Object.create(env),{__tokenPreflight:true});
    const prepared = await handleAdminLocked(request.clone(), scope, path, {...deps, prepareToken:true});
    if (prepared instanceof Response) return prepared;
    deps = {...deps, verifiedToken:prepared.verified};
  }
  const e2 = Object.create(env); e2.__afterLock = []; // work queued to run after the lock (S4: snapshot start)
  // Only a failed acquisition can enter reduction-only mode. Never replay a handler.
  let entered = false, res;
  try {
    res = await withStateLock(e2, e => {
      entered = true;
      return handleAdminLocked(request, e, path, deps);
    });
  } catch (error) {
    if (entered || !(error instanceof GuardUnavailable) || request.method !== 'POST' ||
        !['/admin/logout', '/admin/api/session', '/admin/control'].includes(path)) throw error;
    // Keep Origin, session, runner key and capped body checks in their original handlers.
    e2.__reduceOnly = true;
    res = await handleAdminLocked(request, e2, path, deps);
  }
  for (const f of e2.__afterLock) { try { await f(env); } catch {} }
  return res;
}
function foreignAdminWrite(request) {
  if (request.method === 'GET') return false;
  const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
  return (origin !== null && origin !== new URL(request.url).origin) ||
    (site !== null && site !== 'same-origin' && site !== 'none');
}
const originRefusal = () => j({error:'cross-origin admin request refused'},403);

async function handleAdminLocked(request, env, path, deps) {
  const { safeEqual, clientKeys, runnerKeyOk } = deps;
  if (!env.STATE) return notFound();
  if (path === "/admin/control" && request.method === "POST") return foreignAdminWrite(request) ? originRefusal() : control(request, env, runnerKeyOk, clientKeys, deps.onSettings, deps.checkE2eSave);

  // gaAA01 S2: a lock-free save still checks the login against the FRESH admin doc (a logout / page off seen at once)
  // B6: so does reading the event files (a GET that uses a GitHub credential): ONE read of the newest admin doc
  // decides (page on, timer, login) - no unlocked read before it. The lock is held for that read only.
  const fresh = deps.lockFree || (path === "/admin/api/events" && request.method === "GET");
  // piece 8d: for that GET only the READ is under the lock. A timer that ran out is handled after the lock was
  // given back, by main's unlocked steps - on main a GET never holds the state lock while the page is deleted.
  const s = fresh ? (deps.lockFree ? await withStateLock(env, (e) => loadState(e)) : await loadStateFresh(env)) : await loadState(env);
  if (!s) return notFound(); // admin page is off: look exactly like a missing route

  if (request.method === 'GET') {
    if(path==='/admin/assets/log-writes.js')return new Response(cardScript,{headers:{'content-type':'text/javascript; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}});
    if (path.startsWith('/admin/assets/')) return nextAsset(path) || notFound();
    if (path === '/admin/next' || path.startsWith('/admin/next/')) {
      return nextPage(await sessionOk(request, s), loginMode(s, env), randomHex(16), pageBuild(env),env.ADMIN_UI==='new',retirementDue(env));
    }
    // Keep main's bare route separate. The Worker normalizes trailing slashes
    // before dispatch; the admin handler itself does not alias /admin/.
    if (path === "/admin" && env.ADMIN_UI !== "new")
      return page(signingStatus(env), pageBuild(env), loginMode(s, env), 'overview', env.RULES_PREVIEW === 'on', policyOn(env), followOn(env));
    const match = /^\/admin(\/classic)?(?:\/([a-z]+)\/?)?$/.exec(path);
    const view = match?.[2] || 'overview';
    if (match && VIEW_NAMES.includes(view)) {
      const current = new URL(request.url);
      if (!match[1] && env.ADMIN_UI === 'new') {
        // The one-time manifest callback must still be consumed by the classic page.
        const callback = view==='apps' && current.searchParams.has('code') && current.searchParams.has('state');
        const target = callback ? '/admin/classic/apps' : ADMIN_BOOKMARKS[view];
        return new Response(null,{status:302,headers:{location:target+current.search,'cache-control':'no-store','referrer-policy':'no-referrer'}});
      }
      return page(signingStatus(env),pageBuild(env),loginMode(s,env),view,env.RULES_PREVIEW==='on',policyOn(env),followOn(env),
        inboxOn(env),env.PC_PROVIDER==='on',match[1]?'/admin/classic':'/admin',env.ADMIN_UI==='new');
    }
  }

  // Every other admin route takes JSON + a custom header (CSRF guard on top of the SameSite=Strict cookie).
  if (request.method !== "GET" && (request.headers.get("x-admin") !== "1" || !/json/.test(request.headers.get("content-type") || ""))) {
    return j({ error: "bad request" }, 400);
  }

  if (path === "/admin/login" && request.method === "POST") {
    if (foreignAdminWrite(request)) return originRefusal();
    // G11: per address (+ a high all-addresses limit), in the AuthGuard object: a stranger can't lock the owner out
    const ip = clientIp(request);
    const lock = await guard.check(env, "admin", ip);
    const limited = () => j({ error: 'too many failed logins; try again later', retry_after_s: Math.max(1, Math.ceil(lock.retry_ms / 1000)) }, 429);
    if (lock.locked && (!lock.all || !lock.trusted)) return limited();
    const b = await readBody(request);
    const mode = loginMode(s, env);
    const c = await checkCreds(env, s, b.passcode, b.password, safeEqual, mode);
    if (!c.ok) {
      await guard.fail(env, "admin", ip);
      // AuthGuard owns the counters; never rewrite the admin document on refusal.
      if (lock.all) return limited();
      return j({ error: c.reason || (mode === "both" ? "passcode and master password are both required" : "wrong passcode / password") }, 401);
    }
    const token = randomHex(32);
    const now = Date.now();
    s.sessions = [...(s.sessions || []).filter((x) => x.exp > now), { h: await sha256hex(token), exp: now + sessionMinutes(env) * 60000 }].slice(-5);
    logEvent(s, `login ok (${[c.passOk && "passcode", c.pwOk && "master password"].filter(Boolean).join(" + ")})`);
    await saveState(env, s);
    await guard.success(env, 'admin', ip);
    return j({ ok: true }, 200, { "set-cookie": sessionCookie(token, sessionMinutes(env) * 60) });
  }

  if (!(await sessionOk(request, s))) return j({ error: "login required" }, 401);
  if (foreignAdminWrite(request)) return originRefusal();
  if (path === '/admin/next-data/quota' && request.method === 'GET') return j({ cloudflare: cachedQuota(env) });
  if (request.method === 'GET' && path === '/admin/api/home') return j({...await home(env, s, clientKeys, scrubEvent),...(followOn(env)?{policyFollow:true}:{})});
  if (request.method === 'GET' && path === '/admin/api/quota') return j({cloudflare:await homeQuota(env)});
  // Validate once before handlers with their own catch blocks (including logout).
  let postBody = null;
  if (request.method === 'POST') {
    try { postBody = await readBody(request); }
    catch (error) {
      if (path === '/admin/next-data/agent-review' && error instanceof AdminBodyError && error.message !== 'too large') return j({ error: 'Invalid JSON object' }, 400);
      // These handlers own the shadow_only response. Null is invalid for all
      // three; keep size failures as 413 and never substitute an empty save.
      if (!(error instanceof AdminBodyError) || error.message === 'too large' || !timedAdminOn(env) ||
          ![TIMED_PREVIEW_PATH, TIMED_GRANTS_PATH, TIMED_FEATURE_PATH].includes(path)) throw error;
    }
  }
  if(path==='/admin/api/log-writes'){
    if(request.method==='GET'){
      const saved=await env.STATE.get(logKey);
      let values,reset=false;
      try{values=logConfig(saved==null?{}:JSON.parse(saved))}
      catch{values=logConfig();reset=true}
      return j({values,...(reset?{reset:true}:{}),fields:logFields,live:await deps.logRunners(env,false)});
    }
    if(request.method!=='POST')return notFound();
    if(deps.lockFree && postBody?.action==='flush'){
      await logLocked(env,'Log writes: owner requested Flush now');
      const live=await deps.logRunners(env,true);
      return j({live,message:!live.length?'No reporting runner online.':live.every(x=>!x.journal_pending)?'Flush complete.':'Records remain queued for retry.'});
    }
    if(deps.lockFree || postBody?.action!=='save' || !postBody.values ||
       Object.keys(postBody.values).length!==Object.keys(logFields).length)return j({error:'Expected all log settings.'},400);
    let values;
    try {values=logConfig(postBody.values)}catch(e){return j({error:e.message},400)}
    await env.STATE.put(logKey,JSON.stringify(values));
    logEvent(s,'Log writes: owner updated settings');
    await saveState(env,s);
    return j({ok:true,values});
  }
  if (path === '/admin/next-data/settings' && request.method === 'POST') {
    const choice = postBody?.ADMIN_UI;
    if (!SETTING_RULES.ADMIN_UI(choice) || Object.keys(postBody).length !== 1)
      return j({error:'Choose classic or new.'},400);
    const saved = await applySettings(env,{ADMIN_UI:choice},'admin page',deps.onSettings,{uiOnly:true});
    if (saved.error) return j({error:saved.error},saved.saved?503:400);
    return j({ok:true,ADMIN_UI:saved.applied.ADMIN_UI});
  }
  // Advisory only. The existing connection POST still owns validation, stale checks and history.
  if (path === '/admin/next-data/agent-review') {
    const defaults = profileFor({ connections: {} }, '', env);
    if (request.method === 'GET') return j({ defaults });
    if (request.method !== 'POST') return notFound();
    if (!postBody || typeof postBody !== 'object' || Array.isArray(postBody)) return j({ error: 'Invalid preview' }, 400);
    if(hasTimedTrustFields(postBody))return j({error:"Server-owned fields are not accepted"},400);
    const { id, base, profile } = postBody;
    if (!/^[a-f0-9]{16}$/.test(id) || !base || !profile || typeof profile !== 'object') return j({ error: 'Invalid preview' }, 400);
    const data = await loadProfiles(env);
    const current = profileFor(data, id, env);
    const fullAppOn = !!normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, 'json')).on;
    const assessment = assessChange('connection.save', base, profile, {
      tiers: TIERS, now: Date.now(), defaultTier: defaults.tier, oauth: /^OAuth: /.test(current.label), fullAppOn
    });
    const invalid = parseWorkflowWrites(profile.workflow_writes) === undefined || parseExtraTokens(profile.extra_tokens) === undefined ||
      parseTokenAccess(profile.token_access) === undefined || parseFullAppPolicy(profile.full_app) === undefined ||
      parseIdleDays(profile.oauth_idle_days) === undefined || tokenAccessProblem(profile);
    return j({ current, row_rev:await connectionRevision(data,id), stored: Object.hasOwn(data.connections, id), after: normalizeProfile(profile, current.tier), assessment, invalid: !!invalid,
      ...(overWildcardLimit(profile.full_app)?{invalidReason:APP_PATTERN_ERROR}:{}) });
  }
  if (path === '/admin/manifest-post' && request.method === 'GET') return manifestHandoff();
  if(path==='/admin/api/pc-fallback') {
    if(env.PC_PROVIDER!=='on')return notFound();
    return fallbackAdmin(env,request.method,request.method==='POST'?postBody:null,j);
  }
  if((path==='/admin/api/wake'||path==='/admin/api/handover') && await blocked(env))
    return j({error:'PC offline. Actions fallback is OFF.'},409);

  if (path === '/admin/api/pc-inbox') {
    const result=await inboxAdmin(env,request,request.method==='POST'?postBody:null,
      async text=>{logEvent(s,text);await saveState(env,s);},sha256hex,async()=>{
        const vars=await getRepoVariables(env,['PC_INBOX_REPO','LOG_KEEP_REPO']);
        return vars.error?null:registry(vars.values).pc_inbox.repo;
      });
    return result?j(result.data,result.status):notFound();
  }

  if (path === '/admin/api/session' && ['GET','POST'].includes(request.method)) {
    const token = cookieOf(request), hash = await sha256hex(token);
    const current = s.sessions.find(row => row.h === hash);
    const minutes = sessionMinutes(env), now = Date.now();
    const end = Date.parse(s.expires_at) || Infinity;
    const info = () => ({minutes, now, exp:Math.min(current.exp,end)});
    if (request.method === 'GET') return j(info());
    if (env.__reduceOnly && postBody.action !== 'everywhere') throw new GuardUnavailable();
    if (postBody.action === 'stay') {
      if (current.exp <= now || end <= now) return j({error:'login required'},401);
      current.exp = Math.min(end,now + minutes * 60000);
      await saveState(env,s);
      return j(info(),200,{'set-cookie':sessionCookie(token,Math.ceil((current.exp-now)/1000))});
    }
    if (postBody.action === 'everywhere') {
      s.sessions = [];
      logEvent(s,'All admin sessions ended');
      await saveState(env,s);
      return j({ok:true},200,{'set-cookie':sessionCookie('',0)});
    }
    if (postBody.action !== 'length' || !Number.isInteger(postBody.minutes)) return j({error:'invalid session action'},400);
    const result = await applySettings(env,{admin_session_minutes:postBody.minutes},'admin page',deps.onSettings,{quotaOnly:true});
    if (result.saved && result.error) return j({error:result.error,saved:true,snapshot:result.snapshot},503);
    return result.error ? j({error:result.error},400) : j({...info(),minutes:postBody.minutes});
  }
  if (path === '/admin/api/stop-scope' && request.method === 'POST') {
    const {commands,code} = postBody;
    if (typeof commands !== 'boolean' || typeof code !== 'boolean') return j({error:'invalid scope'},400);
    const result = await applySettings(env,{admin_stop_commands:commands?'on':'off',admin_stop_code:code?'on':'off'},'admin page',deps.onSettings,{quotaOnly:true});
    if (result.saved && result.error) return j({error:result.error,saved:true,snapshot:result.snapshot},503);
    return result.error ? j({error:result.error},400) : j({commands,code});
  }
  if (path === "/admin/logout" && request.method === "POST") {
    const h = await sha256hex(cookieOf(request));
    s.sessions = (s.sessions || []).filter((x) => x.h !== h);
    await saveState(env, s);
    return j({ ok: true }, 200, { "set-cookie": "gm_admin=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
  }

  if (path.startsWith(policyPath)) {
    const action = path.slice(policyPath.length);
    if (request.method==='POST' && followOn(env) && ['reviews','download'].includes(action)) {
      try { return await policyArchive(env,action,postBody); }
      catch { return j({error:'Archived policy unavailable or could not be verified.'},503); }
    }
    if (request.method==='POST' && followOn(env) && ['mode','retry','reseed','clear','clear-stop','reconcile'].includes(action)) {
      try {
        const result=await policyControl(env,action,postBody,clientKeys);
        if (result.ok) await logLocked(env, `policy ${action} revision ${result.revision ?? await policyRevision(env)}`).catch(() => {});
        return j(result,result.ok?200:409);
      } catch { return j({error:'Policy store unavailable. Compare copies again.'},503); }
    }
    if (action==='seed' && followOn(env)) return notFound();
    if (!(request.method === 'GET' && ['status','digests'].includes(action)) &&
        !(request.method === 'POST' && action === 'seed')) return notFound();
    try { return j(await policyResponse(env, action, clientKeys)); }
    catch { return j({ error: 'Policy comparison unavailable. KV permissions are unchanged.' }, 503); }
  }

  if (env.RULES_PREVIEW === 'on' && path === '/admin/api/rules_preview' && request.method === 'POST') {
    try { return j(rulesPreview(await loadProfiles(env), env, postBody)); }
    catch { return j({ error: 'Invalid rules document or unavailable profiles' }, 400); }
  }

  // 3e: shadow-only diagnostics, after the same login checks as every admin API. Mirror off: not matched, so the
  // paths fall through to the same "not found" as any unknown admin route. No lock is held here (GET: none; the
  // preview POST was routed lock-free above).
  if (timedAdminOn(env) && path === TIMED_STATUS_PATH && request.method === "GET") return timedStatus(env);
  if (timedAdminOn(env) && path === TIMED_PREVIEW_PATH && request.method === "POST") return timedPreview(env, postBody);
  // 3e-2: shadow-only grant commands (start / extend / end). Answered after the object committed; classic is not touched.
  if (timedAdminOn(env) && path === TIMED_GRANTS_PATH && request.method === "POST") return timedGrants(env, postBody, logLocked);
  // 3e-3: the shadow's own feature switch (default off). Shadow only: no classic right is touched.
  if (timedAdminOn(env) && path === TIMED_FEATURE_PATH && request.method === "POST") return timedFeature(env, postBody, logLocked);

  if (path === "/admin/api/connection" && request.method === "GET") {
    const query = new URL(request.url).searchParams;
    const id = query.get("id");
    // Reuse the classic projection, but never seed missing keys on a read.
    const { rows, paused } = await connectionsView(env, clientKeys, await loadProfiles(env));
    const summary = row => ({
      id: row.id, present: row.present, oauth: !!row.oauth, stored: row.stored,
      stopped: !!paused?.ids?.includes(row.id), last_used: row.idle?.last_used ?? null,
      profile: { label: row.profile.label, tier: row.profile.tier, enabled: row.profile.enabled,
        repos: row.profile.repos, expires_at: row.profile.expires_at }
    });
    if (id === null && query.get("list") === "1") return j({ rows: rows.map(summary) });
    const row = rows.find(item => item.id === id);
    if (!row) return j({ error: "Agent not found" }, 404);
    // Old history records may carry unrecognized fields. Never spread them.
    return j({ ...summary(row), profile: row.profile, row_rev:row.row_rev,
      history: row.history.map(({ at, reason, profile }) => ({
        at: typeof at === "string" ? at : null, reason: scrubEvent(reason || ""), profile: normalizeProfile(profile)
      })) });
  }

  if (path === "/admin/api/state" && request.method === "GET") {
    return j({
      mode: loginMode(s, env), mode_source: s.mode ? "page" : (env.ADMIN_LOGIN_MODE ? "ADMIN_LOGIN_MODE" : "default"),
      master_password_set: !!env.ADMIN_MASTER_PASSWORD, enabled_at: s.enabled_at, expires_at: s.expires_at,
      tiers: TIERS, default_tier: profileFor({ connections: {} }, "", env).tier,
      profiles_enforced: String(env.PROFILES || "on").toLowerCase() !== "off",
      listed: { value: parseListed(env.LISTED_TOOLS).value ?? "", names: listedExtras(env), defaults: DEFAULT_LISTED },
      // B4: time and text only, cleaned again on the way out (lines logged by an older version); ids stay inside
      ...(await connectionsView(env, clientKeys)), log: (s.log || []).map((e) => ({ at: e && e.at, what: scrubEvent(e && e.what) })),
    });
  }

  // #154: choices for the pick-or-type list fields. Repositories come from GitHub (the main token, newest pushed
  // first, at most 300), kept in memory for 5 minutes; tool names from the runner's last tools/list (KV "tools").
  if (path === "/admin/api/suggest" && request.method === "GET") return j(await suggestions(env));

  if (path === '/admin/api/quota-settings' && request.method === 'POST') {
    const keys = Object.keys(quotaRules);
    if (!keys.every(k => typeof postBody?.[k] === 'string') || Object.keys(postBody).length !== keys.length)
      return j({error:'Expected saver, saver percent and alert percents.'}, 400);
    const result = await applySettings(env, postBody, 'admin page', deps.onSettings, {quotaOnly:true});
    if (result.saved && result.error) return j({error:result.error,saved:true,snapshot:result.snapshot},503);
    return result.error ? j({error:result.error},400) : j({ok:true,snapshot:result.snapshot});
  }

  if (path === "/admin/api/listed" && request.method === "POST") {
    // "Tools listed directly" (prefix listing). Applied at once (KV) AND written to the repo variable LISTED_TOOLS so a
    // later worker-settings run / deploy keeps it. Body: { value: "" | "none" | "a,b,c" }.
    const b = postBody;
    // Phase 0 (2026-12-16): a body WITHOUT value is a mistake, not "back to default" (it used to reset LISTED_TOOLS + the repo variable)
    if (!Object.prototype.hasOwnProperty.call(b || {}, "value")) return j({ error: 'value is required: "" (default), "none" or tool names' }, 400);
    const p = parseListed(b.value);
    if (p.error) return j({ error: p.error }, 400);
    const r = await withStateLock(env, (e) => applySettings(e, { LISTED_TOOLS: p.value }, "admin page", deps.onSettings, { defer: true }));
    if (r.error) return j({ error: r.error }, 400);
    if (r.snapshot === "pending") r.snapshot = await snapshotTick(env);
    const variable = await setRepoVariable(env, "LISTED_TOOLS", p.value);
    await logLocked(env, `tools listed directly: ${p.value || "default"} (repo variable ${variable})`);
    return j({ ok: true, value: p.value, names: p.names, variable, snapshot: r.snapshot,
      ...(variable.startsWith("error") ? { warning: "applied now, but the repo variable LISTED_TOOLS was not updated: the next worker-settings run or deploy will put back its value" } : {}) });
  }

  if (path === "/admin/api/runner-settings" && request.method === "GET") {
    // Runner settings (#79): repo variables the runner reads when it STARTS. Shown with their rules.
    // 3d: the timed-mirror row is listed only while the mirror is on (off: RUNNER_SETTINGS itself, as before 3d).
    const T = settingsTable(mirrorOn(env)), NAMES = T === RUNNER_SETTINGS ? RUNNER_SETTING_NAMES : Object.keys(T);
    const r = await getRepoVariables(env, NAMES);
    return j({ settings: NAMES.map((name) => ({ name, value: r.values[name] ?? "", default: T[name].def,
      lo: T[name].lo, hi: T[name].hi, unit: T[name].unit, help: T[name].help,
      scope: T[name].scope || "runner", off_ok: T[name].off !== undefined, group: T[name].group || "" })),
      ...(r.error ? { error: `could not read the repo variables: ${r.error}` } : {}) });
  }

  if (path === "/admin/api/runner-settings" && request.method === "POST") {
    // Body: { values: { UPLOAD_MAX_OPEN: "500" | "off" | "" (= default, variable deleted), ... } }. ALL values are checked
    // first; one bad value = nothing written. Only the repo variables change: the runner reads them at its next start.
    const b = postBody;
    const given = b && typeof b.values === "object" && b.values ? b.values : {};
    const names = Object.keys(given);
    if (!names.length) return j({ error: "values: give at least one runner setting" }, 400);
    const canon = {};
    const T = settingsTable(mirrorOn(env)); // 3d: + the timed-mirror row only while the mirror is on
    for (const name of names) {
      if (!Object.hasOwn(T, name)) return j({ error: `${name}: not a runner setting (known: ${Object.keys(T).join(", ")})` }, 400);
      const c = canonicalRunnerSetting(name, given[name], T);
      if (c.error) return j({ error: c.error }, 400);
      canon[name] = c.value;
    }
    const results = {};
    for (const name of names) results[name] = await setRepoVariable(env, name, canon[name]);
    // Worker-scoped rows (MCP_MAX_BODY_MB) also apply at once, like LISTED_TOOLS: KV now, repo variable for later.
    const now = names.filter((n) => T[n].scope === "worker");
    let appliedNow = null;
    if (now.length) {
      const a = await withStateLock(env, (e) => applySettings(e, Object.fromEntries(now.map((n) => [n, canon[n]])), "admin page", deps.onSettings, { defer: true }));
      if (a.snapshot === "pending") a.snapshot = await snapshotTick(env);
      appliedNow = a.error ? `error: ${a.error}` : now;
    }
    const failed = names.filter((n) => results[n].startsWith("error"));
    await logLocked(env, `runner settings: ${names.map((n) => `${n}=${canon[n] || "default"} (${results[n]})`).join(", ")}`);
    return j({ ok: failed.length === 0, values: canon, variables: results,
      applied_now: appliedNow,
      note: "runner settings: the runner reads these when it starts (a running runner keeps its old values until it stops or is restarted); Worker settings (scope worker) apply at once",
      ...(failed.length ? { warning: `not saved: ${failed.join(", ")}` } : {}) }, failed.length ? 502 : 200,
      Object.hasOwn(canon, 'MCP_MAX_BODY_MB') ? {
        'x-mcp-cap-warning': 'The Worker limit applies immediately on successful save. Restart the runner to pick up the saved limit. Check RUNNER_MCP_MAX_BYTES: an explicit override can still reject larger calls with HTTP 413.'
      } : {});
  }

  if (path === "/admin/api/repos" && request.method === "GET") {
    // 2026-12-13 (owner: "changing of repos 1-3 clicks away"): the repositories the server writes on its own.
    const [vars, rc, sec, live] = await Promise.all([
      getRepoVariables(env, storageNames), listRepos(env), secretPlaces(env, "AUDIT_LOG_REPO"),
      deps.runnerLive ? deps.runnerLive(env).catch(() => null) : null,
    ]);
    const auditNow = live?.storage?.roles?.audit?.repo || live?.storage?.repos?.find(r=>r.roles?.some(x=>x==='audit'||x==='audit log'))?.repo || '';
    const used = REPO_SETTING_NAMES.map((n) => vars.values[n]).filter(Boolean);
    const storage=storageRows(env,vars.values,live,sec.at.length?auditNow:'');
    if(inboxOn(env)) {
      const row=storage.find(x=>x.role==='pc_inbox');
      row.archive_access=vars.error?'role_unavailable':await archiveAccess(env,row.current);
    }
    return j({
      pending_plan:env.WAKE_LOCK?await storageCommand(env)({op:'inspect'}).catch(()=>null):null,
      settings: REPO_SETTING_NAMES.map((name) => ({ name, value: vars.values[name] ?? "", label: REPO_SETTINGS[name].label, help: REPO_SETTINGS[name].help,
        list: !!REPO_SETTINGS[name].list, off: !!REPO_SETTINGS[name].off })),
      audit_in_use: auditNow, audit_secret: sec.at.map((x) => x.where),
      storage,
      choices: repoOptions(rc.repos.filter((r) => !r.endsWith("/*")), used), choices_error: rc.error || null,
      ...(vars.error ? { error: `could not read the repo variables: ${vars.error}` } : {}),
    });
  }
  if (path === "/admin/api/repos" && request.method === "POST") {
    // Body: { name, value, drop_secret?: true }. One setting per save. A repository must exist and be writable with the
    // main token. AUDIT_LOG_REPO: the one used until now moves to AUDIT_LOG_REPOS_OLD (still read by the Usage page).
    const b = postBody;
    const name = String((b && b.name) || "");
    if(b?.action==='resolve'||b?.action==='clear') {
      if(!env.WAKE_LOCK)return j({error:'Storage lock unavailable'},503);
      const answer=await recoverStorage(env,deps.storageCall,b);
      return j(answer,answer.ok?200:409);
    }
    if(b?.action==='rotate') {
      if(env.PC_PROVIDER==='on')return j({error:pcRotationReason},409);
      if(b.confirm!=='rotate' || !Object.hasOwn(roles,b.role) || !validRepo(b.repo))
        return j({error:'Confirm the selected storage role and repository.'},400);
      const current=await getRepoVariables(env,storageNames);
      const row=storageRows(env,current.values,null,'').find(x=>x.role===b.role);
      if(current.error || !eq(row.current,b.repo))return j({error:'Repository changed. Refresh first.'},409);
      const ok=await deps.storageCall?.(env,'rotate',row.role,row.current).catch(()=>false);
      if(!ok)return j({error:'Rotation not confirmed. Refresh and check runner status and permissions.'},409);
      return j({ok:true});
    }
    // Phase 0b (gaOA01 R8): no "value" key = a mistake, not "back to default" (that deleted the repo variable)
    if (!Object.prototype.hasOwnProperty.call(b || {}, "value")) return j({ error: 'value is required ("" = default)' }, 400);
    const c = canonicalRepoSetting(name, b && b.value);
    if (c.error) return j({ error: c.error }, 400);
    if (c.value && c.value !== "off" && !REPO_SETTINGS[name].list) {
      const why = await repoWritable(env, c.value, !!REPO_SETTINGS[name].private);
      if (why) return j({ error: why }, 400);
    }
    const lock=env.WAKE_LOCK?.get(env.WAKE_LOCK.idFromName('storage-rollover'));
    const command=async body=>(await lock.fetch('https://lock/storage',{method:'POST',body:JSON.stringify(body)})).json();
    let saved;
    if(lock)await recoverStorage(env,deps.storageCall);
    const lease=lock && (await command({op:'manual'})).lease;
    if(lock && !lease)return j({error:'A storage change is pending. Refresh first.'},409);
    try {
    const vars = await getRepoVariables(env, [...storageNames,'AUDIT_LOG_BRANCH']);
    if (vars.error) return j({ error: `could not read the repo variables: ${vars.error}` }, 502);
    const results = {};
    const role=Object.keys(roles).find(k=>roles[k]===name);
    if(role && role!=='audit') {
      const values=withOwner(env,vars.values);
      const before=registry(values)[role],after=registry({...values,[name]:c.value})[role];
      const key=historyKey(role);
      const previous=vars.values[key]||'';
      const old=unique([before.repo,...before.old]).filter(r=>!eq(r,after.repo)).join(',');
      if(old!==previous) {
        results[key]=await setRepoVariable(env,key,old);
        if(results[key].startsWith('error'))return j({error:'History was not saved; repository unchanged.'},502);
      }
    }
    if (name === "AUDIT_LOG_REPO" && c.value) {
      const live = deps.runnerLive ? await deps.runnerLive(env).catch(() => null) : null;
      const inUse = live?.storage?.roles?.audit?.repo || live?.storage?.repos?.find(r=>r.roles?.some(x=>x==='audit'||x==='audit log'))?.repo || '';
      const prev = vars.values.AUDIT_LOG_REPO || inUse;
      if (prev && !eq(prev,c.value)) {
        if (!validRepo(prev)) return j({error:'Invalid previous audit repository.'},400);
        let branch = configuredAuditBranch(vars.values.AUDIT_LOG_BRANCH ?? env.AUDIT_LOG_BRANCH);
        if (!branch) {
          try {
            const res = await fetch(`https://api.github.com/repos/${prev}`, { headers: {
              authorization: ['Bearer', env.MCP_GH_PAT].join(' '), accept: 'application/vnd.github+json', 'user-agent': 'custom-github-mcp'
            }, signal: AbortSignal.timeout(10000) });
            if (res.ok) branch = (await res.json()).default_branch;
          } catch {}
          if (!branch) return j({error:'Cannot determine the previous audit branch; repository unchanged.'},502);
        }
        const o = rolledOver(vars.values.AUDIT_LOG_REPOS_OLD || "", prev, c.value, branch);
        if (o.error) return j({ error: o.error }, 400);
        results.AUDIT_LOG_REPOS_OLD = await setRepoVariable(env, "AUDIT_LOG_REPOS_OLD", o.value);
        if(results.AUDIT_LOG_REPOS_OLD.startsWith('error'))return j({error:'History was not saved; repository unchanged.'},502);
      }
    }
    results[name] = await setRepoVariable(env, name, c.value);
    if(!results[name].startsWith('error'))saved=name;
    if(role && results[name].startsWith('error') && results[historyKey(role)])
      results[historyKey(role)]=await setRepoVariable(env,historyKey(role),vars.values[historyKey(role)]||'');
    let dropped = [];
    if (name === "AUDIT_LOG_REPO" && b && b.drop_secret === true && !results[name].startsWith("error")) {
      const sec = await secretPlaces(env, "AUDIT_LOG_REPO");
      for (const x of sec.at) {
        try {
          const r = await fetch(x.url, { method: "DELETE", headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" }, signal: AbortSignal.timeout(10000) });
          try { await r.body?.cancel(); } catch {}
          dropped.push(`${x.where}: ${r.status === 204 ? "deleted" : `GitHub answered ${r.status}`}`);
        } catch { dropped.push(`${x.where}: no answer`); }
      }
    }
    const failed = Object.keys(results).filter((k) => results[k].startsWith("error"));
    await logLocked(env, `repos: ${Object.entries(results).map(([k, v]) => `${k}=${k === name ? (c.value || "default") : "rollover"} (${v})`).join(", ")}${dropped.length ? `; secret ${dropped.join(", ")}` : ""}`);
    return j({ ok: failed.length === 0, value: c.value, variables: results, ...(dropped.length ? { secret: dropped } : {}),
      note: "the runner reads these when it starts: press Hand over now (Status) to use the new repository at once",
      ...(failed.length ? { warning: `not saved: ${failed.join(", ")}` } : {}) }, failed.length ? 502 : 200);
    } finally { if(lease)await command({op:'unlock',lease,saved}); }
  }

  if (path === "/admin/api/connection" && request.method === "POST") {
    const b = postBody;
    if(hasTimedTrustFields(b))return j({error:"Server-owned fields are not accepted"},400);
    if (!/^[a-f0-9]{16}$/.test(String(b.id || ""))) return j({ error: "id must be a 16-hex connection id" }, 400);
    // Check both preconditions before seeding or touching stored policy.
    if (!b.restore && !b.dismiss_restore && (b.reset || b.profile)) {
      if (b.base === undefined) return j({error:'base required (reload the admin page)'},400);
      if (!b.base || typeof b.base !== 'object' || Array.isArray(b.base)) return j({error:'Invalid connection baseline'},400);
      if (b.page_build !== pageBuild(env)) return j({error:'page outdated - reload',code:'page_outdated'},409);
    }
    // gaAA01 N5: refuse a profile-less save BEFORE anything is written (seeding below can write)
    if (!b.reset && !b.restore && !b.dismiss_restore && (!b.profile || typeof b.profile !== "object" || Array.isArray(b.profile))) return j({ error: "profile (object) is required; to reset send reset: true" }, 400);
    const data = (await seedExistingKeys(env, clientKeys(env))).data;
    // #141: the version this request replaces (effective profile) goes into data.history when it really changes.
    const before = profileFor(data, b.id, env);
    const wasStored = !!data.connections[b.id];
    if (b.restore || b.dismiss_restore) {
      // OAuth reconnect: copy (restore) or stop offering (dismiss) the permissions of an earlier sign-in of the same app.
      const r = b.restore ? applyRestore(data, b.id, env) : dismissRestore(data, b.id);
      if (r.error) return j({ error: r.error }, 409);
      if (b.restore) pushHistory(data, b.id, before, profileFor(data, b.id, env), { reason: "before restore", stored: wasStored });
      logEvent(s, b.restore ? `connection ${b.id} restored from ${r.restored.from}: tier=${data.connections[b.id].tier}` : `connection ${b.id}: restore offer dismissed`);
      await policyTxn(env, "reconnect", data);
      if(b.restore)await deps.checkE2eSave?.(env,data,[b.id]);
      await saveState(env, s);
      const snapshot = b.restore ? await requestSnapshot(env, "admin page: permissions restored") : "unchanged";
      return j({ ok: true, profile: data.connections[b.id], snapshot });
    }
    // #138 edit-conflict guard: the page sends the profile it showed (base). If the stored one differs (another tab,
    // an emergency stop, a PROFILES_CONFIG deploy, an OAuth restore), refuse instead of silently overwriting it.
    {
      const original=normalizeProfile(b.base,before.tier);
      const changed=Object.keys(before).filter(k=>JSON.stringify(original[k])!==JSON.stringify(before[k]));
      // Older API clients supply the complete base instead of an opaque token.
      // Both checks must pass when both are supplied.
      const rev=await connectionRevision(data,b.id);
      if (changed.length || (b.expected_row_rev!==undefined && b.expected_row_rev!==rev) ||
          (b.base_rev!==undefined && b.base_rev!==rev))
        return j({error:'This connection changed. Reload or review the differences before saving.',code:'stale',current:before,row_rev:rev,changed},409);
    }
    if (b.reset) {
      const keep = await resetRow(env, data, b.id); // G13: a live OAuth sign-in stays listed (and reachable by the stop)
      if (keep) { data.connections[b.id] = keep; logEvent(s, `connection ${b.id} reset to default permissions (${keep.tier}); its sign-in is still live, so the row stays`); }
      else { delete data.connections[b.id]; logEvent(s, `connection ${b.id} reset to default`); }
    }
    else {
      // Phase 0b (gaOA01 R8): a save without a profile used to replace every stored field with the defaults;
      // resetting is { reset: true } (above)
      if (!b.profile || typeof b.profile !== "object" || Array.isArray(b.profile)) return j({ error: "profile (object) is required; to reset send reset: true" }, 400);
      const p = b.profile;
      if (p.tier !== undefined && !TIERS.includes(p.tier)) return j({ error: `tier must be one of ${TIERS.join(", ")}` }, 400);
      if (p.expires_at && !Number.isFinite(Date.parse(p.expires_at))) return j({ error: "expires_at must be an ISO date or empty" }, 400);
      if (parseIdleDays(p.oauth_idle_days) === undefined) return j({ error: `oauth_idle_days must be empty (default 30), off, or 1..${OAUTH_IDLE_DAYS_MAX}` }, 400);
      if (parseWorkflowWrites(p.workflow_writes) === undefined) return j({ error: "workflow_writes must be off, on, or a list of owner/repo to include and !owner/repo to exclude (* wildcards allowed), e.g. \"on, !me/prod\"" }, 400);
      if (parseExtraTokens(p.extra_tokens) === undefined) return j({ error: "extra_tokens must be default, all, none, or a list of extra token names" }, 400);
      if (parseTokenChoice(p.token_choice) === undefined) return j({ error: "token_choice must be auto, user or reserve" }, 400);
      if (parseTokenAccess(p.token_access) === undefined) return j({ error: "GitHub tokens it may use: default, or a list of main, reserve and extra token names (to block everything, switch the connection off)" }, 400);
      { const tp = tokenAccessProblem(p); if (tp) return j({ error: tp }, 400); }
      if (overWildcardLimit(p.full_app)) return j({error:APP_PATTERN_ERROR},400);
      if (parseFullAppPolicy(p.full_app) === undefined) return j({ error: "App commands: off, or a risk level 1-5 optionally followed by +pattern (allow) / -pattern (deny), e.g. \"3 +perm:issues -delete-*\"" }, 400);
      data.connections[b.id] = normalizeProfile(p, profileFor(data, b.id, env).tier);
      const idl = data.connections[b.id].oauth_idle_days;
      const wfw = data.connections[b.id].workflow_writes;
      logEvent(s, `connection ${b.id} set: tier=${data.connections[b.id].tier}${data.connections[b.id].enabled ? "" : " (disabled)"}${idl === null ? "" : idl === 0 ? ", sign-in idle limit off" : `, sign-in idle limit ${idl} d`}${wfw === "off" ? "" : `, workflow writes ${Array.isArray(wfw) ? wfw.join(" ") : wfw}`}${data.connections[b.id].token_choice === "auto" ? "" : `, GitHub identity pinned to ${data.connections[b.id].token_choice}`}${Array.isArray(data.connections[b.id].token_access) ? `, GitHub tokens ${data.connections[b.id].token_access.join(" ")}` : ""}`);
    }
    pushHistory(data, b.id, before, profileFor(data, b.id, env), { reason: b.reset ? "before reset" : b.from_history ? `before loading the version of ${String(b.from_history).slice(0, 24)}` : "before save", stored: wasStored });
    await policyTxn(env, "connection", data);
    await deps.checkE2eSave?.(env,data,[b.id]);
    if (b.reset) noteLifecycle(env, { kind: "reset", id: b.id, live: !!data.connections[b.id], at: data.updated_at }); // 3d: committed reset, at the document's own version
    // An OAuth sign-in gets its new idle limit at once (not only at its next token refresh).
    let idle = null;
    try { idle = await applyIdleLimit(env, data, b.id); } catch {}
    await saveState(env, s);
    const snapshot = await requestSnapshot(env, b.reset ? "admin page: connection reset" : "admin page: connection saved");
    // Phase 2 (owner: never refuse, only inform): the same assessment the page showed, as an additive warnings list
    let warnings = [];
    try {
      // R8 (gaOA01): the same context the page passes: OAuth row?, server App-commands switch, real default tier
      let fullAppOn;
      try { fullAppOn = !!normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null)).on; } catch {}
      const actx = { tiers: TIERS, now: Date.now(), defaultTier: profileFor({ connections: {} }, "", env).tier, oauth: /^OAuth: /.test(String((before && before.label) || "")), fullAppOn };
      const ac = b.reset ? assessChange("connection.reset", before, null, actx) : assessChange("connection.save", before, b.profile, actx);
      warnings = ac.items.map((x) => ({ level: x.level, field: x.field, text: x.text }));
    } catch {}
    return j({ ok: true, profile: b.reset ? (data.connections[b.id] || null) : data.connections[b.id], snapshot, warnings, ...(idle ? { oauth_idle_days_applied: idle.days } : {}) });
  }

  // 2026-12-15 full_app (App commands page): switch + App, per-connection policies, command finder, GUI runner.
  if (path === "/admin/api/fullapp" && request.method === "GET") {
    const cfg = normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null));
    const ex = await loadExtra(env).catch(() => ({ tokens: [] }));
    const cv = await connectionsView(env, clientKeys).catch(() => ({ rows: [] }));
    const risks = {}; for (const c of faCatalog().values()) risks[c.risk] = (risks[c.risk] || 0) + 1;
    return j({ cfg, count: commandCount(), risks, risk_text: RISK_TEXT, permissions: permissionsList(),
      apps: (ex.tokens || []).filter((t) => t.kind === "app").map((t) => t.name),
      connections: (cv.rows || []).map((r) => ({ id: r.id, label: (r.profile && r.profile.label) || r.label || "", tier: r.profile && r.profile.tier, full_app: policyText(r.profile && r.profile.full_app) })) });
  }
  if (path === "/admin/api/fullapp" && request.method === "POST") {
    const b = postBody;
    if (b.action === "set") {
      const cfg = normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null));
      const on = b.on === undefined ? cfg.on : b.on === true;
      const app = b.app === undefined ? cfg.app : String(b.app || "");
      // gaOA01 #2: switching OFF never depends on the App list (a removed App must not block the emergency switch)
      let warning = null;
      if (on || b.app !== undefined) {
        if (app) {
          const ex = await loadExtra(env);
          const t = ex.tokens.find((x) => x.kind === "app" && x.name === app);
          if (!t) return j({ error: `no extra GitHub App named "${app}" (GitHub Apps page)` }, 400);
          if (t && t.use && t.use !== "off") warning = `"${app}" has class "${t.use}": every connection on "default" also gets its token for ordinary tools. Set its class to "only listed" on the GitHub Apps page.`;
        }
        if (on && !app) return j({ error: "choose the App first (the full-permission App from the GitHub Apps page)" }, 400);
      }
      const next = { on, app, at: new Date().toISOString() };
      await env.STATE.put(FULL_APP_CFG_KEY, JSON.stringify(next));
      logEvent(s, `App commands (full_app) ${on ? "ON" : "OFF"} for the server${app ? `, App ${app}` : ""}`);
      await saveState(env, s);
      return j({ ok: true, cfg: next, note: on ? "applies to the next call (the tool list follows within 60 s)" : "refused for every connection from the next call (the tool list follows within 60 s)", ...(warning ? { warning } : {}) });
    }
    if (b.action === "policy") {
      if (overWildcardLimit(b.full_app)) return j({error:APP_PATTERN_ERROR},400);
      if (!/^[a-f0-9]{16}$/.test(String(b.id || ""))) return j({ error: "id must be a 16-hex connection id" }, 400);
      const pol = parseFullAppPolicy(b.full_app);
      if (pol === undefined) return j({ error: "App commands: off, or a risk level 1-5 then optional +pattern / -pattern, e.g. \"3 +perm:issues -delete-*\"" }, 400);
      const data = (await seedExistingKeys(env, clientKeys(env))).data;
      const before = profileFor(data, b.id, env);
      const wider = policyWidening(before.full_app, pol);
      if (wider.length && b.confirm !== true) return j({ error: `This WIDENS what connection ${b.id} may do with the full-permission App: ${wider.join("; ")}. Confirm to save.`, confirm: true, widening: wider }, 409);
      const wasStored = !!data.connections[b.id];
      data.connections[b.id] = normalizeProfile({ ...before, full_app: pol }, before.tier);
      pushHistory(data, b.id, before, profileFor(data, b.id, env), { reason: "before App commands change", stored: wasStored });
      await policyTxn(env, "app", data);
      await deps.checkE2eSave?.(env,data,[b.id]);
      logEvent(s, `connection ${b.id}: App commands ${policyText(pol)}`);
      await saveState(env, s);
      const snapshot = await requestSnapshot(env, "admin page: App commands policy");
      return j({ ok: true, full_app: policyText(pol), snapshot });
    }
    if (b.action === "find") return j(findCommands(b));
    if (b.action === "schema") { const c = faCatalog().get(String(b.command || "")); return c ? j(schemaOf(c)) : j({ error: "unknown command" }, 404); }
    const confirmRun = () => j({ confirm: true, error: "Review this request before running it. Send confirm: true to execute or dry_run: true to preview. Nothing was sent." }, 409);
    if (b.action === "graphql") {
      if (typeof b.graphql !== "string" || !b.graphql.trim() || b.graphql.length > 100000) return j({ error: "graphql: the GraphQL document (up to 100,000 characters)" }, 400);
      if (b.dry_run !== true && b.confirm !== true) return confirmRun();
      const cfg = normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null));
      if (!cfg.app) return j({ error: "choose the App first (above)" }, 400);
      const args = { action: "graphql", graphql: b.graphql, variables: b.variables && typeof b.variables === "object" ? b.variables : undefined, account: b.account ? String(b.account) : undefined, dry_run: b.dry_run === true };
      const out = deps.runnerFullApp ? await deps.runnerFullApp(env, args, { ...cfg, on: true }) : { error: "not available" };
      await logLocked(env, `App commands GUI: ${args.dry_run ? "dry run" : "RUN"} GraphQL ${graphqlIsWrite(b.graphql) ? "mutation (risk 5)" : "query (risk 2)"} -> ${out.error ? "error" : out.isError ? "refused / failed" : "done"}`);
      return j(out);
    }
    // second pass (gaAA01 #20): how many commands a policy text allows, by risk (live count next to the chips)
    if (b.action === "count") {
      if (overWildcardLimit(b.full_app)) return j({error:APP_PATTERN_ERROR},400);
      const pol = parseFullAppPolicy(b.full_app);
      if (pol === undefined) return j({ error: "not a valid App commands setting" }, 400);
      const by = {}; let n = 0;
      if (pol !== "off") for (const c of faCatalog().values()) if (!policyProblemOf(pol, c)) { n++; by[c.risk] = (by[c.risk] || 0) + 1; }
      return j({ allowed: n, total: commandCount(), by_risk: by, text: policyText(pol) });
    }
    if (b.action === "accounts") {
      const cfg = normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null));
      if (!cfg.app) return j({ error: "choose the App first (above)" }, 400);
      return j(deps.runnerFullApp ? await deps.runnerFullApp(env, { action: "accounts" }, { ...cfg, on: true }) : { error: "not available" });
    }
    if (b.action === "run") {
      const args = { command: String(b.command || ""), params: b.params, query: b.query, body: b.body, account: b.account || undefined, dry_run: b.dry_run === true };
      const c = faCatalog().get(args.command);
      if (!c) return j({ error: "unknown command" }, 404);
      if (!args.dry_run && b.confirm !== true) return confirmRun();
      const cfg = normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY, "json").catch(() => null));
      if (!cfg.app) return j({ error: "choose the App first (above)" }, 400);
      const out = deps.runnerFullApp ? await deps.runnerFullApp(env, args, { ...cfg, on: true }) : { error: "not available" };
      // the owner's own runs work even while the server switch is off (it switches the TOOL off for connections)
      await logLocked(env, `App commands GUI: ${args.dry_run ? "dry run" : "RUN"} ${c.name} (risk ${c.risk}) -> ${out.error ? "error" : out.isError ? "refused / failed" : "done"}`);
      return j(out);
    }
    return j({ error: "action: set, policy, count, find, schema, accounts, run or graphql" }, 400);
  }

  // No wake, scheduled-run queries or GitHub refresh for the Apps panel.
  if(path==='/admin/api/rates' && request.method==='GET'){
    const [live,cfg]=await Promise.all([deps.runnerLive?.(env).catch(()=>null),
      env.STATE.get(FULL_APP_CFG_KEY,'json').catch(()=>null)]);
    const selected=normFullAppCfg(cfg).app;
    const [cached,connect,extra]=await Promise.all([loadRunnerStatus(env),connectView(env),loadExtra(env)]);
    const identities=[...(cached?.reserve||[])];
    if(connect.app_id)for(const x of connect.installations.length?connect.installations:[{}])
      identities.push({kind:'connect_app_installation',name:'connect',app_id:connect.app_id,
        account:x.account,installation_id:x.id,permissions:x.permissions,state:x.state});
    for(const app of publicView(extra).tokens.filter(t=>t.kind==='app')){
      const seen=cached?.tokens?.find(t=>t.name===app.name && t.source==='admin')?.installations;
      const installs=seen?.length?seen:app.installations;
      for(const x of installs?.length?installs:[{}])identities.push({kind:'extra_app',name:app.name,
        app_id:app.app_id,app_name:app.account,account:x.account,installation_id:x.id,permissions:x.permissions,
        state:!x.id?'not reported':x.suspended?'suspended':app.approved.some(a=>a.id===String(x.id)&&a.account===x.account)?'approved':'pending'});
    }
    if(live?.rate?.identities?.length){
      const rows=live.rate.identities.slice();
      for(const saved of identities){
        const same=x=>x.kind===saved.kind&&String(x.app_id)===String(saved.app_id);
        const i=rows.findIndex(x=>same(x)&&String(x.installation_id)===String(saved.installation_id)&&x.account===saved.account);
        if(i>=0){
          if(saved.state)rows[i]={...rows[i],state:saved.state};
        }else if(!rows.some(same)||saved.installation_id&&!rows.some(x=>same(x)&&String(x.installation_id)===String(saved.installation_id))){
          rows.push(saved);
        }
      }
      return j({rate:rateView({...live.rate,identities:rows},selected)});
    }
    const rate=identities.length?rateView({identities},selected):null;
    if(rate){rate.cached=true;rate.lines[0]='Last reported Apps · no live rate samples';}
    return j({rate});
  }
  // #131 extra GitHub tokens (other accounts' PATs). The page never receives a token back.
  if (path === "/admin/api/tokens" && request.method === "GET") return j({ ...publicView(await loadExtra(env)), runner: await loadRunnerStatus(env) });
  if (path === "/admin/api/tokens" && request.method === "POST") {
    const b = postBody;
    if (deps.prepareToken && !['add','replace','add_app'].includes(String(b.action))) return {};
    const r = await extraAdmin(env, b, { origin: new URL(request.url).origin, prepare:deps.prepareToken, verified:deps.verifiedToken });
    if (deps.prepareToken && r.verified) return r;
    if (r.error) return j({ error: r.error, ...(r.confirm ? { confirm: true } : {}) }, r.status || 400);
    if (b.action === "device_poll" && r.pending) return j(r); // still waiting for the user: nothing to log
    if (b.action === "device_start") { logEvent(s, `App "${String(b.name)}": user sign-in started`); await saveState(env, s); return j(r); } // Phase 1 D8: the pairing code is shown only in the sign-in step, never logged
    const what = b.action === "device_poll" ? `App "${String(b.name)}": user ${r.login} signed in (App commands that need a user token)`
      : b.action === "user_remove" ? `App "${String(b.name)}": signed-in user ${r.removed} removed`
      : b.action === "user_signin" ? `App "${String(b.name)}": user sign-in switched ${b.on === true ? "ON" : "off"}`
      : b.action === "app_secret" ? `App "${String(b.name)}": client secret ${String(b.client_secret || "").trim() ? "set" : "removed"}`
      : b.action === "replace" ? `replaced token "${r.replaced.name}"`
      : b.action === "add" ? `added "${r.added.name}" (${r.added.account || "?"}, expires ${r.added.expires})`
      : b.action === "add_app" ? `added GitHub App "${r.added.name}" (${r.added.account || "?"}, ${r.added.installs} installation(s))`
      : b.action === "manifest_start" ? `started creating GitHub App "${String(b.app_name).slice(0, 40)}" (${r.permissions} permissions)`
      : b.action === "from_manifest" ? `created GitHub App "${r.added.name}" (${r.added.account || "?"}, App ID ${r.added.app_id})`
      : b.action === "class" ? `"${String(b.name)}" class ${String(b.use)}${r.tokens && (r.tokens.find((t) => t.name === String(b.name).toLowerCase()) || {}).scope?.length ? `, only for ${r.tokens.find((t) => t.name === String(b.name).toLowerCase()).scope.join(" ")}` : ""}`
      : b.action === "groups" ? `token groups: ${r.groups_text ? r.groups_text.split("\n").join("; ") : "none"}`
      : b.action === "approve_install" ? `App "${r.approved.name}": approved installation ${r.approved.id} (${r.approved.account})`
      : b.action === "revoke_install" ? `App "${r.revoked.name}": revoked installation ${r.revoked.id} (${r.revoked.account})`
      : b.action === "remove" ? `removed "${String(b.name)}"` : b.action === "default" ? `default preference ${r.prefer_default}`
      : b.action === "rules" ? `repository rules: ${r.repo_rules.length} rule(s) saved` // B4: not the editor text (it keeps typed comments)
      : b.action === "internal" ? `internal actions use: ${r.internal_token || "auto"}` : `"${String(b.name)}" prefers ${String(b.prefer)}`;
    logEvent(s, `extra token: ${what}`);
    await saveState(env, s);
    const snapshot = await requestSnapshot(env, `admin page: extra tokens ${String(b.action).slice(0, 20)}`);
    return j({ ...r, snapshot, note: "the runner picks this up within about a minute" });
  }

  // Owner request 2026-12-11: named saves + restore from the private config repo (backups.js, profiles-backups.yml).
  if (path === "/admin/api/backups" && request.method === "GET") return j(await backupsView(env));
  if (path === "/admin/api/backups" && request.method === "POST") {
    const b = postBody;
    const r = await backupsAdmin(env, b, { dispatch: (inputs) => dispatchWorkflow(env, BACKUP_WORKFLOW, inputs) });
    if (r.error) return j({ error: r.error, ...(r.exists ? { exists: true } : {}) }, r.status || 400);
    logEvent(s, `backups: ${r.started.op}${r.started.arg ? " " + r.started.arg : ""}${r.started.op === "restore" || r.started.op === "preview" ? " (" + r.started.parts + ")" : ""} started`);
    await saveState(env, s);
    return j(r);
  }

  // #187 connect App: approve / revoke installations of other accounts (approval = installation id + account).
  if (path === "/admin/api/connect" && request.method === "GET") return j(await connectView(env));
  if (path === "/admin/api/connect" && request.method === "POST") {
    const b = postBody;
    const r = await connectAdmin(env, b);
    if (r.error) return j({ error: r.error }, r.status || 400);
    logEvent(s, r.approved ? `connect App: approved ${r.approved.account} (installation ${r.approved.id})` : `connect App: revoked ${r.revoked.account} (installation ${r.revoked.id})`);
    await saveState(env, s);
    const snapshot = await requestSnapshot(env, r.approved ? "admin page: connect App approved" : "admin page: connect App revoked");
    return j({ ...r, snapshot, note: "the runner picks this up within about a minute" });
  }

  if (path === "/admin/api/timer" && request.method === "POST") {
    const b = postBody;
    // Phase 0 (2026-12-16): a body without minutes is a mistake, not "remove the timer" (null / "" / 0 still remove it)
    if (!Object.prototype.hasOwnProperty.call(b || {}, "minutes")) return j({ error: "minutes is required: 1..525600, or null for no timer" }, 400);
    if (b.minutes === null || b.minutes === undefined || b.minutes === "" || Number(b.minutes) === 0) s.expires_at = null;
    else {
      const m = Number(b.minutes);
      if (!Number.isFinite(m) || m < 1 || m > 60 * 24 * 365) return j({ error: "minutes must be 1..525600, or empty for no timer" }, 400);
      s.expires_at = new Date(Date.now() + m * 60000).toISOString();
    }
    logEvent(s, s.expires_at ? `auto-off timer set: ${s.expires_at}` : "auto-off timer cleared (stays on until admin-disable)");
    await saveState(env, s);
    return j({ ok: true, expires_at: s.expires_at });
  }

  if (path === "/admin/api/mode" && request.method === "POST") {
    const b = postBody;
    if (!["both", "either", "default"].includes(b.mode)) return j({ error: "mode must be both, either or default" }, 400);
    const next = b.mode === "default" ? (String(env.ADMIN_LOGIN_MODE || "both").toLowerCase() === "either" ? "either" : "both") : b.mode;
    // Owner rule 2026-12-16: the password is asked ONLY at login. Weakening both -> either is no longer re-checked here
    // (the page warns with a pop-up first); the event log says it was a weakening. Extra passcode/password fields are ignored.
    const weakened = next === "either" && loginMode(s, env) === "both";
    if (next === "both" && !env.ADMIN_MASTER_PASSWORD) return j({ error: "'both' needs the secret ADMIN_MASTER_PASSWORD; set it first" }, 400);
    s.mode = b.mode === "default" ? null : b.mode;
    logEvent(s, `login mode: ${loginMode(s, env)}${s.mode ? "" : " (default)"}${weakened ? " (WEAKENED from both: one of passcode / master password now logs in)" : ""}`);
    await saveState(env, s);
    return j({ ok: true, mode: loginMode(s, env) });
  }

  // #139 self-check: latest result of each live test suite (GET, reads GitHub only) and "Run" (POST { suite }), which
  // starts that workflow like `gh workflow run`. One start per suite per 10 minutes; logged. Tests use the sandbox repo.
  if (path === "/admin/api/tests" && request.method === "GET") {
    const ids = Object.keys(TEST_SUITES);
    const runs = await Promise.all(ids.map((k) => latestRun(env, TEST_SUITES[k].file)));
    rememberChecks(env,runs);
    return j({ suites: ids.map((k, i) => ({ id: k, name: TEST_SUITES[k].name, file: TEST_SUITES[k].file, last: runs[i],
      started_here: (s.last_tests && s.last_tests[k]) || null })) });
  }
  if (path === "/admin/api/tests" && request.method === "POST") {
    const b = postBody;
    const suite = TEST_SUITES[String(b.suite || "")];
    if (!suite || !Object.prototype.hasOwnProperty.call(TEST_SUITES, b.suite)) return j({ error: `suite must be one of ${Object.keys(TEST_SUITES).join(", ")}` }, 400);
    const last = s.last_tests && s.last_tests[b.suite] ? Date.parse(s.last_tests[b.suite]) : NaN;
    if (Number.isFinite(last) && Date.now() - last < TEST_GAP_MS) {
      return j({ error: `${suite.name} was started at ${s.last_tests[b.suite]}; wait until ${new Date(last + TEST_GAP_MS).toISOString()} (one per 10 minutes)` }, 429);
    }
    const st = await dispatchWorkflow(env, suite.file, suite.inputs);
    if (st < 0) return j({ error: "the Worker cannot start workflows: GH_REPO / MCP_GH_PAT not set" }, 501);
    if (st !== 204 && st !== 200) return j({ error: `GitHub answered ${st || "no response"} to the workflow start; run it by hand: gh workflow run ${suite.file}` }, 502);
    s.last_tests = { ...(s.last_tests || {}), [b.suite]: new Date().toISOString() };
    logEvent(s, `test started: ${suite.name} (${suite.file})`);
    await saveState(env, s);
    return j({ ok: true, suite: b.suite, note: `${suite.name} started; the result shows here in a few minutes (Refresh)` });
  }

  // #138 permission tester: would this connection (or the unsaved panel values) be allowed this tool call? Runs the
  // SAME checkCall the Worker applies to every MCP call; nothing is called or written. Body: { id, profile?, tool,
  // args }. With profile, those values are tested (what you see in the panel); without, the stored ones.
  if (path === "/admin/api/test" && request.method === "POST") {
    const b = postBody;
    if (!/^[a-f0-9]{16}$/.test(String(b.id || ""))) return j({ error: "id must be a 16-hex connection id" }, 400);
    const tool = String(b.tool || "").trim();
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(tool)) return j({ error: "tool: a tool name, e.g. create_or_update_file" }, 400);
    const args = b.args && typeof b.args === "object" && !Array.isArray(b.args) ? b.args : {};
    const data = await loadProfiles(env);
    const stored = profileFor(data, b.id, env);
    const prof = b.profile && typeof b.profile === "object" ? normalizeProfile(b.profile, stored.tier) : stored;
    const v = checkCall(prof, tool, args);
    return j({ ok: true, allowed: !!v.ok, effect: v.effect || null, code: v.code || null, reason: v.reason || null,
      tested: b.profile ? "panel values (unsaved)" : "stored settings",
      note: "Worker permission check only; GitHub itself may still refuse (token access, branch protection)." });
  }

  // #137 presets: built-in ones live in the code; the owner's own (project) presets are kept WITH the profiles (KV
  // "profiles" .presets), so they survive admin OFF/ON and are in every snapshot. { action: "save", name, fields } |
  // { action: "delete", name }. Only the permission fields are kept (presetFields).
  if (path === "/admin/api/presets" && request.method === "POST") {
    const b = postBody;
    const name = String(b.name || "").trim();
    const error = presetNameError(name);
    if (error) return j({error},400);
    const data = (await seedExistingKeys(env, clientKeys(env))).data;
    const all = Object.assign(Object.create(null), data.presets && typeof data.presets === 'object' ? data.presets : {});
    if (b.action === "save") {
      const f = b.fields && typeof b.fields === "object" ? b.fields : {};
      const {fields:n,error} = checkedPreset(f);
      if (error) return j({error},400);
      if (!Object.hasOwn(all, name) && Object.keys(all).length >= PRESETS_MAX) return j({ error: `at most ${PRESETS_MAX} presets; delete one first` }, 400);
      all[name] = { fields:n, saved_at: new Date().toISOString() };
      // B4: Recent admin events shows the line as before; the event files get the tier and a COUNT of the repo patterns, not what was typed
      logEvent(s, `preset "${name}" saved: ${n.tier}${n.repos.length ? `, repos ${n.repos.join(" ")}` : ""}`, `preset "${name}" saved: ${n.tier}, ${n.repos.length} repo pattern(s)`);
    } else if (b.action === "delete") {
      if (!Object.hasOwn(all, name)) return j({ error: `no preset "${name}"` }, 404);
      delete all[name];
      logEvent(s, `preset "${name}" deleted`);
    } else return j({ error: "action must be save or delete" }, 400);
    data.presets = all;
    await policyTxn(env, "presets", data);
    await saveState(env, s);
    const snapshot = await requestSnapshot(env, `admin page: preset ${b.action}`);
    return j({ ok: true, presets: all, snapshot });
  }

  // #160 part 3: usage page data - the daily rollups summed by the runner (calls, errors, speed, GitHub requests per
  // token source). Read-only, never wakes a runner.
  if (path === "/admin/api/usage" && request.method === "GET") {
    const sp = new URL(request.url).searchParams;
    const period = sp.has("from") || sp.has("to") ? { from: sp.get("from") || undefined, to: sp.get("to") || undefined } : { days: sp.get("days") || "1" };
    const [usage,cloudflare] = await Promise.all([
      deps.runnerUsage ? deps.runnerUsage(env, period, sp.get("tests") === "1", { conn: sp.get("conn") || "", compare: sp.get("compare") === "1" }) : { error: "not available" },
      quotaStatus(env)
    ]);
    return j(env.CF_ANALYTICS_TOKEN ? {...usage, cloudflare} : usage);
  }

  // gaAA01 usage review idea 2 (2026-12-15): the usage page reads through the runner; a button wakes one (uses
  // Actions minutes, so only on a press - opening the page never wakes one).
  if (path === "/admin/api/wake" && request.method === "POST") {
    if (!deps.wake) return j({ error: "not available" }, 501);
    try { await deps.wake(env); } catch (e) { return j({ error: scrubEvent((e && e.message) || e).slice(0, 160) }, 502); }
    return j({ ok: true, note: "runner starting: it is usually up in about a minute" });
  }

  // Weekly admin-event files (admin-events-routes.js). GET: config, outbox numbers and the week files, or one week
  // with ?path=events/YYYY/Www.jsonl (&before= for older pages); reads only. POST {action:"config"|"flush"}: lock-free
  // (GitHub I/O); its own KV writes are single keys of their own, the event line goes through logLocked.
  if (path === "/admin/api/events" && request.method === "GET") { const r = await eventsGet(env, request.url, { s }); return j(r.body, r.status); }
  if (path === "/admin/api/events" && request.method === "POST") {
    const r = await eventsPost(env, postBody, { s, repoWritable });
    if (r.log) await logLocked(env, r.log);
    return j(r.body, r.status);
  }

  // #135 status panel + alerts. Reads only (no KV write): health record, the runner's live /status (if one is
  // registered; never wakes one), extra-token state and the connection list.
  if (path === "/admin/api/status" && request.method === "GET") {
    const now = Date.now();
    const rcfg = rerunConfig(env);
    const [health, live, extra, tokenStatus, conns, scheduled, rerunState] = await Promise.all([
      deps.health ? deps.health(env).catch(() => null) : null,
      deps.runnerLive ? deps.runnerLive(env).catch((e) => ({ error: scrubEvent(e && e.message || e).slice(0, 120) })) : null,
      loadExtra(env).then(publicView).catch(() => null),
      loadRunnerStatus(env).catch(() => null),
      connectionsView(env, clientKeys).catch(() => ({ rows: [] })),
      scheduledRuns(env).catch(() => []),
      rcfg.on && env.STATE ? readCron(env,RERUN_KEY).catch(() => null) : null,
    ]);
    const cfQuota = await quotaStatus(env);
    const rerun = { on: rcfg.on, minutes: rcfg.minutes, state: rerunState };
    return j({
      status: statusView({ version: deps.version || null, health, live, now }),
      quotaSettings: quotaSettings(env),
      ...(env.CF_ANALYTICS_TOKEN ? {cloudflare: cfQuota} : {}),
      alerts: [...cfQuota.alerts, ...adminAlerts({ health, live, extra, tokenStatus, rows: conns.rows, admin: { ...s, paused: conns.paused || null }, scheduled, rerun, now }),
        ...backstopAlerts(await env.STATE?.get('housekeeping_backstop','json').catch(()=>null)),
        ...(env.TIMED_FINGERPRINT_KEY!==undefined && (typeof env.TIMED_FINGERPRINT_KEY!=='string' || env.TIMED_FINGERPRINT_KEY.trim().length<32)
          ? [{level:'warn',text:'TIMED_FINGERPRINT_KEY is blank or shorter than 32 characters. Timed shadow uses the legacy checksum.'}] : [])],
      rerun_dropped: rcfg.on ? { checked_at: (rerunState && rerunState.checked_at) || null, total: (rerunState && Number(rerunState.total)) || 0,
        log: ((rerunState && rerunState.log) || []).slice(0, 10), last: (rerunState && rerunState.last) || null } : { off: true },
      last_handover: s.last_handover || null,
      paused: conns.paused || null,
      code_guard: conns.code_guard ? { ...conns.code_guard, default_spec: defaultCodeGuardSpec(env) } : null, // G8
      at: new Date(now).toISOString(),
    });
  }

  // #135 "Hand over now": starts runner.yml (reason=handover) in the OTHER concurrency slot, exactly like a runner near
  // its time limit does; the new runner registers and the old one drains and stops. At most one per 10 minutes.
  if (path === "/admin/api/handover" && request.method === "POST") {
    const b = postBody;
    if (b.confirm !== "handover") return j({ error: "send {confirm: \"handover\"}" }, 400);
    const last = s.last_handover && Date.parse(s.last_handover.at);
    if (Number.isFinite(last) && Date.now() - last < HANDOVER_GAP_MS) {
      return j({ error: `a hand-over was started at ${s.last_handover.at}; wait until ${new Date(last + HANDOVER_GAP_MS).toISOString()} (one per 10 minutes)` }, 429);
    }
    const health = deps.health ? await deps.health(env).catch(() => null) : null;
    if (!health || health.runner !== "up") return j({ error: "no runner is up, so there is nothing to hand over; the next MCP call (or wake_runner) starts a fresh one" }, 409);
    const slot = handoverSlot(health.runner_transport);
    const st = await dispatchWorkflow(env, env.RUNNER_WORKFLOW || "runner.yml", { reason: "handover", slot });
    if (st < 0) return j({ error: "the Worker cannot start workflows: GH_REPO / MCP_GH_PAT not set" }, 501);
    if (st !== 204 && st !== 200) return j({ error: `GitHub answered ${st || "no response"} to the workflow start; try again or run it by hand: gh workflow run runner.yml -f reason=handover -f slot=${slot}` }, 502);
    s.last_handover = { at: new Date().toISOString(), slot: slot || "default", from_run: health.runner_run_id || null };
    logEvent(s, `hand-over started (new runner in slot ${slot || "default"}, replacing run ${health.runner_run_id || "?"})`);
    await saveState(env, s);
    return j({ ok: true, slot: slot || "default", note: "a new runner starts in about 60 s, registers, and the old one finishes its calls and stops" });
  }

  // G8 (owner 2026-12-14: "swift control over the access in an emergency"): one click locks workflow files AND the
  // guarded server code for every connection (also those allowed to write workflows); one click unlocks. "set" changes
  // which repositories / folders are guarded. Stored in the profiles store like the emergency stop (snapshot too);
  // the Worker evaluates it per call with a 5-second guarded profile cache.
  if (path === "/admin/api/codeguard" && request.method === "POST") {
    const b = postBody;
    const data = (await seedExistingKeys(env, clientKeys(env))).data;
    const cur = data.code_guard && typeof data.code_guard === "object" ? { ...data.code_guard } : {};
    let what;
    if (b.action === "lock") {
      if (cur.lock === true) return j({ error: `already locked since ${cur.since}` }, 409);
      cur.lock = true; cur.since = new Date().toISOString(); what = "CODE LOCK: workflow files + guarded server code locked for every connection";
    } else if (b.action === "unlock") {
      if (cur.lock !== true) return j({ error: "not locked" }, 409);
      delete cur.lock; delete cur.since; what = "code lock lifted";
    } else if (b.action === "set") {
      const reset = b.spec === null || b.spec === undefined;
      const spec = reset ? null : normCodeGuardSpec(b.spec);
      if (spec === undefined) return j({ error: "code guard: give owner/repo:folder,folder entries separated by ; (top-level folder names), or off" }, 400);
      if (spec === "off" && b.confirm !== "off") return j({ error: "turning the code guard off: send confirm: \"off\"", code: "confirm_off" }, 409);
      if (reset) delete cur.spec; else cur.spec = spec;
      what = `code guard = ${reset ? "default (" + defaultCodeGuardSpec(env) + ")" : spec}`;
    } else return j({ error: "action must be lock, unlock or set" }, 400);
    if (Object.keys(cur).length) data.code_guard = cur; else delete data.code_guard;
    logEvent(s, what);
    await policyTxn(env, "guard", data);
    await saveState(env, s);
    const snapshot = await requestSnapshot(env, "admin page: " + what);
    return j({ ok: true, code_guard: codeGuardOf(data, env), snapshot, note: "applies here immediately and within 5 seconds in other guarded Worker isolates" });
  }

  // #135 emergency stop: switch every enabled connection off in ONE profile write, remember which ones, and "resume"
  // switches exactly those back on (connections switched off before the stop stay off).
  if (path === "/admin/api/stop" && request.method === "POST") {
    const b = postBody;
    // The stop record lives in the profiles store (not the admin session state), so it survives the page being
    // turned off and on again, and the snapshot workflow records it with the permissions.
    const data = (await seedExistingKeys(env, clientKeys(env), b.action === 'stop' && b.confirm === 'stop')).data;
    if (b.action === "stop") {
      if (b.confirm !== "stop") return j({ error: "send {action: \"stop\", confirm: \"stop\"}" }, 400);
      if (data.paused && b.again !== true) return j({ error: `already stopped since ${data.paused.at}` }, 409);
      const all = new Set(Object.keys(data.connections));
      for (const k of clientKeys(env)) all.add(await keyId(k));
      const ids = [...all].filter((id) => profileFor(data, id, env).enabled);
      for (const id of ids) data.connections[id] = normalizeProfile({ ...profileFor(data, id, env), enabled: false }, profileFor(data, id, env).tier);
      const scope = stopScope(env);
      // A freshly saved scope may not have reached this isolate. Honour additional restrictions immediately.
      if (b.scope?.commands === true) scope.commands = true;
      if (b.scope?.code === true) scope.code = true;
      data.paused = { at: data.paused?.at || new Date().toISOString(), ids:[...new Set([...(data.paused?.ids || []), ...ids])] };
      if (scope.code && !data.code_guard?.lock) data.code_guard = {...data.code_guard,lock:true,since:new Date().toISOString()};
      logEvent(s, `EMERGENCY STOP: ${ids.length} connection(s) switched off`);
      // A guard synchronization error can follow a committed profile write.
      try { await policyTxn(env, "stop", data); }
      finally { await deps.closeE2e?.(env, data.updated_at); }
      // Commit the agent stop even if the separate App switch is unavailable.
      let partial = false;
      if (scope.commands) {
        try {
          const cfg = normFullAppCfg(await env.STATE.get(FULL_APP_CFG_KEY,'json'));
          if (cfg.on) await env.STATE.put(FULL_APP_CFG_KEY,JSON.stringify({on:false,app:cfg.app,at:new Date().toISOString()}));
        } catch { partial = true; }
      }
      if (scope.code || scope.commands) logEvent(s,`Stop scope: code lock ${scope.code?'on':'unchanged'}, App commands ${partial?'unknown':scope.commands?'off':'unchanged'}`);
      noteLifecycle(env, { kind: "stop", stop_at: data.paused.at, at: data.updated_at }); // 3d: committed Stop, at the document's own version
      await saveState(env, s);
      const snapshot = await requestSnapshot(env, "admin page: emergency stop");
      if (partial) return j({error:'Agents stopped. Check App commands.',stopped:ids},503);
      return j({ ok: true, stopped: ids, snapshot, note: "applies here immediately and within 5 seconds in other guarded Worker isolates; calls already sent are not cancelled" });
    }
    if (b.action === "resume") {
      if (!data.paused) return j({ error: "no emergency stop is active" }, 409);
      if (b.ids !== undefined && (!Array.isArray(b.ids) || b.ids.some(id => typeof id !== 'string'))) return j({error:'ids must be a list of agent IDs'},400);
      const selected = new Set(b.ids ?? data.paused.ids);
      const back = (data.paused.ids || []).filter(id => selected.has(id) && Object.hasOwn(data.connections,id));
      for (const id of back) data.connections[id] = normalizeProfile({ ...profileFor(data, id, env), enabled: true }, profileFor(data, id, env).tier);
      logEvent(s, `emergency stop lifted: ${back.length} connection(s) switched back on`);
      const stopAt = data.paused.at;
      delete data.paused;
      await policyTxn(env, "resume", data);
      noteLifecycle(env, { kind: "resume", stop_at: stopAt, at: data.updated_at }); // 3d: committed Resume of THAT Stop, at the document's own version
      await saveState(env, s);
      const snapshot = await requestSnapshot(env, "admin page: emergency stop lifted");
      return j({ ok: true, resumed: back, snapshot });
    }
    return j({ error: "action must be stop or resume" }, 400);
  }

  return notFound();
}

// A separate authenticated, credential-free document submits only a GitHub App
// manifest. Never permit external form destinations on the admin UI itself.
function manifestHandoff() {
  const nonce = randomHex(16);
  return new Response(`<!doctype html><meta charset="utf-8"><title>Continue to GitHub</title>
    <p id="status">No pending manifest. Return to the admin page to start again.</p>
    <form method="post"><input type="hidden" name="manifest"></form>
    <script nonce="${nonce}">
    const key='github-manifest-once', pending=sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    if (pending) {
      const {target,manifest,at}=JSON.parse(pending), url=new URL(target);
      if (url.origin==='https://github.com' && !url.username && !url.password &&
          new RegExp('^/(?:organizations/[a-zA-Z0-9-]+/)?settings/apps/new$').test(url.pathname) &&
          Date.now()-at < 60000 && manifest) {
        document.getElementById('status').textContent='Continuing to GitHub…';
        const form=document.forms[0]; form.action=url.href;
        form.elements.namedItem('manifest').value=JSON.stringify(manifest); form.submit();
      }
    }
    </script>`, {headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store',
      'referrer-policy':'no-referrer','x-frame-options':'DENY',
      'content-security-policy':`default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action https://github.com`}});
}
function page(signing, buildId, mode, view = "overview", preview = false, copy = false, switchable = false, inbox = false, pc = false, prefix="/admin", newUi=false) {
  const showFallback=pc && (view==='maintenance'||view==='all');
  const V = VIEW_NAMES.includes(view) ? view : "overview";
  const showInbox=inbox && (V==='maintenance'||V==='all');
  const U = V === "usage";
  const hid = (x) => (V === x || (V === "all" && x !== "usage") ? "" : " hidden");
  const nonce = randomHex(16);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>github-mcp ${U ? "usage" : "admin"}</title><style nonce="${nonce}">#cf-settings,#cfquota,.quota-card{min-width:0;max-width:100%;box-sizing:border-box;overflow-wrap:anywhere}#cf-settings :is(input,select){max-width:100%;box-sizing:border-box}.quota-scroll{overflow:auto;max-width:100%;min-width:0}.quota-scroll table{width:max-content;min-width:100%;white-space:nowrap}.quota-scroll progress{width:6em;vertical-align:middle}${preview ? '#rulesWarning{background:#fff3bf;color:#332800;border:1px solid #d6a400;padding:1rem}#rulesWarning pre{color:inherit;background:transparent;white-space:pre-wrap}' : ''}
${showInbox?inboxStyle:''}body{font:14px system-ui,sans-serif;margin:1.5rem;max-width:1200px;color:#1f2328}h1{font-size:1.3rem}h2{font-size:1.05rem;margin-top:1.6rem}
input,select,button{font:inherit;padding:.25rem .4rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #d0d7de;padding:.3rem;vertical-align:top;text-align:left}
th{background:#f6f8fa}.muted{color:#656d76}.err{color:#cf222e}
.warn{color:#9a6700}.ok{color:#1a7f37}input.w{width:100%;box-sizing:border-box}.pk{margin:.2rem 0 .4rem}.chip{display:inline-block;margin:.1rem .2rem .1rem 0;padding:0 .1rem 0 .4rem;border:1px solid #8c959f;border-radius:10px;background:#f6f8fa}.chip button{border:0;background:none;padding:0 .3rem;cursor:pointer;color:#cf222e}.pkb{margin-top:.2rem;padding:.3rem;border:1px solid #d0d7de;border-radius:4px;max-height:220px;overflow:auto}.pkb input{width:100%;box-sizing:border-box;margin-bottom:.3rem}.pko button{margin:.1rem .2rem .1rem 0;border:1px solid #d0d7de;border-radius:10px;background:#fff;cursor:pointer}.pko button.on{background:#ddf4ff;border-color:#0969da}.rst{margin-top:.3rem;padding:.3rem;border:1px solid #bf8700;border-radius:4px;background:#fff8c5}code{background:#f6f8fa;padding:0 .2rem}
#app{display:none}nav.tabs{margin:.2rem 0 1rem;border-bottom:1px solid #d0d7de}nav.tabs a{display:inline-block;padding:.35rem .8rem;margin-right:.2rem;border:1px solid transparent;border-bottom:0;border-radius:6px 6px 0 0;text-decoration:none;color:#0969da}nav.tabs a[aria-current]{border-color:#d0d7de;background:#fff;color:#1f2328;font-weight:600;margin-bottom:-1px}button.danger{border:1px solid #cf222e;color:#cf222e;background:#fff}#alerts ul{margin:.3rem 0;padding-left:1.2rem}#rwarn{display:none;position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9}#rwarn>div{max-width:640px;margin:10vh auto;background:#fff;border:4px solid #cf222e;border-radius:8px;padding:1.2rem 1.5rem;font-size:16px}#rwarn h3{color:#cf222e;font-size:1.4rem;margin:0 0 .6rem}#rwarn li{margin:.3rem 0}#rwyes{background:#cf222e;color:#fff;border:0;padding:.5rem 1rem;font-weight:bold}#cp [data-conflicts]{min-width:0;overflow-wrap:anywhere}#cp [data-conflict-field]{margin:.75rem 0}#cp [data-choice]{margin:.25rem .4rem .25rem 0;min-height:44px}[data-save-outcome]{overflow-wrap:anywhere;font-weight:bold}#cp{display:none;position:fixed;top:0;right:0;bottom:0;width:min(480px,96vw);overflow-y:auto;background:#fff;border-left:2px solid #d0d7de;box-shadow:-4px 0 14px rgba(0,0,0,.18);padding:.8rem 1rem;z-index:5}#cp fieldset{margin:.6rem 0;border:1px solid #d0d7de;border-radius:6px}#cp legend{font-weight:bold}#cp label{display:block;margin:.55rem 0 .1rem;font-weight:600}#cp .h{font-size:12px;color:#656d76;margin:.15rem 0 .2rem}#cp .bar{position:sticky;bottom:-.8rem;background:#fff;padding:.6rem 0;border-top:1px solid #d0d7de}#rows tr{cursor:pointer}#rows tr:hover{background:#f6f8fa}#rows tr.sel{background:#ddf4ff}pre.fout{max-height:30rem;overflow:auto;white-space:pre-wrap}input.s5{width:5rem}input.s7{width:7rem}input.s8{width:8rem}input.s9{width:9rem}input.s22{width:22rem}.s12{width:12rem}input.s28{width:28rem}.fr{float:right}.mt{margin-top:.3rem}.mr{margin-right:1rem}.evc{--evb:#fff;--evf:#1f2328;--evm:#656d76;--evl:#d0d7de;--evi:#fff;--eve:#cf222e;--evo:#1a7f37;color-scheme:light;margin-top:1rem;padding:.8rem 1rem;border:1px solid var(--evl);border-radius:8px;background:var(--evb);color:var(--evf);max-width:60rem;box-sizing:border-box}.evc h3{margin:.3rem 0 .5rem;font-size:1rem}.evc .muted{color:var(--evm)}.evc .err{color:var(--eve)}.evc .ok{color:var(--evo)}.evc input,.evc select,.evc button{min-height:2.2rem;box-sizing:border-box;max-width:100%;color:var(--evf);background:var(--evi);border:1px solid var(--evl);border-radius:4px}.evc button{cursor:pointer;padding:.25rem .8rem}.evc button:disabled{cursor:default;opacity:.55}.evc input[type=checkbox]{min-height:0;width:1.1rem;height:1.1rem;vertical-align:middle;margin-right:.3rem}.evg{display:grid;grid-template-columns:minmax(7rem,max-content) minmax(0,28rem);gap:.5rem .8rem;align-items:center}.evg .evchk{grid-column:1/-1}.evg input:not([type=checkbox]),.evg select{width:100%}.evw,.evl{list-style:none;padding:0;margin:.3rem 0}.evw li{display:inline-block;margin:.15rem .4rem .15rem 0}.evl{max-height:28rem;overflow:auto}.evl li{padding:.35rem 0;border-top:1px solid var(--evl);overflow-wrap:anywhere}.evl time{color:var(--evm);margin-right:.6rem}@media (max-width:600px){.evc{padding:.6rem}.evg{grid-template-columns:minmax(0,1fr)}.evc button{min-height:2.75rem}.evl time{display:block}}@media (prefers-color-scheme:dark){.evc{--evb:#0d1117;--evf:#e6edf3;--evm:#9198a1;--evl:#3d444d;--evi:#151b23;--eve:#ff7b72;--evo:#3fb950;color-scheme:dark}}${USAGE_VIEW_CSS}@media (max-width:600px){body{margin:.8rem;overflow-wrap:anywhere}code{word-break:break-all}select{max-width:100%}input.s22,input.s28,textarea{width:100%;max-width:100%;box-sizing:border-box}table{display:block;overflow-x:auto}}</style></head><body><h1>github-mcp — connection permissions</h1>
<p>Worker signing mode: <b>${signing.mode}</b>. ${signing.error || ''} Switching modes signs every OAuth app out once. Repeat pending confirmations and request fresh file links. Stored credentials are unchanged.</p>
<div id="login"><p class="muted">Login mode: <b>${mode}</b> (${mode === "both" ? "passcode from the enable run AND master password" : "passcode OR master password"}).</p>
<p><input id="pc" type="password" placeholder="one-time passcode" autocomplete="off"> <input id="pw" type="password" placeholder="master password" autocomplete="off">
<button id="go">Log in</button> <span id="lmsg" class="err"></span></p></div>
<div id="app"><p><span id="info" class="muted"></span> <button id="out">Log out</button></p>
<aside><a href="${ADMIN_BOOKMARKS[V]}">Try the new admin page</a> · Default: ${newUi?'new':'classic'}
<button id="uiSwitch" type="button">Make ${newUi?'classic':'new'} the default</button></aside>
<dialog id="uiReview" aria-labelledby="uiHeading"><h2 id="uiHeading">Review and save</h2>
<p id="uiSummary"></p><p>This changes admin bookmarks for everyone. Both pages stay available. No restart or new login.</p>
<button id="uiCancel" type="button">Cancel</button> <button id="uiApply" type="button">Save default</button>
<p id="uiResult" role="status"></p></dialog>
<nav class="tabs">${ADMIN_VIEWS.map(([k, t]) => `<a href="${prefix}${k === "overview" ? "" : "/" + k}"${V === k ? ' aria-current="page"' : ""}>${t}</a>`).join("")}<a href="${prefix}/all"${V === "all" ? ' aria-current="page"' : ""} title="every section on one long page">All</a></nav>
<p id="gmsg" role="alert" hidden></p>
${showFallback?fallbackPanel:''}${showInbox?inboxPanel:''}
<section data-v="overview"${hid("overview")}>
<p id="faov" class="muted"></p>
<h2>Status</h2><div id="alerts" class="muted">loading…</div><p id="st" class="muted"></p>
<p><button id="sref">Refresh</button> <button id="hand" title="start a new runner now (other slot); the current one finishes its calls and stops — about 60 s, at most once per 10 minutes">Hand over runner now</button> <button id="clock" class="danger" title="G8: one click refuses writes to workflow files AND the guarded server code for every connection (also those allowed to write workflows); one click unlocks">Lock code</button> <button id="stop" class="danger" title="switch every enabled connection off in one step; Resume switches exactly those back on">Emergency stop</button> <span id="smsg"></span></p>${preview ? rulesPanel : ''}${copy ? policyPanel : ''}${switchable ? writerControls : ''}
<details><summary>Code guard (server code treated like workflow files)</summary><p class="muted">One line per repository: owner/repo:folder,folder (top-level folders). Writing there needs workflow permission (admin page \u2192 workflows); <b>Lock code</b> above refuses it for everyone. <span id="cgnote"></span></p><textarea id="cgspec" rows="3" cols="60" spellcheck="false"></textarea><p><button id="cgsave">Save code guard</button> <button id="cgdef">Back to default</button> <span id="cgmsg"></span></p></details>
<h3>Self-check (live tests)</h3><p class="muted">The test workflows to run after a change. They use the throwaway repo mcp-tool-sandbox, never your projects. At most one start per test per 10 minutes.</p>
<table><thead><tr><th>test</th><th>last run</th><th>result</th><th></th></tr></thead><tbody id="trows"></tbody></table><p><button id="tref">Refresh results</button> <span id="tmsg2"></span></p>
</section>
<article class="card quota-card"${U || V === 'all' ? '' : ' hidden'}><h2>Cloudflare daily quota</h2><a href="${prefix}/server#cf-settings">Edit quota settings</a><p class="muted">Free account · resets at 00:00 UTC. Estimates include all scripts. End-of-day projections assume the same pace.</p><div id="cfquota">No sample loaded. Check the deploy log for Account Analytics:Read on the selected account. A dedicated read-only token is optional and safer.</div></article>
<section id="vusage" data-v="usage"${hid("usage")}>
<h2>Usage statistics</h2><p class="muted">Calls, errors, speed and GitHub requests per token, from the daily rollups the runner writes next to the audit log (#160). Read through the runner: it must be awake. Opening this page loads the last 7 days once; after that only when you press the button (each new day read costs one GitHub request; repeats are cached).</p>
<p><select id="udays" title="which days to show"><option value="1">today (by hour)</option><option value="7" selected>last 7 days</option><option value="14">last 14 days</option><option value="31">last 31 days</option><option value="90">last 90 days</option><option value="365">last 365 days</option><option value="all">everything recorded</option><option value="custom">pick dates\u2026</option></select> <span id="urange" hidden><label>from <input type="date" id="ufrom"></label> <label>to <input type="date" id="uto"></label></span> <label title="the e2e test workflows make deliberate failing calls; they are left out unless ticked"><input type="checkbox" id="utests"> include test calls</label> <select id="uconn" title="one agent (connection) only"><option value="">all agents</option></select> <label title="the same number of days just before (periods up to 92 days)"><input type="checkbox" id="ucmp" checked> compare with the days before</label> <label title="reloads while this tab is open and visible (today is re-read at most once a minute)"><input type="checkbox" id="uauto"> refresh every minute</label> <button id="uload">Load usage</button> <button id="ucsv" disabled>Download CSV (per tool)</button> <button id="ujson" disabled title="everything on this page, as loaded">Download all (JSON)</button> <button id="uwake" hidden>Wake runner and load</button> <span id="umsg"></span> <span id="uat" class="muted"></span></p>
<div id="uout"></div>
</section>
<section data-v="connections"${hid("connections")}>
<h2>Connections</h2><p class="muted">One line per client key in MCP_KEY (short hash id, never the key) and per OAuth sign-in. <b>Click a line</b> to open it in the side panel: every setting explained, presets, Save. Allow up to 5 seconds for profile changes in other guarded Worker isolates.</p>
<table><thead><tr><th>id / label</th><th>tier</th><th>on</th><th>what it may do</th></tr></thead><tbody id="rows"></tbody></table>
<h3>Presets</h3><p class="muted">To use one: click a connection above, pick the preset in the side panel's <b>Preset</b> list, press <b>Apply</b>, check the fields, then <b>Save</b>. This server has <b>no second confirmation</b> before a write, so choose the narrowest preset that does the job. Workflow-file writes are never turned on by a preset.</p>
<table><thead><tr><th>built-in preset</th><th>what it allows</th></tr></thead><tbody id="pstab"></tbody></table>
<p class="muted">Your presets: <span id="pslist">none</span> (save one from the side panel)</p>
<aside id="cp" aria-label="connection settings"><div id="cpb"></div></aside>
<datalist id="ttools">${["get_file_contents", "create_or_update_file", "commit_files", "patch_text", "delete_file", "create_branch", "delete_branch", "create_pull_request", "merge_pull_request", "issue_write", "push_files", "git_push", "github_api", "gh_run", "delete_repository"].map((t) => `<option value="${t}">`).join("")}</datalist>
</section><section data-v="tokens"${hid("tokens")}>
<h2>Extra GitHub tokens</h2><p class="muted">PATs of <b>other</b> GitHub accounts, or <b>GitHub Apps</b> (App ID + private key; their installations count as one extra token) (e.g. a friend's, for a joint project). A call on a repository one of them can reach (push access for writes) may run with it; everything else keeps the main token. Stored encrypted; this page never shows a token again. Prefer <b>mine</b> = the main token whenever it can do the call, the extra one only where needed; <b>this</b> = the extra token for every repository it reaches. Commits made with an extra token show that account as the author. Ask for a fine-grained, repository-limited, expiring token. Also possible: repo secret EXTRA_GH_PATS (one <code>name=token[,mine|this]</code> per line).</p>
<table><thead><tr><th>name</th><th>account</th><th>token</th><th>expires</th><th>prefer</th><th>class</th><th>only for</th><th>added</th><th>runner check</th><th></th></tr></thead><tbody id="xrows"></tbody></table><p class="muted" id="xrun"></p>
<p class="muted"><b>class</b> = how a connection whose "GitHub tokens it may use" is <code>default</code> gets this token: <b>all · full</b> (read and write; old behaviour, default for PATs), <b>all · read</b> (reads only; an App then gets a token GitHub limits to reading), <b>only listed</b> (only connections that name it; default for Apps). Naming a token in a connection's list always allows it (read-only connections: reads only). <b>only for</b> = owner or owner/repo patterns it may be used on, e.g. <code>friend friend2/proj</code> (empty = everywhere it reaches). In a connection's list you can also name one installation of an App (<code>full-app:friend</code>) or a group (<code>@friends</code>).</p>
<p>Token groups <span class="muted">(one per line: <code>friends = de-zone, full-app:di-kun</code>; use as <code>@friends</code> in a connection's list)</span><br><textarea id="xgroups" rows="3" cols="60" spellcheck="false" placeholder="friends = de-zone, full-app:di-kun"></textarea><br><button id="xgsave">Save groups</button> <span id="xgmsg"></span></p>
<p>Add: <input id="xname" class="s8" placeholder="name, e.g. friend"> <input id="xtok" type="password" autocomplete="off" class="s22" placeholder="ghp_... or github_pat_..."> <select id="xpref"><option value="default">default</option><option>mine</option><option>this</option></select> <button id="xadd">Add</button> · Default preference: <select id="xdef"><option>mine</option><option>this</option></select> <button id="xdset">Set</button> <span id="xmsg"></span></p>
</section><section data-v="apps"${hid("apps")}>
<h2>GitHub Apps</h2><p class="muted">Steps for every App: <b>1</b> create it (one click below, or by hand on GitHub) \u2192 <b>2</b> add it here (App ID + key; the one-click way does this for you) \u2192 <b>3</b> install it on an account \u2192 <b>4</b> approve that installation below. Its tokens list and class are on the Tokens &amp; routing page; the full-permission App is chosen on the App commands page.</p>
<table><thead><tr><th>App</th><th>on GitHub</th><th>1 created</th><th>3 installed</th><th>4 approved</th><th>App commands</th></tr></thead><tbody id="asteps"></tbody></table>
<h3>GitHub identities and hourly limits</h3>
<p class="muted">The setup table above covers admin-managed Apps. This inventory also includes the reserve and Connect Apps. A dash means not observed. Shared accounts count once in known totals.</p>
<div id="appRates" class="muted">Waiting for the runner report…</div>
<h3>Add an existing GitHub App</h3>
<p>Add a GitHub App: <input id="aname" class="s8" placeholder="name, e.g. friend-app"> <input id="aid" class="s8" placeholder="App ID"> <label>prefer <select id="apref"><option value="default">default</option><option>mine</option><option>this</option></select></label> <label>class <select id="acls"><option value="off" selected>only listed</option><option value="read">all \u00b7 read</option><option value="full">all \u00b7 full</option></select></label> <button id="aadd">Add App</button> <span id="amsg"></span><br><textarea id="akey" rows="3" cols="60" autocomplete="off" spellcheck="false" placeholder="private key: paste the .pem file (-----BEGIN RSA PRIVATE KEY----- ...) or pick it below"></textarea><br><input id="afile" type="file" accept=".pem,.key,.txt"> <span class="muted">Every repository the App is installed on (with write access to code for writes) can then be used, chosen like an extra token. App ID: the App's settings page, "App ID". The key is stored encrypted and never shown again; commits show the App as author.</span></p>
<h3>Make a new GitHub App with every permission</h3><p class="muted">One click creates a GitHub App (<b>public by default</b>) on your account (or an organization) with <b>every</b> GitHub permission at its highest level, and adds it to the list above with its key (GitHub hands the key over once; it is stored encrypted, never shown). Then install it on your account or a friend's (link shown after creation). <b>Each installation is used only after you approve it below</b> (anyone can install a public App). GitHub may add permissions later: tick them on the App's settings page. The list can be edited before creating (e.g. remove one GitHub refuses).</p>
<p>Name here: <input id="fname" class="s8" placeholder="e.g. full-app"> App name on GitHub: <input id="fapp" class="s8" placeholder="e.g. svm-mcp-full" maxlength="34"> Organization (empty = your account): <input id="forg" class="s8" placeholder="optional"> <select id="fpref"><option value="default">default</option><option>mine</option><option>this</option></select> <label><input id="fprivate" type="checkbox"> Private App (owner only)</label> <button id="fmake">Create on GitHub</button> <span id="fmsg"></span></p>
<details><summary>Permissions (${Object.keys(FULL_PERMISSIONS).length})</summary><p class="muted"><button type="button" id="fpver">Verified set (${Object.keys(FULL_PERMISSIONS).length})</button> <button type="button" id="fpall">Every permission the App commands use (${Object.keys(allCatalogPermissions(FULL_PERMISSIONS)).length}, experimental)</button> - GitHub's published manifest list is shorter than its web form; if GitHub refuses the long list, use the verified set and tick the rest on the App's settings page (Permissions).</p><textarea id="fperms" rows="12" cols="60" spellcheck="false">${JSON.stringify(FULL_PERMISSIONS, null, 1)}</textarea><textarea id="fpvset" hidden>${JSON.stringify(FULL_PERMISSIONS, null, 1)}</textarea><textarea id="fpaset" hidden>${JSON.stringify(allCatalogPermissions(FULL_PERMISSIONS), null, 1)}</textarea></details>
<h3>Installations of extra Apps</h3><p class="muted">Every account that installed one of the Apps above. Pending ones are <b>never used</b> until approved. A re-install gets a new id and needs a new approval. Revoke stops use within about a minute.</p>
<table><thead><tr><th>App</th><th>account</th><th>installation</th><th>repositories</th><th>state</th><th></th></tr></thead><tbody id="irows"></tbody></table><p><span id="imsg2"></span></p>
<h3>Signed-in users (App commands that act as a user)</h3>
<p class="muted">About 100 account commands (your emails, SSH / GPG keys, followers, starring ...) work only with a user's own sign-in to the App. Needs <b>Enable Device Flow</b> ticked in the App's settings on GitHub. A sign-in lasts 8 hours unless you add the App's client secret (App settings -> Client secrets -> Generate), then it renews itself; or switch off "Expire user authorization tokens" in the App's settings.</p>
<p class="muted"><b>Off by default.</b> While off: nobody can sign in, and existing sign-ins are kept but not used or renewed (Remove deletes them).</p>
<p>App: <select id="duapp"></select> <label><input type="checkbox" id="duon"> user sign-in on</label> <button id="dustart">Sign in a user</button> <span id="dumsg"></span></p><div id="ducode"></div>
<table><thead><tr><th>user</th><th>signed in</th><th>expires</th><th></th></tr></thead><tbody id="durows"></tbody></table>
<p>client secret: <input id="dusec" type="password" class="s22" autocomplete="off" placeholder="40 characters; empty + Save removes it"> <button id="dusecsave">Save</button> <span id="dusmsg"></span></p>
<h2>Other accounts via the App</h2><p class="muted">Accounts that installed the public <b>connect</b> GitHub App on their repositories (#187; setup: docs/OWNER-SETUP.md, section Connect App). An installation is used <b>only after you approve it here</b>; anyone can install a public App, so check the account first. A re-install gets a new id and must be approved again. Name in audit lines and in a connection's token list: <code>app:&lt;account&gt;</code>. Your own owners (ALLOWED_OWNERS) never use it.</p>
<table><thead><tr><th>account</th><th>installation</th><th>repositories</th><th>permissions</th><th>state</th><th></th></tr></thead><tbody id="crows"></tbody></table><p class="muted" id="crun"></p><p><span id="cmsg"></span></p>
</section><section data-v="tokens"${hid("tokens")}>
<h3>Token rules per repository</h3><p class="muted">Optional. One rule per line, first match wins: <code>owner/repo = token</code> prefers that token for the repository; add <code>only</code> to refuse calls it cannot do. Token: <b>main</b> (your own token), <b>reserve</b> (your reserve GitHub App: commits show the app as author), an extra token name, or <b>app:&lt;account&gt;</b> (an approved installation of the connect App, see Other accounts via the App). <code>*</code> matches any name part (<code>owner/*</code>). A rule never widens a connection: its "GitHub tokens it may use" still applies, and a call's own <code>token</code> argument or the connection's identity pin wins. Repositories without a rule keep the normal choice.</p>
<p><textarea id="rrules" rows="4" cols="60" placeholder="your-account/private-repo = reserve&#10;friend/* = friend only"></textarea></p>
<p>Add a rule: <input id="rrepo" class="s22" list="rrepos" placeholder="owner/repo or owner/*"> = <select id="rtok"></select> <label><input type="checkbox" id="ronly"> only</label> <button id="radd">Add line</button> · <button id="rsave">Save rules</button> <span id="rmsg"></span></p><datalist id="rrepos"></datalist>
<h3>Internal actions</h3><p class="muted">GitHub calls the server makes for itself: <b>audit</b> = writing the audit log, <b>labels</b> = repository look-ups for result labels, <b>guards</b> = read-only safety checks before writes, <b>polling</b> = wait_for_checks polls (default reserve; a repository rule or extra token for the repository still comes first), <b>logs</b> = copying finished runner job logs to LOG_KEEP_REPO (default reserve). <b>auto</b> = the normal choice (your token until it runs low, then the reserve); <b>reserve</b> = the reserve GitHub App, saving your own hourly calls; <b>user</b> = always your token. A choice that cannot run now falls back to auto.</p>
<p>${["audit", "labels", "guards", "polling", "logs"].map((a) => `${a}: <select id="it_${a}" data-it="${a}"><option>auto</option><option>reserve</option><option>user</option></select>`).join(" ")} <button id="iset">Save</button> <span id="imsg"></span></p>
</section><section data-v="maintenance"${hid("maintenance")}>
<h2>Backups (private config repo)</h2><p class="muted">Every save on this page is already copied to the private config repo (<code>profiles/</code>: connections + presets, settings, token page, connect-App approvals; never a token) and its git history keeps every version. Here you can also keep <b>named saves</b> and <b>restore</b> any of them. Each button starts the workflow "ops: profiles backups" (about a minute). A restore replaces the ticked parts: each connection in the backup gets an undo entry, connections not in the backup stay as they are, settings are also written to their repo variables, and tokens themselves are never in a backup (paste them again).</p>
<p>Save the current state as <input id="bname" class="s22" placeholder="e.g. before-cleanup"> <button id="bsave">Save</button> <button id="bref">Refresh list</button> <span id="bmsg"></span></p>
<p>Restore these parts: <label><input type="checkbox" data-bp="profiles" checked> connections + presets</label> <label><input type="checkbox" data-bp="settings" checked> settings</label> <label><input type="checkbox" data-bp="tokens" checked> token page</label> <label><input type="checkbox" data-bp="connect" checked> connect-App approvals</label></p>
<table><thead><tr><th>backup</th><th>time (UTC)</th><th>contents</th><th></th></tr></thead><tbody id="brows"></tbody></table><div id="bprev"></div><p class="muted" id="bstate"></p>
</section><section data-v="server"${hid("server")}>
<h2>Default admin page</h2>
<p><label>ADMIN_UI <select id="uiChoice"><option${newUi?'':' selected'}>classic</option><option${newUi?' selected':''}>new</option></select></label>
<button id="uiSettings" type="button">Review default</button> Classic is the default until you opt in. You can always open /admin/classic.</p>
<h2>Tools listed directly</h2><p class="muted">Prefix listing (the default): these tools appear as their own tools (so a client can ask for confirmation per tool); unticked ones are still reachable through the <code>github</code> tool. Saved here AND to the repo variable LISTED_TOOLS (an LLM can change it there + run the workflow "Worker settings"). Applies to every connection.</p>
<p id="lchecks"></p><p>Other tools: <input id="lextra" class="s28" placeholder="comma-separated tool names, e.g. get_job_logs"> <button id="lsave">Save</button> <button id="ldef">Default</button> <button id="lnone">None</button> <span id="lsmsg"></span></p>
<h2>&#x1F5C2;&#xFE0F; Repos</h2><p class="muted">The repositories the server writes on its own (repo variables). Pick one in the box (your repositories are listed) and press <b>Save</b>; it must exist and be writable with the main token. A runner reads these when it starts: after a save press <b>Hand over now</b> (Status) to use it at once. Switching the audit log keeps the old one readable for the Usage page.</p>
<div id="rpstorage"></div>
<table><thead><tr><th>what</th><th>variable</th><th>now</th><th>new value</th><th></th></tr></thead><tbody id="rprows"></tbody></table><datalist id="rpchoices"></datalist><p id="rpmsg"></p>
<h2>Runner settings</h2><p class="muted">Repo variables the runner reads when it <b>starts</b> (a running runner keeps its values until it stops after 15 idle minutes or is restarted). Empty = default (the variable is deleted); <code>off</code> = no limit. An LLM can change the same variables (e.g. <code>gh variable set UPLOAD_MAX_OPEN --body 500</code>).</p>
<table><thead><tr><th>variable</th><th>value</th><th>default</th><th>allowed</th><th>meaning</th></tr></thead><tbody id="rsrows"></tbody></table>
<p><button id="rssave">Save runner settings</button> <span id="rsmsg"></span></p>
<div id="logWritesHost"></div>
<fieldset id="cf-settings" disabled>
<legend>Cloudflare quota settings</legend>
<p>Use the deployed CF_QUOTA_SAVER value (default off) or override it here. Changes need no deploy.</p>
<p><label>Saver <select id="cf_quota_saver"><option value="">Use repository variable</option><option value="off">Off</option><option value="on">On</option></select></label></p>
<p><label>Worker requests to start saving (50–99%) <input id="cf_quota_saver_percent" type="number" min="50" max="99" required></label></p>
<p><label>Info, warning (%): two increasing integers from 1 to 100 <input id="cf_quota_alert_percents" size="9" placeholder="50,80" required></label></p>
<button type="button" id="cfSave">Save quota settings</button> <span role="status" id="cfResult"></span>
</fieldset>
</section><section data-v="maintenance"${hid("maintenance")}>
<h2>Auto-off timer</h2><p>Turn the admin page off after <input id="mins" type="number" min="1" class="s7" placeholder="minutes"> minutes <button id="tset">Set</button> <button id="tclr">No timer</button> <span id="tmsg"></span></p>
<h2>Login mode</h2><p><select id="mode"><option>both</option><option>either</option><option value="default">default (ADMIN_LOGIN_MODE)</option></select>
<button id="mset">Apply</button> <span id="mmsg"></span></p>
</section><section data-v="commands"${hid("commands")}>
<h2>App commands (full_app)</h2><p class="muted">One tool, <code>full_app</code>, runs <b>any</b> GitHub REST command the full-permission App can call: <span id="fainfo">\u2026</span> Each has a <b>risk</b>: 1 harmless read, 2 sensitive read, 3 normal write, 4 destructive / security write, 5 critical / account-wide. <b>Off</b> here = hidden and refused for every connection at once, whatever they are allowed. Each connection also needs its own level below (default off). Every call still obeys the connection's level, repos, write branches, protected paths and workflow rule (it is checked exactly like github_api).</p>
<p><label><input type="checkbox" id="faon"> <b>App commands on</b> for the server</label> \u00b7 App: <select id="faapp"></select> <button id="fasave">Save</button> <button id="faoff" class="danger">Switch off now</button> <span id="famsg"></span></p>
<p><button id="faacc" title="asks the runner which approved installations the chosen App has and which catalog permissions each one lacks">Check installations + missing permissions</button> <span id="faaccmsg"></span></p><div id="faaccout"></div>
<h3>Per connection</h3><p class="muted"><code>off</code>, or the highest risk 1-5, then optional <code>+pattern</code> (allow only these) and <code>-pattern</code> (never these). With perm: or cat: denies, explicitly allow +graphql-query or +graphql-mutation by name. Patterns: command names with up to four * wildcards, <code>perm:issues</code>, <code>kind:R</code> / <code>O</code> / <code>U</code> / <code>E</code> (repository / organization / user / enterprise), <code>cat:repos</code>. Example: <code>3 +perm:issues +perm:pull_requests -delete-*</code>.</p>
<table><thead><tr><th>connection</th><th>level</th><th>App commands</th><th></th></tr></thead><tbody id="fapol"></tbody></table><datalist id="fadl"></datalist><p><span id="fpmsg"></span></p>
<h3>Find and run a command</h3>
<p><input id="fawords" class="s22" placeholder="words, e.g. branch protection"> <select id="faperm"><option value="">every permission</option></select> <select id="fakind"><option value="">all kinds</option><option value="R">repository</option><option value="O">organization</option><option value="U">user</option><option value="E">enterprise</option><option value="A">the App itself</option></select> <label>risk up to <select id="farisk"><option>1</option><option>2</option><option>3</option><option>4</option><option selected>5</option></select></label> <button id="fafind">Find</button> <span id="fafmsg" class="muted"></span></p>
<table><thead><tr><th>command</th><th>method</th><th>path</th><th>risk</th><th>permissions</th><th></th></tr></thead><tbody id="farows"></tbody></table>
<div id="farun" hidden><h3 id="fartitle"></h3><p class="muted" id="fardoc"></p><div id="farparams"></div>
<p>account (installation; empty = from owner / org / enterprise): <input id="faracc" class="s9"></p>
<p>query (JSON object, optional)<br><textarea id="farq" rows="2" cols="60" spellcheck="false"></textarea></p>
<p>body (JSON, optional)<br><textarea id="farb" rows="5" cols="60" spellcheck="false"></textarea></p>
<p><button id="fadry">Dry run (show the request)</button> <button id="fago" class="danger">Run</button> <span id="farmsg"></span></p><pre id="farout" class="fout"></pre></div>
<details><summary>GraphQL with the App (Discussions, Projects, merge queues ...)</summary><p class="muted">A query is risk 2, a mutation risk 5 (type "mutation" to confirm). Account = which installation.</p>
<p><textarea id="fagq" rows="5" cols="60" spellcheck="false" placeholder="query { viewer { login } }"></textarea></p>
<p>variables (JSON, optional)<br><textarea id="fagv" rows="2" cols="60" spellcheck="false"></textarea></p>
<p>account: <input id="faga" class="s9"> <button id="fagdry">Dry run</button> <button id="fagrun" class="danger">Run</button> <span id="fagmsg"></span></p><pre id="fagout" class="fout"></pre></details>
</section><section data-v="overview"${hid("overview")}>
<h2>Recent admin events</h2><ul id="log" class="muted"></ul>
<div class="evc" id="evcard"><h3>Keep the events for good</h3>
<p class="muted">The list above shows only the last 50 events. Switch this on and every event is also written to a repository of yours, one file per week. Lines are only ever added, never changed.</p>
<p id="evstat" class="muted" role="status"></p>
<div class="evg"><label class="evchk" for="evon"><input type="checkbox" id="evon"> Write the events to a repository</label>
<label for="evrepo">Repository</label><input id="evrepo" list="evrepos" placeholder="owner/repo" autocomplete="off" autocapitalize="off" spellcheck="false"><datalist id="evrepos"></datalist>
<label for="evbranch">Branch</label><input id="evbranch" placeholder="main" autocomplete="off" autocapitalize="off" spellcheck="false">
<span>Written with</span><span id="evwith">the main token</span></div>
<p id="evnote" class="muted"></p>
<p><button type="button" id="evsave" disabled>Save</button> <button type="button" id="evflush" disabled>Write now</button> <button type="button" id="evretry" hidden>Try again</button> <button type="button" id="evack" hidden>I have checked the week list</button> <span id="evmsg" role="status"></span></p>
<h3>Older weeks</h3><p id="evwmsg" class="muted"></p><ul id="evweeks" class="evw"></ul><button type="button" id="evyears" hidden>Older years</button>
<div id="evview" hidden><h3 id="evvt"></h3><ul id="evvl" class="evl"></ul><p><button type="button" id="evmore">Show older</button> <button type="button" id="evclose">Close</button> <span id="evvmsg" class="muted" role="status"></span></p></div></div></section></div>
<div id="rwarn" role="alertdialog" aria-labelledby="rwh"><div><h3 id="rwh">&#9888; RISKY CHANGE &mdash; connection <code id="rwid"></code></h3><p>This save gives the connection powerful access:</p><ul id="rwlist"></ul><p id="rwother" class="muted"></p><p>Only continue if you trust the agent that uses this connection.</p><p><button id="rwyes">Yes, save anyway</button> <button id="rwno">Cancel</button></p></div></div>
<script nonce="${nonce}">
const VIEW=${JSON.stringify(view)};
const onPage=(...v)=>VIEW==="all"||v.indexOf(VIEW)>=0;
function fapT(v){return !v||v==="off"?"off":typeof v==="string"?v:[String(v.max_risk)].concat((v.allow||[]).map((x)=>"+"+x),(v.deny||[]).map((x)=>"-"+x),v.tokens?["tokens"]:[]).join(" ")}var __name=(f)=>f; // the deploy bundler (esbuild keepNames) adds __name(fn,"x") calls inside functions copied below with .toString(); in the browser it is a no-op
const $=(i)=>document.getElementById(i);${preview ? rulesScript : ''}${copy ? policyScript : ''}
const api=async(p,b,ms=25000)=>{const ac=new AbortController();const tm=setTimeout(()=>ac.abort(),ms);let r;try{r=await fetch(p,b===undefined?{credentials:"same-origin",signal:ac.signal}:{method:"POST",credentials:"same-origin",signal:ac.signal,headers:{"content-type":"application/json","x-admin":"1"},body:JSON.stringify(b)})}catch(e){clearTimeout(tm);if(e&&e.name==="AbortError")throw new Error("no answer from the server within "+(ms/1000)+" s ("+p+")");throw e}if(r.status===401)clearEditorSession();let d={};try{d=await r.json()}catch(e){if(ac.signal.aborted||p==='/admin/api/connection')throw e}finally{clearTimeout(tm)}if(r.status===401&&p!=="/admin/login"&&$("app").style.display==="block"){$("login").style.display="";$("lmsg").textContent="Your admin login ended (timed out, or logged out elsewhere): log in again. Connection drafts were cleared for privacy.";$("login").scrollIntoView()}return{s:r.status,d,capWarning:p==='/admin/api/runner-settings' && b ? r.headers?.get?.('x-mcp-cap-warning') : null}};
const pageErr=(x)=>{const t=String(x||"unknown error").replace(/[<>&"]/g,(c)=>({"<":"&lt;",">":"&gt;","&":"&amp;",'"':"&quot;"}[c]));const h='<span class="err"><b>Page error:</b> '+t+' (check the current state before retrying)</span>';const m=document.querySelector("#cpb .m");const cp=document.getElementById("cp");if(m&&cp&&cp.style.display==="block")m.innerHTML=h;else{const s=document.getElementById("smsg");if(s)s.innerHTML=h}const g=document.getElementById("gmsg");if(g){g.innerHTML=h;g.hidden=false}};
window.addEventListener("error",(e)=>pageErr(e.message));window.addEventListener("unhandledrejection",(e)=>pageErr((e.reason&&e.reason.message)||e.reason));
const esc=(s)=>String(s??"").replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const reviewUi=choice=>{
  const sheet=$("uiReview"),apply=$("uiApply"),cancel=$("uiCancel");
  $("uiSummary").textContent="Default admin page: ${newUi?'new':'classic'} → "+choice;
  $("uiResult").textContent="";
  cancel.onclick=()=>sheet.close();
  apply.onclick=async()=>{
    apply.disabled=cancel.disabled=true;
    sheet.oncancel=e=>e.preventDefault();
    try {
      const {s,d}=await api("/admin/next-data/settings",{ADMIN_UI:choice});
      if(s!==200||!d.ok)throw Error();
      location.assign(choice==="new"?"${ADMIN_BOOKMARKS[V]}":"/admin/classic${V==='overview'?'':'/'+V}");
    } catch { $("uiResult").textContent="Save unconfirmed. Reload to check the default."; }
    finally {apply.disabled=cancel.disabled=false;sheet.oncancel=null;}
  };
  sheet.showModal();cancel.focus();
};
$("uiSwitch").onclick=()=>reviewUi("${newUi?'classic':'new'}");
$("uiSettings").onclick=()=>reviewUi($("uiChoice").value);
const csv=(v)=>v.split(",").map((x)=>x.trim()).filter(Boolean);
const isoToLocal=(v)=>{if(!v)return"";const d=new Date(v);if(isNaN(d))return"";const p=(n)=>String(n).padStart(2,"0");return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate())+"T"+p(d.getHours())+":"+p(d.getMinutes())};const localToIso=(v)=>{if(!v)return null;const d=new Date(v);return isNaN(d)?null:d.toISOString()};
let tiers=[];let profs={};let uAuto=false;let paused=null;let pend=null;let tLoaded=false;let defTier;let curMode;const faOnNow=()=>(typeof faD!=="undefined"&&faD&&faD.cfg)?!!faD.cfg.on:undefined;
${assessChange.toString()}
${usageView.toString()}
$("rwno").onclick=()=>{pend=null;$("rwarn").style.display="none"};
$("rwyes").onclick=()=>{const t=pend;pend=null;$("rwarn").style.display="none";if(t){t.tr.dataset.ok=t.k;t.tr.querySelector('[data-a="save"]').click()}};
function fillQuotaSettings(config){
  const fields=$('cf-settings');
  if(!config || !fields.disabled)return;
  $('cf_quota_saver').value=config.override;
  $('cf_quota_saver_percent').value=config.saverPercent;
  $('cf_quota_alert_percents').value=config.alertPercents.join(',');
  fields.disabled=false;
  if(location.hash==='#cf-settings')fields.scrollIntoView();
}
$('cfSave').onclick=async()=>{
  const values={};
  for(const field of $('cf-settings').querySelectorAll('input,select')){
    if(!field.reportValidity())return;
    values[field.id]=field.value;
  }
  $('cfSave').disabled=true;
  try {
    const {s,d}=await api('/admin/api/quota-settings',values);
    $('cfResult').textContent=s===200?'Quota settings saved.':d.error||'Could not save quota settings.';
    if(s===200)await sLoad();
  } finally { $('cfSave').disabled=false; }
};
function quotaTrend(q){
  const start=Date.parse(q.today+'T00:00:00Z');
  const dates=Array.from({length:8},(_,i)=>new Date(start-i*86400000).toISOString().slice(0,10));
  const heads=dates.map(date=>'<th scope="col">'+date+'</th>').join('');
  const rows=q.rows.map(r=>{
    const cells=dates.map(date=>{
      const day=q.days.find(d=>d.date===date), n=day?.used?.[r.key];
      if(day?.unsupported?.includes(r.key))return '<td>unsupported</td>';
      if(!Number.isFinite(n)||n<0)return '<td>—</td>';
      const pct=n*100/r.limit;
      return '<td><progress aria-hidden="true" max="100" value="'+Math.min(100,pct)+'"></progress> '+pct.toFixed(2)+'%</td>';
    }).join('');
    return '<tr><th scope="row">'+esc(r.label)+'</th>'+cells+'</tr>';
  }).join('');
  return '<h3>Last 8 UTC days · % of daily limit</h3><p>— means no measurement.</p><div class="quota-scroll" tabindex="0" role="region" aria-label="Daily quota history"><table id="cfTrend"><thead><tr><th>Resource</th>'+heads+'</tr></thead><tbody>'+rows+'</tbody></table></div>';
}
function showQuota(q){
  const box=$('cfquota');if(!box||!Array.isArray(q?.rows)||!Array.isArray(q.days))return;
  const fmt=n=>Number.isFinite(n)?n.toLocaleString('en-US'):'—';
  const stamp=q.at?'Measured '+new Date(q.at).toISOString():'No measurement yet';
  const state=(q.saver?'Saver active':q.enabled?'Saver armed':'Saver off')+' · Worker threshold '+q.saverPercent+'% · Alerts '+q.alertPercents.join('%, ')+'%';
  const rows=q.rows.map(r=>'<tr><td>'+esc(r.label)+'</td><td><progress max="100" value="'+Math.min(100,r.percent||0)+'"></progress> '+(r.percent==null?(r.state==='unsupported'?'unsupported':'unknown'):r.percent.toFixed(2)+'%')+'</td><td>'+fmt(r.used)+' / '+fmt(r.limit)+'</td><td>'+fmt(r.projected)+'</td></tr>').join('');
  const history=q.days.map(day=>{
    const line=(label,counts)=>'<tr><td>'+esc(label)+'</td>'+q.rows.map(r=>'<td>'+fmt(counts?.[r.key])+'</td>').join('')+'</tr>';
    return line(day.date+' · account',day.used)+(day.scripts||[]).map(x=>line(x.name,x.used)).join('');
  }).join('');
  const when=t=>Number.isFinite(t)?new Date(t).toISOString():'not recorded';
  const status='Last attempt: '+when(q.lastAttempt)+' · Last success: '+when(q.lastSuccess)+' · Outcome: '+(q.outcome||'unknown')+' · Error: '+(q.attemptError||'none recorded');
  box.innerHTML='<p>'+esc(status)+'</p><p>'+esc(stamp+' · '+state)+'</p>'+(q.error?'<p class="err">'+esc(q.error)+'</p>':'')+'<div class="quota-scroll"><table><tr><th>Resource</th><th>Used</th><th>Used / limit</th><th>Projected by midnight</th></tr>'+rows+'</table></div>'+quotaTrend(q)+'<details><summary>Today and previous 7 UTC days by script</summary><p>— means unavailable or not attributed by Cloudflare. Account totals include script usage.</p><div class="quota-scroll"><table><tr><th>UTC day / script</th>'+q.rows.map(r=>'<th>'+esc(r.label)+'</th>').join('')+'</tr>'+history+'</table></div></details>';
}
async function sLoad(){const {s,d}=await api("/admin/api/status");if(s!==200)return;const x=d.status;paused=d.paused;showQuota(d.cloudflare);fillQuotaSettings(d.quotaSettings);
$("alerts").innerHTML=d.alerts.length?"<ul>"+d.alerts.map((a)=>'<li class="'+(a.level==="warn"?"err":"muted")+'">'+esc(a.text)+"</li>").join("")+"</ul>":'<p class="ok">No alerts.</p>';
$("st").textContent=["Worker "+x.worker_version,"runner "+x.runner+(x.runner_version?" "+x.runner_version:""),x.runner_transport?"via "+x.runner_transport:"",x.runner_run_id?"run "+x.runner_run_id:"",x.runner_since?"up since "+x.runner_since:"",x.runner==="up"&&x.runner_minutes_left!==null?"time limit in about "+x.runner_minutes_left+" min (it hands over before that)":"",x.requests!==null?x.requests+" calls served":"",x.in_flight!==null?x.in_flight+" in flight":"",x.worker_in_flight!=null?x.worker_in_flight+" active or waiting on this Worker isolate":"",x.idle_seconds!==null?"idle "+x.idle_seconds+" s":"",d.last_handover?"last manual hand-over "+d.last_handover.at:"","checked "+d.at].filter(Boolean).join(" \u00b7 ");
$("stop").textContent=paused?"Resume ("+paused.ids.length+" stopped connections)":"Emergency stop";cguard=d.code_guard;
$("clock").textContent=cguard&&cguard.lock?"Unlock code (locked since "+String(cguard.since||"").slice(0,16)+")":"Lock code";
$("cgspec").value=cguard?(cguard.spec==="off"?"off":cguard.spec.split(";").join("\\n")):"";$("cgnote").textContent=cguard?(cguard.custom?"set on this page":"default: "+cguard.default_spec)+(cguard.lock?" \u2014 LOCKED":""):""}
$("sref").onclick=()=>sLoad();
let cguard=null;
$("clock").onclick=async()=>{const l=!!(cguard&&cguard.lock);if(!confirm(l?"Unlock: connections allowed to write workflows may change workflow files and server code again?":"LOCK CODE: refuse writes to workflow files and the guarded server code for EVERY connection now? (Unlock undoes it.)"))return;const {s,d}=await api("/admin/api/codeguard",{action:l?"unlock":"lock"});$("smsg").innerHTML=s===200?'<span class="ok">'+(l?"unlocked":"locked")+" \u2014 "+esc(d.note)+"</span>":'<span class="err">'+esc(d.error||("error "+s))+"</span>";sLoad()};
async function cgSet(spec,confirmOff){const {s,d}=await api("/admin/api/codeguard",{action:"set",spec,confirm:confirmOff?"off":undefined});if(s===409&&d.code==="confirm_off"){if(confirm("Turn the code guard OFF (server code no longer guarded like workflow files)?"))return cgSet(spec,true);return}$("cgmsg").innerHTML=s===200?'<span class="ok">saved \u2014 '+esc(d.note)+"</span>":'<span class="err">'+esc(d.error||("error "+s))+"</span>";sLoad()}
$("cgsave").onclick=()=>cgSet($("cgspec").value.split("\\n").map((x)=>x.trim()).filter(Boolean).join(";")||"off");
$("cgdef").onclick=()=>cgSet(null);
let udata=null;
const UCOLS=["calls","errors","error_pct","refused","writes","gh","gh_per_call","avg_ms","p50","p95"];
function uQuery(){const v=$("udays").value;if(v!=="custom")return "days="+v;const f=$("ufrom").value,t=$("uto").value;if(!f&&!t)return null;if(f&&t&&f>t)return null;return [f?"from="+f:"",t?"to="+t:""].filter(Boolean).join("&")}
$("udays").onchange=()=>{const c=$("udays").value==="custom";$("urange").hidden=!c;if(c&&!$("uto").value)$("uto").value=new Date().toISOString().slice(0,10)};
let uBusy=false,uAgain=false,uTimer=null;async function uLoad(){if(uBusy){uAgain=true;return}uBusy=true;try{do{uAgain=false;await uLoad0()}while(uAgain)}finally{uBusy=false}}
$("uauto").onchange=()=>{clearInterval(uTimer);uTimer=$("uauto").checked?setInterval(()=>{if(!document.hidden)uLoad().catch(()=>{})},60000):null};
async function uLoad0(){udata=null;$("ucsv").disabled=true;$("ujson").disabled=true;const uq=uQuery();if(!uq){$("umsg").innerHTML='<span class="err">pick a start and/or end date (start before end)</span>';return}$("umsg").textContent="loading\\u2026";const {s,d}=await api("/admin/api/usage?"+uq+($("utests").checked?"&tests=1":"")+($("uconn").value?"&conn="+encodeURIComponent($("uconn").value):"")+($("ucmp").checked?"&compare=1":""),undefined,60000);
showQuota(d.cloudflare);
if(s!==200||d.error||!d.enabled){udata=null;$("ucsv").disabled=true;$("ujson").disabled=true}
if(s!==200||d.error){$('uout').innerHTML='';$("umsg").innerHTML='<span class="err">'+esc((d&&d.error)||("error "+s))+'</span>';$("uwake").hidden=!(d&&d.asleep);return}$("uwake").hidden=true;
if(!d.enabled){$("umsg").textContent="usage rollups are off: "+(d.reason||"");$("uout").innerHTML="";return}
{const cv=$("uconn").value,ids=(d.conn_ids||[]).slice();if(cv&&!ids.includes(cv))ids.push(cv);const nm=Object.fromEntries(Object.entries(profs).map(([k,v])=>[k,(v&&v.label)||""]));$("uconn").innerHTML='<option value="">all agents</option>'+ids.map((c)=>'<option value="'+esc(c)+'"'+(c===cv?" selected":"")+'>'+esc(nm[c]?nm[c]+" ("+c+")":c==="admin"?"admin page (you)":c)+'</option>').join("")}
udata=d;$("ucsv").disabled=false;$("ujson").disabled=false;$("uat").textContent="loaded at "+new Date().toLocaleTimeString();
$("umsg").textContent=(d.range?d.range.from+" \\u2192 "+d.range.to+" \\u00b7 ":"")+(d.range&&d.range.clamped?"limited to the last "+d.range.max_days+" days of that period \\u00b7 ":"")+(!d.range&&$("udays").value!=="1"&&$("udays").value!=="7"&&$("udays").value!=="14"?"this runner is older: longer periods and dates work after the next hand-over \\u00b7 ":"")+d.days.length+" day(s) with data"+(d.missing.length?" \\u00b7 no file for "+d.missing.length+" day(s)":"")+(d.test_calls&&d.test_calls.calls?" \\u00b7 "+d.test_calls.calls+" test calls ("+d.test_calls.errors+" deliberate errors) "+(d.test_calls.included?"included":"left out"):"");
if(d.range?.incomplete){$('umsg').textContent='Incomplete usage range — only verified fragments are available.';$('ucsv').disabled=true;$('ujson').disabled=true;udata=null}
else if(d.range?.comparison_incomplete)$('umsg').textContent+=' · Previous period incomplete; comparison unavailable.';
$("uout").innerHTML=usageView(d,Object.fromEntries(Object.entries(profs).map(([k,v])=>[k,(v&&v.label)||""])))}
$("uload").onclick=()=>uLoad().catch((e)=>pageErr(e&&e.message));
$("uout").addEventListener("click",(ev)=>{const x=ev.target.closest&&ev.target.closest("[data-tip]");const o=$("uvtip");if(!x||!o)return;o.textContent=x.getAttribute("data-tip")});
$("uwake").onclick=async()=>{$("uwake").disabled=true;$("umsg").textContent="starting the runner\\u2026";const {s,d}=await api("/admin/api/wake",{}).catch((e)=>({s:0,d:{error:(e&&e.message)||"could not reach the admin page"}}));if(s!==200){$("umsg").innerHTML='<span class="err">'+esc(d.error||("error "+s))+'</span>';$("uwake").disabled=false;return}
const t0=Date.now();const tick=async()=>{$("umsg").textContent="waiting for the runner ("+Math.round((Date.now()-t0)/1000)+" s)\\u2026";const left=180000-(Date.now()-t0);const {s:s2,d:d2}=await api("/admin/api/usage?"+(uQuery()||"days=7"),undefined,Math.max(5000,Math.min(60000,left))).catch(()=>({s:0,d:{}}));if(s2===200&&!d2.error){$("uwake").disabled=false;return uLoad().catch((e)=>pageErr(e&&e.message))}if(Date.now()-t0+15000<175000)setTimeout(tick,15000);else{$("umsg").innerHTML='<span class="err">the runner did not come up within 3 minutes; try Load usage later</span>';$("uwake").disabled=false}};setTimeout(tick,15000)};
$("ujson").onclick=()=>{if(!udata)return;const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify(udata,null,1)],{type:"application/json"}));a.download="github-mcp-usage-"+(udata.range?udata.range.from+"_to_"+udata.range.to:"period")+".json";document.body.appendChild(a);a.click();a.remove()};
$("ucsv").onclick=()=>{if(!udata)return;const q=(v)=>{const s=String(v??"");return /[",\\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s};
const lines=[["tool",...UCOLS].join(",")].concat(udata.by_tool.map((r)=>["tool",...UCOLS].map((c)=>q(r[c])).join(",")));
const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([lines.join("\\n")+"\\n"],{type:"text/csv"}));const ud=udata.days.concat(udata.missing).sort();a.download="github-mcp-usage-"+(udata.range?udata.range.from+"_to_"+udata.range.to:ud[0]+"_to_"+ud[ud.length-1])+".csv";document.body.appendChild(a);a.click();a.remove()};
const tres=(x)=>!x?'<span class="muted">never run</span>':x.error?'<span class="err">'+esc(x.error)+'</span>':x.status!=="completed"?'<b>'+esc(x.status)+'</b>':x.conclusion==="success"?'<span class="ok"><b>passed</b></span>':'<span class="err"><b>'+esc(x.conclusion||"?")+'</b></span>';
async function tLoad(){const {s,d}=await api("/admin/api/tests");if(s!==200)return;$("trows").innerHTML=d.suites.map((t)=>'<tr data-suite="'+esc(t.id)+'"><td>'+esc(t.name)+' <span class="muted">('+esc(t.file)+')</span></td><td>'+(t.last&&t.last.created_at?(t.last.url?'<a href="'+esc(t.last.url)+'" target="_blank" rel="noopener noreferrer">'+esc(t.last.created_at)+'</a>':esc(t.last.created_at))+(t.last.sha?' <span class="muted">on '+esc(t.last.sha)+'</span>':''):'')+'</td><td>'+tres(t.last)+'</td><td><button data-tsuite="'+esc(t.id)+'">Run</button></td></tr>').join("")}
$("tref").onclick=()=>tLoad();
$("trows").addEventListener("click",async(ev)=>{const b=ev.target.closest("button[data-tsuite]");if(!b)return;const {s,d}=await api("/admin/api/tests",{suite:b.dataset.tsuite});$("tmsg2").innerHTML=s===200?'<span class="ok">'+esc(d.note)+'</span>':'<span class="err">'+esc(d.error||("error "+s))+'</span>';setTimeout(tLoad,4000)});
$("hand").onclick=async()=>{if(!confirm("Start a new runner now? The current runner finishes its calls and stops (about 60 s)."))return;const {s,d}=await api("/admin/api/handover",{confirm:"handover"});$("smsg").innerHTML=s===200?'<span class="ok">hand-over started (slot '+esc(d.slot)+") \u2014 "+esc(d.note)+"</span>":'<span class="err">'+esc(d.error||("error "+s))+"</span>";sLoad();load()};
$("stop").onclick=async()=>{const r=!!paused;if(!confirm(r?"Switch the "+paused.ids.length+" stopped connections back on?":"EMERGENCY STOP: switch EVERY enabled connection off now? (Resume undoes it.)"))return;const {s,d}=await api("/admin/api/stop",r?{action:"resume"}:{action:"stop",confirm:"stop"});$("smsg").innerHTML=s===200?'<span class="ok">'+(r?"resumed "+d.resumed.length:"stopped "+d.stopped.length+" \u2014 "+esc(d.note))+"</span>":'<span class="err">'+esc(d.error||("error "+s))+"</span>";load()};
const psum=(p)=>[p.tier,p.enabled===false?"disabled":"",p.repos&&p.repos.length?"repos "+p.repos.join(", "):"",p.write_branches&&p.write_branches.length?"branches "+p.write_branches.join(", "):"",p.deny_paths&&p.deny_paths.length?"deny "+p.deny_paths.join(", "):"",p.workflow_writes&&p.workflow_writes!=="off"?"workflows "+(Array.isArray(p.workflow_writes)?p.workflow_writes.join(", "):p.workflow_writes):"",p.copy_needs_workflows?"copies need workflows":"",p.api_rules&&p.api_rules.length?"api "+p.api_rules.join(", "):"",p.extra_tokens&&p.extra_tokens!=="default"?"extra tokens "+(Array.isArray(p.extra_tokens)?p.extra_tokens.join(", "):p.extra_tokens):"",p.token_choice&&p.token_choice!=="auto"?"identity "+p.token_choice:"",Array.isArray(p.token_access)?"tokens "+p.token_access.join(", "):"",p.allow_tools&&p.allow_tools.length?"only "+p.allow_tools.join(", "):"",p.deny_tools&&p.deny_tools.length?"no "+p.deny_tools.join(", "):"",p.calls_per_minute?p.calls_per_minute+"/min":"",p.listing?"listing "+p.listing:"",p.expires_at?"expires "+p.expires_at:"",p.oauth_idle_days===0?"no idle limit":p.oauth_idle_days?"idle limit "+p.oauth_idle_days+" d":""].filter(Boolean).join(" · ");
const rbox=(r)=>{if(!r.restore)return"";const x=r.restore;const warn=x.via&&r.via&&x.via!==r.via;
return '<div class="rst"><b>Reconnected?</b> '+(x.live?"Another sign-in":"An earlier sign-in")+' of this app (<code>'+esc(x.from)+'</code>'+(x.ended?", ended "+esc(x.ended):"")+(x.via?", sent back to <code>"+esc(x.via)+"</code>":"")+') had: <b>'+esc(psum(x.profile))+'</b>'+(warn?' <span class="err">— different site than this sign-in ('+esc(r.via)+'): check before restoring</span>':'')+'<br><button data-a="restore">Restore these permissions</button> <button data-a="dismiss">Dismiss</button></div>'};
let cur=null;let dirty=false;let rowsById={};let presets={builtin:{},custom:{}};
let exactExpiry=null;
const readExpiry=(original,input)=>original===undefined?localToIso(input.value):original;
function expiryInput(ev){if(ev.target.dataset.k==='expires_at')exactExpiry=undefined;}
$('cp').addEventListener('input',expiryInput);
$('cp').addEventListener('change',expiryInput);
const editorBuild=${JSON.stringify(buildId)};
const editor=(${connectionDraft.toString()})(fapT,undefined,id=>rowsById[id]?.row_rev);
let listGeneration=0;
// Keep only the selected ID on this navigation entry, never the form contents.
function selectDraft(id){
  try{
    const state={...history.state};
    if(id)state.connectionDraft=id;else delete state.connectionDraft;
    history.replaceState(state,'');
  }catch{}
}
let recoveryId=null;
try{if(performance.getEntriesByType('navigation')[0]?.type==='reload')recoveryId=cur=history.state?.connectionDraft??null}catch{}
function clearEditorSession(){
  editor.clearAll();recoveryId=null;selectDraft(null);cur=null;dirty=false;exactExpiry=null;pend=null;
  $('cpb').replaceChildren();$('cp').style.display='none';$('rwarn').style.display='none';
}
function draftFields(box){
  return Object.fromEntries([...box.querySelectorAll('[data-k]')].map(el=>[el.dataset.k,el.type==='checkbox'?el.checked:el.value]));
}
function keepDraft(box){
  const stored=editor.remember(draftFields(box),exactExpiry,box.dataset.fh);
  box.querySelector('[data-storage-warning]').hidden=stored;
  selectDraft(stored?cur:null);
}
function restoreDraft(box,id,profile){
  const current=draftFields(box);
  const draft=editor.restore(id,profile,current);
  if(!draft){editor.discard(id);return}
  const expiry=draft.exactExpiry===undefined?localToIso(draft.fields.expires_at):draft.exactExpiry;
  if(editor.equal(current,draft.fields)&&expiry===profile.expires_at){editor.discard(id);return}
  if(draft.stale)editor.open(id,draft.base,draft.revision);
  for(const el of box.querySelectorAll('[data-k]')){
    const value=draft.fields[el.dataset.k];
    if(el.type==='checkbox')el.checked=value;else el.value=value;
  }
  exactExpiry=draft.exactExpiry;
  if(draft.historyAt)box.dataset.fh=draft.historyAt;
  dirty=true;
  const banner=box.querySelector('[data-restored-draft]');banner.hidden=false;
  if(draft.stale){
    banner.textContent='Restored draft: your draft was made against an older version. Review the differences before saving.';
    const mine={...draft.fields,expires_at:expiry};
    for(const k of ['repos','write_branches','deny_paths','allow_tools','deny_tools','api_rules'])mine[k]=csv(mine[k]||'');
    mine.copy_needs_workflows=mine.copy_needs_workflows==='on';
    conflictView(box,id,mine,profile,banner.textContent);
  }
}
function edited(){dirty=true;editor.edit();keepDraft($('cpb'));const notice=$('cpb').querySelector('.m');if(notice)notice.textContent='Unsaved changes.';$('cpb').querySelector('[data-conflicts]')?.remove()}
function showOutcomes(){
  for(const row of $('rows').querySelectorAll('tr[data-id]')){
    const text=editor.outcomes.get(row.dataset.id);if(!text)continue;
    let el=row.querySelector('[data-save-outcome]');
    if(!el){el=document.createElement('div');el.dataset.saveOutcome='';el.setAttribute('role','status');row.cells[0].append(el)}
    el.textContent=text;
  }
}
function conflictView(box,id,mine,theirs,reason,revision=rowsById[id]?.row_rev){
  const fields=editor.differences(editor.base,mine,theirs);
  const section=document.createElement('fieldset'),title=document.createElement('legend');
  section.dataset.conflicts='';title.textContent='Review changes';section.append(title,reason);
  box.querySelector('[data-conflicts]')?.remove();box.querySelector('.bar').before(section);
  const pending=new Set(fields);
  function resolved(){
    editor.open(id,theirs,revision);dirty=true;delete box.dataset.ok;section.remove();keepDraft(box);
    box.querySelector('.m').textContent='Review your draft, then press Save.';
  }
  if(!fields.length){resolved();return}
  for(const key of fields){
    const card=document.createElement('div');card.dataset.conflictField=key;
    const label=document.createElement('strong');label.textContent=key;card.append(label);
    for(const [name,value] of [['Their value',theirs[key]],['Your value',mine[key]]]){
      const line=document.createElement('div');line.textContent=name+': '+JSON.stringify(value);card.append(line);
    }
    for(const choice of ['mine','theirs']){
      const button=document.createElement('button');button.type='button';button.dataset.choice=choice;
      button.textContent=choice==='mine'?'Keep mine':'Take theirs';
      button.onclick=()=>{
        if(!section.isConnected||cur!==id)return;
        if(choice==='theirs'){
          const input=Array.from(box.querySelectorAll('[data-k]')).find(el=>el.dataset.k===key);
          const value=theirs[key];
          if(!editor.takeField(input,key,value,isoToLocal,fields=>fill(box,fields))){
            box.querySelector('.m').textContent='Field unavailable: '+key+'. Draft kept. Reload before saving.';
            return;
          }
          if(key==='expires_at')exactExpiry=value??null;
        }
        editor.edit();dirty=true;pending.delete(key);card.remove();if(!pending.size)resolved();else keepDraft(box);
      };
      card.append(button);
    }
    section.append(card);
  }
  section.scrollIntoView({block:'nearest'});
}
${applyPreset.toString()}
${pickList.toString()}
${pickToggle.toString()}
const PK=${JSON.stringify(PICK_FIELDS)};let sug=null,sugP=null;
const sugLoad=()=>sug?Promise.resolve(sug):(sugP=sugP||api("/admin/api/suggest").then(({s,d})=>{sug=s===200?d:{};return sug}));
function pkOpts(k){const f=PK[k];const d=sug||{};const all=[...(f.fixed||[]),...(d[f.src]||[])];return all.filter((x,i)=>all.indexOf(x)===i)}
function pkChips(w,inp){w.querySelector(".chips").innerHTML=pickList(inp.value).map((v)=>'<span class="chip">'+esc(v)+'<button type="button" data-pkx="'+esc(v)+'" title="remove">×</button></span>').join("")||'<span class="muted">nothing chosen</span>'}
function pkList(w,inp){const b=w.querySelector(".pko");if(!b)return;const k=w.dataset.for;const q=(w.querySelector("[data-pq]").value||"").toLowerCase();const cur=pickList(inp.value);const o=pkOpts(k).filter((x)=>!q||x.toLowerCase().includes(q));
b.innerHTML=(sug?"":'<span class="muted">loading…</span>')+o.slice(0,150).map((x)=>'<button type="button" data-pkv="'+esc(x)+'"'+(cur.includes(x)?' class="on"':'')+'>'+esc(x)+'</button>').join("")+(o.length>150?'<div class="muted">'+(o.length-150)+' more: type to filter</div>':'')+(k==="repos"&&sug&&sug.repos_error?'<div class="err">'+esc(sug.repos_error)+'</div>':'')+(sug&&!o.length?'<div class="muted">no choices: type your own above</div>':'')}
function pkSync(box){for(const k of Object.keys(PK)){const inp=box.querySelector('input[data-k="'+k+'"]');if(!inp)continue;let w=inp.nextElementSibling;
if(!w||!w.classList.contains("pk")){w=document.createElement("div");w.className="pk";w.dataset.for=k;w.innerHTML='<span class="chips"></span> <button type="button" data-pko>choose…</button><div class="pkb" hidden><input data-pq placeholder="filter the choices"><div class="pko"></div></div>';inp.after(w)}
pkChips(w,inp);pkList(w,inp)}}
const pkInp=(w)=>w.previousElementSibling;
$("cp").addEventListener("click",async(ev)=>{const x=ev.target.closest("[data-pkx],[data-pkv],[data-pko]");if(!x)return;const w=x.closest(".pk");if(!w)return;ev.preventDefault();ev.stopPropagation();const inp=pkInp(w);const k=w.dataset.for;
if(x.hasAttribute("data-pko")){const b=w.querySelector(".pkb");b.hidden=!b.hidden;x.textContent=b.hidden?"choose…":"hide choices";if(!b.hidden){pkList(w,inp);await sugLoad();pkList(w,inp);w.querySelector("[data-pq]").focus()}return}
const v=x.dataset.pkx??x.dataset.pkv;inp.value=pickToggle(inp.value,v,PK[k].exclusive||[]);inp.dispatchEvent(new Event("input",{bubbles:true}))},true);
$("cp").addEventListener("input",(ev)=>{const t=ev.target;if(t.hasAttribute("data-pq")){const w=t.closest(".pk");pkList(w,pkInp(w));return}if(t.dataset.k&&PK[t.dataset.k]){const w=t.nextElementSibling;if(w&&w.classList.contains("pk")){pkChips(w,t);pkList(w,t)}}});
const F=(lab,help,inner)=>'<label>'+lab+'</label>'+inner+(help?'<div class="h">'+help+'</div>':'');
const pgrp=(n)=>n.startsWith("Risk ")?0:n.startsWith("AI chat")?1:n.startsWith("Like ")?2:3;
const popts=()=>{const b=Object.keys(presets.builtin);const og=(l,i)=>{const a=b.filter((n)=>pgrp(n)===i);return a.length?'<optgroup label="'+l+'">'+a.map((n)=>'<option value="b:'+esc(n)+'">'+esc(n)+'</option>').join("")+'</optgroup>':""};return '<option value="">(choose a preset)</option>'+og("Risk ladder (1 safest .. 5 riskiest)",0)+og("For AI chats (ChatGPT, Claude)",1)+og("Like other GitHub connectors",2)+og("other built-in",3)+'<optgroup label="your presets">'+Object.keys(presets.custom).map((n)=>'<option value="c:'+esc(n)+'">'+esc(n)+'</option>').join("")+'</optgroup>'};
const pget=(v)=>!v?null:v.startsWith("b:")?presets.builtin[v.slice(2)]:(presets.custom[v.slice(2)]||{}).fields;
const fill=(box,p)=>{const J=(v)=>Array.isArray(v)?v.join(", "):v===true?"on":v===false?"off":(v??"");for(const k of ["tier","repos","write_branches","deny_paths","workflow_writes","copy_needs_workflows","api_rules","extra_tokens","token_choice","token_access","listing","allow_tools","deny_tools","calls_per_minute","full_app"]){const e=box.querySelector('[data-k="'+k+'"]');if(e&&k in p)e.value=k==="full_app"?fapT(p[k]):J(p[k])}if(typeof pkSync==="function")pkSync(box)};
const selRow=()=>{for(const tr of document.querySelectorAll("#rows tr"))tr.classList.toggle("sel",tr.dataset.id===cur)};
function closeP(){editor.discard(cur);recoveryId=null;selectDraft(null);editor.open(null,null);cur=null;dirty=false;$("cp").style.display="none";selRow()}
function panel(id){const r=rowsById[id];if(!r){closeP();return}cur=id;dirty=false;const p=r.profile;editor.open(id,p);exactExpiry=p.expires_at??null;const t=(k,v,ph)=>'<input class="w" data-k="'+k+'" value="'+esc(v)+'"'+(ph?' placeholder="'+ph+'"':'')+'>';const box=$("cpb");box.dataset.id=id;delete box.dataset.ok;delete box.dataset.fh;
box.innerHTML='<p><button data-a="close" class="fr">Close</button><b>Connection</b> <code>'+id+'</code>'+(r.present?"":r.oauth?' <span class="muted">(OAuth sign-in'+(r.via?" via "+esc(r.via):"")+')</span>':' <span class="err">(key removed)</span>')+(r.stored?"":' <span class="muted">(default: nothing stored yet)</span>')+'</p>'
+'<div role="status" data-restored-draft hidden>Restored draft from this tab. Review your changes before saving.</div>'
+'<div role="alert" class="err" data-storage-warning hidden>Tab storage unavailable. Copy your changes before reloading.</div>'
+F("label","Your name for this connection.",t("label",p.label))+rbox(r)
+'<fieldset><legend>Preset</legend><select data-p>'+popts()+'</select> <button data-a="preset">Apply</button><div class="h" data-pnote></div><div class="h">Fills the permission fields below. Nothing is saved until you press Save, so the warnings still apply. Label, on/off and expiry stay as they are.</div><input class="w" data-pn placeholder="name for a new preset, e.g. TDrive project"><div class="mt"><button data-a="psave">Save these settings as a preset</button> <button data-a="pdel">Delete the chosen preset</button></div><div class="h">A preset keeps tier, repos, write branches, deny paths, workflows, extra tokens, API rules, tools and calls/min: one per project works well.</div></fieldset>'
+'<fieldset><legend>Access</legend>'
+F("tier","read-only: reads only. read-write: create and update files, branches, pull requests, issues. full: also delete, merge and dismiss.",'<select data-k="tier">'+tiers.map((x)=>'<option'+(x===p.tier?" selected":"")+'>'+x+'</option>').join("")+'</select>')
+F("on","Off = every call of this connection is refused (an OAuth sign-in ends).",'<input type="checkbox" data-k="enabled"'+(p.enabled?" checked":"")+'>')
+F("repos","owner/repo or owner/*, comma-separated. Empty = every repository the server can reach.",t("repos",p.repos.join(", "),"empty = all repositories"))
+F("write branches","Branches it may write to, e.g. agent/*. Empty = any branch, including main; when set, tags are refused.",t("write_branches",p.write_branches.join(", "),"empty = any branch"))
+F("deny paths","Paths it may never write, e.g. .github/**, secrets/**.",t("deny_paths",p.deny_paths.join(", ")))
+F("workflows","Writes under .github/workflows/: off (default), on, owner/repo to include, !owner/repo to exclude. Workflows run with the repository secrets.",t("workflow_writes",Array.isArray(p.workflow_writes)?p.workflow_writes.join(", "):(p.workflow_writes||"off"))+' <button data-a="wfon" title="any repository this connection may write (add !owner/repo to exclude some)">on</button> <button data-a="wfoff" title="no workflow writes (default)">off</button>')
+F("copies need workflow writes","Forks, repositories made from a template and fork syncs copy another repository's files in (workflow files included) without naming them. off (default) = allowed as before; on = refused unless workflows above is on.",'<select data-k="copy_needs_workflows">'+["off","on"].map((x)=>'<option value="'+x+'"'+(x===(p.copy_needs_workflows===true||p.copy_needs_workflows==="on"?"on":"off")?" selected":"")+'>'+x+'</option>').join("")+'</select>')
+F("extra tokens","Other accounts' tokens it may use: default (= all when it can write, none when read-only), all, none, or token names.",t("extra_tokens",Array.isArray(p.extra_tokens)?p.extra_tokens.join(", "):(p.extra_tokens||"default")))
+F("GitHub tokens it may use","Which GitHub tokens its calls may run with: default = all (your token, the reserve app, extra tokens as set above), or a list: main (your own token), reserve (the reserve GitHub App), extra token names. Tokens not listed are never used; a call none of them can do is refused before GitHub is asked. (App commands use the App chosen on the App commands page whenever this connection has an App commands level: that level is its own permission.)",t("token_access",Array.isArray(p.token_access)?p.token_access.join(", "):(p.token_access||"default")))
+F("GitHub identity","Which GitHub identity its calls use: auto (default: the caller may pass token user / reserve, else your token with the reserve app as fallback), user (always your token, commits show you), reserve (always the reserve GitHub App, commits show the app; calls that only work as you are refused).",'<select data-k="token_choice">'+["auto","user","reserve"].map((x)=>'<option value="'+x+'"'+(x===(p.token_choice||"auto")?" selected":"")+'>'+x+'</option>').join("")+'</select>')
+F("App commands (full_app)","The full-permission App's command tool: off (default), or the highest risk allowed 1-5 (1 harmless read, 2 sensitive read, 3 normal write, 4 destructive / security write, 5 critical / account-wide), then optional +pattern (allow only these) and -pattern (never these). With perm: or cat: denies, explicitly allow +graphql-query or +graphql-mutation by name. Patterns: command names with up to four * wildcards, perm:issues, kind:R / O / U / E, cat:repos. Example: 3 +perm:issues +perm:pull_requests -delete-*. The server-wide switch on the App commands page beats this.",t("full_app",fapT(p.full_app)))
+'</fieldset><fieldset><legend>Limits</legend>'
+F("calls/min","Most calls per minute. Empty = no limit for this connection.",t("calls_per_minute",p.calls_per_minute??""))
+F("API rules","Raw REST / GraphQL calls it may make, e.g. GET /repos/**. Empty = no extra limit.",t("api_rules",(p.api_rules||[]).join(", ")))
+'</fieldset><fieldset><legend>Tools</legend>'
+F("listing","How tools are listed to this client: default, prefix, compact or full.",'<select data-k="listing">'+["","prefix","compact","full"].map((x)=>'<option value="'+x+'"'+(x===(p.listing||"")?" selected":"")+'>'+(x||"default")+'</option>').join("")+'</select>')
+F("allow tools","When set, ONLY these tools (names, comma-separated).",t("allow_tools",p.allow_tools.join(", ")))
+F("deny tools","Never these tools.",t("deny_tools",p.deny_tools.join(", ")))
+'</fieldset><fieldset><legend>Lifetime</legend>'
+F("expires (your local time; empty = never)","After this time its calls are refused. The Status panel warns 7 days before. Editing sets minute precision. Otherwise seconds and milliseconds are preserved.",'<input type="datetime-local" data-k="expires_at" value="'+isoToLocal(p.expires_at)+'"> <button data-a="noexp" title="clear: this connection never expires">never</button>'+(p.expires_at?'<div class="muted">UTC '+esc(p.expires_at)+'</div>':''))
+(r.oauth?F("sign-in idle limit (OAuth only; days, empty = 30, off = never)","The sign-in ends after this many days unused.",'<input class="w s5" data-k="oauth_idle_days" placeholder="30" value="'+(p.oauth_idle_days===0?"off":esc(p.oauth_idle_days??""))+'"> <button data-a="noidle" title="this sign-in never ends for inactivity">off</button>'+(r.idle&&r.idle.live?'<div class="muted">last used '+esc(r.idle.last_used||"?")+(r.idle.ends_if_unused?'<br>ends if unused until '+esc(r.idle.ends_if_unused):'<br>never ends for inactivity')+'</div>':'')):'')
+'</fieldset><fieldset><legend>Test a call</legend><div class="h">Would this connection be allowed? Uses the values shown above (saved or not) and the same check as a real call. Nothing is called or changed.</div>'
+'<input class="w" data-tt list="ttools" placeholder="tool, e.g. create_or_update_file"><input class="w" data-tr placeholder="repository: owner/repo"><input class="w" data-tb placeholder="branch (for writes), e.g. main"><input class="w" data-tp placeholder="file path, e.g. .github/workflows/ci.yml"><div class="mt"><button data-a="test">Test</button> <span data-tres></span></div></fieldset>'
+'<fieldset><legend>Earlier versions</legend><div class="h">Every earlier version of this connection, newest first (the newest 5 shown; up to 500 kept, older ones stay in the config repo history). Load one to fill the form with it; nothing changes until you press Save, and the warnings still apply.</div>'
+((r.history||[]).length?'<ol class="hv">'+r.history.map((e,i)=>'<li'+(i>=5?' hidden data-hx':'')+'><span class="muted">'+esc(String(e.at).replace("T"," ").slice(0,16))+' UTC · '+esc(e.reason||"")+(e.stored?'':' · was the default')+'</span><br>'+esc(psum(e.profile))+' <button data-a="hload" data-i="'+i+'">Load</button></li>').join("")+'</ol>'+(r.history.length>5?'<button data-a="hall">Show all '+r.history.length+' earlier versions</button>':''):'<div class="muted">none yet: the first save will keep the version it replaces</div>')+'</fieldset>'
+'<div class="bar"><button data-a="save">Save</button> <button data-a="reset">Reset to default</button> <span class="m"></span></div>';
// Only the navigation entry that owned the draft may recover it. A new
// visit or explicit row selection starts from the live profile.
if(recoveryId===id)restoreDraft(box,id,p);else editor.discard(id);
recoveryId=null;
selectDraft(dirty?id:null);
$("cp").style.display="block";$("cp").scrollTop=0;pkSync(box);selRow()}
$("rows").addEventListener("click",(ev)=>{const tr=ev.target.closest("tr[data-id]");if(!tr||dirty&&cur===tr.dataset.id)return;if(dirty&&cur!==tr.dataset.id&&!confirm("Discard unsaved changes to "+cur+"?"))return;if(cur!==tr.dataset.id){editor.discard(cur);selectDraft(null)}panel(tr.dataset.id)});
$("cp").addEventListener("input",(ev)=>{if(ev.target.dataset.k)edited()});
$("cp").addEventListener("change",(ev)=>{if(ev.target.dataset.k)edited()});
$("cp").addEventListener("change",(ev)=>{const t=ev.target;if(!t.hasAttribute("data-p"))return;const n=t.closest("fieldset").querySelector("[data-pnote]");const v=t.value;n.textContent=v.startsWith("b:")?(presets.notes[v.slice(2)]||""):""});
${showFallback?fallbackScript:''}${showInbox?inboxScript:''}
async function load(owner,feedback){const seq=++listGeneration;const {s,d}=await api("/admin/api/state");if(seq!==listGeneration)return;if(s!==200){$("login").style.display="";$("app").style.display="none";return}
${showFallback?'if(!fbLoaded)fbRequest();':''}${showInbox?'if(!ibCurrent)ibLoad();':''}
$("login").style.display="none";$("app").style.display="block";tiers=d.tiers;profs={};for(const r of d.rows)profs[r.id]=r.profile;if(VIEW==="usage"){if(!uAuto){uAuto=true;uLoad().catch((e)=>pageErr(e&&e.message))}}else{sLoad();if(!tLoaded){tLoaded=true;tLoad()}}
defTier=d.default_tier;curMode=d.mode;$("info").textContent="Login mode: "+d.mode+" ("+d.mode_source+") · auto-off: "+(d.expires_at||"none (until admin-disable)")+" · new keys start: "+d.default_tier+(d.profiles_enforced?"":" · ENFORCEMENT OFF (PROFILES=off)");$("mode").value=d.mode_source==="page"?d.mode:"default";
rowsById={};for(const r of d.rows)rowsById[r.id]=r;presets={builtin:d.builtin_presets||{},custom:d.presets||{},notes:d.preset_notes||{}};$("pstab").innerHTML=Object.keys(presets.builtin).sort((a,b)=>pgrp(a)-pgrp(b)).map((n)=>'<tr><td>'+esc(n)+'</td><td class="muted">'+esc(presets.notes[n]||"")+'</td></tr>').join("");$("pslist").textContent=Object.keys(presets.custom).join(", ")||"none";
$("rows").innerHTML=d.rows.map((r)=>{const p=r.profile;return '<tr data-id="'+r.id+'"><td><code>'+r.id+'</code> '+esc(p.label)+(r.present?"":r.oauth?' <span class="muted">(OAuth sign-in'+(r.via?" via "+esc(r.via):"")+')</span>':' <span class="err">(key removed)</span>')+(r.stored?"":' <span class="muted">(default)</span>')+(r.restore?' <span class="err">Reconnected? open it to restore</span>':'')+'</td><td>'+esc(p.tier)+'</td><td>'+(p.enabled?'<span class="ok">on</span>':'<span class="err">off</span>')+'</td><td class="muted">'+esc(psum(p))+'</td></tr>'}).join("");
showOutcomes();if(cur&&(!owner||editor.owns(owner))){if(dirty)selRow();else if(rowsById[cur]){panel(cur);if(owner&&feedback)$('cpb').querySelector('.m').innerHTML=feedback}else closeP()}else selRow();
$("log").innerHTML=d.log.map((e)=>"<li>"+esc(e.at)+" — "+esc(e.what)+"</li>").join("");
lst=d.listed;$("lchecks").innerHTML=lst.defaults.map((n)=>'<label class="mr"><input type="checkbox" data-t="'+esc(n)+'"'+(lst.names.includes(n)?" checked":"")+"> <code>"+esc(n)+"</code></label>").join("");
$("lextra").value=lst.names.filter((n)=>!lst.defaults.includes(n)).join(", ");if(VIEW!=="usage"&&!rsLoaded){rsLoaded=true;rsLoad();rpLoad();evLoad()}}
let rsLoaded=false;
async function rpLoad(keep){const {s,d}=await api("/admin/api/repos");if(s!==200)return;
$("rpstorage").replaceChildren(...(d.storage||[]).map(x=>{
const p=document.createElement("p"),b=document.createElement("button");
p.textContent=x.role+": "+(x.current||"not set")+" · "+(x.size===null?"size unavailable":x.size+" MB")+" · "+x.level+" · Previous: "+(x.old.join(", ")||"none")+" · Last rollover: "+(x.last||"none")+" ";
b.type="button";b.dataset.rotate=x.role;b.textContent="Rotate now";b.disabled=!x.ready;
if(x.rotation_reason){b.title=x.rotation_reason;p.append(x.rotation_reason+" ")}
if(x.archive_access)p.append("Deployment archive credential: "+x.archive_access+". ");
b.addEventListener("click",async()=>{
if(!confirm("Rotate "+x.current+" now? All roles sharing it will move to a private successor and the runner will hand over."))return;
b.disabled=true;
const r=await api("/admin/api/repos",{action:"rotate",role:x.role,repo:x.current,confirm:"rotate"});
$("rpmsg").textContent=r.s===200?"Rotation completed. Runner handover requested.":r.d.error||"Rotation not confirmed. Refresh first.";
await rpLoad(true);
});
p.append(b);return p;
}));
if(Array.isArray(d.pending_plan?.roles)){
  const plan=d.pending_plan,p=document.createElement('p');
  p.textContent='Pending '+plan.roles.join(', ')+': '+plan.source+' → '+plan.next+' · age '+(plan.since?Math.max(0,Math.floor((Date.now()-plan.since)/1000))+' s':'unknown')+' · '+(plan.active?'lease held':plan.error||'waiting for recovery')+' ';
  for(const action of (plan.canClear&&!plan.active?['resolve','clear']:['resolve'])){
    const clear=action==='clear',button=document.createElement('button');
    button.type='button';button.disabled=plan.active;
    button.textContent=clear?'Clear plan (keep current pointers)':'Resolve pending change';
    button.onclick=async()=>{
      if(!confirm(clear?'Stop recovery and keep the live pointers, even if inconsistent?':'Commit a completed change or restore all previous variables?'))return;
      const answer=clear?prompt('Type CLEAR '+plan.source+' to keep current pointers'):'resolve';
      if(clear&&answer!=='CLEAR '+plan.source)return;
      button.disabled=true;
      const r=await api('/admin/api/repos',{action,revision:plan.revision,confirm:answer});
      $('rpmsg').textContent=r.d.outcome||r.d.error||'Refresh first.';await rpLoad(true);
    };p.append(button);
  }
  $('rpstorage').prepend(p);
}
$("rpchoices").innerHTML=d.choices.map((r)=>'<option value="'+esc(r)+'">').join("");
$("rprows").innerHTML=d.settings.map((x)=>{const now=x.value||(x.name==="AUDIT_LOG_REPO"&&d.audit_in_use?d.audit_in_use+" (from the secret)":"");
const sec=x.name==="AUDIT_LOG_REPO"&&d.audit_secret.length?'<br><label class="muted"><input type="checkbox" data-rpsec> also delete the AUDIT_LOG_REPO secret ('+esc(d.audit_secret.join(", "))+') - it wins over the variable</label>':"";
return '<tr><td>'+esc(x.label)+'</td><td><code>'+esc(x.name)+'</code></td><td>'+(now?esc(now):'<span class="muted">not set</span>')+'</td><td><input data-rp="'+esc(x.name)+'" list="rpchoices" class="s22" placeholder="'+(x.list?"owner/repo, owner/repo2":"owner/repo"+(x.off?" or off":""))+'" value="'+esc(x.list?x.value:"")+'">'+sec+'<div class="muted">'+esc(x.help)+'</div></td><td><button data-rpsave="'+esc(x.name)+'">Save</button></td></tr>'}).join("");
if(!keep)$("rpmsg").innerHTML=d.error?'<span class="err">'+esc(d.error)+'</span>':d.choices_error?'<span class="muted">repository list: '+esc(d.choices_error)+'</span>':""}
$("rprows").addEventListener("click",async(ev)=>{const b=ev.target.closest("button[data-rpsave]");if(!b)return;const name=b.dataset.rpsave;const tr=b.closest("tr");
const value=tr.querySelector("[data-rp]").value.trim();const sec=tr.querySelector("[data-rpsec]");
if(name==="AUDIT_LOG_REPO"&&value&&!confirm("Switch the audit log to "+value+"? New audit lines go there after the next runner start; the old repository stays readable for the Usage page."))return;
if(!value&&!confirm("Remove "+name+" (back to the default)?"))return;
b.disabled=true;const {s,d}=await api("/admin/api/repos",{name,value,drop_secret:!!(sec&&sec.checked)});b.disabled=false;
$("rpmsg").innerHTML=s===200?'<span class="ok">saved: '+esc(Object.entries(d.variables).map(([k,v])=>k+" "+v).join(", "))+(d.secret?" - secret "+esc(d.secret.join(", ")):"")+" — "+esc(d.note)+'</span> <button id="rphand">Hand over now</button>':'<span class="err">'+esc(d.error||d.warning)+"</span>";
const hb=$("rphand");if(hb)hb.onclick=async()=>{if(!confirm("Start a new runner now? The current runner finishes its calls and stops (about 60 s)."))return;hb.disabled=true;const r=await api("/admin/api/handover",{confirm:"handover"});hb.disabled=false;$("rpmsg").innerHTML=r.s===200?'<span class="ok">hand-over started (slot '+esc(r.d.slot)+") - "+esc(r.d.note)+"</span>":'<span class="err">'+esc(r.d.error||("error "+r.s))+"</span>";load()};rpLoad(true);load()});
let lst={defaults:[],names:[]};let rsOld={};
async function rsLoad(){const {s,d}=await api("/admin/api/runner-settings");if(s!==200)return;rsOld={};
$("rsrows").innerHTML=d.settings.map((x)=>{rsOld[x.name]=x.value;if(x.name==='MCP_MAX_BODY_MB')x.help=x.help.replace('no runner restart','restart the runner to synchronize its separate request limit');return '<tr><td><code>'+esc(x.name)+'</code></td><td><input data-rs="'+esc(x.name)+'" value="'+esc(x.value)+'" placeholder="default" class="s9"></td><td>'+esc(x.default)+' '+esc(x.unit)+'</td><td>'+esc(x.lo)+' .. '+esc(x.hi)+(x.off_ok===false?'':', off')+'</td><td class="muted">'+(x.scope==="worker"?'<b>Worker, applies at once.</b> ':x.scope==="workflow"?'<b>Scheduled workflow, read at each run.</b> ':'')+esc(x.help)+'</td></tr>'}).join("");
if(d.error)$("rsmsg").innerHTML='<span class="err">'+esc(d.error)+'</span>'}
$("rssave").onclick=async()=>{const values={};for(const i of document.querySelectorAll("#rsrows input")){const v=i.value.trim();if(v!==(rsOld[i.dataset.rs]||""))values[i.dataset.rs]=v}
if(!Object.keys(values).length){$("rsmsg").innerHTML='<span class="muted">nothing changed</span>';return}
const {s,d,capWarning}=await api("/admin/api/runner-settings",{values});$("rsmsg").innerHTML=s===200?'<span class="ok">saved: '+esc(Object.entries(d.variables).map(([k,v])=>k+" "+v).join(", "))+" — runner rows: next runner start; Worker rows: now</span>":'<span class="err">'+esc(d.error||d.warning)+"</span>";if(capWarning)$("rsmsg").innerHTML+='<br><span class="err">'+esc(capWarning)+'</span>';rsLoad();load()};
const lput=async(value)=>{const {s,d}=await api("/admin/api/listed",{value});$("lsmsg").innerHTML=s===200?'<span class="'+(d.warning?"err":"ok")+'">'+esc(d.warning||("saved ("+(d.value||"default")+"); repo variable "+d.variable))+"</span>":'<span class="err">'+esc(d.error)+"</span>";load()};
$("lsave").onclick=()=>{const on=[...document.querySelectorAll("#lchecks input")].filter((c)=>c.checked).map((c)=>c.dataset.t);const all=[...new Set([...on,...csv($("lextra").value)])];
const isDef=all.length===lst.defaults.length&&lst.defaults.every((n)=>all.includes(n));lput(isDef?"":all.length?all.join(","):"none")};
$("ldef").onclick=()=>lput("");$("lnone").onclick=()=>lput("none");
$("cp").addEventListener("click",async(ev)=>{const btn=ev.target.closest("[data-a]");if(!btn)return;const a=btn.dataset.a;const tr=$("cpb");const id=tr.dataset.id;const g=(k)=>tr.querySelector('[data-k="'+k+'"]');
const rf=()=>({full_app:g("full_app")?(g("full_app").value.trim()||"off"):"off",label:g("label").value,tier:g("tier").value,enabled:g("enabled").checked,calls_per_minute:g("calls_per_minute").value||null,repos:csv(g("repos").value),write_branches:csv(g("write_branches").value),deny_paths:csv(g("deny_paths").value),workflow_writes:g("workflow_writes").value.trim()||"off",copy_needs_workflows:g("copy_needs_workflows")?g("copy_needs_workflows").value==="on":false,api_rules:csv(g("api_rules").value),extra_tokens:g("extra_tokens").value.trim()||"default",token_choice:g("token_choice")?g("token_choice").value:"auto",token_access:g("token_access")?(g("token_access").value.trim()||"default"):"default",listing:g("listing").value,allow_tools:csv(g("allow_tools").value),deny_tools:csv(g("deny_tools").value),expires_at:readExpiry(exactExpiry,g("expires_at")),oauth_idle_days:g("oauth_idle_days")?g("oauth_idle_days").value.trim()||null:null});
const msg=(h)=>{tr.querySelector(".m").innerHTML=h};
if(a==="close"){if(dirty&&!confirm("Discard the unsaved changes?"))return;closeP();return}
if(a==='reload'){if(dirty&&!confirm('Discard the unsaved changes?'))return;editor.discard(id);selectDraft(null);editor.edit();dirty=false;load();return}
if(['save','reset','restore','dismiss'].includes(a)&&tr.querySelector('[data-conflicts]')){msg('Choose a value for each conflict first.');return}
if(a==="test"){const v=(s)=>tr.querySelector(s).value.trim();const rp=v("[data-tr]").split("/");const args={};if(rp.length===2&&rp[0]&&rp[1]){args.owner=rp[0];args.repo=rp[1]}if(v("[data-tb]"))args.branch=v("[data-tb]");if(v("[data-tp]"))args.path=v("[data-tp]");
const out=tr.querySelector("[data-tres]");const r=await api("/admin/api/test",{id,profile:rf(),tool:v("[data-tt]"),args});out.innerHTML=r.s!==200?'<span class="err">'+esc(r.d.error||("error "+r.s))+'</span>':r.d.allowed?'<span class="ok"><b>ALLOWED</b> ('+esc(r.d.effect)+' action)</span>':'<span class="err"><b>REFUSED</b> ('+esc(r.d.code)+'): '+esc(r.d.reason)+'</span>';return}
if(a==="preset"){const f=pget(tr.querySelector("[data-p]").value);if(!f){msg('<span class="err">choose a preset first</span>');return}fill(tr,applyPreset(rf(),f));edited();msg('<span class="ok">preset filled in: check the fields, then Save</span>');return}
if(a==="hall"){for(const li of tr.querySelectorAll("[data-hx]"))li.hidden=false;btn.remove();return}
if(a==="hload"){const e=((rowsById[id]||{}).history||[])[Number(btn.dataset.i)];if(!e){msg('<span class="err">that version is gone: reload the page</span>');return}const p=e.profile;fill(tr,p);g("label").value=p.label||"";g("enabled").checked=p.enabled!==false;exactExpiry=p.expires_at??null;g("expires_at").value=isoToLocal(p.expires_at);if(g("oauth_idle_days"))g("oauth_idle_days").value=p.oauth_idle_days===0?"off":(p.oauth_idle_days??"");tr.dataset.fh=e.at;edited();msg('<span class="ok">version of '+esc(String(e.at).replace("T"," ").slice(0,16))+' UTC filled in: check the fields, then Save</span>');return}
if(a==="psave"||a==="pdel"){const sel=tr.querySelector("[data-p]").value;const name=a==="psave"?tr.querySelector("[data-pn]").value.trim():(sel.startsWith("c:")?sel.slice(2):"");if(!name){msg('<span class="err">'+(a==="psave"?"type a name for the preset":"choose one of your presets to delete")+'</span>');return}
if(a==="psave"&&presets.custom[name]&&!confirm("Replace your preset "+name+"?"))return;if(a==="pdel"&&!confirm("Delete your preset "+name+"?"))return;
const r=await api("/admin/api/presets",a==="psave"?{action:"save",name,fields:rf()}:{action:"delete",name});if(r.s!==200){msg('<span class="err">'+esc(r.d.error||("error "+r.s))+'</span>');return}presets.custom=r.d.presets;tr.querySelector("[data-p]").innerHTML=popts();$("pslist").textContent=Object.keys(presets.custom).join(", ")||"none";msg('<span class="ok">preset '+esc(name)+(a==="psave"?" saved":" deleted")+'</span>');return}
if((a==="restore"||a==="dismiss")&&!confirm(a==="restore"?"Give this sign-in the permissions shown?":"Stop offering these permissions for this sign-in?"))return;
if(a==="noidle"){g("oauth_idle_days").value="off";edited();return}
if(a==="wfon"){g("workflow_writes").value="on";pkSync(tr);edited();return}
if(a==="wfoff"){g("workflow_writes").value="off";pkSync(tr);edited();return}
if(a==="reset"){const rr=rowsById[id]||{};const ac=assessChange("connection.reset",editor.base||{},null,{tiers,now:Date.now(),defaultTier:defTier,oauth:!!rr.oauth,fullAppOn:faOnNow()});const it=ac.items.map((x)=>(x.level==="danger"?"!! ":x.level==="warn"?"! ":"")+x.text);if(!confirm("Reset this connection to the server default? Its stored settings (limits, repos, end date, on/off) are removed - this can give it MORE access. Earlier versions stay in its history."+(it.length?"\\n\\nWhat changes:\\n- "+it.join("\\n- "):"")))return}
if(a==="noexp"){exactExpiry=null;g("expires_at").value="";edited();return}
const body=a==="restore"?{id,restore:true}:a==="dismiss"?{id,dismiss_restore:true}:a==="reset"?{id,reset:true,base:editor.base}:{id,profile:rf(),base:editor.base,...(tr.dataset.fh?{from_history:tr.dataset.fh}:{})};
if(body.reset||body.profile)body.page_build=editorBuild;
if(body.reset||body.profile)body.expected_row_rev=editor.revision;
let acInfo="";if(a==="save"){const rr=rowsById[id]||{};const ac=assessChange("connection.save",editor.base||{},body.profile,{tiers,now:Date.now(),defaultTier:defTier,oauth:!!rr.oauth,fullAppOn:faOnNow()});const by=(l)=>ac.items.filter((x)=>x.level===l).map((x)=>x.text);acInfo=by("info").join("; ");const key=JSON.stringify([body,ac.items]);const okd=tr.dataset.ok===key;delete tr.dataset.ok;if(!okd){const dg=by("danger"),wn=by("warn");if(dg.length){pend={tr,k:key};$("rwid").textContent=id;$("rwlist").innerHTML=dg.map((x)=>"<li><b>"+esc(x)+"</b></li>").join("");$("rwother").textContent=[wn.length?"Also in this save: "+wn.join("; "):"",acInfo?"Also: "+acInfo:""].filter(Boolean).join(" \u00b7 ");$("rwarn").style.display="block";$("rwno").focus();return}if(wn.length&&!confirm("This save gives connection "+id+" MORE access:\\n- "+wn.join("\\n- ")+(acInfo?"\\n\\nAlso: "+acInfo:"")+"\\n\\nSave anyway?"))return}}
const ticket=editor.submit(id);
const report=(text,html)=>{
  if(!editor.latest(ticket))return;
  editor.outcomes.set(id,text);showOutcomes();
  if(editor.owns(ticket))msg(html||esc(text));
};
dirty=true;report('saving…');
let res;
try{res=await api('/admin/api/connection',body)}catch{}
if(!editor.latest(ticket))return;
if(!res||res.s>=500||res.s===408||!res.d||res.s===200&&res.d.ok!==true){
  report('Outcome unknown. Checking saved values…');
  let check;try{check=await api('/admin/api/state')}catch{}
  const result=editor.verify(ticket,body.profile,check);
  if(result==='saved'){
    editor.saved(ticket);
    if(editor.owns(ticket)){
      selectDraft(null);dirty=false;tr.querySelector('[data-restored-draft]').hidden=true;
      const checked=check.d.rows.find(row=>row.id===id);
      editor.open(id,checked.profile,checked.row_rev);msg('saved (read-back).');
    }
    report('saved (read-back).');return;
  }
  report(result+' (read-back). Draft kept.');return;
}
const {s,d}=res;
if(s===200){
  const wf=d.profile&&d.profile.workflow_writes;
  const text=d.publish_pending?'saved, not yet in force (publishing)':'saved at '+new Date().toISOString().slice(11,19)+' UTC';
  const detail=esc(text)+(wf===undefined?'':' (workflow-file writes: '+esc(Array.isArray(wf)?wf.join(', '):String(wf))+')')+(acInfo?'<br><span class="muted">'+esc(acInfo)+'</span>':'');
  report(text,detail);
  editor.saved(ticket);
  if(editor.owns(ticket)){
    dirty=false;
    selectDraft(null);
    tr.querySelector('[data-restored-draft]').hidden=true;
    tr.querySelector('[data-storage-warning]').hidden=true;
  }
  if(!editor.owns(ticket)||d.publish_pending)return;
  dirty=false;
  try{await load(ticket,detail)}catch{report(text+'. Refresh unavailable.');return}
  return;
}
if(s===409&&d.code==='page_outdated'){
  report('page outdated - reload. Draft kept. Copy your changes before reloading.');return;
}
report('Not saved: '+(d.error||('HTTP '+s)));
if(s===409&&d.code==='stale'&&d.current&&editor.owns(ticket)){
  if(d.changed?.length)conflictView(tr,id,body.profile||rf(),d.current,d.error,d.row_rev);
  else if(Array.isArray(d.changed)&&d.row_rev){
    editor.open(id,d.current,d.row_rev);
    delete tr.dataset.ok;keepDraft(tr);
    const text='row changed elsewhere with no visible difference — press Save again';
    editor.outcomes.set(id,text);showOutcomes();msg(esc(text));
  }
}
});
$("go").onclick=async()=>{const {s,d}=await api("/admin/login",{passcode:$("pc").value,password:$("pw").value});$("pc").value=$("pw").value="";if(s===200){$("lmsg").textContent="";load();xLoad();bLoad();cLoad();faLoad()}else $("lmsg").textContent=d.error||("error "+s)};
$("out").onclick=async()=>{clearEditorSession();await api("/admin/logout",{});load()};
$("tset").onclick=async()=>{const mv=String($("mins").value).trim();if(mv===""){$("tmsg").textContent="type the minutes first (0 = no timer)";return}if(Number(mv)===0&&!confirm("Remove the auto-off timer? The admin page then stays on until the workflow admin-disable runs."))return;const {s,d}=await api("/admin/api/timer",{minutes:Number(mv)});$("tmsg").textContent=s===200?"":d.error;load()};
$("tclr").onclick=async()=>{await api("/admin/api/timer",{minutes:null});load()};
const xmsg=(s,d,ok)=>{$("xmsg").innerHTML=s===200?'<span class="ok">'+esc(ok)+' — '+esc(d.note||"")+'</span>':'<span class="err">'+esc(d.error||("error "+s))+'</span>'};
const rmsg=(id,s,d,ok)=>{$(id).innerHTML=s===200?'<span class="ok">'+esc(ok)+' — '+esc(d.note||"")+'</span>'+(d.warning?' <span class="err">'+esc(d.warning)+'</span>':''):'<span class="err">'+esc(d.error||("error "+s))+'</span>'};
let rLoaded=false,xNames=[];
const itParse=(v)=>{const o={audit:"auto",labels:"auto",guards:"auto",polling:"reserve",logs:"reserve"};const t=String(v||"").trim();if(!t)return o;if(!t.includes("=")){for(const k in o)o[k]=t;return o}for(const p of t.split(",")){const [k,c]=p.split("=");if(k==="*"){for(const x in o)o[x]=c}else if(k in o)o[k]=c}return o};
function rFill(d){xNames=[...d.tokens.map((t)=>t.name),...(((d.runner&&d.runner.tokens)||[]).filter((r)=>r.source==="secret").map((r)=>r.name))];
$("rtok").innerHTML=["main","reserve",...xNames].map((n)=>'<option>'+esc(n)+'</option>').join("");
if(!rLoaded){rLoaded=true;$("rrules").value=d.repo_rules_text||"";const o=itParse(d.internal_token);for(const k in o)$("it_"+k).value=o[k];
sugLoad().then((g)=>{$("rrepos").innerHTML=((g&&g.repos)||[]).map((x)=>'<option value="'+esc(x)+'">').join("")})}}
$("radd").onclick=()=>{const r=$("rrepo").value.trim();if(!r)return;const l=r+" = "+$("rtok").value+($("ronly").checked?" only":"");$("rrules").value=($("rrules").value.trim()?$("rrules").value.trim()+"\\n":"")+l;$("rrepo").value=""};
$("rsave").onclick=async()=>{const {s,d}=await api("/admin/api/tokens",{action:"rules",rules:$("rrules").value,known:xNames});if(s===200)$("rrules").value=d.repo_rules_text||"";rmsg("rmsg",s,d,s===200?(d.repo_rules.length+" rule(s) saved"):"")};
$("iset").onclick=async()=>{const v=["audit","labels","guards","polling","logs"].map((a)=>a+"="+$("it_"+a).value).join(",");const {s,d}=await api("/admin/api/tokens",{action:"internal",value:v});rmsg("imsg",s,d,s===200?"internal actions: "+(d.internal_token||"auto"):"")};
async function fBack(){const q=new URLSearchParams(location.search);const code=q.get("code"),st=q.get("state");if(!code||!st||fBack.done)return;fBack.done=1;const {s,d}=await api("/admin/api/tokens",{action:"from_manifest",code,state:st});if(s===401){fBack.done=0;$("fmsg").textContent=$("lmsg").textContent="log in to finish creating the App (GitHub sent you back here).";return}history.replaceState(null,"",location.pathname+location.hash);if(s===200){$("fmsg").innerHTML='<span class="ok">created '+esc(d.added.account||d.added.name)+' (App ID '+esc(d.added.app_id)+').</span> '+(d.added.install_url?'Next: <a href="'+esc(d.added.install_url)+'" target="_blank" rel="noopener">install it</a> on your account or send that link to a friend, then approve the installation below.':'')}else rmsg("fmsg",s,d,"");$("fmsg").scrollIntoView()}
async function xLoad(){if(!onPage("tokens","apps"))return;await fBack();const {s,d}=await api("/admin/api/tokens");if(s!==200)return;$("xdef").value=d.prefer_default;rFill(d);
const rs=(d.runner&&d.runner.tokens)||[];const chk=(n,src)=>{const r=rs.find((x)=>x.name===n&&x.source===src);if(!r)return'<span class="muted">not seen yet</span>';return r.enabled&&!r.reason?(r.warning?'<span class="warn" title="'+esc(r.warning)+'">works \u00b7 '+esc(r.account||"?")+' \u00b7 '+r.repos+' repos \u00b7 only '+esc(String(r.limit))+'/h</span>':'<span class="ok">ok \u00b7 '+esc(r.account||"?")+' \u00b7 '+r.repos+' repos</span>'):'<span class="err">'+(r.enabled?"":"OFF: ")+esc(r.reason||"?")+'</span>'};
const sec=rs.filter((r)=>r.source==="secret");
$("xrows").innerHTML=(d.tokens.length||sec.length)?d.tokens.map((t)=>'<tr data-x="'+esc(t.name)+'"><td><code>'+esc(t.name)+'</code>'+(t.kind==="app"?' <span class="muted">(GitHub App '+esc(String(t.app_id))+')</span>':'')+'</td><td>'+esc(t.account||"?")+(t.kind==="app"?' <span class="muted">'+t.installs+' install(s)'+(t.installations&&t.installations.length?': '+esc(t.installations.join(", ")):"")+'</span>':'')+'</td><td><code>'+esc(t.hint)+'</code></td><td>'+esc(t.expires||"?")+'</td><td><select data-xp>'+["default","mine","this"].map((x)=>'<option'+(x===t.prefer?" selected":"")+'>'+x+'</option>').join("")+'</select></td><td><select data-xu>'+[["full","all \u00b7 full"],["read","all \u00b7 read"],["off","only listed"]].map(([v,l])=>'<option value="'+v+'"'+(v===t.use?" selected":"")+'>'+l+'</option>').join("")+'</select></td><td><input data-xs class="s8" value="'+esc((t.scope||[]).join(" "))+'" placeholder="everywhere"> <button data-xc="1">Save</button></td><td class="muted">'+esc(t.added_at||"")+'</td><td>'+chk(t.name,"admin")+'</td><td><button data-xa="remove">Remove</button></td></tr>').join("")+sec.map((r)=>'<tr><td><code>'+esc(r.name)+'</code> <span class="muted">(secret EXTRA_GH_PATS)</span></td><td>'+esc(r.account||"?")+'</td><td class="muted">\u2014</td><td>'+esc(r.token_expires_at||"?")+'</td><td class="muted">in the secret</td><td class="muted">all \u00b7 full</td><td class="muted">\u2014</td><td class="muted">\u2014</td><td>'+chk(r.name,"secret")+'</td><td></td></tr>').join(""):'<tr><td colspan="10" class="muted">none</td></tr>';
if(document.activeElement!==$("xgroups"))$("xgroups").value=d.groups_text||"";
const irs=[];for(const t of d.tokens.filter((t)=>t.kind==="app")){const r=rs.find((x)=>x.name===t.name&&x.source==="admin");const seen=(r&&r.installations)||[];const ap=t.approved||[];for(const x of seen){const a=ap.find((y)=>y.id===x.id);irs.push({app:t.name,id:x.id,account:x.account,type:x.type,sel:x.repository_selection,repos:x.repos,state:a&&a.account===x.account?(x.suspended?"approved (suspended by them)":"approved"):"pending"})}for(const a of ap)if(!seen.some((x)=>x.id===a.id))irs.push({app:t.name,id:a.id,account:a.account,state:"approved, not installed any more"})}
duFill(d);$("irows").innerHTML=irs.length?irs.map((x)=>'<tr data-ia="'+esc(x.app)+'" data-ii="'+esc(x.id)+'" data-in="'+esc(x.account)+'"><td><code>'+esc(x.app)+'</code></td><td><code>'+esc(x.account)+'</code>'+(x.type==="Organization"?' <span class="muted">(org)</span>':'')+'</td><td>'+esc(x.id)+'</td><td>'+esc(x.sel||"")+(x.repos!=null?' - '+esc(String(x.repos))+' repos':'')+'</td><td>'+(x.state==="pending"?'<span class="warn">pending</span>':esc(x.state))+'</td><td>'+(x.state==="pending"?'<button data-ib="approve_install">Approve</button>':'<button data-ib="revoke_install">Revoke</button>')+'</td></tr>').join(""):'<tr><td colspan="6" class="muted">none yet (install an App above; the runner reports installations within about a minute)</td></tr>';
{const fa=(typeof faD!=="undefined"&&faD&&faD.cfg)||{};$("asteps").innerHTML=d.tokens.filter((t)=>t.kind==="app").map((t)=>{const slug=String(t.account||"").split("[bot]")[0];const own=t.app_owner&&t.app_owner!==slug?t.app_owner:"";const r=rs.find((x)=>x.name===t.name&&x.source==="admin");const seen=(r&&r.installations)||[];const ap=(t.approved||[]).length;const pend=seen.filter((x)=>!(t.approved||[]).some((a)=>a.id===x.id)).length;return '<tr><td><code>'+esc(t.name)+'</code></td><td>'+(slug&&slug!=="?"?'<a href="https://github.com/apps/'+esc(slug)+'/installations/new" target="_blank" rel="noopener">install</a> \u00b7 <a href="https://github.com/'+(own?"organizations/"+esc(own)+"/":"")+'settings/apps/'+esc(slug)+'" target="_blank" rel="noopener">settings</a>':'<span class="muted">not checked yet</span>')+'</td><td class="ok">\u2713 App '+esc(String(t.app_id))+'</td><td>'+(seen.length?'<span class="ok">\u2713 '+seen.length+'</span>':'<span class="warn">not yet</span>')+'</td><td>'+(ap?'<span class="ok">\u2713 '+ap+'</span>':'')+(pend?' <span class="warn">'+pend+' waiting</span>':(ap?'':'<span class="muted">\u2014</span>'))+'</td><td>'+(fa.app===t.name?(fa.on?'<span class="ok">used (on)</span>':'<span class="warn">chosen (off)</span>'):'<span class="muted">\u2014</span>')+'</td></tr>'}).join("")||'<tr><td colspan="6" class="muted">no GitHub App added yet</td></tr>'}
$("xrun").textContent=d.runner?"Runner check from "+d.runner.at+" (sent by the runner when something changes)."+(d.runner.env_errors&&d.runner.env_errors.length?" EXTRA_GH_PATS problems: "+d.runner.env_errors.join("; "):""):"No runner check yet (the runner sends one when it starts and whenever a token's state changes)."}
$("xadd").onclick=async()=>{const {s,d}=await api("/admin/api/tokens",{action:"add",name:$("xname").value.trim(),token:$("xtok").value.trim(),prefer:$("xpref").value});$("xtok").value="";if(s===200)$("xname").value="";xmsg(s,d,s===200?"added "+d.added.name+" ("+(d.added.account||"?")+")":"");xLoad()};
$("afile").onchange=()=>{const f=$("afile").files[0];if(!f)return;if(f.size>10000){rmsg("amsg",400,{error:"that file is too big for a private key"});return}const r=new FileReader();r.onload=()=>{$("akey").value=String(r.result||"")};r.readAsText(f)};
$("aadd").onclick=async()=>{const id=$("aid").value.trim(),key=$("akey").value;if(!id||!id.split("").every((ch)=>ch>="0"&&ch<="9")){rmsg("amsg",400,{error:"App ID: digits only (App settings page, \u201cApp ID\u201d)"});return}if(key.indexOf("BEGIN")<0||key.indexOf("PRIVATE KEY")<0){rmsg("amsg",400,{error:"paste the whole .pem file (-----BEGIN ... PRIVATE KEY-----)"});return}const {s,d}=await api("/admin/api/tokens",{action:"add_app",name:$("aname").value.trim(),app_id:id,private_key:key,prefer:$("apref").value,use:$("acls").value});if(s===200){$("akey").value="";$("afile").value="";$("aname").value="";$("aid").value=""}rmsg("amsg",s,d,s===200?"added App "+d.added.name+" ("+(d.added.account||"?")+", "+d.added.installs+" installation(s)"+(d.added.installations&&d.added.installations.length?": "+d.added.installations.join(", "):"")+")":"");xLoad()};
$("fpver").onclick=()=>{$("fperms").value=$("fpvset").value};$("fpall").onclick=()=>{$("fperms").value=$("fpaset").value};
$("fmake").onclick=async()=>{let perms;try{perms=JSON.parse($("fperms").value)}catch(e){rmsg("fmsg",400,{error:"the permission list is not valid JSON"},"");return}const {s,d}=await api("/admin/api/tokens",{action:"manifest_start",name:$("fname").value.trim(),app_name:$("fapp").value.trim(),org:$("forg").value.trim(),prefer:$("fpref").value,permissions:perms,...($("fprivate").checked?{public:false}:{})});if(s!==200){rmsg("fmsg",s,d,"");return}if(String(d.post_url).indexOf("https://github.com/")!==0){rmsg("fmsg",400,{error:"unexpected GitHub address"},"");return}try{sessionStorage.setItem('github-manifest-once',JSON.stringify({target:d.post_url,manifest:d.manifest,at:Date.now()}));location.assign('/admin/manifest-post')}catch{rmsg('fmsg',400,{error:'Enable session storage to continue to GitHub.'},'')}};
$("irows").addEventListener("click",async(e)=>{const b=e.target.closest("button[data-ib]");if(!b)return;const tr=b.closest("tr");const a=b.dataset.ib,n=tr.dataset.in;if(!confirm(a==="approve_install"?"Approve "+n+" for App "+tr.dataset.ia+"? The MCP may then use every permission "+n+" granted this App on the repositories they chose.":"Revoke "+n+"? The MCP stops using this installation within about a minute."))return;const {s,d}=await api("/admin/api/tokens",{action:a,name:tr.dataset.ia,id:tr.dataset.ii});rmsg("imsg2",s,d,s===200?(a==="approve_install"?"approved ":"revoked ")+n:"");xLoad()});
$("xdset").onclick=async()=>{const {s,d}=await api("/admin/api/tokens",{action:"default",prefer:$("xdef").value});xmsg(s,d,"default preference "+$("xdef").value);xLoad()};
const xClass=async(tr)=>{const n=tr.dataset.x;const q={action:"class",name:n,use:tr.querySelector("[data-xu]").value,scope:tr.querySelector("[data-xs]").value};let {s,d}=await api("/admin/api/tokens",q);if(s===409&&d.confirm&&confirm(d.error)){q.confirm=true;({s,d}=await api("/admin/api/tokens",q))}xmsg(s,d,n+": class "+tr.querySelector("[data-xu]").value+(tr.querySelector("[data-xs]").value.trim()?", only for "+tr.querySelector("[data-xs]").value.trim():""));xLoad()};
$("xrows").addEventListener("change",(e)=>{const tr=e.target.closest("tr[data-x]");if(tr&&e.target.matches("[data-xu]"))xClass(tr)});
$("xrows").addEventListener("click",(e)=>{const b=e.target.closest("button[data-xc]");if(b)xClass(b.closest("tr"))});
$("xgsave").onclick=async()=>{const {s,d}=await api("/admin/api/tokens",{action:"groups",groups:$("xgroups").value});rmsg("xgmsg",s,d,s===200?"groups saved":"");xLoad()};
$("xrows").addEventListener("change",async(e)=>{const tr=e.target.closest("tr[data-x]");if(!tr||!e.target.matches("[data-xp]"))return;const {s,d}=await api("/admin/api/tokens",{action:"prefer",name:tr.dataset.x,prefer:e.target.value});xmsg(s,d,tr.dataset.x+" prefers "+e.target.value);xLoad()});
$("xrows").addEventListener("click",async(e)=>{const b=e.target.closest("button[data-xa]");if(!b)return;const n=b.closest("tr").dataset.x;if(!confirm("Remove the extra token / App "+n+"?"))return;const {s,d}=await api("/admin/api/tokens",{action:"remove",name:n});xmsg(s,d,"removed "+n);xLoad()});
async function appRates(){
  const box=$("appRates");
  try{
    const {s,d}=await api("/admin/api/rates");
    if(s===200&&d.rate?.lines?.length){
      box.replaceChildren(...d.rate.lines.map(text=>{const p=document.createElement("p");p.textContent=text;return p}));
      return;
    }
  }catch{}
  box.textContent="No live runner rate report. Saved Apps and approvals are still shown.";
}
async function cLoad(){if(!onPage("apps"))return;appRates();const {s,d}=await api("/admin/api/connect");if(s!==200)return;const rows=[...d.installations,...d.gone];
$("crows").innerHTML=rows.length?rows.map((x)=>'<tr data-c="'+esc(x.id)+'" data-cn="'+esc(x.account)+'"><td><code>'+esc(x.account)+'</code>'+(x.type==="Organization"?' <span class="muted">(org)</span>':'')+'</td><td>'+esc(x.id)+'</td><td>'+esc(x.repository_selection||"")+(x.repos!=null?' - '+esc(String(x.repos))+' repos':'')+'</td><td>'+esc(Object.entries(x.permissions||{}).map(([k,v])=>k+":"+v).join(", "))+'</td><td>'+(x.state==="pending"?'<span class="warn">pending</span>':esc(x.state))+'</td><td>'+(x.state==="pending"?'<button data-ca="approve">Approve</button>':'<button data-ca="revoke">Revoke</button>')+'</td></tr>').join(""):'<tr><td colspan="6" class="muted">none</td></tr>';
$("crun").textContent=d.runner_at?"Runner report from "+d.runner_at+" (sent when something changes).":"No runner report yet: the App is not set up (GH_CONNECT_APP_ID / GH_CONNECT_APP_PRIVATE_KEY) or the runner has not started since."}
$("crows").addEventListener("click",async(e)=>{const b=e.target.closest("button[data-ca]");if(!b)return;const tr=b.closest("tr");const a=b.dataset.ca,n=tr.dataset.cn;if(!confirm(a==="approve"?"Approve "+n+"? The MCP may then read and write the repositories "+n+" gave the App.":"Revoke "+n+"? The MCP stops using this installation within a minute."))return;const {s,d}=await api("/admin/api/connect",{action:a,id:tr.dataset.c});rmsg("cmsg",s,d,s===200?(a==="approve"?"approved ":"revoked ")+n:"");cLoad()});
cLoad();
xLoad();
async function bLoad(){if(!onPage("maintenance"))return;const {s,d}=await api("/admin/api/backups");if(s!==200)return;const row=(k,label,at,what,del)=>'<tr data-b="'+esc(k)+'" data-bl="'+esc(label)+'"><td>'+(k.startsWith("save:")?'<code>'+esc(label)+'</code>':esc(label))+'</td><td class="muted">'+esc(at||"")+'</td><td>'+esc(what||"")+'</td><td><button data-ba="preview" title="G15b: show what a restore would change, connection by connection; nothing is changed">Preview</button> <button data-ba="restore">Restore</button>'+(del?' <button data-ba="delete">Delete</button>':'')+'</td></tr>';
$("brows").innerHTML=[row("latest","latest snapshot","","the current copy in profiles/",false),...d.saves.map((x)=>row("save:"+x.name,x.name,x.at,(x.connections==null?"?":x.connections)+" connection(s)",true)),...d.versions.map((v)=>row("commit:"+v.sha,"version "+v.sha.slice(0,8),v.at,v.message,false))].join("");
$("bstate").textContent=(d.pending?"Running: "+d.pending.op+(d.pending.arg?" "+d.pending.arg:"")+" (started "+d.pending.at+"). ":"")+(d.last?"Last result ("+d.last.at+"): "+(d.last.ok?"":"PROBLEM - ")+d.last.detail+". ":"")+(d.catalog_at?"List from "+d.catalog_at+".":"No list yet: press Refresh list.");bPrev(d.preview)}
function bPrev(p){const box=$("bprev");if(!p){box.innerHTML="";return}const D=p.diff||{};let h='<h3>Preview of a restore from '+esc(p.from)+' ('+esc((p.parts||[]).join(", "))+') \u2014 '+esc(p.at)+'</h3><p class="muted">Nothing has been changed yet.</p>';
if(D.profiles){const P=D.profiles;h+='<p><b>Connections:</b> '+P.changed+' would change, '+P.unchanged+' unchanged, '+P.kept_not_in_backup+' not in the backup stay as they are'+(P.note?" ("+esc(P.note)+")":"")+'.</p><ul>'+Object.entries(P.connections).map(([id,c])=>'<li><code>'+esc(id)+'</code> '+esc(c.label)+(c.new?" (new)":"")+(c.widens?' <span class="err">WIDENS: '+esc(c.widens.join("; "))+'</span>':"")+'<br><span class="muted">'+c.changes.map(esc).join("<br>")+'</span></li>').join("")+'</ul>'}
if(D.settings)h+='<p><b>Settings:</b> '+(D.settings.changes.length?D.settings.changes.map(esc).join("; "):"no change")+'</p>';
if(D.tokens)h+='<p><b>Token page:</b> '+esc([D.tokens.default_preference?"default "+D.tokens.default_preference:"",D.tokens.preferences.length?D.tokens.preferences.join(", "):"",D.tokens.missing.length?"not on the page now: "+D.tokens.missing.join(", "):""].filter(Boolean).join("; ")||"no change")+'</p>';
if(D.connect)h+='<p><b>Connect approvals:</b> '+esc((D.connect.added.length?"+"+D.connect.added.join(", +"):"")+(D.connect.removed.length?" -"+D.connect.removed.join(", -"):"")||"no change")+'</p>';
if(p.problems&&p.problems.length)h+='<p class="err">'+esc(p.problems.join("; "))+'</p>';
h+='<p><button id="bprevgo" data-from="'+esc(p.from)+'" data-parts="'+esc((p.parts||[]).join(","))+'">Restore exactly this</button></p>';box.innerHTML=h;
$("bprevgo").onclick=async()=>{const f=$("bprevgo").dataset.from,ps=$("bprevgo").dataset.parts.split(",");if(!confirm("Restore "+ps.join(", ")+" from "+f+" as previewed?"))return;await bPost({action:"restore",from:f,parts:ps},"restoring from "+f)}}
let bTimer=null;const bLater=()=>{clearTimeout(bTimer);let n=0;const t=()=>{bLoad();if(++n<6)bTimer=setTimeout(t,20000)};bTimer=setTimeout(t,20000)};
const bPost=async(body,ok)=>{let r;try{r=await api("/admin/api/backups",body)}catch(e){$("bmsg").innerHTML='<span class="err">'+esc(String((e&&e.message)||e))+'</span>';return null}rmsg("bmsg",r.s,r.d,ok);if(r.s===200){bLoad();bLater()}return r};
$("bsave").onclick=async()=>{const n=$("bname").value.trim();if(!n)return;const r=await bPost({action:"save",name:n},"saving as "+n);if(r&&r.s===409&&confirm("A save named "+n+" exists. Replace it with the current state?"))await bPost({action:"save",name:n,overwrite:true},"replacing "+n)};
$("bref").onclick=()=>bPost({action:"refresh"},"refreshing the list");
$("brows").addEventListener("click",async(e)=>{const b=e.target.closest("button[data-ba]");if(!b)return;const tr=b.closest("tr");const k=tr.dataset.b,l=tr.dataset.bl;if(b.dataset.ba==="delete"){if(!confirm("Delete the save "+l+"? (It stays in the config repo history.)"))return;await bPost({action:"delete",name:k.slice(5)},"deleting "+l);return}
const parts=[...document.querySelectorAll("[data-bp]")].filter((x)=>x.checked).map((x)=>x.dataset.bp);if(!parts.length){$("bmsg").textContent="tick at least one part";return}
if(b.dataset.ba==="preview"){await bPost({action:"preview",from:k,parts},"preview of "+l+" (about a minute)");return}
if(!confirm("Restore "+parts.join(", ")+" from "+l+"? The live values are replaced (connections keep an undo entry). Tip: Preview shows the changes first."))return;await bPost({action:"restore",from:k,parts},"restoring from "+l)});
bLoad();
var faD=null;const faPol=(v)=>v||"off";
async function faLoad(){if(!onPage("overview","commands"))return;const {s,d}=await api("/admin/api/fullapp");if(s!==200)return;faD=d;$("faon").checked=d.cfg.on;faWasOn=!!d.cfg.on;
$("faapp").innerHTML='<option value="">(choose the full App)</option>'+d.apps.map((a)=>'<option'+(a===d.cfg.app?" selected":"")+'>'+esc(a)+'</option>').join("");
$("fainfo").textContent=d.count+" commands over "+d.permissions.length+" permissions (risk 1: "+(d.risks[1]||0)+", 2: "+(d.risks[2]||0)+", 3: "+(d.risks[3]||0)+", 4: "+(d.risks[4]||0)+", 5: "+(d.risks[5]||0)+").";
if($("faperm").options.length<2)$("faperm").innerHTML='<option value="">every permission</option>'+d.permissions.slice().sort((a,b)=>(a.kind+a.title<b.kind+b.title?-1:1)).map((p)=>'<option value="'+esc(p.key)+'">'+esc({R:"repo",O:"org",U:"user",E:"enterprise"}[p.kind]+": "+p.title)+'</option>').join("");
$("fapol").innerHTML=d.connections.length?d.connections.map((c)=>'<tr data-fc="'+esc(c.id)+'"><td><code>'+esc(c.id)+'</code> '+esc(c.label||"")+'</td><td>'+esc(c.tier||"")+'</td><td><select data-fq><option value="">set\u2026</option>'+["off","1","2","3","4","5"].map((x)=>'<option>'+x+'</option>').join("")+'</select> <input data-fp class="s22" value="'+esc(faPol(c.full_app))+'"><div data-fchips></div><select data-fsign><option value="-">never (-)</option><option value="+">only (+)</option></select> <input data-fnew list="fadl" class="s12" placeholder="pattern: delete-* perm:issues kind:E"> <button type="button" data-fadd="1">add</button> <span data-fcnt class="muted"></span></td><td><button data-fs="1">Save</button></td></tr>').join(""):'<tr><td colspan="4" class="muted">no connections</td></tr>';
$("fadl").innerHTML=["delete-*","graphql-*","graphql-mutation","kind:R","kind:O","kind:U","kind:E"].concat(d.permissions.map((p)=>"perm:"+p.key)).map((x)=>'<option value="'+esc(x)+'">').join("");
for(const tr of document.querySelectorAll("#fapol tr[data-fc]"))faChips(tr);
$("faov").innerHTML='App commands (full_app): '+(d.cfg.on?'<b class="warn">ON</b>'+(d.cfg.app?" with "+esc(d.cfg.app):"")+' <button id="faov_off" class="danger">Switch off now</button>':'<b>off</b>')+' \u00b7 <a href="${prefix}/commands">App commands page</a>';
if($("faov_off"))$("faov_off").onclick=()=>faSet(false)}
// second pass (gaAA01 #20): the policy text as chips (x removes one) + a live count of the commands it allows
function faChips(tr){const i=tr.querySelector("[data-fp]");const t=i.value.split(",").join(" ").split(" ").filter((x)=>x);
tr.querySelector("[data-fchips]").innerHTML=t.map((x)=>(x[0]==="+"||x[0]==="-"||x[0]==="!"||x.toLowerCase()==="tokens")?'<span class="chip'+(x[0]==="+"?"":" warn")+'">'+esc(x)+'<button type="button" data-fx="'+esc(x)+'" title="remove">\u00d7</button></span>':"").join("");
clearTimeout(tr._ft);tr._ft=setTimeout(async()=>{const {s,d}=await api("/admin/api/fullapp",{action:"count",full_app:i.value});const c=tr.querySelector("[data-fcnt]");if(s!==200){c.innerHTML='<span class="err">'+esc(d.error||"invalid")+'</span>';return}
c.textContent=d.allowed+" of "+d.total+" commands allowed"+(d.allowed?" (risk "+Object.keys(d.by_risk).map((k)=>k+": "+d.by_risk[k]).join(", ")+")":"")},300)}
$("fapol").addEventListener("input",(e)=>{if(e.target.matches("[data-fp]"))faChips(e.target.closest("tr"))});
$("fapol").addEventListener("click",(e)=>{const x=e.target.closest("button[data-fx]");const a=e.target.closest("button[data-fadd]");if(!x&&!a)return;const tr=e.target.closest("tr");const i=tr.querySelector("[data-fp]");
if(x){i.value=i.value.split(",").join(" ").split(" ").filter((t)=>t&&t!==x.dataset.fx).join(" ")}else{const n=tr.querySelector("[data-fnew]");const p=n.value.trim().split(" ").join("");if(!p)return;let v=i.value.trim();if(!v||v==="off")v="1";i.value=v+" "+tr.querySelector("[data-fsign]").value+p;n.value=""}faChips(tr)});
// full_app user sign-in (device flow, app-device.js)
let duD=null,duT=null;
function duFill(d){duD=d;const apps=d.tokens.filter((t)=>t.kind==="app");const cur=$("duapp").value;$("duapp").innerHTML=apps.map((t)=>'<option'+(t.name===cur?" selected":"")+'>'+esc(t.name)+'</option>').join("");duRows()}
function duRows(){const t=duD&&duD.tokens.find((x)=>x.name===$("duapp").value);$("duon").checked=!!(t&&t.user_signin);$("dustart").disabled=!(t&&t.user_signin);const us=(t&&t.users)||[];$("dusmsg").textContent=t?(t.client_secret?"client secret set: sign-ins renew themselves":"no client secret: sign-ins end after 8 hours (if the App's tokens expire)"):"";
$("durows").innerHTML=us.length?us.map((u)=>'<tr data-du="'+esc(u.login)+'"><td><code>'+esc(u.login)+'</code></td><td>'+esc(u.at||"")+'</td><td>'+esc(u.expires||"never")+(u.refresh_failed?'<span class="err"> Refresh failed; sign in again before expiry.</span>':u.refreshable?' <span class="ok">(renews)</span>':'')+'</td><td><button data-dux="1" class="danger">Remove</button></td></tr>').join(""):'<tr><td colspan="4" class="muted">nobody signed in yet</td></tr>'}
$("duapp").onchange=duRows;
$("duon").onchange=async()=>{const on=$("duon").checked;if(!$("duapp").value){$("duon").checked=!on;$("dumsg").innerHTML='<span class="err">choose an App first</span>';return}if(on&&!confirm("Switch on user sign-in for this App? Signed-in people let App commands act as them (emails, keys, followers ...)")){$("duon").checked=false;return}const {s,d}=await api("/admin/api/tokens",{action:"user_signin",name:$("duapp").value,on});if(s===200){duFill(d);$("dumsg").innerHTML='<span class="ok">user sign-in '+(on?"on":"off")+'</span>'}else{$("duon").checked=!on;$("dumsg").innerHTML='<span class="err">'+esc(d.error||("error "+s))+'</span>'}};
const duPoll=async(name,iv)=>{clearTimeout(duT);duT=setTimeout(async()=>{const {s,d}=await api("/admin/api/tokens",{action:"device_poll",name});if(s===200&&d.pending){duPoll(name,d.interval||iv);return}$("ducode").innerHTML="";if(s===200){$("dumsg").innerHTML='<span class="ok">'+esc(d.login)+' signed in</span>';duFill(d)}else $("dumsg").innerHTML='<span class="err">'+esc(d.error||("error "+s))+'</span>'},Math.max(5,iv)*1000)};
$("dustart").onclick=async()=>{const name=$("duapp").value;if(!name)return;$("dumsg").textContent="asking GitHub\u2026";const {s,d}=await api("/admin/api/tokens",{action:"device_start",name});if(s!==200){$("dumsg").innerHTML='<span class="err">'+esc(d.error||("error "+s))+'</span>';return}
$("dumsg").textContent="waiting for the sign-in\u2026";$("ducode").innerHTML='<p>Open <a href="'+esc(d.verification_uri)+'" target="_blank" rel="noopener">'+esc(d.verification_uri)+'</a> (signed in to GitHub as the user who should be used), type <b><code>'+esc(d.user_code)+'</code></b> and authorize the App. The code works for '+Math.round(d.expires_in/60)+' minutes; this page notices the sign-in by itself.</p>';duPoll(name,d.interval)};
$("durows").addEventListener("click",async(e)=>{const b=e.target.closest("button[data-dux]");if(!b)return;const login=b.closest("tr").dataset.du;if(!confirm("Remove the sign-in of "+login+"? App commands that act as this user stop working until they sign in again."))return;const {s,d}=await api("/admin/api/tokens",{action:"user_remove",name:$("duapp").value,login});if(s===200)duFill(d);else $("dumsg").innerHTML='<span class="err">'+esc(d.error||("error "+s))+'</span>'});
$("dusecsave").onclick=async()=>{if(!$("duapp").value){$("dusmsg").innerHTML='<span class="err">choose an App first</span>';return}const {s,d}=await api("/admin/api/tokens",{action:"app_secret",name:$("duapp").value,client_secret:$("dusec").value});$("dusec").value="";if(s===200)duFill(d);else $("dusmsg").innerHTML='<span class="err">'+esc(d.error||("error "+s))+'</span>'};
var faWasOn=false;
async function faSet(on){if(on!==false&&$("faon").checked&&!faWasOn&&!confirm("Switch App commands ON for the whole server? Every connection that has an App commands level can then run full-permission App commands within that level.")){$("faon").checked=false;return}const {s,d}=await api("/admin/api/fullapp",on===false?{action:"set",on:false}:{action:"set",on:$("faon").checked,app:$("faapp").value});rmsg("famsg",s,d,s===200?("App commands "+(d.cfg.on?"ON":"OFF")+(d.cfg.app?" \u00b7 App "+d.cfg.app:"")):"");faLoad();xLoad()}
$("faacc").onclick=async()=>{$("faaccmsg").textContent="asking the runner\u2026";$("faaccout").innerHTML="";const {s,d}=await api("/admin/api/fullapp",{action:"accounts"},60000);if(s!==200||d.error||d.isError){$("faaccmsg").innerHTML='<span class="err">'+esc(d.error||d.text||("error "+s))+'</span>';return}let r;try{r=JSON.parse(d.text)}catch(e){$("faaccmsg").textContent=d.text;return}$("faaccmsg").textContent=r.accounts.length+" approved installation(s) of "+r.app;
$("faaccout").innerHTML='<table><thead><tr><th>account</th><th>type</th><th>missing permissions</th></tr></thead><tbody>'+(r.accounts.length?r.accounts.map((a)=>'<tr><td>'+esc(a.account)+'</td><td>'+esc(a.type||"")+'</td><td>'+(a.missing_permissions===undefined?'<span class="muted">GitHub did not say</span>':a.missing_permissions?'<details><summary class="warn">'+a.missing_permissions+' missing</summary><code>'+esc(a.missing.join(" "))+'</code></details>':'<span class="ok">none - every command can run</span>')+'</td></tr>').join(""):'<tr><td colspan="3" class="muted">none approved yet (GitHub Apps page)</td></tr>')+'</tbody></table>'};
const faGql=async(dry)=>{const q=$("fagq").value.trim();if(!q){$("fagmsg").textContent="write a query first";return}let v;if($("fagv").value.trim()){try{v=JSON.parse($("fagv").value)}catch(e){$("fagmsg").textContent="variables: not valid JSON";return}}
const mut=q.indexOf("mutation")>=0;if(!dry&&!confirm(mut?"\u26a0 RISK 5: a GraphQL mutation can change or delete anything the App reaches.\\n\\nRun it for real?":"Run this GraphQL query for real?")){$("fagmsg").textContent="Not run - cancelled";return}$("fagmsg").textContent=dry?"preparing\u2026":"running\u2026";
const {s,d}=await api("/admin/api/fullapp",{action:"graphql",graphql:q,variables:v,account:$("faga").value.trim()||undefined,dry_run:dry,...(dry?{}:{confirm:true})},120000);$("fagmsg").textContent=faOutcome(s,d,dry);$("fagout").textContent=typeof d.text==="string"?d.text:JSON.stringify(d,null,1)};
$("fagdry").onclick=()=>faGql(true);$("fagrun").onclick=()=>faGql(false);
$("fasave").onclick=()=>faSet();$("faoff").onclick=()=>faSet(false);
$("fapol").addEventListener("change",(e)=>{const q=e.target.closest("[data-fq]");if(!q||!q.value)return;const i=q.closest("tr").querySelector("[data-fp]");const rest=i.value.split(",").join(" ").split(" ").filter((x)=>x&&!(x.length===1&&"12345".indexOf(x)>=0)&&["off","on","yes","all","no","none","-"].indexOf(x.toLowerCase())<0&&x.toLowerCase().indexOf("risk")!==0);i.value=q.value==="off"?"off":[q.value].concat(rest).join(" ");q.value="";faChips(q.closest("tr"))});
$("fapol").addEventListener("click",async(e)=>{const b=e.target.closest("button[data-fs]");if(!b)return;const tr=b.closest("tr");const q={action:"policy",id:tr.dataset.fc,full_app:tr.querySelector("[data-fp]").value};let {s,d}=await api("/admin/api/fullapp",q);if(s===409&&d.confirm&&confirm(d.error)){q.confirm=true;({s,d}=await api("/admin/api/fullapp",q))}rmsg("fpmsg",s,d,s===200?(tr.dataset.fc+": App commands "+d.full_app):"");faLoad();load()});
$("fafind").onclick=async()=>{const {s,d}=await api("/admin/api/fullapp",{action:"find",find:$("fawords").value,permission:$("faperm").value,kind:$("fakind").value,max_risk:$("farisk").value,limit:150});if(s!==200){rmsg("fafmsg",s,d,"");return}$("fafmsg").textContent=d.total+" found"+(d.total>d.shown?", first "+d.shown+" shown":"");
$("farows").innerHTML=d.commands.map((c)=>'<tr><td><code>'+esc(c.command)+'</code>'+(c.needs?' <span class="warn">'+esc(c.needs)+'</span>':'')+'</td><td>'+esc(c.method)+'</td><td><code>'+esc(c.path)+'</code></td><td>'+c.risk+'</td><td class="muted">'+esc(c.permissions.join(" "))+'</td><td><button data-fu="'+esc(c.command)+'">Use</button></td></tr>').join("")};
$("fawords").addEventListener("keydown",(e)=>{if(e.key==="Enter")$("fafind").click()});
let faCmd=null;
$("farows").addEventListener("click",async(e)=>{const b=e.target.closest("button[data-fu]");if(!b)return;const {s,d}=await api("/admin/api/fullapp",{action:"schema",command:b.dataset.fu});if(s!==200)return;faCmd=d;$("farun").hidden=false;$("fartitle").textContent=d.command+" \u2014 "+d.method+" "+d.path+" \u2014 risk "+d.risk+" ("+d.risk_text+")";
$("fardoc").innerHTML='permissions: '+esc(d.permissions.join(", "))+' \u00b7 <a href="'+esc(d.docs)+'" target="_blank" rel="noopener">GitHub docs (parameters)</a>'+(d.works_with_installation_token?'':' \u00b7 <span class="warn">needs a user token: not available yet</span>');
const fx=(w,f)=>{const a=' data-'+w+'="'+esc(f.name)+'" data-ft="'+esc(f.type)+'"';const inp=f.enum?'<select'+a+'><option value=""></option>'+f.enum.map((v)=>'<option>'+esc(v)+'</option>').join("")+'</select>':f.type==="boolean"?'<select'+a+'><option value=""></option><option>true</option><option>false</option></select>':'<input'+a+(f.type==="integer"||f.type==="number"?' type="number"':'')+' class="s22"'+(f.type==="array"||f.type==="object"?' placeholder="JSON '+f.type+'"':'')+'>';return '<p><label>'+esc(f.name)+(f.required?' <b class="warn">*</b>':'')+' <span class="muted">'+esc(f.type)+'</span> '+inp+'</label></p>'};
const ff=d.fields||{query:[],body:[]};
$("farparams").innerHTML=d.path_params.map((p)=>'<p><label>'+esc(p)+' <b class="warn">*</b> <input data-pp="'+esc(p)+'" class="s22"></label></p>').join("")+(ff.query.length?'<details'+(ff.query.some((f)=>f.required)?' open':'')+'><summary>query fields ('+ff.query.length+')</summary>'+ff.query.map((f)=>fx("fqf",f)).join("")+'</details>':'')+(ff.body.length?'<details open><summary>body fields ('+ff.body.length+')</summary>'+ff.body.map((f)=>fx("fbf",f)).join("")+'</details>':'')+(ff.body_type?'<p class="muted">body: a JSON '+esc(ff.body_type)+' (box below)</p>':'');$("farq").value="";$("farb").value="";$("farout").textContent="";$("farun").scrollIntoView()});
const fval=(i)=>{const v=i.value.trim();const t=i.dataset.ft;return t==="integer"||t==="number"?Number(v):t==="boolean"?v==="true":t==="array"||t==="object"?JSON.parse(v):v};
const faArgs=(dry)=>{const params={};for(const i of document.querySelectorAll("[data-pp]"))if(i.value.trim())params[i.dataset.pp]=i.value.trim();let query,body;try{const qf={},bf={};for(const i of document.querySelectorAll("#farparams [data-fqf]"))if(i.value.trim())qf[i.dataset.fqf]=fval(i);for(const i of document.querySelectorAll("#farparams [data-fbf]"))if(i.value.trim())bf[i.dataset.fbf]=fval(i);
const qj=$("farq").value.trim()?JSON.parse($("farq").value):undefined;const bj=$("farb").value.trim()?JSON.parse($("farb").value):undefined;
query=Object.keys(qf).length||qj?Object.assign({},qf,qj||{}):undefined;body=bj!==undefined&&(typeof bj!=="object"||Array.isArray(bj))?bj:Object.keys(bf).length||bj?Object.assign({},bf,bj||{}):undefined}catch(e){return {error:"a field or the query / body box is not valid JSON ("+e.message+")"}}return {action:"run",command:faCmd&&faCmd.command,params,query,body,account:$("faracc").value.trim()||undefined,dry_run:dry}};
// Phase 1 D2 (2026-12-16): the route answers 200 with {error} when the runner was asleep or the call never reached
// GitHub - that is "not run", never "done".
function faOutcome(s,d,dry){if(s!==200)return "error "+s+(d&&d.error?": "+d.error:"");if(d&&d.error)return (d.outcome_unknown&&!dry?"outcome unknown - check before you run it again: ":"not run: ")+d.error;if(d&&d.isError)return "refused / failed";return dry?"preview ready (nothing was sent)":"done"}
const faRun=async(dry)=>{const a=faArgs(dry);if(a.error){rmsg("farmsg",400,a);return}if(!dry&&faCmd&&faCmd.risk<5&&!confirm("Run "+faCmd.command+" (risk "+faCmd.risk+": "+faCmd.risk_text+") for real?")){$("farmsg").textContent="Not run - cancelled";return}if(!dry&&faCmd&&faCmd.risk>=5&&!confirm("\u26a0 RISK 5 ("+faCmd.risk_text+")\\n\\nRun "+faCmd.command+" for real? This can change or delete things account-wide.")){$("farmsg").textContent="Not run - cancelled";return}$("farmsg").textContent=dry?"preparing\u2026":"running\u2026";if(!dry)a.confirm=true;const {s,d}=await api("/admin/api/fullapp",a,120000);$("farmsg").textContent=faOutcome(s,d,dry);$("farout").textContent=typeof d.text==="string"?d.text:JSON.stringify(d,null,1)};
$("fadry").onclick=()=>faRun(true);$("fago").onclick=()=>faRun(false);
faLoad();
$("mset").onclick=async()=>{const mv=$("mode").value;if(curMode==="both"&&mv!=="both"&&!confirm(mv==="either"?"Weaken login to 'either'? Then the passcode OR the master password alone opens this page.":"Go back to the default (ADMIN_LOGIN_MODE)? If that is 'either', the passcode OR the master password alone opens this page."))return;const {s,d}=await api("/admin/api/mode",{mode:mv});$("mmsg").textContent=s===200?"applied":d.error;load()};
/* events card */
/* piece 8e: evGen counts the actions of this card (Save, Write now, Try again, I have checked). Every reply is used only if no newer action has started since its request was sent; evSeq orders the card's own reads the same way. */
let evD=null,evW=null,evOk=false,evBusy=false,evUnk=false,evPend=null,evGen=0,evSeq=0;const evTime=(a)=>String(a||"").replace("T"," ").slice(0,16)+" UTC";const evErr=(d,s)=>'<span class="err">'+esc((d&&d.error)||("error "+s))+"</span>";
const evSay=(t,ok)=>{$("evmsg").innerHTML='<span class="'+(ok?"ok":"err")+'">'+esc(t)+"</span>"};
const evApi=async(p,b,ms)=>{try{return await api(p,b,ms)}catch(e){return {s:0,d:null,lost:true}}};
const evId=()=>{const a=new Uint8Array(12);if(typeof crypto!=="undefined"&&crypto.getRandomValues)crypto.getRandomValues(a);else for(let i=0;i<a.length;i++)a[i]=Math.floor(Math.random()*256);return "op-"+Array.from(a,(b)=>b.toString(16).padStart(2,"0")).join("")};
const evForm=()=>({on:$("evon").checked,repo:$("evrepo").value.trim(),branch:$("evbranch").value.trim()});
const evDirty=()=>{if(!evD)return false;const f=evForm(),c=evD.cfg;return f.on!==!!c.on||f.repo!==c.repo||(f.branch||"main")!==(c.branch||"main")};
function evGate(){const ok=evOk&&!evBusy&&!evUnk&&!evD.cfg_unconfirmed,dirty=evDirty();$("evsave").disabled=!ok;$("evflush").disabled=!ok||dirty||!evD.cfg.repo;
const pre=evD&&evD.cfg_unconfirmed?"Saved state unconfirmed - reload (Try again). Last known: ":"Saved: ";$("evnote").textContent=!evOk?"":(evD.cfg.repo?pre+(evD.cfg.on?"on":"off")+", "+evD.cfg.repo+", branch "+evD.cfg.branch:pre+(evD.cfg.on?"on":"off")+", no repository yet")+(dirty?" · You changed the fields above. Save first: Write now uses what is saved.":"")}
/* -> true: shown; false: could not be loaded; null: the answer was overtaken (a newer action or a newer read) and was dropped untouched */
let evYearCursor=null,evYearSeq=0,evSource=null,evWeekSeq=0;
const evDestination=c=>JSON.stringify([c.repo,c.branch,c.identity,c.rev]);
function evDestinationChanged(c){
  const key=evDestination(c);if(evSource===key)return;
  evSource=key;evYearSeq++;evWeekSeq++;evYearCursor=null;evW=null;
  $('evview').hidden=true;$('evvl').innerHTML='';$('evweeks').innerHTML='';$('evyears').hidden=true;
}
function evRenderYears(data,append){
  const weeks=new Map();
  for(const w of [...(append?evD.weeks:[]),...data.weeks])if(w&&w.path)weeks.set(w.path,w);
  evD.weeks=Array.from(weeks.values());
  $('evweeks').innerHTML=evD.weeks.map(w=>'<li><button type="button" data-evw="'+esc(w.path)+'">'+esc(w.key)+'</button></li>').join('');
  evYearCursor=/^[0-9]{4}$/.test(data.weeks_more||'')?String(data.weeks_more):null;
  $('evyears').hidden=!evYearCursor;$('evyears').disabled=false;
}
$('evyears').onclick=async()=>{
  if(!evYearCursor||$('evyears').disabled||evBusy)return;
  const cursor=evYearCursor,source=evSource,seq=++evYearSeq;
  $('evyears').disabled=true;$('evwmsg').textContent='Loading older years…';
  const {s,d}=await evApi('/admin/api/events?years_before='+encodeURIComponent(cursor));
  if(seq!==evYearSeq||cursor!==evYearCursor||source!==evSource)return;
  $('evyears').disabled=false;
  if(s!==200||!d?.cfg||d.weeks_error||!Array.isArray(d.weeks)||d.cfg_unconfirmed){
    $('evwmsg').textContent=d?.weeks_error||d?.error||'Older years unavailable. Try again.';return;
  }
  if(evDestination(d.cfg)!==source){await evLoad();return}
  if(d.weeks_more&&(!/^[0-9]{4}$/.test(d.weeks_more)||String(d.weeks_more)>=cursor)){
    $('evwmsg').textContent='Older years could not be confirmed. Try again.';return;
  }
  evRenderYears(d,true);$('evwmsg').textContent=evD.weeks.length?'Choose a week to read it.':'No week files found in these years.';
};
async function evLoad(fill){if(!onPage("overview"))return false;const g=evGen,q=++evSeq,r=await evApi("/admin/api/events"),s=r.s,d=r.d;
if(g!==evGen||q!==evSeq)return null;
if(s!==200||!d||!d.cfg){if(s!==401){if(r.lost)evSay("The server could not be reached. Nothing was loaded; what you typed is still here.");else $("evmsg").innerHTML=evErr(d,s);if(!evOk)$("evstat").textContent="The settings could not be loaded. Nothing can be saved or written until they are.";$("evretry").hidden=false}evGate();return false}
if(d.cfg_unconfirmed&&evOk&&evD.cfg.rev>d.cfg.rev)d.cfg=evD.cfg;
else if(evOk&&Number.isFinite(evD.cfg.rev)&&d.cfg.rev<evD.cfg.rev){/* settings older than the ones already shown never replace them */evSay("An older answer arrived late and was not used. Press Try again; if this stays, reload the page.");$("evretry").hidden=false;evGate();return false}
const keep=evOk&&!fill&&evDirty();evD=d;evOk=true;evUnk=!!evPend;$("evretry").hidden=!(d.cfg_unconfirmed||evPend);const c=d.cfg,o=d.outbox,l=d.last,rc=d.receipts;
if(!keep){$("evon").checked=!!c.on;$("evrepo").value=c.repo;$("evbranch").value=c.branch}
const n=o?o.count+(o.unqueued||0):0,nf=o&&o.full?o.full.length:0;$("evstat").textContent=[c.on?"On":"Off",d.cfg_unconfirmed?"the saved settings could not be confirmed just now, so nothing can be saved or written until they can":"",!o?"how many events are waiting is not known"+(d.outbox_error?" ("+d.outbox_error+")":""):n?n+(n===1?" event is":" events are")+" waiting to be written":"nothing is waiting",o&&o.busy?"a write is running":"",nf?nf+(nf===1?" week file is":" week files are")+" full; "+(nf===1?"its":"their")+" events wait":"",o&&o.dropped?o.dropped+" old events were dropped (at most 500 can wait)":"",rc&&rc.dropped?rc.dropped+" events were lost before they could be queued":"",l?"last write "+evTime(l.at)+": "+(l.ok?"worked":"failed"+(l.error?" ("+l.error+")":"")):""].filter(Boolean).join(" · ");
evGate();
evDestinationChanged(c);evYearSeq++;evRenderYears(d,false);
if(d.weeks_error)$("evwmsg").innerHTML=evErr({error:d.weeks_error});else $("evwmsg").textContent=!c.repo?"Choose a repository and save first.":d.weeks.length?"Choose a week to read it.":"No week files yet.";
sugLoad().then((g)=>{$("evrepos").innerHTML=((g&&g.repos)||[]).filter((r)=>r.indexOf("*")<0).map((r)=>'<option value="'+esc(r)+'">').join("")}).catch(()=>{});return true}
for(const i of ["evon","evrepo","evbranch"]){$(i).addEventListener("input",evGate);$(i).addEventListener("change",evGate)}
$("evretry").onclick=async()=>{if(evBusy)return;const g=++evGen;$("evmsg").textContent="loading…";const ok=await evLoad();if(g!==evGen)return;if(evPend)await evCheck();else if(ok)$("evmsg").textContent=evD.cfg_unconfirmed?"The saved state is still unconfirmed.":""};
/* S12: what did THIS click lead to? Asked by the id that was sent with it; anything short of a clear answer is "unknown". */
async function evCheck(){if(!evPend)return;const op=evPend.op,g=evGen;evUnk=true;evGate();evSay("Outcome unknown: the answer did not arrive. Asking the server about this write…");
const r=await evApi("/admin/api/events?op="+encodeURIComponent(op)),d=r.d,st=r.s===200&&d&&d.op===op&&typeof d.state==="string"?d.state:"",res=d&&d.result;let t,ok=false;
if(g!==evGen||!evPend||evPend.op!==op)return;/* piece 8d: meanwhile the owner acknowledged, or clicked again: this answer is about a click no longer shown - dropped, it changes nothing */
if(st==="done"&&res&&Array.isArray(res.wrote)){ok=res.ok===true;t="The answer did not arrive, but this write is on record: it "+(ok?(res.wrote.length?"wrote "+res.wrote.join(", "):"had nothing new to write"):"failed"+(res.error?" ("+res.error+")":""))+"."}
else if(st==="nothing"){ok=true;t="The answer did not arrive. On record for this click: nothing was waiting, so nothing was written."}
else if(st==="running"){$("evretry").hidden=false;evSay("This write is still running. Wait a moment, then press Try again.");return}
else if(st){/* the server answered, and has no record that settles it (none: not arrived yet, or no longer kept). Asking again can not settle it either. */
$("evretry").hidden=false;$("evack").hidden=false;evSay("Outcome unknown - check the week list below. The server has no record that says what this click did: it may or may not have written. Try again asks the server once more. When you have looked at the files yourself, press I have checked the week list - nothing is sent again.");return}
else{$("evretry").hidden=false;evSay("Outcome unknown - check the week list below before you write again. Then press Try again.");return}
evPend=null;evUnk=false;$("evack").hidden=true;evGate();evSay(t,ok);await evLoad();if(g===evGen)evSay(t,ok)}
/* the way back after an unknown outcome: the owner looked. Reads the card again (GET only); the click is NOT sent again. */
$("evack").onclick=async()=>{if(evBusy)return;const g=++evGen;evPend=null;$("evack").hidden=true;$("evmsg").textContent="loading…";const ok=await evLoad();if(g===evGen&&ok)evSay("The outcome of that click stays unknown. The card shows what is saved and waiting now.")};
$("evsave").onclick=async()=>{if(!evOk||evBusy||evUnk||evD.cfg_unconfirmed)return;const {on,repo,branch}=evForm(),identity="main",c=evD.cfg;
if(on&&!repo){alert("Choose a repository first. The events need a place to go.");return}
if(on&&(!c.on||c.repo!==repo||c.branch!==(branch||"main"))&&!confirm("Write every admin event to "+repo+" (branch "+(branch||"main")+")?\\n\\nThe files are kept for good. Everyone who can read that repository can read them, so use a private one."))return;
let r;const g=++evGen;evBusy=true;evGate();$("evmsg").textContent="saving…";try{r=await evApi("/admin/api/events",{action:"config",on,repo,branch,identity,rev:c.rev})}finally{evBusy=false;evGate()}
if(r.lost||(r.d&&r.d.unknown===true)||(r.s===200&&!(r.d&&r.d.cfg&&Number.isFinite(r.d.cfg.rev)))){evUnk=true;evGate();evSay("Outcome unknown: the answer did not arrive. Checking what is saved…");
const l=await evLoad();if(g!==evGen)return;if(l===false){evUnk=true;evGate();evSay("Outcome unknown: the answer did not arrive, and what is saved could not be read. It may or may not be saved. Press Try again before you save again.");return}
if(evD.cfg_unconfirmed){evSay("Outcome unknown: the answer did not arrive, and the saved state is unconfirmed just now - reload (press Try again) before you save again.");return}
const n=evD.cfg;if(n.rev===c.rev){evUnk=true;$("evretry").hidden=false;evGate();evSay("Outcome unknown - the save may still arrive. At the last read the saved settings were still the old ones. Reload in a moment (press Try again) before you save again. What you typed is still here; nothing is sent again by itself.")}
else if(n.on===on&&n.repo===repo&&n.branch===(branch||"main")){evSay("saved (the answer was lost on the way; this was read back from the server)",true);load()}
else evSay("The answer did not arrive, and the saved settings are now different from what you sent. Look at the line under the fields before you save again.");return}
const {s,d}=r;if(s!==200){$("evmsg").innerHTML=evErr(d,s);await evLoad();if(g!==evGen)return;$("evmsg").innerHTML=evErr(d,s);if(d&&d.changed)alert("Someone saved other settings in the meantime. Nothing was changed.\\n\\nWhat you typed is still in the fields; the line under them shows what is saved now. Check and save again.");return}
if(d.cfg&&Number.isFinite(d.cfg.rev)){evDestinationChanged(d.cfg);evD.cfg=d.cfg;}evGate();evSay("saved",true);if(d.note)alert(d.note);
const l=await evLoad(true);if(g!==evGen)return;if(l===false)evSay("saved - but the card could not be refreshed. Press Try again.",true);load()};
$("evflush").onclick=async()=>{if(!evOk||evBusy||evUnk||evD.cfg_unconfirmed||evDirty()||!evD.cfg.repo)return;const c=evD.cfg,o=evD.outbox,n=o?o.count+(o.unqueued||0):null,op=evId();
if(!confirm("Write the waiting events now?\\n\\nRepository: "+c.repo+"\\nBranch: "+c.branch+"\\nWaiting: "+(n===null?"not known":n+(n===1?" event":" events"))+"\\n\\n"+(c.on?"":"Writing is switched off. This is one write by hand; it stays off afterwards.\\n\\n")+"What is written is kept forever: lines are only added to the files, never changed or removed."))return;
let r;const g=++evGen;evBusy=true;evGate();$("evmsg").textContent="writing…";try{r=await evApi("/admin/api/events",{action:"flush",rev:c.rev,op},60000)}finally{evBusy=false;evGate()}
if(r.lost||(r.s===200&&!(r.d&&Array.isArray(r.d.wrote)))){evPend={op};await evCheck();return}
const {s,d}=r,out=()=>{$("evmsg").innerHTML=s===200?'<span class="ok">'+(d.running?"a write is already running and has not finished yet; look again in a moment":(d.joined?"a write was already running; its result: ":"")+(d.wrote.length?"written to "+esc(d.wrote.join(", ")):"nothing new to write"))+(d.blocked&&d.blocked.length?" · too big to add to: "+esc(d.blocked.join(", "))+" (those events stay waiting)":"")+(d.left?" · "+d.left+" still waiting":"")+"</span>":evErr(d,s)};
out();await evLoad();if(g===evGen)out()};
evGate();
async function evOpen(path,before){
  if(!evD?.cfg)return;
  const cursor=before||null;
  if(cursor&&(!evW||evW.path!==path||evW.next!==cursor||evW.loading))return;
  if(!cursor){evW={path,next:null,n:0,source:evSource};$('evvt').textContent='Week '+path.slice(7,11)+'-'+path.slice(12,15);$('evvl').innerHTML='';$('evview').hidden=false}
  const view=evW,seq=++evWeekSeq,rev=evD.cfg.rev;view.loading=true;
  $('evvmsg').textContent='loading…';$('evmore').hidden=true;
  const {s,d}=await evApi('/admin/api/events?path='+encodeURIComponent(path)+'&limit=50'+(cursor?'&before='+encodeURIComponent(cursor):''));
  if(view!==evW||seq!==evWeekSeq||view.source!==evSource||view.next!==cursor||rev!==evD.cfg.rev)return;
  view.loading=false;
  if(s!==200){$('evvmsg').innerHTML=evErr(d,s);$('evmore').hidden=!view.next;return}
  if(!d||d.rev!==rev||d.path!==path||!Array.isArray(d.events)||!Number.isSafeInteger(d.total)||view.n+d.events.length>d.total||
     (d.more&&(!d.next||d.next===cursor))){$('evvmsg').textContent='Week or settings changed. Refresh and open the week again.';$('evretry').hidden=false;return}
$("evvl").insertAdjacentHTML("beforeend",d.events.map((e)=>"<li><time>"+esc(evTime(e.at))+"</time>"+esc(e.text)+"</li>").join(""));evW.n+=d.events.length;evW.next=d.more?d.next:null;$("evmore").hidden=!d.more;
$("evvmsg").textContent=evW.n+" of "+d.total+" events, newest first"+(d.bad?" · "+d.bad+" lines could not be read":"");if(!before)$("evview").scrollIntoView({block:"nearest"})}
$("evweeks").addEventListener("click",(e)=>{const b=e.target.closest("button[data-evw]");if(b)evOpen(b.dataset.evw)});
$("evmore").onclick=()=>{if(evW&&evW.next)evOpen(evW.path,evW.next)};
$("evclose").onclick=()=>{evW=null;$("evview").hidden=true};
/* end events card */
load();
</script>${V==='server'||V==='all'?`<script nonce="${nonce}" src="/admin/assets/log-writes.js"></script>`:''}</body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, // form: App manifest -> github.com (2026-12-15)
    },
  });
}
