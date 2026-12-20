// Owner 2026-12-13: "changing of repos (if ever needed) be 1-3 clicks away" - admin page 🗂️ Repos section
// (worker/src/repo-settings.js rules, /admin/api/repos in admin.js).
import test from "node:test";
import assert from "node:assert/strict";
import { storageLock } from '../test-browser/click-all-server.mjs';
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex, _resetSuggestCache } from "../src/admin.js";
import { REPO_SETTING_NAMES, canonicalRepoSetting, rolledOver, parseRepoList, repoOptions } from "../src/repo-settings.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const setup = () => { _resetMemory(); _resetSettings(); _resetSuggestCache(); return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv() }; };
let calls = [], repoVars = {}, secrets = {}, repos = {};
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), method = init.method || "GET";
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ url: u, method, body });
  if (u.includes("/actions/variables")) {
    if (method === "GET") return new Response(JSON.stringify({ variables: Object.entries(repoVars).map(([name, value]) => ({ name, value })) }), { status: 200 });
    const name = u.split("/actions/variables")[1].replace(/^\//, "") || (body && body.name);
    if (method === "DELETE") { if (!(name in repoVars)) return new Response(null, { status: 404 }); delete repoVars[name]; return new Response(null, { status: 204 }); }
    if (method === "PATCH") { if (!(name in repoVars)) return new Response(null, { status: 404 }); repoVars[name] = body.value; return new Response(null, { status: 204 }); }
    if (method === "POST") { repoVars[body.name] = body.value; return new Response(null, { status: 201 }); }
  }
  if (/\/secrets\/AUDIT_LOG_REPO$/.test(u)) {
    if (method === "DELETE") { if (!secrets[u]) return new Response(null, { status: 404 }); delete secrets[u]; return new Response(null, { status: 204 }); }
    return new Response(secrets[u] ? "{}" : null, { status: secrets[u] ? 200 : 404 });
  }
  if (u.endsWith("/environments?per_page=100")) return new Response(JSON.stringify({ environments: [{ name: "custom-github-mcp" }] }), { status: 200 });
  if (u.includes("/user/repos")) return new Response(JSON.stringify(page(u)), { status: 200 });
  const m = /\/repos\/([^/]+\/[^/?]+)$/.exec(u);
  if (m && method === "GET") return repos[m[1]] ? new Response(JSON.stringify(repos[m[1]]), { status: 200 }) : new Response(null, { status: 404 });
  return new Response(null, { status: 204 });
};
function page(u) { return /page=1\b/.test(u) ? [{ full_name: "o/logs-1" }, { full_name: "o/logs-2" }, { full_name: "o/arts" }] : []; }
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, cookie } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function loggedIn(env) {
  const h = { "content-type": "application/json", "x-admin": "1", "x-runner-key": RUNNER_KEY };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: h, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}
const SEC_ENV = "https://api.github.com/repos/o/github-mcp/environments/custom-github-mcp/secrets/AUDIT_LOG_REPO";

for(const action of ['resolve','clear']) {
  test(`Repos: ${action} rejects unavailable, active, missing, stale, unconfirmed and busy plans before success`,async()=>{
    const env=setup(),cookie=await loggedIn(env),lock=storageLock();
    const {state,ops}=lock,{plan,revision}=state;
    repoVars={...plan.changes};
    const clear=action==='clear',confirm=clear?'CLEAR '+plan.source:'resolve';
    const post=overrides=>call(env,'/admin/api/repos',{cookie,body:{action,revision,confirm,...overrides}});
    assert.equal((await post()).r.status,503);
    env.WAKE_LOCK=lock;
    const refused=async(overrides={},error='Plan changed or active. Refresh first.',expected=['inspect'])=>{
      const {r,d}=await post(overrides);
      assert.equal(r.status,409);
      assert.equal(d.error,error);
      assert.deepEqual(ops.splice(0),expected);
      assert.deepEqual(repoVars,plan.changes);
    };
    state.until=Date.now()+120000;
    await refused();
    state.until=0;
    delete state.plan;
    await refused();
    state.plan=plan;
    await refused({revision:revision-1});
    await refused({confirm:clear?'CLEAR '+plan.next:'rotate'},'Confirmation required.');
    // Lose the claim after inspection, not just when rendering an active lease.
    const get=lock.get;
    lock.get=()=>({async fetch(url,init){
      const reply=await get().fetch(url,init);
      if(JSON.parse(init.body).op==='inspect')state.until=Date.now()+120000;
      return reply;
    }});
    await refused({},undefined,['inspect',clear?'clear':'recover']);
    lock.get=get;state.until=0;
    const {r,d}=await post();
    assert.equal(r.status,200);
    assert.deepEqual(d,{ok:true,outcome:clear?'cleared; kept live pointers':'committed'});
    assert.deepEqual(ops,clear?['inspect','clear']:['inspect','recover','commit']);
    assert.equal(state.plan,undefined);
    assert.equal(state.revision,revision+1);
    assert.deepEqual(repoVars,plan.changes);
  });
}

