import test from "node:test";
import assert from "node:assert/strict";
import { makeConnectApp, withConnect, connectName } from "../connect-app.mjs";
import { runWithContext } from "../call-context.mjs";

const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// A fake GitHub + Worker. insts: installation list; approved: the Worker's list; repos per installation id.
function world({ insts, approved = [], repos = {}, mint404 = [] } = {}) {
  const calls = [];
  const reports = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", auth: (init.headers || {}).authorization || null });
    if (u.startsWith("https://api.github.com/app/installations?")) return J(200, insts);
    let m = u.match(/\/app\/installations\/(\d+)\/access_tokens$/);
    if (m) {
      if (mint404.includes(m[1])) return J(404, { message: "Not Found" });
      n++;
      return J(201, { token: `ghs_inst${m[1]}_${n}`, expires_at: new Date(Date.now() + 3600000).toISOString() });
    }
    if (u.startsWith("https://api.github.com/installation/repositories")) {
      const id = (((init.headers || {}).authorization || "").match(/ghs_inst(\d+)_/) || [])[1];
      return J(200, { total_count: (repos[id] || []).length, repositories: (repos[id] || []).map((r) => ({ full_name: r })) });
    }
    if (u === "https://w.example/runner/connect") return J(200, { approved });
    if (u === "https://w.example/runner/connect/status") { reports.push(JSON.parse(init.body)); return J(200, { ok: true }); }
    return J(599, { message: "unexpected " + u });
  };
  return { fetchImpl, calls, reports };
}
const inst = (id, login, perms = { contents: "write", pull_requests: "write" }, extra = {}) =>
  ({ id, account: { login, type: "User" }, repository_selection: "selected", permissions: perms, suspended_at: null, created_at: "2026-12-11T00:00:00Z", ...extra });
const mk = (w, o = {}) => makeConnectApp({ appId: "123", appKey: "k", workerUrl: "https://w.example", runnerKey: "rk",
  ownOwners: () => ["silicon-valley-mafia"], fetchImpl: w.fetchImpl, jwt: () => "JWT", mask: null, local: true, ...o });
const asConn = (tokens, fn) => runWithContext({ tokens }, fn);

test("connectName is app:<lower-case login>", () => {
  assert.equal(connectName("Alice"), "app:alice");
});

test('rate: Connect reports each installation separately, including pending and owner installations',async()=>{
  const accounts=['di-kun','account-xt','silicon-valley-mafia'];
  const w=world({insts:accounts.map((n,i)=>inst(i+1,n)),approved:[{id:'1',account:accounts[0]}],repos:{1:['di-kun/r']}});
  const c=mk(w,{appId:'6158491',fetchImpl:async(url,init)=>{
    const r=await w.fetchImpl(url,init);
    if(url.includes('/installation/repositories'))r.headers.set('x-ratelimit-remaining','4567');
    return r;
  }});
  await c.init();
  const e=withConnect({rateRows:()=>[]},c),before=w.calls.length;
  const rows=e.rateRows();
  assert.deepEqual(rows.map(x=>x.account),accounts);
  assert.deepEqual(rows.map(x=>x.installation_id),['1','2','3']);
  assert.ok(rows.every(x=>x.app_id==='6158491' && x.kind==='connect_app_installation'));
  assert.equal(rows[0].remaining,4567);
  assert.equal(rows[1].remaining,null);
  assert.equal(rows[0].seen,true);
  assert.equal(rows[2].seen,false);
  assert.equal(rows[2].permissions.contents,'write');
  assert.equal(w.calls.length,before);
});

test("not set up: disabled, resolve null, no GitHub calls", async () => {
  const w = world({ insts: [] });
  const c = makeConnectApp({ fetchImpl: w.fetchImpl });
  assert.equal(c.enabled, false);
  await c.init();
  assert.equal(await c.resolve({ owner: "alice", repo: "x", write: true }), null);
  assert.equal(w.calls.length, 0);
  assert.equal(c.stats().enabled, false);
});

test("an installation that is NOT approved is never used (stranger installed the public App)", async () => {
  const w = world({ insts: [inst(11, "stranger")], approved: [], repos: { 11: ["stranger/r"] } });
  const c = mk(w);
  await c.init();
  assert.equal(await asConn("*", () => c.resolve({ owner: "stranger", repo: "r" })), null);
  assert.equal(w.calls.filter((x) => x.url.includes("access_tokens")).length, 0, "no token minted for an unapproved installation");
  assert.deepEqual(c.owners(), []);
  // ...but the admin page hears about it (pending)
  assert.equal(w.reports.length, 1);
  assert.equal(w.reports[0].installations[0].account, "stranger");
  assert.equal(w.reports[0].installations[0].approved, false);
});

