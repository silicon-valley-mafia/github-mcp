// custom GitHub MCP - reserve token (TODO-6 #103).
// The runner normally uses MCP_GH_PAT for everything. GitHub limits a PERSONAL token to 5,000 REST requests per hour
// PER USER: every token of the same account shares that one bucket, so a second PAT of the same account adds nothing.
// A reserve only helps when it has its OWN bucket:
//   - a GitHub App installation token (own bucket, at least 5,000/h; +50/h per repo above 20 repos, max 12,500/h), or
//   - a PAT of ANOTHER GitHub account (RESERVE_PAT; checked at start - same account = refused, with the reason).
// Rule: the primary token is used until its remaining calls drop to TOKEN_RESERVE_SWITCH_AT (default 100), or GitHub
// answers "rate limit" (403/429); then the reserve with the most calls left is used until the primary's window resets.
// TOKEN_RESERVE_SWITCH_AT=off: never use a reserve. A request refused for rate limit was NOT carried out by GitHub, so
// gh() repeats it once with the reserve. Tokens are never logged or returned; stats() shows names and numbers only.
// GitHub App: GH_APP_ID (variable) + GH_APP_PRIVATE_KEY (secret, the .pem text) [+ GH_APP_INSTALLATION_ID, else the
// installation on the first ALLOWED_OWNERS account]. Installation tokens last 1 hour; a fresh one is minted when less
// than 10 minutes are left (background refresh, so current() never waits).
import crypto from "node:crypto";
import {conditionalRest} from './conditional.mjs';
import {countedFetch,countRate,sampleRate,rateRow,rateSummary,rateHandle,publicRate} from './rate.mjs';
import {pacingContext} from './call-context.mjs';
import {writeLane} from './write-lane.mjs';
import {graphqlIsWrite,profileAllowsRepo,glob} from '../worker/src/profiles.js';
import { parseRunnerSetting } from "../worker/src/runner-settings.js";
import { repoOfUrl } from "./extra-tokens.mjs";
import { tokenChoice, noteExtraTokenUsed, tokenAccess, internalArea, noteRequest } from "./call-context.mjs";
import { isCommitCreate, addCommitter, botIdentityFrom, signingWanted, signingStats } from "./commit-signing.mjs";
import { parseInternalToken, ruleText, SOFT_INTERNAL_AREAS } from "../worker/src/token-rules.js";

const API = "https://api.github.com";
const b64url = (b) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

// #153: which installation-token format GitHub handed out (never the token itself): "stateless" = ghs_<APPID>_<JWT>
// (two dots, ~520 characters, the default since 2026-10-02), "classic" = the old 40-character opaque form.
// Internal routing hint (2026-12-11): { repo: "owner/repo" | null, init without the header }. Only a well-formed
// owner/repo counts; the header is always removed so GitHub never receives it.
export const ROUTE_HEADER = "x-mcp-route-repo";
export function takeRouteHint(init = {}) {
  const h = init && init.headers;
  if (!h || typeof h !== "object" || Array.isArray(h)) return { repo: null, init };
  const key = Object.keys(h).find((k) => k.toLowerCase() === ROUTE_HEADER);
  if (!key) return { repo: null, init };
  const { [key]: v, ...rest } = h;
  const repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(v || "")) ? String(v) : null;
  return { repo, init: { ...init, headers: rest } };
}

export function tokenFormat(t) {
  if (typeof t !== "string" || !t) return null;
  const dots = (t.match(/\./g) || []).length;
  return { kind: dots === 2 ? "stateless" : dots === 0 ? "classic" : "unknown", length: t.length };
}

export function appJwt(appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // iat 60 s in the past (clock drift), exp 9 min ahead (GitHub allows at most 10).
  const body = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }));
  const key = String(privateKeyPem).replace(/\\n/g, "\n");
  const sig = crypto.createSign("RSA-SHA256").update(`${head}.${body}`).sign(key);
  return `${head}.${body}.${b64url(sig)}`;
}

// #124: calls about "the signed-in user" (GET /user, notifications, starring, gists, the user's teams) cannot be made
// with a GitHub App installation token (403 "Resource not accessible by integration"). While a reserve is active they
// still go out with the primary PAT, as long as it has calls left: such calls are rare, so they barely touch the
// primary's last calls, and get_me / notifications keep working.
export const USER_SCOPED_TOOLS = new Set(["get_me", "get_teams", "list_notifications", "get_notification_details",
  "dismiss_notification", "mark_all_notifications_read", "manage_notification_subscription",
  "manage_repository_notification_subscription", "list_starred_repositories", "star_repository", "unstar_repository",
  "list_gists", "get_gist", "create_gist", "update_gist",
  // #125: POST /user/repos and forks into the user account: an App token gets a misleading 403 "Rate Limit Exceeded"
  "create_repository", "fork_repository",
  // #125: Copilot per-user tools (they look up the signed-in user) and user-owned Projects v2 (Apps cannot reach them)
  "github_support_docs_search", "list_copilot_spaces", "get_copilot_space", "projects_list", "projects_get", "projects_write"]);
// #274: /repos/o/r/subscription (watch / unwatch) is about the signed-in user too.
export const USER_SCOPED_PATH = /^\/(user(?:[/?]|$)|notifications(?:[/?]|$)|gists(?:[/?]|$)|repos\/[^/]+\/[^/]+\/subscription(?:[/?]|$))/;
export function isUserScoped({ tool, url } = {}) {
  if (tool && USER_SCOPED_TOOLS.has(String(tool))) return true;
  if (!url) return false;
  let p = String(url);
  try { p = new URL(p, "https://api.github.com").pathname + (new URL(p, "https://api.github.com").search || ""); } catch {}
  return USER_SCOPED_PATH.test(p);
}

