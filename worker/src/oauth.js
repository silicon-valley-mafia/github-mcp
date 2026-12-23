import {deferredScan} from './cron-state.js';
import {matchesGrantClient, clientIdDigest, reserveAuthorize, reserveMetadata, approveMetadata, metadataEvent, evCall} from './auth-guard.js';
import {scrubEvent} from './admin-events.js';
// custom GitHub MCP - OAuth 2.1 sign-in for chat apps (TODO-6 #76 Part A1, #104).
// Claude (claude.ai / Desktop / mobile, Free plan included), ChatGPT, the Gemini app, grok.com and Perplexity only
// connect to remote MCP servers that sign in with OAuth; they have no field for our API-key header. With OAUTH=on the
// Worker is its own small authorization server for the /mcp resource:
//   * discovery: /.well-known/oauth-protected-resource[/mcp] (RFC 9728) and /.well-known/oauth-authorization-server
//     (RFC 8414); a 401 from /mcp names the resource metadata in WWW-Authenticate, which is how clients start.
//   * clients: Dynamic Client Registration (RFC 7591, /oauth/register) AND Client ID Metadata Documents (client_id is
//     an https URL). A registered client_id is SIGNED, not stored: registrations cost no KV writes (free plan: 1,000/day).
//   * /oauth/authorize: consent page; approve with the master password or the current admin passcode.
//     PKCE S256 is required. 5 wrong passwords lock approval for 15 minutes.
//   * /oauth/token: authorization_code (+ PKCE) and refresh_token (rotated, old one valid 2 more minutes for retries).
//     Access tokens are signed and live 1 hour; refresh tokens are random and kept only as a hash (KV, 30 days, renewed
//     on use). /oauth/revoke invalidates the local grant; other instances depend on cache expiry and KV propagation.
//   * every sign-in is its own CONNECTION (#76 Part B profiles) and starts with the default tier (read-only unless the
//     owner changed DEFAULT_TIER). The admin page shows it as "OAuth: <app name>" and can widen, narrow or switch it off.
// Nothing here ever waits for the runner, so the clients' 10 s limits for discovery / registration / tokens are met.
// The API-key header keeps working unchanged (Copilot Studio, Le Chat, xAI API, local clients).
import {signingRoot, signingStatus} from './signing-key.js';
import { guard, GuardUnavailable, approvalAdmin, clientIp, withStateLock, safeEqual, LOCK_WAIT_MS } from "./auth-guard.js"; // G9-G12 step 1
import { PolicyError, hasWriter, bookBase, replayPolicy, pendingPrefix, queueRegistration } from './policy-writer.js';
import { keyId, loadProfiles, loadForWrite, policyTxn, profileFor, normalizeProfile, OAUTH_IDLE_DAYS_DEFAULT } from "./profiles.js";

const enc = new TextEncoder();
const ACCESS_TTL_S = 3600;
const CODE_TTL_MS = 120000;
const CONSENT_TTL_MS = 15 * 60000;
// A sign-in (its refresh grant in KV) ends after N days without a refresh. N per connection: profile.oauth_idle_days
// (null = OAUTH_IDLE_DAYS_DEFAULT = 30, 0 = never), set on the admin page; each refresh (about hourly while used) restarts it.
const DAY_S = 86400;
const REFRESH_GRACE_MS = 120000;
const FAIL_WINDOW_MS = 15 * 60000;
const FAIL_MAX = 5;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];

export const oauthOn = (env) => String(env.OAUTH || "").toLowerCase() === "on" && !signingStatus(env).error && !!signingRoot(env) && !!env.STATE;

// ---------- encoding / signing ----------
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uStr = (s) => b64u(enc.encode(s));
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256hex = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(String(s))));
const randomHex = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a); };

const keyCache = new Map();
async function hmacKey(env) {
  const secret = String(signingRoot(env) || '');
  if (!secret) return null;
  if (!keyCache.has(secret)) {
    const raw = await crypto.subtle.digest("SHA-256", enc.encode(`github-mcp oauth v1\n${secret}`));
    keyCache.set(secret, await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  }
  return keyCache.get(secret);
}
// Legacy opaque refresh tokens used unkeyed hashes. Bind new ones to this
// signing root too, including clients identified by a metadata URL.
// Keep the prefix for metadata throttling and pre-upgrade grants only.
async function grantClient(id) {
  return { client: id.slice(0, 600), client_sha256: await sha256hex(id) };
}

async function refreshDigest(env, token) {
  return signingStatus(env).mode === 'runner_key' ? sha256hex(token) : sha256hex(await mac(env, `refresh.v1.${token}`));
}
async function mac(env, text) { return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(text)))); }
// kind is part of what is signed, so a token of one kind (e.g. a consent request) is never accepted as another.
export async function sign(env, kind, obj) {
  const body = b64uStr(JSON.stringify(obj));
  return `${kind}.${body}.${await mac(env, `${kind}.${body}`)}`;
}
export async function verify(env, kind, tok, now = Date.now()) {
  if (typeof tok !== "string" || tok.length > 12000) return null;
  const p = tok.split(".");
  if (p.length !== 3 || p[0] !== kind) return null;
  if (signingStatus(env).error) return null;
  const k = await hmacKey(env);
  if (!k) return null;
  let o;
  try {
    if (!(await crypto.subtle.verify("HMAC", k, unb64u(p[2]), enc.encode(`${kind}.${p[1]}`)))) return null;
    o = JSON.parse(new TextDecoder().decode(unb64u(p[1])));
  } catch { return null; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  // Only a registered client ID may omit expiry. New token kinds default to expiring.
  if ((kind !== "gmc" || Object.hasOwn(o, "exp")) && (!Number.isFinite(o.exp) || now >= o.exp)) return null;
  return o;
}

// ---------- helpers ----------
const originOf = (request) => new URL(request.url).origin;
export const resourceOf = (o) => `${o}/mcp`;
function sameResource(given, o) {
  const g = String(given || "").replace(/\/+$/, "");
  return g === resourceOf(o) || g === o;
}
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-max-age": "86400" };
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache", ...CORS, ...extra } });
}
const oauthError = (error, description, status = 400, extra = {}) => json({ error, error_description: description }, status, extra);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const PAGE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
function htmlPage(title, body, status = 200) {
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:34em;margin:3em auto;padding:0 1em;color:#222}` +
    `.box{border:1px solid #ccc;border-radius:8px;padding:1em 1.2em}.err{color:#b00020}.muted{color:#666;font-size:.9em}` +
    `input[type=password]{width:100%;padding:.5em;margin:.4em 0 1em;box-sizing:border-box}button{padding:.5em 1.2em;margin-right:.5em}</style>` +
    `</head><body><h2>${esc(title)}</h2>${body}</body></html>`, { status, headers: PAGE_HEADERS });
}

