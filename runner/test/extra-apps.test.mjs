import test from "node:test";
import assert from "node:assert/strict";
import { makeExtraTokens } from "../extra-tokens.mjs";
import { makeTokenPool } from "../token-pool.mjs";
import { buildHandler } from "../server.mjs";
import { withCallContext } from "../call-context.mjs";
import { fakeExchange } from "../local-core.mjs";
import { fullAppHeader } from "../../worker/src/full-app.js";

// 2026-12-13 (owner): extra GitHub Apps from the admin page. Each installation gets its own token; its repositories
// are chosen like an extra PAT's.
const J = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const KEYPEM = "-----BEGIN RSA PRIVATE KEY-----\nFAKE\n-----END RSA PRIVATE KEY-----\n";

// approved: the admin page's approvals sent by the Worker (default: every installation, as the older tests assume).
function fake({ installs, reach, primaryReach = {}, approved, appId='77', slug='fhelp' }) {
  const appr = () => (approved ? approved() : installs.map((i) => ({ id: String(i.id), account: String(i.account.login).toLowerCase() })));
  let version = 1;
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url).replace("https://api.github.com", "");
    const auth = String((init.headers || {}).authorization || "").replace(/^Bearer /, "");
    calls.push({ u, method: init.method || "GET", auth });
    if (u === "/runner/tokens" || String(url).startsWith("https://w.example/runner/tokens")) {
      if (init.method === "POST") return J(200, { ok: true });
      return J(200, { version: approved ? version++ : 1, prefer_default: "mine", tokens: [{ name: "fapp", kind: "app", app_id: appId, key: KEYPEM, prefer: "default", approved: appr() }] });
    }
    if (u === "/app") return auth.startsWith("JWT:"+appId) ? J(200, { slug }) : J(401, {});
    if (u.startsWith("/app/installations?")) return J(200, installs);
    const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(u);
    if (m) { n++; return J(201, { token: `ghs_inst${m[1]}_${n}`, expires_at: new Date(Date.now() + 3600000).toISOString() }); }
    if (u.startsWith("/installation/repositories")) {
      const inst = /^ghs_inst(\d+)_/.exec(auth)[1];
      return J(200, { repositories: (reach[inst] || []).map((full_name) => ({ full_name })) });
    }
    const r = /^\/repos\/([^/]+)\/([^/?]+)$/.exec(u);
    if (r) { const k = `${r[1]}/${r[2]}`.toLowerCase(); return k in primaryReach ? J(200, { permissions: { pull: true, push: primaryReach[k] } }) : J(404, {}); }
    return J(404, {});
  };
  return { fetchImpl, calls };
}

const make = (f) => makeExtraTokens({ primary: "P", workerUrl: "https://w.example", runnerKey: "k".repeat(20), fetchImpl: f.fetchImpl,
  local: true, jwt: (id) => `JWT:${id}`, mask: null });

test('App JWT requests carry a timeout and never follow a write redirect',async()=>{
  const f=fake({installs:[{id:11,account:{login:'me'}}],reach:{}});
  const original=f.fetchImpl,seen=[];
  f.fetchImpl=async(url,init)=>{
    if(String(url).endsWith('/app/hook/config'))seen.push(init);
    return original(url,init);
  };
  const app=make(f);
  await app.init();
  for(const method of ['GET','PATCH'])await app.fullAppJwtFetch({name:'fapp',method,path:'/app/hook/config'});
  assert.deepEqual(seen.map(i=>i.redirect),['follow','manual']);
  assert.ok(seen.every(i=>i.signal instanceof AbortSignal));
});