test("approved installation: reads and writes on its repos use the installation token", async () => {
  const w = world({ insts: [inst(22, "Alice")], approved: [{ id: "22", account: "alice" }], repos: { 22: ["Alice/Proj"] } });
  const c = mk(w);
  await c.init();
  const r = await asConn("*", () => c.resolve({ owner: "alice", repo: "proj", write: true }));
  assert.equal(r.name, "app:alice");
  assert.match(r.token, /^ghs_inst22_/);
  const r2 = await asConn("*", () => c.resolve({ owner: "ALICE", repo: "PROJ" }));
  assert.equal(r2.token, r.token, "token cached");
  assert.equal(w.calls.filter((x) => x.url.includes("access_tokens")).length, 1);
  assert.deepEqual(c.owners(), ["alice"]);
  assert.equal(c.nameOf(r.token), "app:alice");
  assert.ok(c.secrets().includes(r.token));
  assert.equal(c.stats().used["app:alice"], 2);
});

test("approval must match id AND account (re-install = new id stays pending; renamed account stays pending)", async () => {
  const w = world({ insts: [inst(33, "bob"), inst(44, "carol")], approved: [{ id: "30", account: "bob" }, { id: "44", account: "notcarol" }],
    repos: { 33: ["bob/r"], 44: ["carol/r"] } });
  const c = mk(w);
  await c.init();
  assert.equal(await asConn("*", () => c.resolve({ owner: "bob", repo: "r" })), null);
  assert.equal(await asConn("*", () => c.resolve({ owner: "carol", repo: "r" })), null);
});

test("suspended installation is not used", async () => {
  const w = world({ insts: [inst(55, "dave", undefined, { suspended_at: "2026-12-10T00:00:00Z" })], approved: [{ id: "55", account: "dave" }], repos: { 55: ["dave/r"] } });
  const c = mk(w);
  await c.init();
  assert.equal(await asConn("*", () => c.resolve({ owner: "dave", repo: "r" })), null);
});

test("Deepesh's own owners are never routed through the connect App", async () => {
  const w = world({ insts: [inst(66, "silicon-valley-mafia")], approved: [{ id: "66", account: "silicon-valley-mafia" }], repos: { 66: ["silicon-valley-mafia/github-mcp"] } });
  const c = mk(w);
  await c.init();
  assert.equal(await asConn("*", () => c.resolve({ owner: "Silicon-Valley-Mafia", repo: "github-mcp", write: true })), null);
});

test("writes need contents:write; a repo outside the installation is not served", async () => {
  const w = world({ insts: [inst(77, "erin", { contents: "read" })], approved: [{ id: "77", account: "erin" }], repos: { 77: ["erin/a"] } });
  const c = mk(w);
  await c.init();
  assert.equal(await asConn("*", () => c.resolve({ owner: "erin", repo: "a", write: true })), null);
  assert.equal((await asConn("*", () => c.resolve({ owner: "erin", repo: "a" }))).name, "app:erin");
  assert.equal(await asConn("*", () => c.resolve({ owner: "erin", repo: "b" })), null);
});

test("connection limits: '*', app:<owner>, app:* allow; other lists and '-' do not", async () => {
  const w = world({ insts: [inst(88, "frank")], approved: [{ id: "88", account: "frank" }], repos: { 88: ["frank/r"] } });
  const c = mk(w);
  await c.init();
  const q = () => c.resolve({ owner: "frank", repo: "r" });
  assert.ok(await asConn("*", q));
  assert.ok(await asConn(["app:frank"], q));
  assert.ok(await asConn(["app:*"], q));
  assert.equal(await asConn(["friend"], q), null);
  assert.equal(await asConn([], q), null);
});

test("a 404 when minting drops the installation (uninstalled between listings)", async () => {
  const w = world({ insts: [inst(99, "gina")], approved: [{ id: "99", account: "gina" }], repos: { 99: ["gina/r"] }, mint404: ["99"] });
  const c = mk(w);
  await c.init();
  assert.equal(await asConn("*", () => c.resolve({ owner: "gina", repo: "r" })), null);
  assert.equal(c._insts.size, 0);
});

test("rate limit on an installation pauses it; 401 forces a fresh token", async () => {
  let t = Date.parse("2026-12-11T00:00:00Z");
  const w = world({ insts: [inst(12, "hal")], approved: [{ id: "12", account: "hal" }], repos: { 12: ["hal/r"] } });
  const c = mk(w, { now: () => t });
  await c.init();
  const a = await asConn("*", () => c.resolve({ owner: "hal", repo: "r" }));
  assert.ok(a);
  assert.equal(c.noteReply("app:hal", 403, new Headers({ "x-ratelimit-remaining": "0", "retry-after": "30" })), true);
  assert.equal(await asConn("*", () => c.resolve({ owner: "hal", repo: "r" })), null, "paused");
  t += 31000;
  c.noteReply("app:hal", 401, new Headers());
  const b = await asConn("*", () => c.resolve({ owner: "hal", repo: "r" }));
  assert.ok(b);
  assert.notEqual(b.token, a.token, "re-minted after 401");
  assert.equal(c.noteReply("someone-else", 200, new Headers()), false, "not ours");
});

test("report goes to the Worker only when it changed", async () => {
  const w = world({ insts: [inst(13, "ivy")], approved: [] });
  let t = 0;
  const c = mk(w, { now: () => t });
  await c.init();
  t += 6 * 60 * 1000;
  await c.refresh();
  assert.equal(w.reports.length, 1);
});