// Redirect URIs: https anywhere; http only to this computer (loopback); custom app schemes (e.g. cursor://) allowed,
// script-like schemes never. No fragments.
const BAD_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "http:", "https:"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function redirectOk(u) {
  if (typeof u !== "string" || !u || u.length > 512) return false;
  let x;
  try { x = new URL(u); } catch { return false; }
  if (x.hash || x.username || x.password) return false;
  if (x.protocol === "https:") return true;
  if (x.protocol === "http:") return LOOPBACK.has(x.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(x.protocol) && !BAD_SCHEMES.has(x.protocol);
}
// Exact match; for http loopback the port may differ (RFC 8252 7.3: native apps pick a free port each time).
export function redirectMatches(registered, given) {
  if (registered === given) return true;
  let a, b;
  try { a = new URL(registered); b = new URL(given); } catch { return false; }
  return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname &&
    a.pathname === b.pathname && a.search === b.search && !b.hash;
}

// ---------- clients ----------
async function clientSecretFor(env, clientId) { return mac(env, `gms.${clientId}`); }

const cimdCache = new Map();
const CIMD_CACHE_MAX = 200;
export const BODY_MAX = 20000;
// low list: read at most max bytes of a body (request or response) and stop; null = too large.
export async function readCapped(body, max = BODY_MAX) {
  if (!body) return "";
  const rd = body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { // A cloned request's other stream may not be read until we return.
      void rd.cancel().catch(()=>{}); return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.byteLength; }
  return new TextDecoder().decode(all);
}
const METADATA_ERROR = 'client metadata document could not be used';
async function cimdClient(url, env, request) {
  let x;
  try { x = new URL(url); } catch { return {error:METADATA_ERROR}; }
  // WHATWG URL canonicalizes short, decimal, octal and hex IPv4 forms.
  const host = x.hostname.toLowerCase().replace(/\.+$/, '');
  if (x.protocol !== 'https:' || x.port || x.pathname === '/' || x.hash || x.username || x.password || url.length > 512 ||
      !host.includes('.') || /[:\[\]]/.test(host) || /^[0-9.]+$/.test(host) || /(?:^|\.)(?:localhost|local|internal)$/.test(host))
    return {error:METADATA_ERROR};
  const c = cimdCache.get(url);
  if (c && Date.now() - c.at < 300000) return c.v;
  const digest = await clientIdDigest(url);
  if (!await reserveMetadata(env,clientIp(request),digest)) return {error:'Too many client metadata requests',status:429};
  let detail = 'network failure';
  let v;
  try {
    // redirect:"manual", not "error": Workers reject "error" without the fetch_redirect_error compat flag.
    const r = await fetch(url, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
    detail = `HTTP ${r.status}`;
    if (r.status >= 300 && r.status < 400) throw new Error(`redirect (HTTP ${r.status}) not followed`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    detail = 'document too large';
    if (Number(r.headers.get("content-length") || 0) > 20000) throw new Error("document too large");
    const text = await readCapped(r.body);
    if (text === null) throw new Error("document too large");
    detail = 'invalid JSON';
    const d = JSON.parse(text);
    detail = 'client identifier mismatch';
    if (!d || d.client_id !== url) throw new Error("its client_id does not equal its URL");
    detail = 'invalid callback list';
    const uris = Array.isArray(d.redirect_uris) ? d.redirect_uris : [];
    if (!uris.length || uris.length > 10 || !uris.every(redirectOk)) throw new Error("redirect_uris missing or not allowed");
    // Auth-method negotiation (MCP SEP-3149, used by ChatGPT): the plural token_endpoint_auth_methods_supported lists every
    // method the client can use; the singular field is only its preference. We accept only "none" (+ PKCE) for
    // documents, so a document is fine when "none" is in its list. Without the plural field the singular is binding.
    detail = 'unsupported client authentication';
    const can = Array.isArray(d.token_endpoint_auth_methods_supported)
      ? d.token_endpoint_auth_methods_supported.map(String) : [d.token_endpoint_auth_method || "none"];
    if (!can.includes('none')) throw new Error('unsupported authentication');
    v = { id: url, name: String(d.client_name || x.hostname).slice(0, 100), uris, method: "none", kind: "cimd" };
  } catch {
    // Never log the exception, document body, URL, or credentials. Only the
    // locally chosen stage and numeric HTTP status can reach the event queue.
    v = {error:METADATA_ERROR};
    const event = {id:crypto.randomUUID().replaceAll('-',''),at:new Date().toISOString(),
      text:scrubEvent(`OAuth client metadata: ${detail}`)};
    if (await metadataEvent(env,clientIp(request))) await evCall(env,{op:'add',events:[event]}).catch(()=>null);
  }
  if (cimdCache.size >= CIMD_CACHE_MAX) cimdCache.delete(cimdCache.keys().next().value);
  cimdCache.set(url, { at: Date.now(), v });
  return v;
}
export function _resetOAuth() { cimdCache.clear(); grantSeen.clear(); }

async function resolveClient(env, clientId, request) {
  const id = String(clientId || "");
  if (!id) return { error: "client_id is required" };
  if (id.startsWith("gmc.")) {
    const c = await verify(env, "gmc", id);
    if (!c || !Array.isArray(c.r)) return { error: "unknown client_id (registered with another key? register again)" };
    return { id, name: String(c.n || "unnamed app"), uris: c.r, method: AUTH_METHODS.includes(c.m) ? c.m : "none", kind: "dcr", registeredAt: c.t };
  }
  if (/^https:\/\//i.test(id)) return cimdClient(id,env,request);
  return { error: "unknown client_id" };
}

// ---------- metadata ----------
export function protectedResourceMetadata(o) {
  return { resource: resourceOf(o), authorization_servers: [o], bearer_methods_supported: ["header"], scopes_supported: ["mcp"],
    resource_name: "custom GitHub MCP" };
}
export function authServerMetadata(o) {
  return {
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    revocation_endpoint: `${o}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    scopes_supported: ["mcp"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}
// WWW-Authenticate for a 401 on /mcp: tells OAuth clients where to start.
export function challenge(request, env, hadToken) {
  if (!oauthOn(env)) return "Bearer";
  const o = originOf(request);
  return `Bearer resource_metadata="${o}/.well-known/oauth-protected-resource/mcp"` + (hadToken ? ', error="invalid_token"' : "");
}

// ---------- /mcp: access tokens ----------
const GRANT_CACHE_MS = 5000;
const grantSeen = new Map(); // gid -> { ok, at }
async function grantAlive(env, gid) {
  const c = grantSeen.get(gid);
  if (c && Date.now() - c.at < GRANT_CACHE_MS) return c.ok;
  let ok = false;
  try { ok = !!(await env.STATE.get(`oauth_grant:${gid}`, "json")); } catch { return false; }
  grantSeen.set(gid, { ok, at: Date.now() });
  if (grantSeen.size > 5000) grantSeen.delete(grantSeen.keys().next().value);
  return ok;
}
// Returns the connection key ("oauth:<grant id>") for a valid access token, else null.
export async function oauthBearer(request, env) {
  if (!oauthOn(env)) return null;
  const m = /^Bearer\s+(gma\.\S+)$/i.exec((request.headers.get("authorization") || "").trim());
  if (!m) return null;
  const t = await verify(env, "gma", m[1]);
  if (!t || !/^[a-f0-9]{32}$/.test(String(t.g)) || t.aud !== resourceOf(originOf(request))) return null;
  return (await grantAlive(env, t.g)) ? `oauth:${t.g}` : null;
}
export const isOAuthKey = (k) => typeof k === "string" && k.startsWith("oauth:");

// ---------- endpoints ----------
async function readForm(request) {
  const ct = request.headers.get("content-type") || "";
  const text = (await readCapped(request.body)) ?? "";
  if (/json/i.test(ct)) { try { const o = JSON.parse(text); return o && typeof o === "object" ? o : {}; } catch { return {}; } }
  return Object.fromEntries(new URLSearchParams(text));
}

async function register(request, env) {
  let b;
  try { const t = await readCapped(request.body); if (t === null) return oauthError("invalid_client_metadata", "registration too large", 413); b = JSON.parse(t); } catch { return oauthError("invalid_client_metadata", "send the registration as JSON"); }
  if (!b || typeof b !== "object") return oauthError("invalid_client_metadata", "send the registration as JSON");
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10 || uris.join("").length > 2000) return oauthError("invalid_redirect_uri", "redirect_uris: 1 to 10 addresses are required");
  const bad = uris.find((u) => !redirectOk(u));
  if (bad) return oauthError("invalid_redirect_uri", `redirect_uri not allowed: ${bad.slice(0, 120)} (https, http://localhost or an app scheme; no fragment)`);
  const method = b.token_endpoint_auth_method || "none";
  if (!AUTH_METHODS.includes(method)) return oauthError("invalid_client_metadata", `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}`);
  if (Array.isArray(b.grant_types) && b.grant_types.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
    return oauthError("invalid_client_metadata", "grant_types: only authorization_code and refresh_token");
  }
  if (Array.isArray(b.response_types) && b.response_types.some((g) => g !== "code")) return oauthError("invalid_client_metadata", "response_types: only code");
  const name = String(b.client_name || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 100) || "unnamed app";
  const now = Date.now();
  const clientId = await sign(env, "gmc", { r: uris, n: name, m: method, t: now });
  return json({
    client_id: clientId, client_id_issued_at: Math.floor(now / 1000), client_name: name, redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: method,
    ...(method === "none" ? {} : { client_secret: await clientSecretFor(env, clientId), client_secret_expires_at: 0 }),
  }, 201);
}

function redirectWith(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

function consentPage(q, req, o, error) {
  const registered = q.registeredAt ? ` Registered ${esc(new Date(q.registeredAt).toISOString())}.` : '';
  return htmlPage("Connect an app to custom GitHub MCP",
    `<div class="box"><p><b>${esc(q.n)}</b> wants to use the custom GitHub MCP at <b>${esc(new URL(o).host)}</b>.</p>` +
    `<p>App name not verified. The app supplied this name.${registered}</p>` +
    `<p>Check the full return address before approving:<br><bdi dir="ltr" style="overflow-wrap:anywhere">${esc(q.ru)}</bdi></p>` +
    `<p>The new connection starts with the <b>default permissions</b> (read-only unless the owner changed them). ` +
    `The owner can widen, narrow or switch it off on the admin page, where it shows as "OAuth: ${esc(q.n)}".</p>` +
    (error ? `<p class="err">${esc(error)}</p>` : "") +
    `<form method="post" action="/oauth/authorize"><input type="hidden" name="req" value="${esc(req)}">` +
    `<label>Owner's master password or active admin passcode<input type="password" name="password" autocomplete="current-password" autofocus></label>` +
    `<button type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button>` +
    `</form><p class="muted">Only approve apps you started the connection from yourself.</p></div>`, error ? 401 : 200);
}

async function authorizeGet(request, env) {
  const o = originOf(request);
  const p = Object.fromEntries(new URL(request.url).searchParams);
  // Match the stored grant's client_id bound, including long signed DCR IDs.
  if (!await reserveAuthorize(env,clientIp(request),await clientIdDigest(p.client_id)))
    return htmlPage('Cannot connect','<p class="err">Too many authorization requests. Try again in 10 minutes.</p>',429);
  const client = await resolveClient(env, p.client_id, request);
  if (client.error) return htmlPage("Cannot connect", `<p class="err">${esc(client.error)}</p>`, client.status || 400);
  let ru = p.redirect_uri;
  if (ru === undefined && client.uris.length === 1) ru = client.uris[0];
  if (!ru || !client.uris.some((r) => redirectMatches(r, ru))) {
    return htmlPage("Cannot connect", `<p class="err">redirect_uri is missing or not registered for this app.</p>`, 400);
  }
  // Registration is open: a registered callback is not permission to navigate there.
  const problem = (error, description) => htmlPage('Cannot connect', `<p class="err">${esc(error)}: ${esc(description)}</p>`, 400);
  if (p.response_type !== "code") return problem("unsupported_response_type", "only response_type=code");
  if (!p.code_challenge || p.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) {
    return problem("invalid_request", "PKCE with code_challenge_method=S256 is required");
  }
  if (p.resource && !sameResource(p.resource, o)) return problem("invalid_target", `resource must be ${resourceOf(o)}`);
  const q = { c: client.id, n: client.name, registeredAt: client.registeredAt, ru, implicitRedirect: p.redirect_uri === undefined, ch: p.code_challenge, st: p.state || "", exp: Date.now() + CONSENT_TTL_MS };
  return consentPage(q, await sign(env, "gmq", q), o);
}

async function authorizePost(request, env) {
  const o = originOf(request);
  const f = await readForm(request);
  const q = await verify(env, "gmq", f.req);
  if (!q) return htmlPage("Cannot connect", `<p class="err">This approval page expired. Start the connection again from the app.</p>`, 400);
  if (f.decision !== 'approve') return htmlPage('Access denied', '<p>access_denied: No connection was authorized. You can close this page.</p>', 403);
  // G11: lockout per address (+ a high all-addresses limit) in the AuthGuard object - a stranger's wrong passwords
  // no longer lock the owner out
  const ip = clientIp(request);
  const lock = await guard.check(env, "oauth", ip);
  if (lock.locked && (!lock.all || !lock.trusted)) {
    return htmlPage("Try again later", `<p class="err">Too many failed approvals. Approval is locked for about ${Math.max(1, Math.ceil(lock.retry_ms / 60000))} minutes.</p>`, 429);
  }
  const admin = await approvalAdmin(env).catch(() => null);
  const active = admin?.enabled === true && admin.salt && admin.pass_hash &&
    (!admin.expires_at || Date.parse(admin.expires_at) > Date.now());
  if (!env.ADMIN_MASTER_PASSWORD && !active) {
    return htmlPage('Cannot connect', '<p class="err">Approval is unavailable. Check the owner setup.</p>', 503);
  }
  // One field, two fixed-size comparisons, one shared failure counter. Admin login mode is separate.
  const pw = String(f.password || '');
  const [masterMatch, codeMatch] = await Promise.all([
    safeEqual(pw || '-', String(env.ADMIN_MASTER_PASSWORD || '-')),
    safeEqual(await sha256hex((admin?.salt || '') + pw), admin?.pass_hash || '0'.repeat(64)),
  ]);
  const ok = pw && ((env.ADMIN_MASTER_PASSWORD && masterMatch) || (active && codeMatch));
  if (!ok) {
    const r = await guard.fail(env, "oauth", ip);
    if (lock.all) return htmlPage('Try again later', '<p>Too many failed approvals. Try again later.</p>', 429);
    return consentPage(q, f.req, o, `Wrong password or passcode (${r.left} tries left before a 15-minute lock).`);
  }
  if (lock.left < FAIL_MAX) await guard.success(env, 'oauth', ip); // a right password clears earlier misses
  // q.c comes from the signed approval request. Never promote a document on GET.
  await approveMetadata(env,await clientIdDigest(q.c));
  const code = await sign(env, "gmk", { g: randomHex(16), c: q.c, n: q.n, ru: q.ru, implicitRedirect: q.implicitRedirect, ch: q.ch, exp: Date.now() + CODE_TTL_MS });
  const approved = redirectWith(q.ru, { code, state: q.st, iss: o });
  // Some browsers apply form-action to redirects too. End the form submission
  // locally, then navigate from a fresh document only after successful approval.
  if (request.headers.get('sec-fetch-mode') === 'navigate') {
    const nonce = randomHex(16);
    const page = htmlPage('Connection approved', `<p><a id="callback" href="${esc(approved.headers.get('location'))}">Return to the app</a></p>` +
      `<script nonce="${nonce}">location.replace(document.getElementById('callback').href)</script>`);
    page.headers.set('content-security-policy', `${PAGE_HEADERS['content-security-policy']}; script-src 'nonce-${nonce}'`);
    return page;
  }
  return approved;
}

// Client authentication at /token and /revoke: public clients send only client_id; DCR clients registered with a
// secret method must send the secret (form or HTTP Basic).
async function authClient(request, env, f, existingGrant = false) {
  let id = f.client_id, secret = f.client_secret;
  const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  if (basic) {
    try {
      const s = atob(basic[1]);
      const i = s.indexOf(":");
      if (i < 0) return { error: 'bad Basic authorization', status: 401 };
      id = decodeURIComponent(s.slice(0, i));
      secret = decodeURIComponent(s.slice(i + 1));
    } catch { return { error: "bad Basic authorization" }; }
  }
  // URL clients are public (none + PKCE), and their complete ID fits in the
  // grant. Refresh and revocation authenticate the token and compare the stored
  // client_id below. Never resolve a remote URL for these operations. DCR
  // clients still require signed registration and configured secret checks.
  if (existingGrant && typeof id === 'string' && /^https:\/\//i.test(id)) {
    if (id.length > 512) return {error:METADATA_ERROR};
    return {client:{id,method:'none',kind:'cimd'}};
  }
  const client = await resolveClient(env, id, request);
  if (client.error) return client;
  if (client.method !== "none") {
    const want = await clientSecretFor(env, client.id);
    if (!secret || !(await safeEqual(String(secret), want))) {
      return { error: "client authentication failed" };
    }
  }
  return { client };
}

// Idle limit (days) of a connection: 0 = never ends for inactivity.
export function idleDaysOf(data, conn, env = {}) {
  const v = conn ? profileFor(data, conn, env).oauth_idle_days : null;
  return v === null || v === undefined ? OAUTH_IDLE_DAYS_DEFAULT : v;
}
// Write a grant with the KV expiry that matches its connection's idle limit (no expiry when the limit is off).
async function putGrant(env, grant, days) {
  grant.idle_days = days;
  await env.STATE.put(`oauth_grant:${grant.gid}`, JSON.stringify(grant), days > 0 ? { expirationTtl: days * DAY_S } : {});
}
// Admin page changed (or reset) a connection: re-write its live grant at once so the new idle limit applies now,
// counted from now. Returns { days } or null when the row is not a live OAuth sign-in.
export async function applyIdleLimit(env, data, conn) {
  const gid = data.oauth && data.oauth[conn] && data.oauth[conn].g;
  if (!gid) return null;
  const grant = await env.STATE.get(`oauth_grant:${gid}`, "json");
  if (!grant) return null;
  const days = idleDaysOf(data, conn, env);
  await putGrant(env, grant, days);
  return { days };
}
// For the admin page: when an OAuth row ends if not used again (null = never / not live).
export async function idleInfo(env, data, conn) {
  const gid = data.oauth && data.oauth[conn] && data.oauth[conn].g;
  if (!gid) return null;
  const grant = await env.STATE.get(`oauth_grant:${gid}`, "json");
  if (!grant) return { live: false };
  const days = idleDaysOf(data, conn, env);
  const last = Date.parse(grant.last_used || grant.created || "");
  return { live: true, last_used: grant.last_used || null, days,
    ends_if_unused: days > 0 && Number.isFinite(last) ? new Date(last + days * DAY_S * 1000).toISOString() : null };
}

async function issueTokens(env, o, grant, data = null) {
  const refresh = `gmr.${grant.gid}.${randomHex(32)}`;
  grant.refresh_hash = await refreshDigest(env, refresh);
  grant.hashes = [{ h: grant.refresh_hash, until: 0 }]; // G12: valid refresh hashes (auth-guard.js rotate)
  grant.last_used = new Date().toISOString();
  let days = OAUTH_IDLE_DAYS_DEFAULT;
  try { days = idleDaysOf(data || (await loadProfiles(env)), grant.conn, env); } catch {} // profiles unreadable: keep the default
  await putGrant(env, grant, days);
  grantSeen.set(grant.gid, { ok: true, at: Date.now() });
  const access = await sign(env, "gma", { g: grant.gid, aud: resourceOf(o), exp: Date.now() + ACCESS_TTL_S * 1000 });
  return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "mcp" });
}

async function token(request, env) {
  const o = originOf(request);
  const f = await readForm(request);
  const a = await authClient(request, env, f, f.grant_type === 'refresh_token');
  if (a.error) return oauthError(a.status === 429 ? 'temporarily_unavailable' : 'invalid_client', a.error, a.status || 401);
  const client = a.client;
  if (f.resource && !sameResource(f.resource, o)) return oauthError("invalid_target", `resource must be ${resourceOf(o)}`);

  if (f.grant_type === "authorization_code") {
    const k = await verify(env, "gmk", f.code);
    if (!k || k.c !== client.id) return oauthError("invalid_grant", "code is invalid, expired or for another app");
    if (f.redirect_uri !== k.ru && !(k.implicitRedirect && f.redirect_uri === undefined)) {
      return oauthError("invalid_grant", "redirect_uri must match the authorization request exactly");
    }
    const v = String(f.code_verifier || "");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(v) || b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v)))) !== k.ch) {
      return oauthError("invalid_grant", "code_verifier does not match the code_challenge (PKCE)");
    }
    if (await env.STATE.get(`oauth_grant:${k.g}`)) return oauthError("invalid_grant", "code was already used");
    // G10: two exchanges of the same code at once both passed the check above; the AuthGuard claim is atomic
    if (!(await guard.claim(env, k.g, k.exp))) return oauthError("invalid_grant", "code was already used");
    const conn = await keyId(`oauth:${k.g}`);
    // Label the new connection on the admin page; its permissions = the default tier (read-only unless changed).
    const register = () => withStateLock(env, async (env) => { // G9-G12 step 2: no lost admin-page save
      const data = await loadForWrite(env);
      if (!data.connections[conn]) {
        data.connections[conn] = normalizeProfile({ tier: profileFor(data, conn, env).tier, label: `${OAUTH_LABEL}${k.n}`.slice(0, 120) });
        // Index connection -> sign-in, so revoke and the cron sweep can remove the row once the sign-in is gone.
        data.oauth = data.oauth && typeof data.oauth === "object" ? data.oauth : {};
        data.oauth[conn] = { g: k.g, at: new Date().toISOString(), name: String(k.n || "").slice(0, 120), via: hostOf(k.ru) };
        await policyTxn(env, "sign-in", data);
      }
      return data;
    });
    let data;
    try { data = await replayPolicy(env, register); }
    catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      await queueRegistration(env,conn,k.g,hostOf(k.ru));
      data = {connections:{}};
    }
    return issueTokens(env, o, { gid: k.g, client_id: client.id.slice(0, 600), client_sha256: await sha256hex(client.id), client_name: k.n, conn, created: new Date().toISOString() }, data);
  }

  if (f.grant_type === "refresh_token") {
    const m = /^gmr\.([a-f0-9]{32})\.[a-f0-9]{64}$/.exec(String(f.refresh_token || ""));
    const grant = m ? await env.STATE.get(`oauth_grant:${m[1]}`, "json") : null;
    const binding = await grantClient(client.id);
    if (!matchesGrantClient(grant, binding)) return oauthError("invalid_grant", "refresh_token is invalid, expired or revoked");
    const h = await refreshDigest(env, f.refresh_token);
    // G12: the rotation runs serialized in the AuthGuard object (two refreshes at once no longer sign the app out);
    // a refresh token that was already retired is a stolen copy -> the whole sign-in ends (reuse detection)
    let days = OAUTH_IDLE_DAYS_DEFAULT;
    try { days = idleDaysOf(await loadProfiles(env), grant.conn, env); } catch {}
    const refresh = `gmr.${grant.gid}.${randomHex(32)}`;
    const r = await guard.refresh(env, { gid: m[1], ...binding, presented: h, next: await refreshDigest(env, refresh), ttl_s: days > 0 ? days * DAY_S : 0, idle_days: days });
    if (r.reuse) {
      grantSeen.set(m[1], { ok: false, at: Date.now() });
      try { await forgetSignIn(env, await keyId(`oauth:${m[1]}`)); } catch {}
      return oauthError("invalid_grant", "refresh_token was already used; this sign-in has ended - connect again");
    }
    if (!r.ok) return oauthError("invalid_grant", "refresh_token is invalid, expired or revoked");
    // Keep pre-upgrade grants warm without fetching metadata or changing token formats.
    await approveMetadata(env,await clientIdDigest(grant.client_id)).catch(()=>{});
    grantSeen.set(m[1], { ok: true, at: Date.now() });
    const access = await sign(env, "gma", { g: m[1], aud: resourceOf(o), exp: Date.now() + ACCESS_TTL_S * 1000 });
    return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "mcp" });
  }
  return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