test('full_app direct calls update only the selected installation; reports never mint or fetch',async t=>{
  const f=fake({appId:'6220612',slug:'svm-mcp-full',installs:[11,12].map(id=>({id,account:{login:'org'+id},permissions:{contents:'read'}})),reach:{}});
  const x=make(f);
  await x.init();
  const pool=makeTokenPool({primary:'P',extras:x,env:{},fetchImpl:f.fetchImpl});
  const before=f.calls.length,runnerKey='fixture';
  const h=buildHandler({runnerKey,token:'P',pool,appTokens:x,fullAppOwners:'org11,org12',remote:null});
  t.after(()=>h.downloads.close());
  const sent=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    sent.push(url);
    assert.match(init.headers.authorization,/ghs_inst12_/);
    return new Response('{}',{headers:{'x-ratelimit-limit':'5000','x-ratelimit-remaining':'4512','x-ratelimit-used':'488'}});
  });
  const line=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'full_app',
    arguments:{command:'get-a-repository',params:{owner:'org12',repo:'proj'},account:'org12'}}});
  const exchange=fakeExchange(line,{'x-runner-key':runnerKey,'x-mcp-conn':'local','x-mcp-full-app':
    fullAppHeader({on:true,app:'fapp'},{max_risk:5,allow:[],deny:[]},false)});
  await withCallContext(h.http)(exchange.req,exchange.res);
  const {body}=await exchange.result();
  assert.equal(sent.length,1,body);
  const [a,b]=pool.rate().identities.filter(r=>r.kind==='extra_app');
  assert.equal(b.app_id,'6220612');
  assert.equal(b.app_name,'svm-mcp-full');
  assert.equal(b.seen,true);
  assert.equal(a.seen,false);
  assert.equal(a.remaining,null);
  assert.equal(b.remaining,4512);
  assert.equal(b.used_this_hour,488);
  assert.equal(b.runner_calls_last_hour,2);
  assert.equal(f.calls.length,before);
});

test("an admin-page App: installations, repos, per-installation token; write needs contents:write", async () => {
  const f = fake({ installs: [{ id: 11, account: { login: "Friend" }, permissions: { contents: "write" } },
    { id: 12, account: { login: "ro-org" }, permissions: { contents: "read" } },
    { id: 13, account: { login: "gone" }, permissions: { contents: "write" }, suspended_at: "2026-01-01" }],
    reach: { 11: ["Friend/proj", "Friend/two"], 12: ["ro-org/lib"], 13: ["gone/x"] } });
  const x = make(f);
  await x.init();
  const st = x.stats().tokens[0];
  const rate=x.rateRows();
  assert.equal(rate[1].permissions.contents,'read');
  assert.deepEqual(rate.map(r=>r.installation_id),['11','12','13']);
  assert.deepEqual(rate.map(r=>r.runner_calls_last_hour),[1,1,0]);
  assert.equal(rate[1].seen,false);
  assert.equal(rate[2].state,'suspended');
  assert.doesNotMatch(JSON.stringify(rate),/ghs_inst|PRIVATE KEY/);
  assert.equal(st.kind, "app"); assert.equal(st.account, "fhelp[bot]"); assert.equal(st.enabled, true); assert.equal(st.reason, null);
  assert.equal(st.repos, 3); assert.deepEqual(st.installations, ["friend", "ro-org"]); assert.equal(st.token_expires_at, "never");
  const w = await x.resolve({ owner: "friend", repo: "PROJ", write: true });
  assert.equal(w.name, "fapp"); assert.match(w.token, /^ghs_inst11_/);
  const r = await x.resolve({ owner: "ro-org", repo: "lib" });
  assert.match(r.token, /^ghs_inst12_/);
  assert.equal(await x.resolve({ owner: "ro-org", repo: "lib", write: true }), null, "read-only installation: no writes");
  assert.equal(await x.resolve({ owner: "gone", repo: "x" }), null, "suspended installation unused");
  assert.equal(x.nameOf(w.token), "fapp");
  assert.ok(x.secrets().includes(w.token) && x.secrets().includes(KEYPEM));
  assert.deepEqual(x.owners().sort(), ["friend", "ro-org"]);
  // useNamed (repository rule) answers from the warm cache
  assert.equal(x.useNamed({ name: "fapp", owner: "friend", repo: "two", write: true }).token, w.token);
  assert.match(x.useNamed({ name: "fapp", owner: "ro-org", repo: "lib", write: true }).problem, /cannot write/);
  // the runner check sent to the Worker carries kind + installs, never a token / key
  const post = f.calls.filter((c) => c.method === "POST" && c.u.includes("/runner/tokens/status"));
  assert.ok(post.length >= 1);
});