// #125: a 403 that only SAYS "rate limit" while x-ratelimit-remaining is above 0 is a refusal (e.g. an App token on
// POST /user/repos answers "Rate Limit Exceeded"), not exhaustion; secondary limits and retry-after still count.
export const isRateLimited = (status, headers, text) => {
  if (status !== 403 && status !== 429) return false;
  const rem = headerOf(headers, "x-ratelimit-remaining"), t = String(text || "");
  if (String(rem) === "0") return true;
  if (/secondary rate limit/i.test(t) || headerOf(headers, "retry-after")) return true;
  if (rem !== null && rem !== undefined && rem !== "" && Number(rem) > 0) return false;
  return /rate limit/i.test(t);
};
// #167 (live 2026-12-08 10:39 UTC): a secondary limit parked the PAT until its HOURLY reset (58 min) with 4,496 calls
// left. Secondary limits are short: wait for GitHub's "Retry after 26m52s" (the official server puts it in the text)
// or the retry-after header; without either, GitHub's guidance is to wait at least one minute.
export function secondaryRetrySeconds(text) {
  const m = String(text || "").match(/retry after\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?!s))?\s*(?:(\d+)\s*s)?/i);
  const sec = m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0;
  return sec > 0 ? sec : 60;
}
function headerOf(h, k) { if (!h) return null; return typeof h.get === "function" ? h.get(k) : (h[k] ?? h[k.toLowerCase()] ?? null); }

// Token expiry reminder. GitHub adds "github-authentication-token-expiration" (e.g. "2026-03-01 12:00:00 UTC" or
// "2026-03-01 12:00:00 +0100") to every reply for a token that expires; no header = the token never expires.
// server_info.tokens shows token_expires_at (ISO / "never" / null = not checked yet), days_left and expiry_warning
// (true when days_left <= TOKEN_EXPIRY_WARN_DAYS, default 14; 0..365).
export const TOKEN_EXPIRY_HEADER = "github-authentication-token-expiration";
export function parseTokenExpiry(v) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/.exec(String(v ?? "").trim());
  if (!m) return NaN;
  let z = m[3] || "Z";
  if (z === "UTC") z = "Z"; else if (/^[+-]\d{4}$/.test(z)) z = z.slice(0, 3) + ":" + z.slice(3);
  return Date.parse(m[1] + "T" + m[2] + z);
}
export function expiryWarnDays(env = process.env) {
  const s = String(env.TOKEN_EXPIRY_WARN_DAYS ?? "").trim();
  const n = s === "" ? NaN : Number(s);
  return Number.isInteger(n) && n >= 0 && n <= 365 ? n : 14;
}
export function expiryInfo(at, nowMs, warnDays) {
  if (at === "never") return { token_expires_at: "never", days_left: null, expiry_warning: false };
  if (typeof at !== "number" || !Number.isFinite(at)) return { token_expires_at: null, days_left: null, expiry_warning: false };
  const days = Math.floor((at - nowMs) / 86400000);
  return { token_expires_at: new Date(at).toISOString(), days_left: days, expiry_warning: days <= warnDays };
}
// What a reply says about the token's expiry: a time (ms), "never" (successful reply without the header), or null.
export function expiryFromReply(status, headers) {
  const v = headerOf(headers, TOKEN_EXPIRY_HEADER);
  if (v) { const t = parseTokenExpiry(v); return Number.isFinite(t) ? t : null; }
  return status >= 200 && status < 300 ? "never" : null;
}

// #184: an installation token minted at run time is not a workflow secret, so GitHub Actions would show it in plain
// text if anything ever printed it (this repo's run logs are public). Register the WHOLE value as a mask: the new
// stateless tokens are ~520 characters with dots, dashes and underscores; ::add-mask:: has no length/charset limit.
export function maskInActions(token, env = process.env, write = (s) => process.stdout.write(s)) {
  if (env.GITHUB_ACTIONS !== "true" || typeof token !== "string" || token.length < 12 || /[\r\n]/.test(token)) return false;
  write(`::add-mask::${token}\n`);
  return true;
}

function paceWrites(send,now,timers) {
  const lanes=new Map();
  return async (url,init,maintenance)=>{
    if(maintenance || ['audit','logs','tail','handover','housekeeping'].includes(internalArea()))return send(url,init);
    const method=(init.method||'GET').toUpperCase();
    let write=!['GET','HEAD','OPTIONS'].includes(method);
    if(method==='POST' && url===API+'/graphql'){
      let query;
      try {query=JSON.parse(init.body).query} catch {}
      if(typeof query==='string' && !graphqlIsWrite(query))write=false;
    }
    const key=()=>crypto.createHash('sha256').update(init.headers.authorization).digest('hex');
    const laneFor=()=>{
      const id=key();
      let lane=lanes.get(id);
      if(!lane)lanes.set(id,lane=writeLane(now,timers));
      return lane;
    };
    const {deadline,disconnect}=pacingContext();
    // The transport and operation can both impose deadlines. Only use
    // the default forward budget when neither supplied an absolute limit.
    const limits=[deadline,init.deadline,init.until].filter(Number.isFinite);
    const until=limits.length ? Math.min(...limits) : now()+110000;
    for(const [id,l] of lanes)if(l.idle())lanes.delete(id);
    const lane=write?laneFor():null;
    if(lane)await lane.acquire(url,method,until,init.signal,disconnect);
    try {
      if(lane)lane.check(until,init.signal,disconnect);
      const r=await send(url,init);
      if(r.status===429 || (lane && r.status===403)){
        const text=await r.clone().text().catch(()=>'');
        // #125: ordinary permission refusals also carry hourly reset headers.
        if(r.status===429 || isRateLimited(r.status,r.headers,text)){
          const ra=headerOf(r.headers,'retry-after'),at=now();
          const retry=Number(ra)>0 ? at+Number(ra)*1000 : Date.parse(ra);
          const reset=Number(headerOf(r.headers,'x-ratelimit-reset'))*1000;
          const until=Number.isFinite(retry)&&retry>at ? retry :
            /retry after\s*\d/i.test(text) ? at+secondaryRetrySeconds(text)*1000 :
            Number.isFinite(reset)&&reset>at ? reset : at+secondaryRetrySeconds(text)*1000;
          (lane||laneFor()).limit(until);
        }
      }
      return r;
    } finally {lane?.release()}
  };
}