// RFC 7009: always 200 (even for unknown tokens); a valid token of this client ends its whole sign-in.
async function revoke(request, env) {
  const f = await readForm(request);
  const a = await authClient(request, env, f, true);
  if (a.error) return oauthError(a.status === 429 ? 'temporarily_unavailable' : 'invalid_client', a.error, a.status || 401);
  const t = String(f.token || "");
  let gid = null;
  const m = /^gmr\.([a-f0-9]{32})\.[a-f0-9]{64}$/.exec(t);
  if (m) {
    // checked in the AuthGuard object: it holds the newest grant (KV here may predate the last refresh)
    const r = await guard.revoke(env, { gid: m[1], ...await grantClient(a.client.id), hash: await refreshDigest(env, t) });
    if (r && r.ok) gid = m[1];
  } else if (t.startsWith("gma.")) {
    const v = await verify(env, "gma", t);
    if (v) {
      const r = await guard.revoke(env, { gid: v.g, ...await grantClient(a.client.id), verifiedAccess: true });
      if (r.ok) gid = v.g;
    }
  }
  if (gid) {
    grantSeen.set(gid, { ok: false, at: Date.now() });
    try { await forgetSignIn(env, await keyId(`oauth:${gid}`)); } catch {} // the sign-in is already ended; tidy-up only
  }
  return new Response(null, { status: 200, headers: { "cache-control": "no-store", ...CORS } });
}