test("prefer mine: the main token is used where it can do the call; the App only elsewhere", async () => {
  const f = fake({ installs: [{ id: 21, account: { login: "friend" }, permissions: { contents: "write" } }],
    reach: { 21: ["friend/shared", "friend/private"] }, primaryReach: { "friend/shared": true } });
  const x = make(f);
  await x.init();
  assert.equal(await x.resolve({ owner: "friend", repo: "shared", write: true }), null);
  assert.match((await x.resolve({ owner: "friend", repo: "private", write: true })).token, /^ghs_inst21_/);
});

test("a 401 on an installation token only forces a re-mint; the App stays on", async () => {
  const f = fake({ installs: [{ id: 31, account: { login: "friend" }, permissions: { contents: "write" } }], reach: { 31: ["friend/a"] } });
  const x = make(f);
  await x.init();
  const t1 = (await x.resolve({ owner: "friend", repo: "a" })).token;
  x.noteReply("fapp", 401, new Headers());
  const t2 = (await x.resolve({ owner: "friend", repo: "a" })).token;
  assert.notEqual(t1, t2);
  assert.equal(x.stats().tokens[0].enabled, true);
});

test("wrong key / App removed: the App is shown off with a reason", async () => {
  const f = fake({ installs: [], reach: {} });
  const x = makeExtraTokens({ primary: "P", workerUrl: "https://w.example", runnerKey: "k".repeat(20), fetchImpl: f.fetchImpl, local: true, jwt: () => "JWT:bad", mask: null });
  await x.init();
  const st = x.stats().tokens[0];
  assert.equal(st.enabled, false); assert.match(st.reason, /rejected the App ID/);
});

test("refresh renews installation tokens before they expire, so repository rules keep working", async () => {
  let clock = 1_800_000_000_000;
  const f = fake({ installs: [{ id: 41, account: { login: "friend" }, permissions: { contents: "write" } }], reach: { 41: ["friend/a"] } });
  const base = f.fetchImpl;
  // the fake's tokens expire one hour after the fake clock
  const fetchImpl = async (url, init = {}) => {
    const r = await base(url, init);
    if (/\/access_tokens$/.test(String(url))) { const d = await r.json(); return J(201, { ...d, expires_at: new Date(clock + 3600000).toISOString() }); }
    return r;
  };
  const x = makeExtraTokens({ primary: "P", workerUrl: "https://w.example", runnerKey: "k".repeat(20), fetchImpl, local: true,
    jwt: (id) => `JWT:${id}`, mask: null, now: () => clock });
  await x.init();
  const t1 = x.useNamed({ name: "fapp", owner: "friend", repo: "a" }).token;
  assert.ok(t1);
  clock += 55 * 60 * 1000; // 5 min left: inside the renew window
  await x.refresh();
  const t2 = x.useNamed({ name: "fapp", owner: "friend", repo: "a" });
  assert.ok(t2.token && t2.token !== t1, JSON.stringify(t2));
});