test('PC mode disables rotation with reason and exposes only the archive access verdict',async()=>{
  const env=setup(),cookie=await loggedIn(env);
  Object.assign(env,{PC_PROVIDER:'on',PC_AUDIT_INBOX:'on',AUDIT:'on',
    PC_INBOX_ARCHIVE_TARGETS:'[{"role":"pc_inbox","auth":"app"}]'});
  repoVars={PC_INBOX_REPO:'o/current'};
  const {d}=await call(env,'/admin/api/repos',{method:'GET',cookie});
  assert.ok(d.storage.every(row=>!row.ready && row.rotation_reason.includes('PC_PROVIDER=on')));
  assert.equal(d.storage.find(row=>row.role==='pc_inbox').archive_access,'credential');
  const reply=await call(env,'/admin/api/repos',{cookie,body:{action:'rotate',role:'pc_inbox',repo:'o/current',confirm:'rotate'}});
  assert.equal(reply.r.status,409);assert.match(reply.d.error,/PC_PROVIDER=on/);
  const page=await worker.fetch(new Request('https://x.workers.dev/admin/all',{headers:{cookie}}),env,ctx);
  assert.match(await page.text(),/b\.title=x\.rotation_reason/);
});

test('Repos: non-audit switches remove the selected repository from history and keep prior targets',async()=>{
  const env=setup(),cookie=await loggedIn(env);
  repos={'o/prior':{private:true,permissions:{push:true}}};
  for(const name of ['LOG_KEEP_REPO','PC_INBOX_REPO','HOUSEKEEPING_BACKUP_REPO','FETCH_URL_REPO']) {
    repoVars={[name]:'o/current',[name+'_OLD']:'o/PRIOR,o/earlier'};
    const r=await call(env,'/admin/api/repos',{cookie,body:{name,value:'o/prior'}});
    assert.equal(r.r.status,200);assert.equal(repoVars[name+'_OLD'],'o/current,o/earlier');
  }
});
test('Repos: every role, PC fallback, stale and unconfirmed rotation refused',async()=>{
  const env=setup(),cookie=await loggedIn(env);
  repoVars={LOG_KEEP_REPO:'o/logs'};
  const d=(await call(env,'/admin/api/repos',{method:'GET',cookie})).d;
  assert.deepEqual(d.storage.map(x=>x.role),['audit','logs','housekeeping','fetch_url','pc_inbox']);
  assert.equal(d.storage.at(-1).current,'o/logs');
  const body={action:'rotate',role:'pc_inbox',repo:'o/logs'};
  assert.equal((await call(env,'/admin/api/repos',{cookie,body})).r.status,400);
  assert.equal((await call(env,'/admin/api/repos',{cookie,body:{...body,confirm:'rotate',repo:'o/stale'}})).r.status,409);
});

test("pure: canonical values, lists, off, rollover", () => {
  assert.deepEqual(canonicalRepoSetting("LOG_KEEP_REPO", " o/r "), { value: "o/r" });
  assert.deepEqual(canonicalRepoSetting("LOG_KEEP_REPO", "OFF"), { value: "off" });
  assert.match(canonicalRepoSetting("FETCH_URL_REPO", "off").error, /not owner\/repo/);
  assert.deepEqual(canonicalRepoSetting("FETCH_URL_REPO", ""), { value: "" });
  assert.deepEqual(canonicalRepoSetting("AUDIT_LOG_REPOS_OLD", "o/a, o/b o/a"), { value: "o/a,o/b" });
  assert.deepEqual(canonicalRepoSetting('AUDIT_LOG_REPOS_OLD', 'o/A@Old/x@v2 O/a,o/b'), {value:'o/A@Old/x@v2,o/b'});
  assert.ok(canonicalRepoSetting('AUDIT_LOG_REPOS_OLD', 'o/a@').error);
  assert.ok(canonicalRepoSetting('SCHEDULE_WATCH_REPOS', 'o/a@main').error);
  assert.deepEqual(rolledOver('o/New@main,o/a@stable', 'o/cur', 'o/new', 'Logs/v2'), {value:'o/cur@Logs/v2,o/a@stable'});
  assert.match(canonicalRepoSetting("NOPE", "o/r").error, /not a repo setting/);
  assert.match(parseRepoList("a/1 a/2 a/3 a/4 a/5 a/6").error, /at most 5/);
  assert.deepEqual(rolledOver("o/a,o/new", "o/cur", "o/new"), { value: "o/cur,o/a" });
  assert.match(rolledOver("a/1,a/2,a/3,a/4,a/5", "o/cur", "o/new").error, /max 5/);
  assert.deepEqual(repoOptions(["o/a", "o/b", "bad"], ["o/a"]), ["o/b"]);
});