// ---------- connection rows of ended sign-ins ----------
// A sign-in's connection id is keyId("oauth:<grant id>"), new for every sign-in, so once its grant is gone (revoked, or
// unused for its idle limit - 30 days by default - and expired in KV) that row on the admin page can never be used again. Revoke removes it at once;
// the cron sweep (at most every 6 h) removes the expired ones. Only rows whose label starts with "OAuth: " are removed.
// Rows from before the index existed are found by listing live grants, and removed only when a second sweep (6 h+
// later) still finds no grant for them: KV list can lag ~60 s behind a brand-new sign-in.
export const OAUTH_LABEL = "OAuth: ";
const SWEEP_EVERY_MS = 6 * 3600 * 1000;
const SWEEP_MIN_AGE_MS = 10 * 60 * 1000; // never judge a sign-in in its first minutes (row is saved just before the grant)

function dropRow(data, conn, env = {}, now = Date.now()) {
  let changed = false, removed = false;
  const row = data.connections[conn];
  if (row && String(row.label || "").startsWith(OAUTH_LABEL)) {
    rememberRaised(data, conn, env, now); // so a later sign-in of the same app can offer "restore" on the admin page
    delete data.connections[conn]; changed = removed = true;
  }
  for (const k of ["oauth", "oauth_dead", "oauth_nores"]) if (data[k] && conn in data[k]) { delete data[k][conn]; changed = true; }
  return { changed, removed };
}

