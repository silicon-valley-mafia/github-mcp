// full_app user sign-in (second pass, gaAA01 / gaOA01 #3): about 100 account commands (emails, SSH / GPG keys,
// followers, starring, codespaces of the user ...) are refused by GitHub with an installation token; they need a
// USER access token of the App. GitHub's device flow gives one without a web callback:
//   1. admin page -> device_start { name } : POST github.com/login/device/code { client_id }  -> user_code + link
//   2. the owner (or the friend) opens github.com/login/device, types the code, authorizes the App
//   3. the page polls device_poll { name }: POST github.com/login/oauth/access_token (device_code grant) -> token
//   4. the token (and refresh token, if the App's tokens expire) is sealed and kept per GitHub login on the App entry
// Needs "Enable Device Flow" ticked in the App's settings (GitHub refuses otherwise: the error says so). Refreshing an
// expiring token needs the App's client secret (optional, sealed: app_secret). Without it a sign-in lasts 8 hours,
// unless the App's "Expire user authorization tokens" is switched off (then tokens do not expire).
import { sealToken, openToken } from "./extra-tokens.js";
import { appJwtWeb, appFetch } from "./app-key.js";

export const DEVICE_KV = (name) => `app_device_${name}`;
const GH = "https://github.com";
const UA = "custom-github-mcp-worker";
export const USER_TOKENS_MAX = 20;
export const validLogin=login=>typeof login==='string' && /^[a-z0-9][a-z0-9_-]*$/i.test(login) &&
  !['__proto__','constructor','prototype'].includes(login.toLowerCase());
// Local removal is authoritative even when GitHub is unreachable or no client secret is stored.
export async function revokeUser(env,t,login,user,fetchImpl=fetch){
  if(!validLogin(login)||!t.client_id||!t.client_secret||!user?.access)return;
  try{
    const secret=await openToken(env.RUNNER_KEY,t.client_secret,t,'client');
    const token=await openToken(env.RUNNER_KEY,user.access,t,'access:'+login);
    await appFetch(fetchImpl,`https://api.github.com/applications/${encodeURIComponent(t.client_id)}/token`,{
      method:'DELETE',
      headers:{authorization:'Basic '+btoa(t.client_id+':'+secret),'content-type':'application/json','user-agent':UA},
      body:JSON.stringify({access_token:token})});
  }catch{}
}
const post = (fetchImpl, url, body) => appFetch(fetchImpl,url, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA }, body: JSON.stringify(body) });

// the App's client ID: stored, else read once from GET /app with the App's key
export async function clientIdOf(env, t, fetchImpl = fetch) {
  if (t.client_id) return t.client_id;
  const pem = await openToken(env.RUNNER_KEY, t);
  const jwt = await appJwtWeb(t.app_id, pem);
  const r = await appFetch(fetchImpl,"https://api.github.com/app", { headers: { authorization: "Bearer " + jwt, accept: "application/vnd.github+json", "user-agent": UA, "x-github-api-version": "2022-11-28" } });
  if (r.status !== 200) throw new Error(`GET /app answered HTTP ${r.status}`);
  const a = await r.json();
  if (!a || !a.client_id) throw new Error("GitHub did not return the App's client ID");
  t.client_id = String(a.client_id);
  return t.client_id;
}

export async function deviceStart(env, d, t, { fetchImpl = fetch, now = () => Date.now() } = {}) {
  let cid;
  try { cid = await clientIdOf(env, t, fetchImpl); } catch (e) { return { status: 400, error: `the App's client ID could not be read: ${String((e && e.message) || e).slice(0, 120)}` }; }
  const r = await post(fetchImpl, `${GH}/login/device/code`, { client_id: cid });
  const j = await r.json().catch(() => ({}));
  if (r.status !== 200 || !j.device_code) {
    const why = j.error === "device_flow_disabled" ? "Device Flow is off for this App: GitHub -> the App's settings -> General -> tick \"Enable Device Flow\" -> Save, then try again" : (j.error_description || j.error || `HTTP ${r.status}`);
    return { status: 400, error: `GitHub refused to start the sign-in: ${why}` };
  }
  const st = { name: t.name, client_id: cid, ...(await sealToken(env.RUNNER_KEY,j.device_code,t,'device')), interval: Number(j.interval) || 5,
    expires_at: now() + (Number(j.expires_in) || 900) * 1000, user_code: j.user_code };
  await env.STATE.put(DEVICE_KV(t.name), JSON.stringify(st), { expirationTtl: Math.max(60, Number(j.expires_in) || 900) });
  return { ok: true, user_code: j.user_code, verification_uri: j.verification_uri || `${GH}/login/device`, expires_in: Number(j.expires_in) || 900, interval: st.interval };
}