export function makeTokenPool({ primary, reservePat = "", appId = "", appKey = "", appInstallationId = "", env = process.env,
  fetchImpl = fetch, now = () => Date.now(), timers = globalThis, log = () => {}, extras = null, mask = maskInActions } = {}) {
  // #131 extras (runner/extra-tokens.mjs): PATs of other accounts, chosen per repository before the reserve logic.
  const src = (name, kind, token) => ({ name, kind, token, enabled: !!token, reason: token ? null : "not configured",
    login: null, remaining: null, limit: null, resetAt: 0, exhaustedUntil: 0, expiresAt: 0, patExpiry: null });
  const sources = [src("primary", "pat", primary)];
  // Keep the effective kind on the response out-of-band. A quota retry can
  // use a different credential from the initial choice. Never expose tokens.
  const responseKinds = new WeakMap();
  const target=tok=>tok && (sources.find(s=>s.token===tok) || extras?.rateTarget?.(tok));
  // Count downstream of pacing and conditional revalidation, including
  // retries, not merely attempted tool calls or queue refusals.
  const metered=(url,init)=>countedFetch(target(String(headerOf(init?.headers,'authorization')||'').replace(/^Bearer /i,'')),now,fetchImpl,url,init);
  const rest=conditionalRest(metered);
  // The registry's primary-access probe only needs a meter, never a
  // reference to the primary credential.
  extras?.setPrimaryMeter?.(rateHandle(sources[0]));
  const dispatch=paceWrites(rest.request,now,timers);
  const kindOf = (source, token) => source?.kind === "app" || String(token).startsWith("ghs_") ? "app" : "pat";
  if (reservePat) sources.push(src("reserve_pat", "pat", reservePat));
  if (appId || appKey) {
    const a = src("app", "app", "");
    a.enabled = !!(appId && appKey);
    a.reason = a.enabled ? "starting" : "needs both GH_APP_ID and GH_APP_PRIVATE_KEY";
    sources.push(a);
  }
  const stats = { switches: 0, rate_limited: 0, retried: 0, last_switch: null, user_scoped_on_primary: 0 };
  let active = "primary";
  const switchAt = () => parseRunnerSetting("TOKEN_RESERVE_SWITCH_AT", env.TOKEN_RESERVE_SWITCH_AT).value; // -1 = off
  const byName = (n) => sources.find((s) => s.name === n);
  const usable = (s, t) => s.enabled && !!s.token && s.exhaustedUntil <= t && (s.kind !== "app" || s.expiresAt - t > 60000);

  // A stale zero cannot require unrelated traffic to make the installation eligible.
  function storageApp(t) {
    const app = byName('app');
    if (app?.remaining === 0 && app.resetAt > 0 && app.resetAt <= t) {
      app.remaining = null;
      app.resetAt = 0;
    }
    return app;
  }

  function observe(name, headers, status, text) {
    const s = byName(name);
    if (!s) return false;
    sampleRate(s,headers,now());
    const rem = headerOf(headers, "x-ratelimit-remaining"), lim = headerOf(headers, "x-ratelimit-limit"), rst = headerOf(headers, "x-ratelimit-reset");
    const res = String(headerOf(headers, "x-ratelimit-resource") || "core");
    if (s.kind === "pat") { const ex = headerOf(headers, TOKEN_EXPIRY_HEADER); if (ex) { const t = parseTokenExpiry(ex); if (Number.isFinite(t)) s.patExpiry = t; } }
    if (rem !== null && rem !== undefined && res === "core") {
      s.remaining = Number(rem); if (lim) s.limit = Number(lim); if (rst) s.resetAt = Number(rst) * 1000;
    }
    if (!isRateLimited(status, headers, text)) return false;
    stats.rate_limited++;
    const ra = Number(headerOf(headers, "retry-after"));
    const secondary = /secondary rate limit/i.test(String(text || "")) && String(rem) !== "0";
    s.exhaustedUntil = Number.isFinite(ra) && ra > 0 ? now() + ra * 1000
      : secondary ? now() + secondaryRetrySeconds(text) * 1000
      : (s.resetAt > now() ? s.resetAt : now() + 60000);
    return true;
  }

  // Which source to use now. Primary unless it is low / exhausted and a reserve is usable.
  function pick() {
    const t = now(), sa = switchAt();
    const p = sources[0];
    if (p.resetAt && p.resetAt <= t) { p.remaining = null; } // window reset: back to the primary
    const primaryOk = p.exhaustedUntil <= t && (p.remaining === null || p.remaining > Math.max(sa, 0));
    let choice = p;
    if (sa >= 0 && !primaryOk) {
      const reserves = sources.slice(1).filter((s) => usable(s, t) && (s.remaining === null || s.remaining > 0));
      reserves.sort((a, b) => (b.remaining ?? 5000) - (a.remaining ?? 5000));
      if (reserves.length) choice = reserves[0];
    }
    if (choice.name !== active) {
      stats.switches++; stats.last_switch = { at: new Date(t).toISOString(), from: active, to: choice.name };
      log(`token: switching from ${active} to ${choice.name}`);
      active = choice.name;
    }
    return choice;
  }
  // #124: like pick(), but a user-scoped call stays on the primary while that still has a call left (the reserve
  // could not do it anyway). The active source / switch stats are not changed by this.
  function pickFor(what) {
    // #152: an explicit per-call choice wins (no switching stats; the active source is unchanged).
    const want = tokenChoice();
    if (want === "user") return sources[0];
    if (want === "reserve") return bestReserve(now()) || sources[0];
    // #157: the server's own calls (audit / labels / guards) follow INTERNAL_TOKEN when that can run now.
    const ip = internalPref();
    if (ip.choice !== "auto") {
      const s = ip.choice === "user" ? mainIfUsable() : reserveIfUsable();
      if (s) { bump("internal", `${ip.area}:${s === sources[0] ? "main" : "reserve"}`); return s; }
      bump("internal", `${ip.area}:fallback`);
    }
    const choice = pick();
    if (choice.name === "primary" || !what || !isUserScoped(what)) return restrict(choice);
    const p = sources[0], t = now();
    if (p.enabled && p.token && p.exhaustedUntil <= t && (p.remaining === null || p.remaining > 0) && tokenAccess().main) {
      stats.user_scoped_on_primary++;
      return p;
    }
    return restrict(choice);
  }
  // #155: the connection may be limited to some of the server's tokens (Worker header x-mcp-token-access). An
  // allowed source is used as is; otherwise the other allowed one; none allowed -> TOKEN_NOT_ALLOWED (nothing sent).
  function restrict(s) {
    const acc = tokenAccess();
    const isMain = s === sources[0];
    if (isMain ? acc.main : acc.reserve) return s;
    if (isMain && acc.reserve) { const r = bestReserve(now()); if (r) return r; }
    if (!isMain && acc.main) return sources[0];
    stats.access_refused = (stats.access_refused || 0) + 1;
    const e = new Error("TOKEN_NOT_ALLOWED: none of the GitHub tokens this connection may use can do this call"
      + (acc.main || acc.reserve ? "" : " (it may use only extra tokens, and none of them reaches this repository)")
      + " (admin page -> Connections -> GitHub tokens it may use). Nothing was sent to GitHub.");
    e.code = "TOKEN_NOT_ALLOWED";
    throw e;
  }

  // #156 / #157 helpers. A source a rule or INTERNAL_TOKEN asks for, only when this call may use it AND it can run now
  // (else null = fall back to the normal choice).
  function mainIfUsable() {
    const p = sources[0], t = now();
    if (!tokenAccess().main || !p.enabled || !p.token) return null;
    if (p.resetAt && p.resetAt <= t) return p;
    return p.exhaustedUntil <= t && p.remaining !== 0 ? p : null;
  }
  function reserveIfUsable() {
    if (!tokenAccess().reserve || switchAt() < 0) return null;
    const r = bestReserve(now());
    return r && r.remaining !== 0 ? r : null;
  }
  function bump(group, key) { const g = (stats[group] = stats[group] || {}); g[key] = (g[key] || 0) + 1; }
  // { area, choice } for the running internal call (choice "auto" outside one, or when the call made its own choice).
  function internalPref() {
    const area = internalArea();
    // (tokenChoice: every caller already handles an explicit choice first; kept as a deliberate redundant guard.)
    if (!area || tokenChoice() !== "auto") return { area, choice: "auto" };
    const raw = extras && extras.internalToken ? extras.internalToken() : String(env.INTERNAL_TOKEN || "");
    const v = parseInternalToken(raw).value;
    return { area, choice: v[area] || "auto" };
  }
  // #164: an internal choice that replaces rules and extra tokens too (audit / labels / guards). A soft area (polling)
  // only replaces the main/reserve pick: a repository rule or an extra token for the repository still comes first.
  function hardInternal() {
    const ip = internalPref();
    return ip.choice !== "auto" && !SOFT_INTERNAL_AREAS.has(ip.area);
  }
  // #156: what the repository rule for owner/repo says for this call:
  //   null                        -> no rule (or it is a soft rule that cannot run now): normal choice
  //   { name, token, src? }       -> use this token (src = the pool source for main / reserve, absent for extras)
  //   { error }                   -> an "only" rule that cannot run now: refuse, nothing sent
  function ruleToken({ owner, repo, write = false } = {}) {
    if (tokenChoice() !== "auto" || hardInternal() || !extras || !extras.ruleFor) return null;
    const rule = extras.ruleFor(owner, repo);
    if (!rule) return null;
    let s = null, problem = null, rateLimited = false;
    if (rule.token === "main") { s = mainIfUsable(); if (!s) problem = tokenAccess().main ? "the main token has no calls left this hour" : "this connection may not use the main token"; }
    else if (rule.token === "reserve") { s = reserveIfUsable(); if (!s) problem = !tokenAccess().reserve ? "this connection may not use the reserve" : "the reserve GitHub App is not set up, switched off or out of calls"; }
    else {
      const ex = extras.useNamed({ name: rule.token, owner, repo, write });
      if (ex && ex.token) { bump("rules", `${rule.token}`); return { name: ex.name, token: ex.token }; }
      problem = ex && ex.problem;
      rateLimited = ex?.rateLimited === true;
    }
    if (s) { bump("rules", rule.token); return { name: s.name, token: s.token, src: s }; }
    bump("rules", `${rule.token}:${rule.only ? "refused" : "fallback"}`);
    if (!rule.only) return null;
    // A disabled, missing or expired source is not evidence of quota exhaustion.
    const t = now();
    const exhausted = x => x.enabled && !!x.token && (x.kind !== 'app' || x.expiresAt - t > 60000) &&
      (x.remaining === 0 || x.exhaustedUntil > t);
    if (rule.token === 'main') rateLimited = tokenAccess().main && exhausted(sources[0]);
    if (rule.token === 'reserve') rateLimited = tokenAccess().reserve && switchAt() >= 0 && sources.slice(1).some(exhausted);
    return { ...(rateLimited ? { rateLimited: true } : {}), error: `REPO_TOKEN_RULE: the rule "${ruleText(rule)}" allows only that token for ${owner}/${repo}, and ${problem || "it cannot do this call now"} (admin page -> Extra GitHub tokens -> Token rules per repository). Nothing was sent to GitHub.` };
  }

  // #152: the reserve an explicit "reserve" call uses: usable, most calls left (an exhausted one only if nothing else).
  function bestReserve(t) {
    const rs = sources.slice(1).filter((s) => usable(s, t));
    rs.sort((a, b) => (b.remaining ?? 5000) - (a.remaining ?? 5000));
    return rs[0] || null;
  }
  const resetText = (s) => (s.exhaustedUntil > now() ? new Date(s.exhaustedUntil).toISOString() : s.resetAt ? new Date(s.resetAt).toISOString() : "the next hour");
  // #152: can an explicit choice run now? -> { ok } or { ok: false, reason }
  function choiceStatus(want) {
    const t = now();
    if (want === "user") {
      const p = sources[0];
      if (p.resetAt && p.resetAt <= t) return { ok: true };
      if (p.exhaustedUntil > t || p.remaining === 0)
        return { ok: false, reason: `RATE_LIMITED: the owner's own token has no calls left until ${resetText(p)} (this hourly pool is shared with every app the owner authorized). Use token "reserve" or "auto", or wait.` };
      return { ok: true };
    }
    if (want === "reserve") {
      if (switchAt() < 0) return { ok: false, reason: "TOKEN_CHOICE_REFUSED: the reserve is switched off on this server (TOKEN_RESERVE_SWITCH_AT=off). Use token \"user\" or \"auto\"." };
      const any = sources.slice(1).filter((s) => s.enabled);
      if (!any.length) return { ok: false, reason: "TOKEN_CHOICE_REFUSED: no reserve token is set up on this server (GitHub App or RESERVE_PAT; server_info.tokens). Use token \"user\" or \"auto\"." };
      const r = bestReserve(t);
      if (!r) return { ok: false, reason: `TOKEN_CHOICE_REFUSED: the reserve is not ready (${any.map((s) => `${s.name}: ${s.reason || "token not available yet"}`).join("; ")}). Use token "user" or "auto".` };
      if (r.remaining === 0 || r.exhaustedUntil > t) return { ok: false, reason: `RATE_LIMITED: the reserve (${r.name}) has no calls left until ${resetText(r)}. Use token "user" or "auto", or wait.` };
      return { ok: true };
    }
    return { ok: true };
  }

  async function mintApp(s) {
    const jwt = appJwt(appId, appKey, Math.floor(now() / 1000));
    const h = { authorization: "Bearer " + jwt, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" };
    let inst = appInstallationId;
    if (!inst) {
      const r = await fetchImpl(API + "/app/installations?per_page=100", { headers: h });
      if (r.status !== 200) throw new Error(`listing the app's installations: HTTP ${r.status}`);
      const list = await r.json();
      const owners = String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean).map((x) => x.toLowerCase());
      const hit = (Array.isArray(list) ? list : []).find((i) => owners.includes(String(i.account && i.account.login).toLowerCase())) || (Array.isArray(list) ? list[0] : null);
      if (!hit) throw new Error("the app is not installed on any account (install it on your account first)");
      inst = String(hit.id);
      s.account=hit.account?.login || hit.account?.slug;
      s.appName=hit.app_slug;
      s.permissions=hit.permissions;
      s.selection=hit.repository_selection;
      s.installations=list.map(i=>({id:String(i.id),account:i.account?.login||i.account?.slug,permissions:i.permissions,app_name:i.app_slug}));
      appInstallationId = inst;
      s.login = hit.account ? `${hit.account.login} (installation ${inst})` : `installation ${inst}`;
    }
    const r = await fetchImpl(`${API}/app/installations/${inst}/access_tokens`, { method: "POST", headers: h });
    if (r.status !== 201) throw new Error(`minting an installation token: HTTP ${r.status}`);
    const d = await r.json();
    s.permissions=d.permissions||s.permissions;
    s.selection=d.repository_selection||s.selection;
    s.repos=Array.isArray(d.repositories)?d.repositories.map(r=>String(r.full_name||'').toLowerCase()).filter(Boolean):[];
    s.account ||= d.account?.login || d.repositories?.[0]?.owner?.login;
    s.token = d.token; s.expiresAt = Date.parse(d.expires_at) || now() + 3600000;
    try { mask(s.token, env); } catch { /* masking must never stop minting */ }
    if (!s.login) s.login = `installation ${inst}`;
    s.reason = null;
  }

  async function rateLimit(s) {
    const r = await metered(API + "/rate_limit", { headers: { authorization: "Bearer " + s.token, accept: "application/vnd.github+json", "user-agent": "custom-github-mcp" } });
    if (r.status !== 200) return;
    const d = await r.json().catch(() => null);
    const c = d && d.resources && d.resources.core;
    if(c)sampleRate(s,{'x-ratelimit-limit':c.limit,'x-ratelimit-remaining':c.remaining,'x-ratelimit-reset':c.reset,'x-ratelimit-used':c.used},now());
    if (c) { s.remaining = c.remaining; s.limit = c.limit; s.resetAt = c.reset * 1000; if (c.remaining > 0 && s.exhaustedUntil > now() && s.resetAt <= now()) s.exhaustedUntil = 0; }
  }

  // Unsigned bot commits (commit-signing.mjs, owner 2026-12-09): GitHub signs an app's API commit only when it names no
  // author / committer, so the app's commit-creating requests name the bot itself - unless signing was asked for.
  async function botIdentity(s) {
    if (s.bot) return s.bot;
    let slug = String(env.GH_APP_SLUG || "").trim();
    let id = null;
    const hd = (tok) => ({ authorization: "Bearer " + tok, accept: "application/vnd.github+json", "user-agent": "custom-github-mcp" });
    if (!slug && appId && appKey) {
      try {
        const r = await fetchImpl(API + "/app", { headers: hd(appJwt(appId, appKey, Math.floor(now() / 1000))) });
        if (r.status === 200) { const d = await r.json().catch(() => null); if (d && typeof d.slug === "string") slug = d.slug; }
      } catch {}
    }
    if (slug) {
      try {
        const r = await metered(`${API}/users/${encodeURIComponent(slug + "[bot]")}`, { headers: hd(s.token) });
        if (r.status === 200) { const d = await r.json().catch(() => null); if (d && Number.isInteger(d.id)) id = d.id; }
      } catch {}
    }
    const who = botIdentityFrom(slug, id);
    if (slug) s.bot = who; // a failed lookup is tried again next time (the fallback name still keeps the commit unsigned)
    return who;
  }
  async function unsign(s, url, init) {
    if (!s || s.kind !== "app" || !isCommitCreate(init.method, url)) return init;
    if (signingWanted(env)) { signingStats.signed_on_request++; return init; }
    const body = addCommitter(init.body, await botIdentity(s));
    if (body === init.body) return init;
    signingStats.unsigned++;
    return { ...init, body };
  }

  const pool = {
    visibleRate(scope){
      const access=tokenAccess(),choice=scope.pin==='auto'?tokenChoice():scope.pin;
      const owners=new Set(String(env.ALLOWED_OWNERS||'').toLowerCase().split(/[\s,]+/).filter(Boolean));
      const ownerOk=login=>!!login && owners.has(login.toLowerCase()) &&
        scope.repos.every(group=>!group.length||group.some(p=>glob(p.split('/')[0],login)));
      const repoOk=(key,name)=>{
        const [owner,repo]=key.split('/');
        if(!owners.has(owner)||!scope.repos.every(group=>profileAllowsRepo(group,key)))return false;
        const rule=extras?.ruleFor?.(owner,repo);
        return choice!=='auto'||!rule?.only || rule.token===name;
      };
      // When one layer supplies a finite set, intersect those exact
      // repositories with every other layer and any exclusive routes.
      const finite=scope.repos.find(g=>g.length&&g.every(p=>!p.includes('*')));
      const reachable=(name,account)=>finite
        ? finite.some(p=>(!account||p.split('/')[0].toLowerCase()===account.toLowerCase())&&repoOk(p.toLowerCase(),name))
        : !scope.repos.some(g=>g.length)||[...owners].some(ownerOk);
      const all=pool.rate().identities;
      const visible=all.filter(row=>{
        if(row.kind==='app' || (row.kind==='pat' && ['primary','reserve_pat'].includes(row.name))){
          if(row.state!=='enabled')return false;
          // A PAT can be a collaborator; its login need not own the
          // repositories. Never disclose a login outside the owner's scope.
          if(row.name==='primary')return access.main && choice!=='reserve' && reachable('main');
          if(!access.reserve || choice==='user'||switchAt()<0)return false;
          if(!reachable('reserve',row.kind==='app'?row.account:null))return false;
          if(row.kind==='app'){
            if(!row.installation_id || !ownerOk(row.account))return false;
            const app=byName('app');
            if(app.selection==='selected' && scope.repos.some(g=>g.length))
              return app.repos?.some(k=>repoOk(k,'reserve'))===true;
          }
          return true;
        }
        // Pins bypass ruleToken, extraFor and normal fetch resolution. The
        // independent full_app dispatcher still selects its own installation.
        if(choice!=='auto' && !(row.kind==='extra_app' && scope.fullApp?.name===row.name &&
          scope.fullApp.owners?.includes(row.account)))return false;
        return extras?.rateVisible?.(row,repoOk,ownerOk,scope.fullApp)===true;
      });
      const report=publicRate(visible);
      for(const row of report.identities)if(row.kind==='pat' && !ownerOk(row.account))row.account=null;
      return report;
    },
    noteDispatch(tok){countRate(target(tok),now());return pool.nameOf(tok);},
    rate({inventory=false}={}){
      const t=now(),rows=[];
      for(const s of sources){
        const app=s.kind==='app';
        const meta={name:s.name,kind:s.kind,account:app?(s.account||env.GH_APP_ACCOUNT):s.login,state:s.enabled?'enabled':'disabled',
          ...(app?{app_id:appId,app_name:s.appName||env.GH_APP_SLUG||'Reserve App',installation_id:appInstallationId,permissions:s.permissions}:{})};
        rows.push(rateRow(s,meta,t));
        if(inventory)for(const i of s.installations||[])if(i.id!==String(appInstallationId))
          rows.push(rateRow(null,{...meta,...i,installation_id:i.id,state:'not selected'},t));
      }
      return rateSummary(rows.concat(extras?.rateRows?.()||[]));
    },
    invalidateReads: rest.invalidate,
    // One-time checks: who owns each PAT (same account = no extra capacity), first app token.
    async init() {
      const who = async (tok) => {
        const r = await metered(API + "/user", { headers: { authorization: "Bearer " + tok, accept: "application/vnd.github+json", "user-agent": "custom-github-mcp" } });
        if (r.status !== 200) return null;
        const d = await r.json().catch(() => null);
        return d && d.login ? { login: String(d.login), exp: expiryFromReply(r.status, r.headers) } : null;
      };
      try { const w = await who(sources[0].token); if (w) { sources[0].login = w.login; sources[0].patExpiry = w.exp; } } catch {}
      const rp = byName("reserve_pat");
      if (rp) {
        try { const w = await who(rp.token); if (w) { rp.login = w.login; rp.patExpiry = w.exp; } } catch {}
        if (!rp.login) { rp.enabled = false; rp.reason = "GitHub did not accept this token"; }
        else if (sources[0].login && rp.login.toLowerCase() === sources[0].login.toLowerCase()) {
          rp.enabled = false;
          rp.reason = `same GitHub account as MCP_GH_PAT (${rp.login}): GitHub counts 5,000 calls/hour per account, so it adds no capacity. Use a token of another account or a GitHub App.`;
        }
      }
      const ap = byName("app");
      if (ap && ap.enabled) { try { await mintApp(ap); } catch (e) { ap.reason = String(e.message || e); } }
      for (const s of sources) if (s.enabled && s.token) { try { await rateLimit(s); } catch {} }
      if (extras) {
        extras.setReserveReport?.(()=>pool.rate({inventory:true}).identities.filter(r=>r.kind==='app').map(
          ({name,kind,account,app_id,app_name,installation_id,permissions,state})=>
            ({name,kind,account,app_id,app_name,installation_id,permissions,state})));
        try { await extras.init({ primaryAccount: sources[0].login }); } catch {}
      }
      return pool.stats();
    },
    // Background upkeep (every 60 s): refresh the app token and the remaining counts (/rate_limit costs nothing).
    async refresh() {
      const ap = byName("app");
      if (ap && ap.enabled && (!ap.token || ap.expiresAt - now() < 600000)) { try { await mintApp(ap); } catch (e) { ap.reason = String(e.message || e); } }
      for (const s of sources) if (s.enabled && s.token) { try { await rateLimit(s); } catch {} }
      if (extras) { try { await extras.refresh(); } catch {} }
    },
    // #131: the extra token a call on owner/repo should use ({ name, token }) or null = the main pool.
    async extraFor(what) { return extras && tokenChoice() === "auto" ? extras.resolve({ ...what, noPrimary: !tokenAccess().main }) : null; }, // #152: explicit choice = no extras; #155
    noteExtraReply(name, status, headers) { if (extras) extras.noteReply(name, status, headers); },
    extraOwners() { return extras ? extras.owners() : []; },
    // #156: for the official-tool path (it knows owner/repo from the arguments). See ruleToken above.
    ruleToken,
    // tool (optional): the official tool about to run; user-scoped tools keep the primary token (#124).
    current(tool) { const s = pickFor(tool ? { tool } : null); if (tokenChoice() !== "auto") noteExtraTokenUsed(s.name); return s.token; },
    // #152: the per-call choice (auto | user | reserve) and whether it can run now.
    choice() { return tokenChoice(); },
    choiceStatus,
    currentName() { return pick().name; },
    // #125: which source a token belongs to (the official-server wrapper blames the token it really used).
    nameOf(tok) { const s = sources.find((x) => x.token && x.token === tok); return s ? s.name : (extras ? extras.nameOf(tok) : null); },
    // #125: the official server only gives error TEXT (no headers). Before a source is marked exhausted, ask
    // /rate_limit (free): calls left above 0 and not a secondary limit = a refusal, not a rate limit.
    async confirmLimited(name, text) {
      const s = byName(name);
      if (!s || /secondary rate limit/i.test(String(text || ""))) return { limited: true, remaining: s ? s.remaining : null };
      try { await rateLimit(s); } catch { return { limited: true, remaining: s.remaining }; }
      return { limited: !(typeof s.remaining === "number" && s.remaining > 0), remaining: s.remaining };
    },
    secrets() { return [...sources.map((s) => s.token), ...(extras ? extras.secrets() : [])].filter((x) => typeof x === "string" && x.length >= 4); },
    observe,
    // Rollover must prove this installation, never the highest-quota reserve.
    // Capture one token for the entire check, even across a background refresh.
    storageAppLimited() {
      const t = now(), app = storageApp(t);
      return !!app && (app.remaining === 0 || app.exhaustedUntil > t);
    },
    pinStorageApp() {
      const t = now(), app = storageApp(t);
      if (!app || switchAt() < 0 || !usable(app, t) || app.remaining === 0) return null;
      const token = app.token;
      return async (url, init) => {
        if (!url.startsWith(API + "/repos/")) throw Error("Invalid storage check target");
        noteRequest(app.name);
        const res = await countedFetch(app,now,fetchImpl,url, { ...init, redirect: "error",
          headers: { ...init.headers, authorization: "Bearer " + token } });
        observe(app.name, res.headers, res.status, "");
        return res;
      };
    },
    hasReserve() { const t = now(); return switchAt() >= 0 && sources.slice(1).some((s) => usable(s, t)); },
    // fetch wrapper for makeGh: puts the chosen token in, records the rate-limit headers, and repeats a request that
    // GitHub refused for rate limit once with the reserve (GitHub did not carry it out).
    credentialKind: response => responseKinds.get(response),
    async fetch(url, init = {}, {maintenance=false}={}) {
      async function fetchWithKind(url, init, kind) {
        const response = await dispatch(url,init,maintenance);
        responseKinds.set(response,kind);
        return response;
      }
      // Route hints and credential selection below operate on plain records.
      if (init.headers instanceof Headers || Array.isArray(init.headers))
        init={...init,headers:Object.fromEntries(new Headers(init.headers))};
      // Live 2026-12-11 (#187 test): POST /graphql names no repository, so a GraphQL ref update for another account's
      // repo went out with the main token ("Could not resolve to a node"). Callers that know the repository send the
      // internal header x-mcp-route-repo: owner/repo (gh opts.repo); routing uses it, GitHub never sees it.
      const hint = takeRouteHint(init);
      init = hint.init;
      const route = hint.repo ? `https://api.github.com/repos/${hint.repo}/graphql` : url;
      // #131: a repository an extra token should serve (connection allowed, preference, access) goes out with it.
      // #152: an explicit choice uses exactly that identity: no extras, no switch-and-repeat.
      const want = tokenChoice();
      if (want !== "auto") {
        const s = pickFor({ url: route });
        noteExtraTokenUsed(s.name);
        noteRequest(s.name);
        const res = await fetchWithKind(url, await unsign(s, url, { ...init, headers: { ...(init.headers || {}), authorization: "Bearer " + s.token } }), kindOf(s, s.token));
        const text = res.status === 403 || res.status === 429 ? await res.clone().text().catch(() => "") : "";
        observe(s.name, res.headers, res.status, text);
        return res;
      }
      // #156: a repository rule (prefer / only a token for this repository).
      // #274: a user-scoped request (e.g. /repos/o/r/subscription) acts as the owner: no rule, no extra token.
      const userCall = isUserScoped({ url: route });
      const rr0 = userCall ? null : repoOfUrl(route);
      if (rr0) {
        const m0 = String(init.method || "GET").toUpperCase();
        const rt = ruleToken({ owner: rr0.owner, repo: rr0.repo, write: m0 !== "GET" && m0 !== "HEAD" });
        if (rt && rt.error) { const e = new Error(rt.error); e.code = "REPO_TOKEN_RULE"; throw e; }
        if (rt) {
          if (rt.src) noteExtraTokenUsed(rt.src.name);
          noteRequest(rt.src ? rt.src.name : rt.name);
          const res = await fetchWithKind(url, await unsign(rt.src, url, { ...init, headers: { ...(init.headers || {}), authorization: "Bearer " + rt.token } }), kindOf(rt.src, rt.token));
          if (rt.src) { const text = res.status === 403 || res.status === 429 ? await res.clone().text().catch(() => "") : ""; observe(rt.src.name, res.headers, res.status, text); }
          else extras.noteReply(rt.name, res.status, res.headers);
          return res;
        }
      }
      // #157: an internal call with its own INTERNAL_TOKEN choice skips the extra tokens (pickFor applies the choice).
      if (extras && !hardInternal() && !userCall) {
        const rr = repoOfUrl(route);
        const m = String(init.method || "GET").toUpperCase();
        const ex = rr ? await extras.resolve({ owner: rr.owner, repo: rr.repo, write: m !== "GET" && m !== "HEAD", noPrimary: !tokenAccess().main }) : null;
        if (ex) {
          noteRequest(ex.name);
          const res = await fetchWithKind(url, { ...init, headers: { ...(init.headers || {}), authorization: "Bearer " + ex.token } }, kindOf(null, ex.token));
          extras.noteReply(ex.name, res.status, res.headers);
          return res;
        }
      }
      let prev = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        let s;
        if (attempt === 0) s = pickFor({ url: route });
        else { try { s = restrict(pick()); } catch { return prev; } if (s.name === prev.__src) return prev; }
        const headers = { ...(init.headers || {}), authorization: "Bearer " + s.token };
        noteRequest(s.name);
        const res = await fetchWithKind(url, await unsign(s, url, { ...init, headers }), kindOf(s, s.token));
        if (res.status !== 403 && res.status !== 429) { observe(s.name, res.headers, res.status, ""); return res; }
        const text = await res.clone().text().catch(() => "");
        const limited = observe(s.name, res.headers, res.status, text);
        if (!limited || attempt === 1 || pick().name === s.name || isUserScoped({ url: route })) return res;
        prev = res; prev.__src = s.name;
        stats.retried++;
      }
    },
    stats() {
      const sa = switchAt(), t = now(), wd = expiryWarnDays(env);
      const ex = (s) => (s.kind === "pat" && s.enabled ? expiryInfo(s.patExpiry, t, wd) : null);
      return {
        active, switch_at: sa < 0 ? "off" : sa, has_reserve: pool.hasReserve(), ...stats,
        expiry_warn_days: wd, expiry_warning: sources.some((s) => { const e = ex(s); return !!(e && e.expiry_warning); })
          || (extras ? extras.stats().tokens.some((x) => x.enabled && typeof x.days_left === "number" && x.days_left <= wd) : false),
        ...(extras ? { extra: extras.stats() } : {}),
        commit_signing: { default: String(env.BOT_COMMIT_SIGNING || "").trim().toLowerCase() === "on" ? "signed (BOT_COMMIT_SIGNING=on)" : "unsigned (signed: true asks GitHub to sign)", ...signingStats },
        // #156 / #157: what is configured (counters of what was used are in stats.rules / stats.internal above).
        ...(extras && extras.rules ? { repo_rules: extras.rules().map(ruleText), ...(extras.ruleErrors().length ? { repo_rule_errors: extras.ruleErrors() } : {}),
          internal_token: (() => { const p = parseInternalToken(extras.internalToken()); return p.error ? { error: p.error, using: p.value } : p.value; })() } : {}),
        sources: sources.map((s) => ({ name: s.name, kind: s.kind, enabled: s.enabled, reason: s.reason, account: s.login,
          remaining: s.remaining, limit: s.limit, reset_at: s.resetAt ? new Date(s.resetAt).toISOString() : null,
          exhausted_until: s.exhaustedUntil > t ? new Date(s.exhaustedUntil).toISOString() : null,
          ...(s.kind === "app" ? { token_expires_at: s.expiresAt ? new Date(s.expiresAt).toISOString() : null, token_format: tokenFormat(s.token) } : (ex(s) || {})) })),
      };
    },
  };
  return pool;
}