// ---------- restoring the permissions of an earlier sign-in (owner ruling 2026-12-03: option B, with confirmation) ----------
// A reconnecting app always starts with the default permissions (read-only). If an earlier sign-in of the SAME app name
// had raised permissions, the admin page offers "Restore" next to the new row; nothing changes until the owner clicks it
// (the app name is chosen by the app, so it is only a hint - the page also shows where each sign-in sent the user back).
const PREV_MAX = 50;
const hostOf = (u) => { try { return new URL(String(u)).host.slice(0, 120); } catch { return ""; } };
const appKeyOf = (name) => String(name || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 120);
const nameOfRow = (data, conn) => (data.oauth && data.oauth[conn] && data.oauth[conn].name) ||
  String((data.connections[conn] || {}).label || "").slice(OAUTH_LABEL.length);
const permsOf = (row, env) => { const { label, ...rest } = profileFor({ connections: { x: row || {} } }, "x", env); return rest; };
export function isRaised(row, env = {}) {
  return JSON.stringify(permsOf(row, env)) !== JSON.stringify(permsOf({}, env));
}
function rememberRaised(data, conn, env, now) {
  const row = data.connections[conn];
  if (!row || !isRaised(row, env)) return;
  const app = appKeyOf(nameOfRow(data, conn));
  if (!app) return;
  data.oauth_prev = data.oauth_prev && typeof data.oauth_prev === "object" ? data.oauth_prev : {};
  data.oauth_prev[app] = { profile: permsOf(row, env), from: conn, name: nameOfRow(data, conn).slice(0, 120),
    via: (data.oauth && data.oauth[conn] && data.oauth[conn].via) || "", ended: new Date(now).toISOString() };
  const keys = Object.keys(data.oauth_prev);
  if (keys.length > PREV_MAX) {
    keys.sort((a, b) => String(data.oauth_prev[a].ended).localeCompare(String(data.oauth_prev[b].ended)));
    for (const k of keys.slice(0, keys.length - PREV_MAX)) delete data.oauth_prev[k];
  }
}