test("withConnect: connect first, extra tokens as fallback; hooks merged", async () => {
  const w = world({ insts: [inst(14, "jo")], approved: [{ id: "14", account: "jo" }], repos: { 14: ["jo/r"] } });
  const c = mk(w);
  const seen = [];
  const extras = {
    async init() { seen.push("init"); }, async refresh() { seen.push("refresh"); },
    async resolve({ owner }) { return owner === "kim" ? { name: "friend", token: "ghp_friend" } : null; },
    noteReply(n) { seen.push("x:" + n); }, nameOf(t) { return t === "ghp_friend" ? "friend" : null; },
    secrets() { return ["ghp_friend"]; }, owners() { return ["kim"]; }, stats() { return { tokens: [] }; },
    ruleFor() { return "rule"; },
  };
  const x = withConnect(extras, c);
  await x.init({ primaryAccount: "silicon-valley-mafia" });
  assert.deepEqual(seen, ["init"]);
  await asConn("*", async () => {
    assert.equal((await x.resolve({ owner: "jo", repo: "r" })).name, "app:jo");
    assert.equal((await x.resolve({ owner: "kim", repo: "r" })).name, "friend");
  });
  x.noteReply("app:jo", 200, new Headers());
  x.noteReply("friend", 200, new Headers());
  assert.deepEqual(seen, ["init", "x:friend"]);
  assert.deepEqual(x.owners().sort(), ["jo", "kim"]);
  assert.equal(x.nameOf("ghp_friend"), "friend");
  assert.equal(x.secrets().length, 2);
  assert.equal(x.stats().connect_app.enabled, true);
  assert.equal(x.ruleFor(), "rule", "everything else passes through");
});

test("withConnect with the App not set up: extras unchanged, stats show connect_app.enabled=false", async () => {
  const extras = { stats() { return { tokens: [] }; }, async resolve() { return null; }, owners() { return []; } };
  const x = withConnect(extras, makeConnectApp({}));
  assert.equal(x.stats().connect_app.enabled, false);
  assert.deepEqual(x.owners(), []);
  assert.equal(withConnect(null, makeConnectApp({})), null);
});

test("repo rule app:<account>: answered from the warm cache (synchronous), with clear problems otherwise", async () => {
  const w = world({ insts: [inst(15, "lee", { contents: "read" }), inst(16, "max")], approved: [{ id: "15", account: "lee" }], repos: { 15: ["lee/r"], 16: ["max/r"] } });
  const c = mk(w);
  await c.init();
  assert.equal(w.calls.filter((x) => x.url.includes("access_tokens")).length, 1, "only the approved installation is warmed");
  await asConn("*", async () => {
    const ok = c.useNamed({ name: "app:lee", owner: "Lee", repo: "R" });
    assert.equal(ok.name, "app:lee");
    assert.match(ok.token, /^ghs_inst15_/);
    assert.match(c.useNamed({ name: "app:lee", owner: "lee", repo: "r", write: true }).problem, /no write access/);
    assert.match(c.useNamed({ name: "app:lee", owner: "lee", repo: "other" }).problem, /did not give the App access/);
    assert.match(c.useNamed({ name: "app:lee", owner: "max", repo: "r" }).problem, /only reaches repositories of lee/);
    assert.match(c.useNamed({ name: "app:max", owner: "max", repo: "r" }).problem, /not approved/);
    assert.match(c.useNamed({ name: "app:zed", owner: "zed", repo: "r" }).problem, /has not installed/);
    assert.match(c.useNamed({ name: "app:silicon-valley-mafia", owner: "silicon-valley-mafia", repo: "x" }).problem, /own repositories/);
  });
  assert.match(await asConn(["friend"], () => c.useNamed({ name: "app:lee", owner: "lee", repo: "r" }).problem), /may not use/);
  assert.match(makeConnectApp({}).useNamed({ name: "app:lee", owner: "lee", repo: "r" }).problem, /not set up/);
});

test("withConnect routes app: names in rules to the connect App, other names to the extra tokens", async () => {
  const w = world({ insts: [inst(17, "nia")], approved: [{ id: "17", account: "nia" }], repos: { 17: ["nia/r"] } });
  const c = mk(w);
  const extras = { async init() {}, async refresh() {}, async resolve() { return null; }, useNamed: ({ name }) => ({ name, token: "ghp_x" }), stats: () => ({ tokens: [] }), owners: () => [], secrets: () => [], nameOf: () => null, noteReply() {} };
  const x = withConnect(extras, c);
  await x.init({});
  await asConn("*", async () => {
    assert.equal(x.useNamed({ name: "app:nia", owner: "nia", repo: "r" }).name, "app:nia");
    assert.equal(x.useNamed({ name: "friend", owner: "nia", repo: "r" }).token, "ghp_x");
  });
  const off = withConnect(extras, makeConnectApp({}));
  assert.match(off.useNamed({ name: "app:nia", owner: "nia", repo: "r" }).problem, /not set up/);
  assert.equal(off.useNamed({ name: "friend" }).token, "ghp_x");
});
