// OAuth reconnect (owner ruling 2026-12-03, option B with confirmation): a new sign-in of the same app starts with the
// default permissions; the admin page OFFERS the earlier sign-in's raised permissions and applies them only when the
// owner clicks Restore (or stops offering them on Dismiss).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { _resetOAuth, restoreFor, isRaised, oauthSweep } from "../src/oauth.js";
import { sha256hex } from "../src/admin.js";
import { keyId, _resetRate } from "../src/profiles.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const PW = "owner-master-password-1";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const HOST = "https://github-mcp.example.workers.dev";
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const OTHER_CB = "https://evil.example/cb";
const VERIFIER = "verifier-" + "x".repeat(50);
const HOUR = 3600000;

function kv() {
  const m = new Map();
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
}
function setup() {
  _resetMemory(); _resetOAuth(); _resetRate();
  const STATE = kv();
  STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
  STATE.m.set("runner", JSON.stringify({ url: "https://quiet-marble-otter.trycloudflare.com", at: Date.now(), run_id: "1" }));
  return { env: { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE, OAUTH: "on", ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full" },
    ctx: { waitUntil() {} } };
}
const call = (env, ctx, path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const b64u = (u8) => Buffer.from(u8).toString("base64url");
const challengeOf = async (v) => b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))));
async function signIn(env, ctx, name = "Claude", cb = CLAUDE_CB) {
  const client = await (await call(env, ctx, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [cb] }) })).json();
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: cb, code_challenge: await challengeOf(VERIFIER),
    code_challenge_method: "S256", state: "s", resource: `${HOST}/mcp`, scope: "mcp" });
  const page = await (await call(env, ctx, `/oauth/authorize?${q}`)).text();
  const req = /name="req" value="([^"]+)"/.exec(page)[1];
  const r = await call(env, ctx, "/oauth/authorize", form({ req, password: PW, decision: "approve" }));
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const tok = await (await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: cb, client_id: client.client_id, code_verifier: VERIFIER }))).json();
  const gid = /^gmr\.([a-f0-9]{32})\./.exec(tok.refresh_token)[1];
  return { client, tok, gid, conn: await keyId(`oauth:${gid}`) };
}
const P = (env) => JSON.parse(env.STATE.m.get("profiles"));
const putP = (env, p) => env.STATE.m.set("profiles", JSON.stringify(p));
const raise = (env, conn, extra = {}) => { const p = P(env); Object.assign(p.connections[conn], { tier: "read-write", repos: ["silicon-valley-mafia/*"], deny_paths: [".github/*"], ...extra }); putP(env, p); };
const revoke = (env, ctx, s) => call(env, ctx, "/oauth/revoke", form({ token: s.tok.refresh_token, client_id: s.client.client_id }));

// admin page helpers (login = passcode + master password)
async function admin(env, ctx) {
  await call(env, ctx, "/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY },
    body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) });
  const r = await call(env, ctx, "/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: PW }) });
  const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
  const api = async (path, body) => {
    const res = await call(env, ctx, path, body === undefined ? { headers: { cookie } }
      : { method: "POST", headers: { cookie, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify(body) });
    return { status: res.status, d: await res.json() };
  };
  return api;
}

test("sign-in records app name and return site; isRaised compares permissions, not the label", async () => {
  const { env, ctx } = setup();
  const a = await signIn(env, ctx);
  const e = P(env).oauth[a.conn];
  assert.equal(e.name, "Claude");
  assert.equal(e.via, "claude.ai");
  assert.equal(isRaised({ label: "OAuth: Claude" }, env), false);
  assert.equal(isRaised({ label: "OAuth: Claude", tier: "read-write" }, env), true);
  assert.equal(isRaised({ label: "x", repos: ["a/*"] }, env), true, "a narrowing counts too: it is still the owner's choice");
});

test("revoke of a raised sign-in, then reconnect: offer shown, nothing applied until Restore", async () => {
  const { env, ctx } = setup();
  const a = await signIn(env, ctx);
  raise(env, a.conn);
  await revoke(env, ctx, a);
  assert.equal(P(env).oauth_prev.claude.profile.tier, "read-write", "raised permissions remembered when the row goes");
  const b = await signIn(env, ctx);
  let p = P(env);
  assert.equal(p.connections[b.conn].tier, "read-only", "a reconnect still starts read-only");
  const r = restoreFor(p, b.conn, env);
  assert.equal(r.live, false);
  assert.equal(r.from, a.conn);
  assert.equal(r.via, "claude.ai");
  assert.deepEqual(r.profile.repos, ["silicon-valley-mafia/*"]);
  // the write is still refused before Restore
  const w = await call(env, ctx, "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: ["Bearer", b.tok.access_token].join(" ") },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_or_update_file", arguments: { owner: "silicon-valley-mafia", repo: "x", path: "a", content: "b", message: "m", branch: "main" } } }) });
  assert.match(JSON.stringify(await w.json()), /PERMISSION_DENIED \(tier_too_low/, "write refused before Restore");

  const api = await admin(env, ctx);
  const st = await api("/admin/api/state");
  const row = st.d.rows.find((x) => x.id === b.conn);
  assert.ok(row.restore, "admin page row carries the offer");
  assert.equal(row.via, "claude.ai");
  const res = await api("/admin/api/connection", { id: b.conn, restore: true });
  assert.equal(res.status, 200);
  p = P(env);
  assert.equal(p.connections[b.conn].tier, "read-write");
  assert.deepEqual(p.connections[b.conn].deny_paths, [".github/*"]);
  assert.equal(p.connections[b.conn].label, "OAuth: Claude", "label kept");
  assert.equal(restoreFor(p, b.conn, env), null, "offer gone once restored");
  assert.equal((await api("/admin/api/connection", { id: b.conn, restore: true })).status, 409, "nothing left to restore");
});