// What the admin page offers for a row: null, or { profile, from, from_label, via, ended?, live }.
export function restoreFor(data, conn, env = {}) {
  const row = data.connections[conn];
  if (!row || !String(row.label || "").startsWith(OAUTH_LABEL)) return null;
  if (isRaised(row, env) || (data.oauth_nores && data.oauth_nores[conn])) return null;
  const app = appKeyOf(nameOfRow(data, conn));
  if (!app) return null;
  // 1. another sign-in of the same app that is still listed and was raised (newest first)
  const live = Object.keys(data.connections)
    .filter((c) => c !== conn && String(data.connections[c].label || "").startsWith(OAUTH_LABEL) && appKeyOf(nameOfRow(data, c)) === app && isRaised(data.connections[c], env))
    .sort((a, b) => String((data.oauth && data.oauth[b] && data.oauth[b].at) || "").localeCompare(String((data.oauth && data.oauth[a] && data.oauth[a].at) || "")));
  if (live.length) {
    const c = live[0];
    return { profile: permsOf(data.connections[c], env), from: c, from_label: data.connections[c].label, via: (data.oauth && data.oauth[c] && data.oauth[c].via) || "", live: true };
  }
  // 2. the last raised sign-in of this app that has ended
  const p = data.oauth_prev && data.oauth_prev[app];
  return p ? { profile: p.profile, from: p.from, from_label: `${OAUTH_LABEL}${p.name}`, via: p.via || "", ended: p.ended, live: false } : null;
}

