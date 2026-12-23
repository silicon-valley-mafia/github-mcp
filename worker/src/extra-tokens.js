import { deploymentOwners } from './full-app.js';
import { tokenStatusGate } from './cron-state.js';
import { scrubEvent } from './admin-events.js';
// custom GitHub MCP Worker - extra GitHub tokens, source A (TODO #131).
// PATs of OTHER accounts (e.g. a friend's PAT for a joint project) added on the admin page. Stored in KV
// "extra_tokens" encrypted with AES-GCM; the key is derived (HKDF-SHA256) from RUNNER_KEY, so a KV dump alone does
// not reveal a token. The runner fetches the decrypted list from GET /runner/tokens with its runner key every 60 s and
// picks a token per call (runner/extra-tokens.mjs). The admin page only ever sees name, account, hint, expiry.
// KV shape: { version, prefer_default: "mine"|"this", tokens: [{ name, enc, iv, hint, prefer, account, expires, added_at }] }
// 2026-12-13 (owner): a GitHub App can be added the same way (action add_app: name, App ID, private key). Same list,
// kind "app": { name, kind, app_id, enc/iv = the sealed PEM key, hint "App <slug>", account "<slug>[bot]", app_owner,
// installations [login], installs, expires "never", prefer, added_at }. The runner mints its installation tokens.
import { parseRepoRules, parseInternalToken, ruleText } from "./token-rules.js";
import { RESERVED_TOKEN_NAMES } from "./token-rules.js";
import { normalizePem, validAppId, checkApp, appFetch } from "./app-key.js";
import { manifestStart, takeManifestState, convertManifest } from "./app-manifest.js";
import { USER_TOKENS_MAX, validLogin, revokeUser, deviceStart, devicePoll, refreshUserTokens, userTokensView, userTokensForRunner } from "./app-device.js";
export const EXTRA_KV = "extra_tokens";
export const EXTRA_MAX = 20;
export const EXTRA_PREFS = ["mine", "this"];
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED = new Set(["primary", "app", "reserve_pat", "main", "mine"]);
export const validExtraName = (n) => NAME_RE.test(String(n || "")) && !RESERVED.has(String(n));
// Agent review G16 (2026-12-13): a NEW name may not be a keyword of rules / connection lists either ("bot", "user",
// "all", "none", ...). Tokens already stored under such a name keep working (validExtraName above).
export const newExtraNameOk = (n) => validExtraName(n) && !RESERVED_TOKEN_NAMES.has(String(n));
const NEW_NAME_ERR = "name: 1-32 of a-z 0-9 _ -, and not a keyword (" + [...RESERVED_TOKEN_NAMES].join(", ") + ")";

const enc = new TextEncoder();
const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));

// Preserve the exact transport-key bytes: trimming here would strand existing encrypted records.
async function keyOf(secret) {
  if (!secret || String(secret).length < 16) throw new Error("RUNNER_KEY is not set (needed to encrypt extra tokens)");
  const base = await crypto.subtle.importKey("raw", enc.encode(String(secret)), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("custom-github-mcp/extra-tokens/v1"), info: enc.encode("aes-gcm") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
function binding(entry,field){
  if(!entry?.name)throw Error('Missing credential identity');
  return enc.encode(JSON.stringify([entry.name,entry.kind||'pat',String(entry.app_id||''),field]));
}
export async function sealToken(secret, token, entry, field='key') {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, ...(entry?{additionalData:binding(entry,field)}:{}) }, await keyOf(secret), enc.encode(String(token)));
  return { enc: b64(ct), iv: b64(iv), ...(entry?{bound:1}:{}) };
}
export async function openToken(secret, rec, entry=rec, field='key') {
  if(rec.bound!==undefined && rec.bound!==1)throw Error('Invalid credential envelope');
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(rec.iv), ...(rec.bound?{additionalData:binding(entry,field)}:{}) }, await keyOf(secret), unb64(rec.enc));
  return new TextDecoder().decode(pt);
}