test("old sign-in still listed and raised (connector re-added without disconnect): offered from the live row", async () => {
  const { env, ctx } = setup();
  const a = await signIn(env, ctx);
  raise(env, a.conn, { tier: "full" });
  const b = await signIn(env, ctx);
  const r = restoreFor(P(env), b.conn, env);
  assert.equal(r.live, true);
  assert.equal(r.from, a.conn);
  assert.equal(r.profile.tier, "full");
  assert.equal(restoreFor(P(env), a.conn, env), null, "a raised row is never offered anything");
});

test("no offer: different app name, nothing raised before, owner-renamed row; other site is flagged", async () => {
  const { env, ctx } = setup();
  const a = await signIn(env, ctx, "Claude");
  raise(env, a.conn);
  await revoke(env, ctx, a);
  const g = await signIn(env, ctx, "Gemini", "https://gemini.google.com/cb");
  assert.equal(restoreFor(P(env), g.conn, env), null, "another app gets nothing");
  const c = await signIn(env, ctx, "ChatGPT", "https://chatgpt.com/cb");
  await revoke(env, ctx, c); // ended, but never raised
  const c2 = await signIn(env, ctx, "ChatGPT", "https://chatgpt.com/cb");
  assert.equal(restoreFor(P(env), c2.conn, env), null, "nothing raised -> nothing to offer");
  // same name from another site: still offered (owner decides), but the page sees both sites
  const fake = await signIn(env, ctx, "claude", OTHER_CB);
  const r = restoreFor(P(env), fake.conn, env);
  assert.equal(r.via, "claude.ai");
  assert.equal(P(env).oauth[fake.conn].via, "evil.example");
  const api = await admin(env, ctx);
  const row = (await api("/admin/api/state")).d.rows.find((x) => x.id === fake.conn);
  assert.notEqual(row.via, row.restore.via, "page gets both sites to warn");
  // owner renamed row: not an OAuth-labelled row any more -> never offered
  const p = P(env); p.connections[fake.conn].label = "my test"; putP(env, p);
  assert.equal(restoreFor(P(env), fake.conn, env), null);
});

test("Dismiss stops the offer for that row only; sweep of an expired raised sign-in also remembers it", async () => {
  const { env, ctx } = setup();
  const a = await signIn(env, ctx);
  raise(env, a.conn);
  env.STATE.m.delete(`oauth_grant:${a.gid}`); // expired after 30 days unused
  const sw = await oauthSweep(env, Date.now() + 7 * HOUR);
  assert.deepEqual(sw.removed, [a.conn]);
  assert.equal(P(env).oauth_prev.claude.from, a.conn, "sweep remembers raised permissions too");
  const b = await signIn(env, ctx);
  const c = await signIn(env, ctx);
  const api = await admin(env, ctx);
  assert.equal((await api("/admin/api/connection", { id: b.conn, dismiss_restore: true })).status, 200);
  const p = P(env);
  assert.equal(restoreFor(p, b.conn, env), null, "dismissed");
  assert.ok(restoreFor(p, c.conn, env), "other rows still offered");
  assert.equal(p.connections[b.conn].tier, "read-only", "dismiss changes no permission");
  // the dismissal disappears with the row
  await revoke(env, ctx, b);
  assert.equal((P(env).oauth_nores || {})[b.conn], undefined);
});

test("live rows: another app's raised row is never offered; an unraised same-app row is skipped for the ended raised one", async () => {
  const { env, ctx } = setup();
  const g = await signIn(env, ctx, "Gemini", "https://gemini.google.com/cb");
  raise(env, g.conn, { tier: "full" }); // still live, other app
  const c1 = await signIn(env, ctx, "Claude");
  assert.equal(restoreFor(P(env), c1.conn, env), null, "a live raised row of ANOTHER app is not offered");
  // Claude: one ended raised sign-in + one live default one; a new sign-in must get the ended raised one
  raise(env, c1.conn);
  await revoke(env, ctx, c1);
  const c2 = await signIn(env, ctx, "Claude"); // live, default (not raised)
  const c3 = await signIn(env, ctx, "Claude");
  const r = restoreFor(P(env), c3.conn, env);
  assert.equal(r.live, false, "the unraised live row c2 is not a source");
  assert.equal(r.from, c1.conn);
  assert.ok(c2.conn);
});

test("restore keeps the new row's own label (app name case may differ)", async () => {
  const { env, ctx } = setup();
  const a = await signIn(env, ctx, "Claude");
  raise(env, a.conn);
  await revoke(env, ctx, a);
  const b = await signIn(env, ctx, "claude");
  const api = await admin(env, ctx);
  assert.equal((await api("/admin/api/connection", { id: b.conn, restore: true })).status, 200);
  const row = P(env).connections[b.conn];
  assert.equal(row.label, "OAuth: claude");
  assert.equal(row.tier, "read-write");
});

test("remembered apps are capped at 50 (oldest ended dropped)", async () => {
  const { env, ctx } = setup();
  const a = await signIn(env, ctx, "app-0");
  const p = P(env);
  p.oauth_prev = {};
  for (let i = 1; i <= 50; i++) p.oauth_prev[`app-${i}`] = { profile: { tier: "full" }, from: "x", name: `app-${i}`, ended: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() };
  putP(env, p);
  raise(env, a.conn);
  await revoke(env, ctx, a);
  const prev = P(env).oauth_prev;
  assert.equal(Object.keys(prev).length, 50);
  assert.ok(prev["app-0"], "newest kept");
  assert.equal(prev["app-1"], undefined, "oldest dropped");
});