// Owner clicked Restore (admin page, logged in): copy the suggested permissions onto the row, keep its label.
export function applyRestore(data, conn, env = {}) {
  const r = restoreFor(data, conn, env);
  if (!r) return { error: "nothing to restore for this connection" };
  data.connections[conn] = normalizeProfile({ ...r.profile, label: data.connections[conn].label }, permsOf({}, env).tier);
  return { restored: r };
}
// Owner clicked Dismiss: stop offering it for this row.
export function dismissRestore(data, conn) {
  if (!data.connections[conn]) return { error: "unknown connection" };
  data.oauth_nores = data.oauth_nores && typeof data.oauth_nores === "object" ? data.oauth_nores : {};
  data.oauth_nores[conn] = new Date().toISOString();
  return { dismissed: true };
}

// Agent review G13 (2026-12-13): "Reset" on the admin page used to DELETE the row. For an OAuth sign-in whose grant
// is still alive that left a working connection (default tier) that was no longer listed and that an emergency stop
// (which switches off the listed rows) did not reach. Now: a sign-in that is still alive keeps its row - label and
// index kept, permissions back to the default tier. Ended sign-ins (grant gone) are deleted as before.
// -> the row to store, or null = delete it (not an OAuth row, or its sign-in has ended).
export async function resetRow(env, data, conn) {
  const row = data.connections && data.connections[conn];
  const label = row ? String(row.label || "") : "";
  const idx = data.oauth && data.oauth[conn];
  if (!label.startsWith(OAUTH_LABEL) && !(idx && idx.g)) return null;
  if (idx && idx.g && env.STATE && !(await env.STATE.get(`oauth_grant:${idx.g}`))) return null;
  const fallback = profileFor({ connections: {} }, conn, env).tier;
  return normalizeProfile({ tier: fallback, label: label || `${OAUTH_LABEL}${(idx && idx.name) || "sign-in"}`.slice(0, 120) }, fallback);
}

export async function forgetSignIn(env, conn) {
  if (!env.STATE) return false;
  return replayPolicy(env,()=>withStateLock(env, async (env) => {
    const data = await loadForWrite(env);
    const d = dropRow(data, conn, env);
    if (d.changed) await policyTxn(env, "revoke", data);
    return d.removed;
  }));
}

export async function liveConns(env) { // also read by the timed-access shadow reconcile (index.js); unchanged
  if (typeof env.STATE.list !== "function") return null;
  const live = new Set();
  let cursor;
  for (let page = 0; page < 50; page++) {
    const r = await env.STATE.list({ prefix: "oauth_grant:", ...(cursor ? { cursor } : {}) });
    for (const k of r.keys || []) live.add(await keyId(`oauth:${String(k.name).slice("oauth_grant:".length)}`));
    if (r.list_complete || !r.cursor) return live;
    cursor = r.cursor;
  }
  return null; // too many to be sure: leave the old rows alone
}