test("GET lists every repo setting, the repositories to pick from and where an AUDIT_LOG_REPO secret is", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  repoVars = { LOG_KEEP_REPO: "o/logs-1" }; secrets = { [SEC_ENV]: 1 };
  assert.equal((await call(env, "/admin/api/repos", { method: "GET" })).r.status, 401, "login needed");
  const d = (await call(env, "/admin/api/repos", { method: "GET", cookie })).d;
  assert.deepEqual(d.settings.map((x) => x.name), REPO_SETTING_NAMES);
  assert.equal(d.settings.find((x) => x.name === "LOG_KEEP_REPO").value, "o/logs-1");
  assert.deepEqual(d.choices, ["o/logs-2", "o/arts"], "repos already used are not offered");
  assert.deepEqual(d.audit_secret, ["environment custom-github-mcp"]);
});

test("POST: one click saves a writable repo; unwritable / missing refused before anything is written", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  repoVars = {}; secrets = {}; repos = { "o/logs-2": { permissions: { push: true } }, "o/ro": { permissions: { push: false } } };
  calls = [];
  let r = await call(env, "/admin/api/repos", { cookie, body: { name: "FETCH_URL_REPO", value: "o/ro" } });
  assert.equal(r.r.status, 400); assert.match(r.d.error, /can only read/);
  r = await call(env, "/admin/api/repos", { cookie, body: { name: "FETCH_URL_REPO", value: "o/none" } });
  assert.match(r.d.error, /not found or no access/);
  assert.equal(calls.filter((c) => c.url.includes("/actions/variables") && c.method !== "GET").length, 0);
  r = await call(env, "/admin/api/repos", { cookie, body: { name: "FETCH_URL_REPO", value: "o/logs-2" } });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.deepEqual(repoVars, { FETCH_URL_REPO: "o/logs-2", FETCH_URL_REPO_OLD: "o/github-mcp-artifacts-1" });
  assert.match(r.d.note, /Hand over now/);
  r = await call(env, "/admin/api/repos", { cookie, body: { name: "LOG_KEEP_REPO", value: "off" } });
  assert.equal(repoVars.LOG_KEEP_REPO, "off", "off needs no repository check");
  r = await call(env, "/admin/api/repos", { cookie, body: { name: "FETCH_URL_REPO", value: "" } });
  assert.equal(repoVars.FETCH_URL_REPO, undefined, "empty = back to the default");
});

test("POST AUDIT_LOG_REPO: the old repo (variable, or the one the runner uses from the secret) moves to AUDIT_LOG_REPOS_OLD; secret deleted on request", async () => {
  const env = setup();
  env.__live = null;
  const cookie = await loggedIn(env);
  repos = { "o/audit-2": { permissions: { push: true }, private: true }, "o/audit-3": { permissions: { push: true }, private: true },
    "o/public-logs": { permissions: { push: true }, private: false } };
  repoVars = { AUDIT_LOG_REPO: "o/audit-1", AUDIT_LOG_REPOS_OLD: "o/audit-0" }; secrets = {};
  // G30 (agent review 2026-12-13): log / audit repositories must be private; nothing is written for a public one
  for (const name of ["AUDIT_LOG_REPO", "LOG_KEEP_REPO", "HOUSEKEEPING_BACKUP_REPO"]) {
    const pub = await call(env, "/admin/api/repos", { cookie, body: { name, value: "o/public-logs" } });
    assert.equal(pub.r.status, 400, name);
    assert.match(pub.d.error, /is public/, name);
  }
  assert.deepEqual(repoVars, { AUDIT_LOG_REPO: "o/audit-1", AUDIT_LOG_REPOS_OLD: "o/audit-0" }, "unchanged");
  let r = await call(env, "/admin/api/repos", { cookie, body: { name: "AUDIT_LOG_REPO", value: "o/audit-2" } });
  assert.equal(r.r.status, 502, 'unknown source branch blocks the switch');
  assert.equal(repoVars.AUDIT_LOG_REPO, 'o/audit-1');
  repos['o/audit-1'] = {default_branch:'Old/logs@v2'};
  r = await call(env, '/admin/api/repos', { cookie, body: { name: 'AUDIT_LOG_REPO', value: 'o/audit-2' } });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.deepEqual(repoVars, { AUDIT_LOG_REPO: 'o/audit-2', AUDIT_LOG_REPOS_OLD: 'o/audit-1@Old/logs@v2,o/audit-0' });
  repoVars.AUDIT_LOG_BRANCH = 'Audit/current';
  secrets = { [SEC_ENV]: 1 };
  r = await call(env, "/admin/api/repos", { cookie, body: { name: "AUDIT_LOG_REPO", value: "o/audit-3", drop_secret: true } });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.deepEqual(r.d.secret, ["environment custom-github-mcp: deleted"]);
  assert.deepEqual(secrets, {});
  assert.equal(repoVars.AUDIT_LOG_REPOS_OLD, 'o/audit-2@Audit/current,o/audit-1@Old/logs@v2,o/audit-0');
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.match(st.log[0].what, /repos: .*AUDIT_LOG_REPO=o\/audit-3/);
});