// 2026-12-15 (owner): an installation is used only after the admin page approved exactly that id for that account.
test("extra App: pending installations get no token and are only reported; approve / revoke take effect at the next pull", async () => {
  let ok = [];
  const f = fake({ installs: [{ id: 21, account: { login: "Friend" }, permissions: { contents: "write" }, repository_selection: "all" },
    { id: 22, account: { login: "Stranger", type: "Organization" }, permissions: { contents: "write" } }],
    reach: { 21: ["Friend/proj"], 22: ["Stranger/x"] }, approved: () => ok });
  const x = make(f);
  await x.init();
  assert.equal(await x.resolve({ owner: "friend", repo: "proj" }), null, "nothing approved: unused");
  assert.equal(f.calls.filter((c) => c.u.includes("/access_tokens")).length, 0, "no token minted for a pending installation");
  const st = x.stats().tokens[0];
  assert.match(st.reason, /2 installation\(s\) waiting for approval/);
  assert.deepEqual(x.owners(), []);
  // the status sent to the Worker lists both, with their state
  const post = f.calls.filter((c) => c.method === "POST" && c.u.includes("/runner/tokens/status"));
  assert.ok(post.length >= 1);
  // approve Friend (right id + account) and a wrong pair for Stranger (id of Friend with another account = not approved)
  ok = [{ id: "21", account: "friend" }, { id: "21", account: "stranger" }];
  await x.refresh();
  const w = await x.resolve({ owner: "friend", repo: "proj", write: true });
  assert.match(w.token, /^ghs_inst21_/);
  assert.equal(await x.resolve({ owner: "stranger", repo: "x" }), null, "account must match the approved id");
  assert.deepEqual(x.owners(), ["friend"]);
  // revoke: forgotten at the next pull, no new token
  ok = [];
  await x.refresh();
  assert.equal(await x.resolve({ owner: "friend", repo: "proj" }), null, "revoked");
  assert.equal(x.useNamed({ name: "fapp", owner: "friend", repo: "proj" }).token, undefined);
});

test("extra App: an approval for an id that now belongs to another account is not used", async () => {
  const f = fake({ installs: [{ id: 31, account: { login: "newowner" }, permissions: { contents: "write" } }], reach: { 31: ["newowner/r"] },
    approved: () => [{ id: "31", account: "oldowner" }] });
  const x = make(f);
  await x.init();
  assert.equal(await x.resolve({ owner: "newowner", repo: "r" }), null);
});

// baOC02 review (PR #406): a revoke that arrives while a discovery is running must not leave the token usable.
test("extra App: revoke during a running discovery - nothing of the revoked installation survives", async () => {
  let ok = [{ id: "41", account: "friend" }];
  let gate = null;
  const f = fake({ installs: [{ id: 41, account: { login: "friend" }, permissions: { contents: "write" } }], reach: { 41: ["friend/r"] }, approved: () => ok });
  const slow = async (url, init) => {
    if (gate && String(url).includes("/installation/repositories")) { const g = gate; gate = null; await g; }
    return f.fetchImpl(url, init);
  };
  let clock = 1_000_000;
  const x = makeExtraTokens({ primary: "P", workerUrl: "https://w.example", runnerKey: "k".repeat(20), fetchImpl: slow, local: true, jwt: (id) => "JWT:" + id, mask: null, now: () => clock });
  await x.init();
  assert.ok((await x.resolve({ owner: "friend", repo: "r" })).token);
  // a periodic discovery (TTL passed) starts with the old approvals and stalls while listing repositories ...
  let release;
  gate = new Promise((res) => { release = res; });
  clock += 61_000;
  const stalled = x.refresh();
  await new Promise((r) => setTimeout(r, 10));
  // ... the owner revokes; the next pull applies it while the stalled discovery is still running
  ok = [];
  const pull = x.refresh();
  setTimeout(() => release(), 20);
  await pull;
  await stalled;
  assert.equal(await x.resolve({ owner: "friend", repo: "r" }), null);
  assert.equal(x.useNamed({ name: "fapp", owner: "friend", repo: "r" }).token, undefined);
  assert.deepEqual(x.owners(), []);
});