export async function loadExtra(env) {
  const d = env.STATE ? await env.STATE.get(EXTRA_KV, "json") : null;
  const doc = { version: Number((d && d.version) || 0), prefer_default: EXTRA_PREFS.includes(d && d.prefer_default) ? d.prefer_default : "mine",
    tokens: Array.isArray(d && d.tokens) ? d.tokens : [],
    // #156 / #157 (token-rules.js): per-repository token rules and the internal-actions choice.
    repo_rules: Array.isArray(d && d.repo_rules) ? parseRepoRules(d.repo_rules).rules : [],
    // 2026-12-11 (owner): the rules text as typed, so "# ..." comment lines survive a save
    repo_rules_raw: typeof (d && d.repo_rules_raw) === "string" ? d.repo_rules_raw : "",
    internal_token: typeof (d && d.internal_token) === "string" ? parseInternalToken(d.internal_token).canonical : "",
    groups: d && d.groups && typeof d.groups === "object" ? d.groups : {} };
  return doc;
}

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const byName=(doc,name)=>doc.tokens.find(t=>t.name===name);
class Conflict extends Error {}
function conflict(){throw new Conflict('Credentials changed while saving. Reload and retry.')}
// Merge only the edited fields, never a stale copy of the complete document.
// Compare the preimage of a changed field; an overlapping edit must be retried.
function mergeFields(old,next,live,skip=[]){
  for(const key of new Set([...Object.keys(old),...Object.keys(next)])){
    if(skip.includes(key)||same(old[key],next[key]))continue;
    if(!same(old[key],live[key])){
      conflict();
    }
    if(Object.hasOwn(next,key))Object.defineProperty(live,key,{value:next[key],enumerable:true,writable:true,configurable:true});
    else delete live[key];
  }
}
async function commitExtra(env,before,d){
  // KV has no atomic compare-and-swap. No await between this read and put.
  const live=await loadExtra(env);
  if(live.version<before.version)conflict();
  mergeFields(before,d,live,['tokens','version']);
  for(const old of before.tokens){
    const next=byName(d,old.name);
    if(same(old,next))continue;
    const current=byName(live,old.name);
    if(!current || current.kind!==old.kind || current.app_id!==old.app_id ||
        current.added_at!==old.added_at || current.enc!==old.enc || current.iv!==old.iv){
      conflict();
    }
    if(!next){live.tokens.splice(live.tokens.indexOf(current),1);continue}
    mergeFields(old,next,current,['approved','user_tokens']);
    for(const field of ['approved','user_tokens']){
      if(same(old[field],next[field]))continue;
      if(field==='user_tokens' && current.user_signin!==old.user_signin){
        conflict();
      }
      const map=current[field]??={};
      mergeFields(old[field]||{},next[field]||{},map);
      if(field==='user_tokens' && Object.keys(map).length>USER_TOKENS_MAX)conflict();
    }
  }
  for(const next of d.tokens)if(!byName(before,next.name)){
    if(byName(live,next.name)||live.tokens.length>=EXTRA_MAX)conflict();
    live.tokens.push(next);
  }
  live.version++;
  await env.STATE.put(EXTRA_KV,JSON.stringify(live));
  Object.assign(d,live);
  return d;
}
// 2026-12-15 (owner): every installation of an extra GitHub App is used only after the owner approves exactly that
// installation id for that account on the admin page (anyone can install a public App). t.approved = { id: { account, at } }.
const INST_RE = /^\d{1,20}$/;
const approvedList = (t) => Object.entries((t && t.approved && typeof t.approved === "object") ? t.approved : {})
  .filter(([id, a]) => INST_RE.test(id) && a && a.account).map(([id, a]) => ({ id, account: String(a.account).toLowerCase(), at: a.at || null }));