// Bounded cron recovery. Never recreate a revoked grant or replace an edited row.
export async function registerDeferred(env) {
  if (!hasWriter(env)) return;
  const scan=await deferredScan(env);
  if(!scan)return;
  const cursorKey='policy_registration_cursor';
  const cursor=await env.STATE.get(cursorKey);
  const page = await env.STATE.list({prefix:pendingPrefix,limit:4,...(cursor?{cursor}:{})});
  for (const {name} of page.keys) {
    const conn = name.slice(pendingPrefix.length);
    const item = await env.STATE.get(name,'json');
    if (!item || !/^[a-f0-9]{32}$/.test(item.gid) || await keyId(`oauth:${item.gid}`)!==conn) continue;
    const done = await withStateLock(env,e=>replayPolicy(e,async()=>{
      const grant = await e.STATE.get(`oauth_grant:${item.gid}`,'json');
      if (!grant || grant.conn!==conn) return false;
      const data = await loadForWrite(e);
      if (data.connections[conn]) return true;
      const label = String(grant.client_name || '').slice(0,120);
      data.connections[conn] = normalizeProfile({tier:profileFor(data,conn,e).tier,label:(OAUTH_LABEL+label).slice(0,120),enabled:!data.paused});
      if (bookBase(data) && data.paused && !data.paused.ids.includes(conn)) data.paused.ids.push(conn);
      data.oauth ??= {};
      data.oauth[conn] = {g:item.gid,at:grant.created,name:label,via:item.via};
      await policyTxn(e,'sign-in',data);
      return true;
    }));
    if (done) await env.STATE.delete(name);
  }
  if (!page.list_complete && page.cursor) await env.STATE.put(cursorKey,page.cursor);
  else if (cursor) await env.STATE.delete(cursorKey);
  await scan.ack(!!(!page.list_complete && page.cursor));
}

// The sweep timestamp is a scheduling hint, not a grant or policy. It is
// already read from KV even inside the state lock (not a guarded DOC_KEY).
// Only skip an idle tick here. Every possible sweep rechecks under the
// original lock, including stale, missing, invalid and failed hint reads.
export async function oauthSweepRecent(env) {
  if (env.AUTH_GUARD && env.STATE && !env.__stateLocked) {
    let last;
    try { last = Number(await env.STATE.get('oauth_sweep_at')); } catch { /* use locked path */ }
    const age = Date.now() - last;
    // Let the locked path decide near the boundary: the previous call
    // could have crossed it while waiting for an outstanding save.
    return Number.isSafeInteger(last) && last > 0 && age >= 0 && age < SWEEP_EVERY_MS - LOCK_WAIT_MS;
  }
  return false;
}

export async function oauthSweep(env, now = Date.now()) {
  if (!env.STATE) return { skipped: "no KV" };
  const last = Number(await env.STATE.get("oauth_sweep_at").catch(() => null)) || 0;
  if (now - last < SWEEP_EVERY_MS) return { skipped: "ran recently" };
  if (!hasWriter(env)) {
    await env.STATE.put("oauth_sweep_at", String(now));
    return replayPolicy(env,()=>sweepRows(env,now));
  }
  const result=await replayPolicy(env,()=>sweepRows(env,now));
  await env.STATE.put('oauth_sweep_at',String(now));
  return result;
}
async function sweepRows(env,now) {
  const data = await loadForWrite(env);
  const removed = [];
  let changed = false;
  for (const [conn, e] of Object.entries(data.oauth || {})) {
    const at = Date.parse(e && e.at);
    if (!e || !e.g || !Number.isFinite(at) || now - at < SWEEP_MIN_AGE_MS) continue;
    if (await env.STATE.get(`oauth_grant:${e.g}`)) continue;
    const d = dropRow(data, conn, env, now);
    changed = changed || d.changed;
    if (d.removed) removed.push(conn);
  }
  // Rows from before the index: OAuth-labelled, not indexed.
  const old = Object.keys(data.connections).filter((c) => String(data.connections[c].label || "").startsWith(OAUTH_LABEL) && !(data.oauth && c in data.oauth));
  if (old.length) {
    const live = await liveConns(env);
    if (live) {
      data.oauth_dead = data.oauth_dead && typeof data.oauth_dead === "object" ? data.oauth_dead : {};
      for (const c of old) {
        if (live.has(c)) { if (c in data.oauth_dead) { delete data.oauth_dead[c]; changed = true; } continue; }
        const seen = Date.parse(data.oauth_dead[c]);
        if (Number.isFinite(seen) && now - seen >= SWEEP_EVERY_MS) {
          const d = dropRow(data, c, env, now);
          changed = changed || d.changed;
          if (d.removed) removed.push(c);
        } else if (!Number.isFinite(seen)) { data.oauth_dead[c] = new Date(now).toISOString(); changed = true; }
      }
    }
  }
  if (changed) await policyTxn(env, "sweep", data);
  return { removed };
}

// Router. Returns null when the path is not an OAuth path, or OAUTH is off (the caller answers 404 as before).
export async function handleOAuth(request, env, path) {
  if (!oauthOn(env)) return null;
  const o = originOf(request);
  const m = request.method;
  const known = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server", "/.well-known/openid-configuration",
    "/oauth/register", "/oauth/authorize", "/oauth/token", "/oauth/revoke"];
  if (!known.includes(path)) return null;
  if (m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (path.startsWith("/.well-known/oauth-protected-resource")) return m === "GET" ? json(protectedResourceMetadata(o), 200, { "cache-control": "public, max-age=3600" }) : null;
  if (path.startsWith("/.well-known/")) return m === "GET" ? json(authServerMetadata(o), 200, { "cache-control": "public, max-age=3600" }) : null;
  if (path === "/oauth/register" && m === "POST") return register(request, env);
  if (path === "/oauth/authorize" && m === "GET") return authorizeGet(request, env);
  if (path === "/oauth/authorize" && m === "POST") return authorizePost(request, env);
  try {
    if (path === '/oauth/token' && m === 'POST') return await token(request, env);
    if (path === '/oauth/revoke' && m === 'POST') return await revoke(request, env);
  } catch (error) {
    if (!(error instanceof GuardUnavailable)) throw error;
    return oauthError('temporarily_unavailable', 'Sign-in service unavailable. Please retry.', 503);
  }
  return new Response("Method Not Allowed", { status: 405, headers: CORS });
}