// baOC02 review round 2 (PR #406): a revoke that lands while a token is being minted wins.
test("extra App: revoke while a token is being minted - the fresh token is not handed out", async () => {
  let ok = [{ id: "51", account: "friend" }];
  let gate = null;
  const f = fake({ installs: [{ id: 51, account: { login: "friend" }, permissions: { contents: "write" } }], reach: { 51: ["friend/r"] }, approved: () => ok });
  const slow = async (url, init) => {
    if (gate && String(url).includes("/access_tokens")) { const g = gate; gate = null; await g; }
    return f.fetchImpl(url, init);
  };
  let clock = Date.now(); // the fake GitHub dates tokens from the real clock
  const x = makeExtraTokens({ primary: "P", workerUrl: "https://w.example", runnerKey: "k".repeat(20), fetchImpl: slow, local: true, jwt: (id) => "JWT:" + id, mask: null, now: () => clock });
  await x.init();
  clock += 2 * 3600 * 1000; // the cached installation token expired: the next call mints a new one
  let release;
  gate = new Promise((res) => { release = res; });
  const pending = x.resolve({ owner: "friend", repo: "r" });
  await new Promise((r) => setTimeout(r, 10));
  ok = [];
  const pull = x.refresh();
  setTimeout(() => release(), 20);
  await pull;
  assert.equal(await pending, null, "the token minted for a revoked installation is not returned");
});

// baOC02 review round 3 (PR #406): two pulls at once - the older answer must not land after the newer revoke.
test("extra App: overlapping pulls run in order; a slow older answer cannot restore a revoked approval", async () => {
  let ok = [{ id: "61", account: "friend" }];
  let hold = null;
  const f = fake({ installs: [{ id: 61, account: { login: "friend" }, permissions: { contents: "write" } }], reach: { 61: ["friend/r"] }, approved: () => ok });
  const slow = async (url, init) => {
    if (String(url).startsWith("https://w.example/runner/tokens") && (init.method || "GET") === "GET" && hold) {
      const h = hold; hold = null;
      const r = await f.fetchImpl(url, init); // answer computed NOW (still approved) ...
      await h; // ... but delivered late
      return r;
    }
    return f.fetchImpl(url, init);
  };
  const x = makeExtraTokens({ primary: "P", workerUrl: "https://w.example", runnerKey: "k".repeat(20), fetchImpl: slow, local: true, jwt: (id) => "JWT:" + id, mask: null });
  await x.init();
  let release;
  hold = new Promise((res) => { release = res; });
  const first = x.refresh(); // its answer still lists the approval, delivered late
  await new Promise((r) => setTimeout(r, 10));
  ok = [];
  const second = x.refresh(); // asked after the revoke
  setTimeout(() => release(), 20);
  await Promise.all([first, second]);
  assert.equal(await x.resolve({ owner: "friend", repo: "r" }), null, "the newer (revoked) state wins");
  assert.deepEqual(x.owners(), []);
});

test('App JWT validates method and canonical pathname before dispatch, independently of command builder',async()=>{
  const f=fake({installs:[{id:1,account:{login:'me'}}],reach:{}});
  const app=make(f);
  await app.init();
  const start=f.calls.length;
  let dispatched=0;
  const call=(path,method='GET')=>app.fullAppJwtFetch({name:'fapp',path,method,onDispatch:()=>dispatched++});
  for(const path of ['/app/../user','/app/./x','/app/%2E%2e/x','/app/.%2e/x','/app/%252f','/app/a%2Fb',
    '/app/a%5cb','/app/a\\b','/app/%','/app/x#frag','/application','//example.org/app','/app/..\\x',null])
    assert.match((await call(path)).problem,/canonical/);
  for(const method of ['HEAD','TRACE','OPTIONS','get','',null,{}])
    assert.match((await call('/app',method)).problem,/method/);
  assert.equal(dispatched,0);
  assert.equal(f.calls.length,start);
  for(const method of ['GET','POST','PUT','PATCH','DELETE']){
    const path='/app/hook/config?q=a%2Fb';
    assert.ok((await call(path,method)).response);
    assert.equal(f.calls.at(-1).u,path);
  }
  assert.ok((await call('/app?page=1')).response);
  assert.equal(dispatched,6);
});