// 2026-12-15 (owner): token classes. use: how a connection on "default" gets the token - "full" (read + write; the
// old behaviour, default for PATs), "read" (reads only), "off" (only connections that name it; default for Apps).
// scope: owner or owner/repo globs the token may be used for (empty = everywhere it reaches).
export const USES = ["full", "read", "off"];
const SCOPE_RE = /^[A-Za-z0-9_.*-]{1,39}(\/[A-Za-z0-9_.*-]{1,100})?$/;
export function parseScope(v) {
  const items = (Array.isArray(v) ? v : String(v || "").split(/[\s,]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (items.length > 50) return { error: "at most 50 owner / repository patterns" };
  const bad = items.find((x) => !SCOPE_RE.test(x));
  if (bad) return { error: `"${bad.slice(0, 60)}": use owner, owner/repo or a * pattern (e.g. friend/*)` };
  return { scope: [...new Set(items)] };
}
const useOf = (t) => (USES.includes(t && t.use) ? t.use : "full");
// Token groups: "name = a, b, app-name:account" per line -> { name: [items] }.
const GROUP_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const GROUP_ITEM = /^(?:[a-z0-9][a-z0-9_-]{0,31}(?::(?:\*|[a-z0-9][a-z0-9-]{0,38}))?|app:(?:\*|[a-z0-9][a-z0-9-]{0,38}))$/;
export function parseGroups(text) {
  const groups = {}, errors = [];
  for (const raw of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^@?([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (!m) { errors.push(`"${line.slice(0, 60)}": write name = token, token`); continue; }
    const n = m[1].toLowerCase();
    if (!GROUP_NAME.test(n)) { errors.push(`group name "${n.slice(0, 40)}": a-z 0-9 _ -`); continue; }
    if (groups[n]) { errors.push(`group "${n}" twice`); continue; }
    const items = [...new Set(m[2].split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
    const bad = items.find((x) => !GROUP_ITEM.test(x));
    if (bad) { errors.push(`group "${n}": "${bad.slice(0, 40)}" is not a token name (name, name:account or app:account)`); continue; }
    if (!items.length || items.length > 30) { errors.push(`group "${n}": 1-30 tokens`); continue; }
    groups[n] = items;
  }
  if (Object.keys(groups).length > 30) errors.push("at most 30 groups");
  return { groups, errors };
}
const groupsText = (g) => Object.entries(g || {}).map(([n, l]) => `${n} = ${l.join(", ")}`).join("\n");
// What the admin page sees: never the token.
export function publicView(d) {
  return { prefer_default: d.prefer_default, max: EXTRA_MAX, groups: d.groups || {}, groups_text: groupsText(d.groups),
    tokens: d.tokens.map((t) => ({ name: t.name, account: t.account || null, hint: t.kind === 'app' ? t.hint || '' : String(t.hint || '').slice(-4), prefer: t.prefer || "default",
      use: useOf(t), scope: Array.isArray(t.scope) ? t.scope : [],
      expires: t.expires || null, added_at: t.added_at || null,
      ...(t.kind === "app" ? { kind: "app", app_id: t.app_id, app_owner: t.app_owner || null, installations: t.installations || [], installs: t.installs || 0,
        approved: approvedList(t), ...(t.made_here ? { made_here: true } : {}), users: userTokensView(t), user_signin: t.user_signin === true, client_secret: !!t.client_secret } : {}) })),
    repo_rules: d.repo_rules || [], repo_rules_text: rulesTextOf(d), internal_token: d.internal_token || "" };
}
// The text shown on the admin page: as typed (with its comments) when it still means exactly the saved rules, else
// the rules written out one per line.
export function rulesTextOf(d) {
  const rules = (d && d.repo_rules) || [];
  const canon = rules.map(ruleText).join("\n");
  const raw = d && typeof d.repo_rules_raw === "string" ? d.repo_rules_raw : "";
  if (raw && parseRepoRules(raw).rules.map(ruleText).join("\n") === canon) return raw;
  return canon;
}

// GitHub check of a new token: the account it belongs to + its expiry ("never" for none).
async function checkWithGitHub(token, fetchImpl) {
  const r = await appFetch(fetchImpl,"https://api.github.com/user", { headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json",
    "user-agent": "custom-github-mcp-worker", "x-github-api-version": "2022-11-28" } });
  if (r.status === 401) return { error: "GitHub rejected this token (mistyped, revoked or expired)" };
  if (r.status !== 200) return { error: `GitHub answered HTTP ${r.status} to GET /user; try again` };
  const d = await r.json().catch(() => ({}));
  const ex = r.headers.get("github-authentication-token-expiration");
  return { account: d && d.login ? String(d.login) : null, expires: ex ? String(ex) : "never" };
}

// Admin API body { action: add | replace | remove | prefer | default, ... } -> { ok, ...publicView } or { error, status }.
export async function extraAdmin(env,b,opts){
  try{return await editExtra(env,b,opts)}catch(e){
    if(e instanceof Conflict)return {status:409,error:e.message};
    throw e;
  }
}
async function editExtra(env, b, { fetchImpl = fetch, primaryLogin = null, prepare = false, verified = null, now = () => new Date(), origin = "" } = {}) {
  const before=await loadExtra(env);
  const d=structuredClone(before);
  const saveExtra=()=>commitExtra(env,before,d);
  const action = String((b && b.action) || "");
  const name = String((b && b.name) || "").trim().toLowerCase();
  const pref = (v) => { const s = String(v || "default").trim().toLowerCase(); return s === "default" || EXTRA_PREFS.includes(s) ? s : null; };
  if (action === "add" || action === "replace") {
    const token = String((b && b.token) || "").trim();
    const current = d.tokens.find((t) => t.name === name);
    if (action === "replace") {
      if (!name || !current) return { status: 404, error: "token not found" };
      if (current.kind === "app") return { status: 400, error: "cannot replace an App with a personal token" };
    } else {
      if (!newExtraNameOk(name)) return { status: 400, error: NEW_NAME_ERR };
      if (current) return { status: 409, error: `a token named "${name}" exists; remove it first to replace it` };
      if (d.tokens.length >= EXTRA_MAX) return { status: 400, error: `at most ${EXTRA_MAX} extra tokens` };
    }
    if (!/^[A-Za-z0-9_]{20,255}$/.test(token)) return { status: 400, error: "that does not look like a GitHub token (ghp_..., github_pat_...)" };
    if (env.MCP_GH_PAT && token === env.MCP_GH_PAT) return { status: 400, error: "this is the main token itself" };
    const p = pref(current ? current.prefer : b.prefer);
    if (!p) return { status: 400, error: "prefer: default, mine or this" };
    const c = verified ?? await checkWithGitHub(token, fetchImpl).catch(error => {
      if (!current) throw error;
      return { error: "GitHub token validation unavailable; try again" };
    });
    if (c.error) return { status: 400, error: c.error };
    if (!verified && !primaryLogin && env.MCP_GH_PAT) { try { primaryLogin = (await checkWithGitHub(env.MCP_GH_PAT, fetchImpl)).account || null; } catch {} }
    if (primaryLogin && c.account && c.account.toLowerCase() === String(primaryLogin).toLowerCase())
      return { status: 400, error: `this token belongs to ${c.account}, the main account: it reaches nothing new` };
    if (prepare) return {verified:c};
    if (current) {
      // Rotation never accepts new policy fields, even from a hand-written request.
      if (!current.account || !c.account || c.account.toLowerCase() !== String(current.account).toLowerCase())
        return { status: 400, error: "replacement must belong to the same GitHub account" };
      const scope = parseScope(current.scope);
      if (scope.error) return { status: 400, error: scope.error };
      const sealed = await sealToken(env.RUNNER_KEY, token,{name});
      const record = { ...current, ...sealed, account: c.account, expires: c.expires,
        hint: token.slice(-4) };
      d.tokens[d.tokens.indexOf(current)] = record;
      await saveExtra();
      return { ok: true, replaced: { name, account: c.account, expires: c.expires } };
    }
    const u = b.use === undefined ? "full" : b.use;
    if (!USES.includes(u)) return { status: 400, error: "class: full, read or off" };
    const sc = parseScope(b.scope);
    if (sc.error) return { status: 400, error: sc.error };
    const s = await sealToken(env.RUNNER_KEY, token,{name});
    d.tokens.push({ name, ...s, hint: token.slice(-4), prefer: p, account: c.account, expires: c.expires, added_at: now().toISOString(), use: u, scope: sc.scope });
    await saveExtra();
    return { ok: true, added: { name, account: c.account, expires: c.expires }, ...publicView(d) };
  }
  // An extra GitHub App: App ID (or Client ID) + private key (.pem). Checked once with GitHub (GET /app), then sealed.
  if (action === "add_app") {
    const appId = String((b && b.app_id) || "").trim();
    if (!newExtraNameOk(name)) return { status: 400, error: NEW_NAME_ERR };
    if (d.tokens.some((t) => t.name === name)) return { status: 409, error: `a token or App named "${name}" exists; remove it first to replace it` };
    if (d.tokens.length >= EXTRA_MAX) return { status: 400, error: `at most ${EXTRA_MAX} extra tokens and Apps together` };
    if (!validAppId(appId)) return { status: 400, error: "App ID: the number on the App's settings page (or its Client ID, Iv...)" };
    if (d.tokens.some((t) => t.kind === "app" && String(t.app_id) === appId)) return { status: 409, error: `App ${appId} is already on the list` };
    const raw = String((b && b.private_key) || "");
    if (raw.length > 10000) return { status: 400, error: "the private key is longer than 10,000 characters" };
    const k = normalizePem(raw);
    if (!k) return { status: 400, error: "private key: paste the whole .pem file (-----BEGIN RSA PRIVATE KEY----- ... END ...)" };
    const p = pref(b.prefer);
    if (!p) return { status: 400, error: "prefer: default, mine or this" };
    const u = b.use === undefined ? "off" : b.use; // Apps: only connections that name them, unless chosen otherwise
    if (!USES.includes(u)) return { status: 400, error: "class: full, read or off" };
    const sc = parseScope(b.scope);
    if (sc.error) return { status: 400, error: sc.error };
    const c = verified ?? await checkApp(appId, k.pem, fetchImpl);
    if (prepare && !c.error) return {verified:c};
    if (c.error) return { status: 400, error: c.error };
    const s = await sealToken(env.RUNNER_KEY,k.pem,{name,kind:"app",app_id:appId});
    d.tokens.push({ use: u, scope: sc.scope, name, kind: "app", app_id: appId, ...s, hint: `App ${c.slug || appId}`, prefer: p, account: c.slug ? `${c.slug}[bot]` : null,
      app_owner: c.owner, installations: c.installations, installs: c.installs, expires: "never", added_at: now().toISOString(), approved: {} });
    await saveExtra();
    return { ok: true, added: { name, account: c.slug ? `${c.slug}[bot]` : null, expires: "never", installs: c.installs, installations: c.installations }, ...publicView(d) };
  }
  // 2026-12-15: create a full-permission App on GitHub from here (app-manifest.js). Start = remember a one-time state.
  if (action === "manifest_start") {
    if (!newExtraNameOk(name)) return { status: 400, error: NEW_NAME_ERR };
    if (d.tokens.some((t) => t.name === name)) return { status: 409, error: `a token or App named "${name}" exists; pick another name` };
    if (d.tokens.length >= EXTRA_MAX) return { status: 400, error: `at most ${EXTRA_MAX} extra tokens and Apps together` };
    const p = pref(b.prefer);
    if (!p) return { status: 400, error: "prefer: default, mine or this" };
    const u = b.use === undefined ? "off" : b.use;
    if (!USES.includes(u)) return { status: 400, error: "class: full, read or off" };
    return manifestStart(env, { ...b, name, prefer: p, use: u }, { origin, now: () => now().getTime() });
  }
  // ... back from GitHub: swap the one-time code for the App's ID + key, store it like add_app (no installation approved).
  if (action === "from_manifest") {
    const st = await takeManifestState(env, b && b.state, () => now().getTime());
    if (!st) return { status: 400, error: "this App creation was not started from this admin page, was used already, or is older than 1 hour" };
    const tname = String(st.token_name || "").toLowerCase();
    if (!newExtraNameOk(tname) || d.tokens.some((t) => t.name === tname)) return { status: 409, error: `the name "${tname}" is taken now; the App exists on GitHub - add it with App ID + key` };
    const cv = await convertManifest(b && b.code, fetchImpl);
    if (cv.error) return { status: 400, error: cv.error };
    const k = normalizePem(cv.pem);
    if (!k) return { status: 400, error: "GitHub's private key could not be read; generate a key on the App's page and use Add a GitHub App" };
    const c = await checkApp(cv.id, k.pem, fetchImpl);
    if (c.error) return { status: 400, error: c.error };
    const s = await sealToken(env.RUNNER_KEY,k.pem,{name:tname,kind:"app",app_id:cv.id});
    const slug = c.slug || cv.slug;
    d.tokens.push({ name: tname, kind: "app", app_id: cv.id, ...s, hint: `App ${slug || cv.id}`, prefer: st.prefer || "default", account: slug ? `${slug}[bot]` : null,
      app_owner: c.owner || cv.owner, installations: c.installations, installs: c.installs, expires: "never", added_at: now().toISOString(), approved: {}, made_here: true,
      use: USES.includes(st.use) ? st.use : "off", scope: [] });
    await saveExtra();
    return { ok: true, added: { name: tname, account: slug ? `${slug}[bot]` : null, app_id: cv.id, slug, install_url: slug ? `https://github.com/apps/${slug}/installations/new` : null,
      installs: c.installs, installations: c.installations }, ...publicView(d) };
  }
  // Approve / revoke one installation of an App on the list (approve: the runner must have reported it).
  if (action === "approve_install" || action === "revoke_install") {
    const t = d.tokens.find((x) => x.name === name && x.kind === "app");
    if (!t) return { status: 404, error: `no App named "${name}"` };
    const id = String((b && b.id) || "");
    if (!INST_RE.test(id)) return { status: 400, error: "id must be an installation id (digits)" };
    t.approved = t.approved && typeof t.approved === "object" ? t.approved : {};
    if (action === "revoke_install") {
      if (!t.approved[id]) return { status: 404, error: "that installation is not approved" };
      const acc = t.approved[id].account;
      delete t.approved[id];
      await saveExtra();
      return { ok: true, revoked: { name, id, account: acc }, ...publicView(d) };
    }
    const rs = await loadRunnerStatus(env);
    const row = rs && rs.tokens.find((x) => x.name === name);
    const inst = row && Array.isArray(row.installations) ? row.installations.find((x) => x.id === id) : null;
    if (!inst) return { status: 404, error: "the runner has not reported this installation yet (wait a minute and reload), or it was uninstalled" };
    if(!validLogin(inst.account))return {status:400,error:'Invalid GitHub account'};
    const warning=deploymentOwners(env).includes(inst.account.toLowerCase()) ? null :
      'This account is not in ALLOWED_OWNERS. Ordinary tools can use this installation, but App commands cannot.';
    t.approved[id] = { account: inst.account, at: now().toISOString() };
    await saveExtra();
    return { ok: true, ...(warning?{warning}:{}), approved: { name, id, account: inst.account }, ...publicView(d) };
  }
  // 2026-12-15: a token's class (use) and scope.
  if (action === "class") {
    const t = d.tokens.find((x) => x.name === name);
    if (!t) return { status: 404, error: `no token named "${name}"` };
    const u = String((b && b.use) || "");
    if (!USES.includes(u)) return { status: 400, error: "class: full (every default connection, read + write), read (every default connection, reads only) or off (only connections that name it)" };
    const sc = parseScope(b.scope);
    if (sc.error) return { status: 400, error: sc.error };
    // second-pass review (gaAA01 #13): the App chosen for App commands has every permission; giving it to every
    // "default" connection's ordinary tools needs an explicit confirmation
    if (u !== "off" && t.kind === "app" && b.confirm !== true) {
      const fa = env.STATE ? await env.STATE.get("full_app_cfg", "json").catch(() => null) : null;
      if (fa && fa.app === t.name) return { status: 409, confirm: true, error: `"${t.name}" is the App chosen for App commands (every permission). Class "${u}" gives EVERY connection on "default" its ${u === "read" ? "read" : "read + write"} token for ordinary tools too. Confirm to do it anyway.` };
    }
    t.use = u; t.scope = sc.scope;
    await saveExtra();
    return { ok: true, ...publicView(d) };
  }
  if (action === "groups") {
    if (typeof b.groups === "string" && b.groups.length > 10000) return { status: 400, error: "the groups text is longer than 10,000 characters" };
    const g = parseGroups(b.groups);
    if (g.errors.length) return { status: 400, error: g.errors.join("; ") };
    d.groups = g.groups;
    await saveExtra();
    return { ok: true, ...publicView(d) };
  }
  // full_app user sign-in (app-device.js): start / poll the device flow, forget a user, set the client secret
  // user_signin { name, on }: the owner's switch for "a person says yes" sign-in (default off, owner 2026-12-15).
  // Off: no new sign-ins; stored sign-ins stay (Remove deletes them) but are neither renewed nor given to the runner.
  if (["device_start", "device_poll", "user_remove", "app_secret", "user_signin"].includes(action)) {
    const t = d.tokens.find((x) => x.name === name && x.kind === "app");
    if (!t) return { status: 404, error: `no App named "${name}"` };
    const o = { fetchImpl, now: () => now().getTime() };
    if (action === "user_signin") {
      if (b && b.on === true) t.user_signin = true; else delete t.user_signin;
      await saveExtra();
      return { ok: true, ...publicView(d) };
    }
    if ((action === "device_start" || action === "device_poll") && t.user_signin !== true)
      return { status: 403, error: `user sign-in is switched off for App "${name}" (admin page: GitHub Apps -> Signed-in users -> switch on)` };
    if (action === "device_start") { const r = await deviceStart(env, d, t, o); if (r.ok) await saveExtra(); return r; }
    if (action === "device_poll") {
      let r;
      try { r = await devicePoll(env, d, t, {...o,save:saveExtra}); } catch (e) { return { status: 400, error: scrubEvent((e && e.message) || e).slice(0, 200) }; }
      if (r.ok) return { ...r, ...publicView(d) };
      return r;
    }
    if (action === "user_remove") {
      const login = String((b && b.login) || "").toLowerCase();
      if(!validLogin(login))return {status:400,error:'Invalid GitHub login'};
      if (!t.user_tokens || !Object.hasOwn(t.user_tokens,login)) return { status: 404, error: `no signed-in user "${login}" on App "${name}"` };
      const removed=t.user_tokens[login];
      delete t.user_tokens[login];
      await saveExtra();
      await revokeUser(env,t,login,removed,fetchImpl);
      return { ok: true, removed: login, ...publicView(d) };
    }
    const sec = String((b && b.client_secret) || "").trim();
    if (!sec) { delete t.client_secret; await saveExtra(); return { ok: true, ...publicView(d) }; }
    if (!/^[0-9a-f]{40}$/i.test(sec)) return { status: 400, error: "client secret: the 40-character value from the App's settings -> Client secrets -> Generate" };
    t.client_secret = await sealToken(env.RUNNER_KEY,sec,t,"client");
    await saveExtra();
    return { ok: true, ...publicView(d) };
  }
  if (action === "remove") {
    const removed=byName(d,name);
    const n = d.tokens.length;
    d.tokens = d.tokens.filter((t) => t.name !== name);
    if (d.tokens.length === n) return { status: 404, error: `no token named "${name}"` };
    await saveExtra();
    if(removed?.kind==='app')await Promise.all(Object.entries(removed.user_tokens||{}).map(
      ([login,u])=>revokeUser(env,removed,login,u,fetchImpl)));
    return { ok: true, ...publicView(d) };
  }
  if (action === "prefer") {
    const t = d.tokens.find((x) => x.name === name);
    const p = pref(b.prefer);
    if (!t) return { status: 404, error: `no token named "${name}"` };
    if (!p) return { status: 400, error: "prefer: default, mine or this" };
    t.prefer = p;
    await saveExtra();
    return { ok: true, ...publicView(d) };
  }
  if (action === "default") {
    const p = String((b && b.prefer) || "").trim().toLowerCase();
    if (!EXTRA_PREFS.includes(p)) return { status: 400, error: "default preference: mine or this" };
    d.prefer_default = p;
    await saveExtra();
    return { ok: true, ...publicView(d) };
  }
  // #156: replace the whole rule list (text lines or [{ repo, token, only }]). A rule naming an unknown extra token is
  // refused here (secret EXTRA_GH_PATS names are allowed via b.known: the runner reports them in its status).
  if (action === "rules") {
    const p = parseRepoRules(b.rules);
    if (p.errors.length) return { status: 400, error: p.errors.join("; ") };
    const known = new Set(["main", "reserve", ...d.tokens.map((t) => t.name), ...(Array.isArray(b.known) ? b.known.map((x) => String(x).toLowerCase()) : [])]);
    const unknown = [...new Set(p.rules.map((r) => r.token).filter((t) => !known.has(t) && !t.startsWith("app:")))];
    if (unknown.length) return { status: 400, error: `no extra token named ${unknown.map((u) => `"${u}"`).join(", ")} (add it first, or use main / reserve)` };
    if (typeof b.rules === "string" && b.rules.length > 20000) return { status: 400, error: "the rules text is longer than 20,000 characters" };
    d.repo_rules = p.rules;
    d.repo_rules_raw = typeof b.rules === "string" ? b.rules.replace(/\r\n/g, "\n").replace(/\s+$/, "") : "";
    await saveExtra();
    return { ok: true, ...publicView(d) };
  }
  // #157: which token the server's own GitHub calls use.
  if (action === "internal") {
    const p = parseInternalToken(b.value);
    if (p.error) return { status: 400, error: p.error };
    d.internal_token = p.canonical;
    await saveExtra();
    return { ok: true, ...publicView(d) };
  }
  return { status: 400, error: "action: add, add_app, manifest_start, from_manifest, approve_install, revoke_install, class, groups, remove, prefer, default, rules or internal" };
}

// POST /runner/tokens/status (runner key checked by the caller): the runner's view of every extra token (admin and
// secret ones) - enabled / reason / account / repo count / expiry. Never a token: only known short fields are kept.
export const STATUS_KV = "extra_tokens_status";
const str = (v, n) => (v === null || v === undefined ? null : scrubEvent(v).slice(0, n));
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export async function saveRunnerStatus(env, b, now = () => new Date()) {
  const arr = Array.isArray(b && b.tokens) ? b.tokens.slice(0, 50) : null;
  if (!arr) return { status: 400, error: "tokens must be a list" };
  const tokens = arr.filter((t) => t && validExtraName(t.name)).map((t) => ({
    name: t.name, source: t.source === "secret" ? "secret" : "admin", enabled: t.enabled !== false, reason: str(t.reason, 200),
    account: str(t.account, 40), repos: Number.isFinite(Number(t.repos)) ? Math.max(0, Math.round(Number(t.repos))) : 0,
    token_expires_at: str(t.token_expires_at, 40),
    // #176: GitHub's hourly limit for the token's account, and the runner's warning when it is below 5,000.
    limit: Number.isFinite(Number(t.limit)) && t.limit !== null ? Math.max(0, Math.round(Number(t.limit))) : null,
    warning: str(t.warning, 300),
    ...(t.kind === "app" ? { kind: "app", installs: Number.isFinite(Number(t.installs)) ? Math.max(0, Math.round(Number(t.installs))) : 0,
      // 2026-12-15: every installation the runner sees (approved or not) - no tokens, for Approve / Revoke
      installations: (Array.isArray(t.installations) ? t.installations : []).slice(0, 200)
        .filter((x) => x && INST_RE.test(String(x.id)) && LOGIN_RE.test(String(x.account || "")))
        .map((x) => ({ id: String(x.id), account: String(x.account).toLowerCase(), type: x.type === "Organization" ? "Organization" : "User",
          repository_selection: x.repository_selection === "all" ? "all" : "selected",
          repos: Number.isFinite(Number(x.repos)) && x.repos !== null ? Math.max(0, Math.round(Number(x.repos))) : null,
          ...(x.permissions && typeof x.permissions==='object' ? {permissions:Object.fromEntries(Object.entries(x.permissions)
            .filter(([k,v])=>/^[a-z][a-z0-9_]{0,80}$/.test(k)&&['read','write','admin'].includes(v)).slice(0,200))}:{}),
          approved: !!x.approved, suspended: !!x.suspended })) } : {}),
  }));
  const env_errors = (Array.isArray(b.env_errors) ? b.env_errors : []).slice(0, 20).map((x) => scrubEvent(String(x)).slice(0, 160));
  const date = now();
  const reserve=(Array.isArray(b.reserve)?b.reserve:[]).slice(0,100)
    .filter(x=>x && /^\d{1,20}$/.test(String(x.app_id)))
    .map(x=>({name:'app',kind:'app',app_id:String(x.app_id),
      installation_id:INST_RE.test(String(x.installation_id))?String(x.installation_id):null,
      account:LOGIN_RE.test(String(x.account||''))?x.account:null,app_name:str(x.app_name,100),
      permissions:Object.fromEntries(Object.entries(x.permissions||{}).filter(([k,v])=>/^[a-z][a-z0-9_]{0,80}$/.test(k)&&['read','write','admin'].includes(v)).slice(0,200))}));
  const report={tokens,env_errors,...(reserve.length?{reserve}:{})};
  const gate = await tokenStatusGate(env, JSON.stringify(report), date.getTime());
  // The runner caches 200/404. A deferred change must be retried on its next poll.
  if (gate.decision === 'defer') return { ok: true, saved: 0, deferred: true };
  if (gate.decision === 'write') {
    await env.STATE.put(STATUS_KV, JSON.stringify({ at: date.toISOString(), ...report }));
    await gate.confirm();
  }
  return { ok: true, saved: tokens.length };
}
export async function loadRunnerStatus(env) {
  const d = env.STATE ? await env.STATE.get(STATUS_KV, "json") : null;
  return d && Array.isArray(d.tokens) ? d : null;
}

// A refresh consumes a single-use token. Merge its result by App identity
// and login, not by serialized record: metadata edits and key re-seals are
// unrelated. Never recreate a removed login or overwrite a newer sign-in.
async function commitRefresh(env,before,d){
  const updates=[];
  for(const old of before.tokens){
    if(old.kind!=='app'||!old.user_signin)continue;
    const next=byName(d,old.name);
    for(const [login,user] of Object.entries(old.user_tokens||{})){
      const fresh=next.user_tokens[login];
      if(fresh && !same(user,fresh))updates.push({old,login,user,fresh});
    }
  }
  const matches=(a,b)=>a?.kind==='app' && a.app_id===b.app_id && a.added_at===b.added_at;
  const verified=new Map();
  for(let attempt=0;attempt<3;attempt++){
    const live=await loadExtra(env);
    if(live.version<before.version)continue;
    let changed=false;
    const checks=[];
    for(const update of updates){
      const {old,login,user,fresh}=update;
      const app=byName(live,old.name);
      if(!matches(app,old)||!Object.hasOwn(app.user_tokens||{},login))continue;
      const current=app.user_tokens[login];
      if(!current?.refresh)continue;
      if(!same(current.refresh,user.refresh)){
        const check=verified.get(update);
        if(!check||!same(check.record,current.refresh)){
          checks.push({update,app,record:current.refresh});
          continue;
        }
        if(!check.equal)continue;
      }
      if(fresh.refresh_failed){
        // A failure only updates the indicator, never rolls credentials back.
        if(!current.refresh_failed){current.refresh_failed=true;changed=true}
        continue;
      }
      app.user_tokens[login]={...current,...fresh};
      delete app.user_tokens[login].refresh_failed;
      if(!fresh.refresh){
        delete app.user_tokens[login].refresh;
        delete app.user_tokens[login].refresh_expires;
      }
      changed=true;
    }
    if(checks.length){
      // Only a changed envelope needs a comparison. Re-read after crypto.
      for(const {update,app,record} of checks){
        const field='refresh:'+update.login;
        const previous=await openToken(env.RUNNER_KEY,update.user.refresh,update.old,field);
        const equal=await openToken(env.RUNNER_KEY,record,app,field).then(v=>v===previous,()=>false);
        verified.set(update,{record,equal});
      }
      continue;
    }
    if(changed){
      live.version++;
      try{await env.STATE.put(EXTRA_KV,JSON.stringify(live))}
      catch(error){if(attempt<2)continue;throw error}
    }
    Object.assign(d,live);
    return;
  }
  conflict();
}

// GET /runner/tokens (runner key checked by the caller): the decrypted list for the runner.
export async function runnerTokens(env) {
  const before=await loadExtra(env);
  const d=structuredClone(before);
  const tokens = [];
  const errors = [];
  let refreshed = false;
  for(const t of d.tokens)if(t.kind==='app' && t.user_signin===true && t.user_tokens)
    if(await refreshUserTokens(env,t).catch(()=>false))refreshed=true;
  if(refreshed){
    try{await commitRefresh(env,before,d)}
    catch{
      Object.assign(d,await loadExtra(env));
      errors.push('App refresh could not be saved; retry later');
    }
  }
  for (const t of d.tokens) {
    try {
      const cls = { use: useOf(t), scope: Array.isArray(t.scope) ? t.scope : [] };
      if (t.kind === "app") {
        const signin = t.user_signin === true && t.user_tokens;
        tokens.push({ name: t.name, kind: "app", app_id: t.app_id, key: await openToken(env.RUNNER_KEY, t), prefer: t.prefer || "default",
          approved: approvedList(t).map(({ id, account }) => ({ id, account })), ...cls, ...(signin ? { users: await userTokensForRunner(env, t) } : {}) });
      }
      else tokens.push({ name: t.name, token: await openToken(env.RUNNER_KEY, t), prefer: t.prefer || "default", ...cls });
    }
    catch { errors.push(`${t.name}: cannot be decrypted (RUNNER_KEY changed?); remove and add it again`); }
  }
  for(const t of d.tokens)if(t.user_signin && Object.values(t.user_tokens||{}).some(u=>u?.refresh_failed))
    errors.push(`${t.name}: user token refresh failed; sign in again before expiry`);
  return { version: d.version, prefer_default: d.prefer_default, tokens, repo_rules: d.repo_rules, internal_token: d.internal_token, groups: d.groups || {},
    ...(errors.length ? { errors } : {}) };
}