// The admin supplies save() so the sealed entry is durable before state is removed.
export async function devicePoll(env, d, t, { fetchImpl = fetch, now = () => Date.now(), save } = {}) {
  const st = await env.STATE.get(DEVICE_KV(t.name), "json");
  if (!st) return { status: 404, error: "no sign-in is running for this App (start one)" };
  if (st.expires_at < now()) { await env.STATE.delete(DEVICE_KV(t.name)); return { status: 410, error: "the code expired; start the sign-in again" }; }
  if(Object.keys(t.user_tokens||{}).length>=USER_TOKENS_MAX)
    return {status:400,error:`At most ${USER_TOKENS_MAX} signed-in users per App. Remove a user before polling again.`};
  const dc = await openToken(env.RUNNER_KEY,st,t,'device');
  const r = await post(fetchImpl, `${GH}/login/oauth/access_token`, { client_id: st.client_id, device_code: dc, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
  const j = await r.json().catch(() => ({}));
  if (j.error === "authorization_pending") return { pending: true, interval: st.interval };
  if (j.error === "slow_down") { st.interval = Number(j.interval) || st.interval + 5; await env.STATE.put(DEVICE_KV(t.name), JSON.stringify(st), { expirationTtl: 900 }); return { pending: true, interval: st.interval }; }
  if (!j.access_token) { await env.STATE.delete(DEVICE_KV(t.name)); return { status: 400, error: `sign-in ended: ${j.error_description || j.error || `HTTP ${r.status}`}` }; }
  let stored=false,login;
  try{
    if(r.status!==200)return {status:400,error:'GitHub refused device sign-in'};
    const u = await appFetch(fetchImpl,"https://api.github.com/user", { headers: { authorization: "Bearer " + j.access_token, accept: "application/vnd.github+json", "user-agent": UA, "x-github-api-version": "2022-11-28" } });
    const me = u.status === 200 ? await u.json().catch(() => null) : null;
    if (!me || !me.login) return { status: 400, error: `the new token could not read its user (HTTP ${u.status})` };
    if(!validLogin(me.login))return {status:400,error:'Invalid GitHub login'};
    login=String(me.login).toLowerCase();
    const previous=t.user_tokens?.[login];
    await storeUserToken(env,t,login,j,now);
    try { if(save)await save(); }
    catch {
      if(previous)t.user_tokens[login]=previous;
      else delete t.user_tokens[login];
      throw Error('New sign-in not saved; check App settings before trying again.');
    }
    stored=true;
  }finally{
    if(!stored && t.client_secret){
      try{
        const secret=await openToken(env.RUNNER_KEY,t.client_secret,t,'client');
        await appFetch(fetchImpl,`https://api.github.com/applications/${encodeURIComponent(st.client_id)}/token`,{
          method:'DELETE',headers:{authorization:'Basic '+btoa(st.client_id+':'+secret),'user-agent':UA,
            accept:'application/vnd.github+json','content-type':'application/json'},
          body:JSON.stringify({access_token:j.access_token})});
      }catch{} // Best effort only. Never log the token or client secret.
    }
  }
  // A cleanup error must not turn a durable sign-in into a reported failure.
  try { await env.STATE.delete(DEVICE_KV(t.name)); } catch {} // expires by TTL
  return {ok:true,login};
}

export async function storeUserToken(env, t, login, j, now = () => Date.now()) {
  if(!validLogin(login))throw Error('Invalid GitHub login');
  t.user_tokens = t.user_tokens && typeof t.user_tokens === "object" ? t.user_tokens : {};
  if (!Object.hasOwn(t.user_tokens,login) && Object.keys(t.user_tokens).length >= USER_TOKENS_MAX) throw new Error(`at most ${USER_TOKENS_MAX} signed-in users per App`);
  t.user_tokens[login] = {
    access: await sealToken(env.RUNNER_KEY,j.access_token,t,'access:'+login),
    ...(j.refresh_token ? { refresh: await sealToken(env.RUNNER_KEY,j.refresh_token,t,'refresh:'+login), refresh_expires: j.refresh_token_expires_in ? new Date(now() + j.refresh_token_expires_in * 1000).toISOString() : null } : {}),
    expires: j.expires_in ? new Date(now() + j.expires_in * 1000).toISOString() : null,
    at: new Date(now()).toISOString(),
  };
}

// Before handing tokens to the runner: refresh user tokens that expire within 30 minutes (needs the client secret).
// Persist a bounded failure indicator once; a successful rotation clears it.
export async function refreshUserTokens(env, t, { fetchImpl = fetch, now = () => Date.now() } = {}) {
  if (!t.user_tokens || !t.client_secret || !t.client_id) return false;
  let changed = false;
  for (const [login, u] of Object.entries(t.user_tokens)) {
    if (!validLogin(login) || !u.expires || Date.parse(u.expires) - now() > 30 * 60000 || !u.refresh) continue;
    try {
      const r = await post(fetchImpl, `${GH}/login/oauth/access_token`, { client_id: t.client_id, client_secret: await openToken(env.RUNNER_KEY,t.client_secret,t,'client'),
        grant_type: "refresh_token", refresh_token: await openToken(env.RUNNER_KEY,u.refresh,t,'refresh:'+login) });
      const j = await r.json().catch(() => ({}));
      if(r.status!==200 || !j.access_token)throw Error('Refresh refused');
      await storeUserToken(env,t,login,j,now);changed=true;
    } catch {
      if(!u.refresh_failed){u.refresh_failed=true;changed=true}
    }
  }
  return changed;
}

// what the admin page may see: logins + times, never a token
export function userTokensView(t) {
  return Object.entries((t && t.user_tokens) || {}).filter(([login])=>validLogin(login)).map(([login, u]) => ({ login, expires: u.expires || null, ...(u.refresh_failed?{refresh_failed:true}:{}), refreshable: !!(u.refresh && t.client_secret), at: u.at || null }));
}
// for the runner: login -> { token, expires }
export async function userTokensForRunner(env, t) {
  const out = {};
  for (const [login, u] of Object.entries((t && t.user_tokens) || {})) {
    if(!validLogin(login))continue;
    try { out[login] = { token: await openToken(env.RUNNER_KEY,u.access,t,'access:'+login), expires: u.expires || null }; } catch {}
  }
  return out;
}
