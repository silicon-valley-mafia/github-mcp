import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTokenPool, appJwt, isRateLimited, secondaryRetrySeconds } from "../token-pool.mjs";
import { makeGh } from "../aggregator.mjs";
import { makeCallOfficial, storageProofSources } from "../server.mjs";
import { runInternal,runWithContext } from "../call-context.mjs";

// TODO-6 #103: a reserve token with its OWN rate-limit bucket (GitHub App, or a PAT of another account).
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const J = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

// Fake GitHub: tokens -> account; per-token remaining; app endpoints.
test('rate: reserve installations and PATs use observed core quotas without fetching on inspection',async()=>{
  const g=fakeGitHub({accounts:{P:'alice',B:'bob'},installs:[
    {id:77,account:{login:'alice'},permissions:{contents:'write'},app_slug:'reserve-fixture'},
    {id:78,account:{login:'other'},permissions:{contents:'read'}}]});
  const pool=makeTokenPool({primary:'P',reservePat:'B',appId:'999',appKey:PEM,env:{ALLOWED_OWNERS:'alice'},fetchImpl:g.fetchImpl,mask:()=>{}});
  await pool.init();
  await pool.fetch('https://api.github.com/repos/alice/r');
  const before=g.calls.length;
  const rate=pool.rate({inventory:true});
  assert.deepEqual(pool.rate({inventory:true}),rate);
  assert.equal(pool.rate().identities.length,3);
  assert.equal(g.calls.length,before);
  assert.deepEqual(rate.identities.map(x=>x.account),['alice','bob','alice','other']);
  const [main,reserve,app]=rate.identities;
  assert.equal(main.remaining,4999);
  assert.equal(main.used_this_hour,1);
  assert.equal(main.runner_calls_last_hour,3);
  assert.equal(reserve.runner_calls_last_hour,2);
  assert.equal(app.app_id,'999');
  assert.equal(app.installation_id,'77');
  assert.equal(app.permissions.contents,'write');
  assert.equal(rate.identities[3].state,'not selected');
  const visible=(pin,repo,access={main:true,reserve:true})=>runWithContext({access},()=>pool.visibleRate({pin,repos:[[repo]]}));
  assert.deepEqual(visible('user','alice/r').identities.map(x=>x.name),['primary']);
  assert.deepEqual(visible('reserve','alice/r').identities.map(x=>x.name),['reserve_pat','app']);
  assert.deepEqual(visible('auto','alice/r',{main:false,reserve:false}).identities,[]);
  assert.equal(visible('auto','alice/r').totals.remaining,14999);
  assert.ok(!JSON.stringify(visible('auto','alice/r')).includes('installation_id'));
  assert.equal(g.calls.length,before);
  assert.equal(app.seen,true);
  assert.equal(rate.totals.remaining,14999);
  assert.equal(rate.totals.known_remaining,3);
  assert.equal(pool.stats().sources[0].remaining,main.remaining);
  assert.ok(!JSON.stringify(rate).includes('APPTOKEN'));
});

function fakeGitHub({ accounts = { P: "alice", B: "alice" }, remaining = {}, installs = [{ id: 77, account: { login: "alice" } }] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const h = init.headers || {};
    const tok = String(h.authorization || "").replace(/^Bearer /, "");
    const u = String(url).replace("https://api.github.com", "");
    calls.push({ u, method: init.method || "GET", tok });
    if (u === "/user") return accounts[tok] ? J(200, { login: accounts[tok] }) : J(401, { message: "Bad credentials" });
    if (u.startsWith("/app/installations?")) return J(200, installs);
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(u)) return J(201, { token: "APPTOKEN", expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (u === "/rate_limit") return J(200, { resources: { core: { limit: 5000, remaining: remaining[tok] ?? 5000, reset: Math.floor(Date.now() / 1000) + 1800 } } });
    const left = remaining[tok] ?? 5000;
    if (left <= 0) return J(403, { message: "API rate limit exceeded for user ID 1." }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800) });
    remaining[tok] = left - 1;
    return J(200, { ok: true, by: tok }, { "x-ratelimit-remaining": String(left - 1), "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800) });
  };
  return { fetchImpl, calls, remaining };
}

test('rollover pins the installation even when the reserve PAT has more calls left',async()=>{
  const g=fakeGitHub({accounts:{P:'alice',B:'bob'},remaining:{APPTOKEN:100,B:4000}});
  const env={ALLOWED_OWNERS:'alice',RESERVE_PAT:'B',MCP_GH_PAT:'P'};
  const pool=makeTokenPool({primary:'P',reservePat:'B',appId:'999',appKey:PEM,env,fetchImpl:g.fetchImpl});
  await pool.init();
  assert.equal(runInternal('logs',()=>pool.current(),{inherit:false}),'B');
  const sources=storageProofSources(pool,{internalToken:()=>''},env,g.fetchImpl);
  const app=sources.pinApp(),path='/repos/alice/next';
  g.calls.length=0;
  const meta=await app('GET',path,undefined,{includeCredential:true});
  assert.equal(meta.credentialKind,'app');
  await app('POST',path+'/git/blobs',{content:'',encoding:'utf-8'});
  await sources.userPat('GET',path);
  await sources.reservePat('GET',path);
  assert.deepEqual(g.calls.map(c=>c.tok),['APPTOKEN','APPTOKEN','P','B']);
  pool.observe('app',{'x-ratelimit-remaining':'0'},403,'API rate limit exceeded');
  assert.equal(sources.pinApp(),null);
});

test("opt-in REST credential metadata reports the actual App or PAT after fallback", async () => {
  const g = fakeGitHub();
  const pool = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: g.fetchImpl,
    env: { ALLOWED_OWNERS: "alice" } });
  await pool.init();
  const gh = makeGh("P", (u,i) => pool.fetch(u,i), { credentialKind: pool.credentialKind });
  const get = () => gh("GET", "/repos/o/r", undefined, { includeCredential: true });
  assert.equal((await get()).credentialKind, "pat");
  g.remaining.P = 0;
  assert.deepEqual(await get(), { status: 200, data: { ok: true, by: "APPTOKEN" }, credentialKind: "app" });
  assert.equal((await gh("GET", "/repos/o/r")).credentialKind, undefined);
});

test("appJwt is a valid RS256 JWT for the app id, 9 minutes, iat in the past", () => {
  const t = appJwt(12345, PEM, 1_000_000);
  const [h, b, s] = t.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(b, "base64url")), { iat: 999_940, exp: 1_000_540, iss: "12345" });
  assert.ok(crypto.createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url")));
  assert.equal(appJwt(1, PEM.replace(/\n/g, "\\n"), 5).split(".").length, 3, "escaped newlines in the secret work too");
});

test("isRateLimited: 403/429 with remaining 0 or 'rate limit' text; other 403s are not", () => {
  assert.equal(isRateLimited(403, { "x-ratelimit-remaining": "0" }, ""), true);
  assert.equal(isRateLimited(429, {}, "You have exceeded a secondary rate limit"), true);
  assert.equal(isRateLimited(403, { "x-ratelimit-remaining": "4000" }, "Resource not accessible by integration"), false);
  assert.equal(isRateLimited(404, { "x-ratelimit-remaining": "0" }, ""), false);
  // #125: text alone is not enough while calls are left; secondary limits and retry-after still count
  assert.equal(isRateLimited(403, { "x-ratelimit-remaining": "4000" }, "403 Rate Limit Exceeded"), false);
  assert.equal(isRateLimited(403, { "x-ratelimit-remaining": "4000" }, "You have exceeded a secondary rate limit"), true);
  assert.equal(isRateLimited(403, { "x-ratelimit-remaining": "4000", "retry-after": "60" }, "slow down"), true);
  assert.equal(isRateLimited(403, {}, "API rate limit exceeded"), true, "no header: the text decides");
});

test("#167: a secondary limit parks the token for its Retry-after (text or header, 60 s default), never until the hourly reset", async () => {
  assert.equal(secondaryRetrySeconds("GitHub secondary rate limit exceeded. Retry after 26m52s."), 1612);
  assert.equal(secondaryRetrySeconds("secondary rate limit. Retry after 1h2m3s"), 3723);
  assert.equal(secondaryRetrySeconds("Retry after 45s"), 45);
  assert.equal(secondaryRetrySeconds("You have exceeded a secondary rate limit"), 60);
  let off = 0;
  const g = fakeGitHub({ accounts: { P: "alice" } });
  const pool = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: g.fetchImpl, env: { ALLOWED_OWNERS: "alice" }, now: () => Date.now() + off });
  await pool.init();
  const prim = () => pool.stats().sources.find((s) => s.name === "primary");
  const reset = String(Math.floor(Date.now() / 1000) + 1800);
  pool.observe("primary", { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": reset }, 403, "You have exceeded a secondary rate limit");
  let wait = Date.parse(prim().exhausted_until) - Date.now();
  assert.ok(wait >= 58000 && wait <= 61000, `parked about 60 s, not 30 min (got ${wait} ms)`);
  assert.equal(pool.current(), "APPTOKEN", "reserve while parked");
  off = 61000;
  assert.equal(pool.current(), "P", "back on the primary after a minute");
  off = 0;
  // the official server's path: text only, no headers
  pool.observe("primary", {}, 403, "failed to create repository: GitHub secondary rate limit exceeded. Retry after 2m5s.");
  wait = Date.parse(prim().exhausted_until) - Date.now();
  assert.ok(Math.abs(wait - 125000) < 3000, `parked for the text's 2m5s (got ${wait} ms)`);
  assert.equal(prim().remaining, 4000, "calls left are kept: a secondary limit is not exhaustion");
  // real exhaustion still waits for the hourly reset
  pool.observe("primary", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }, 403, "API rate limit exceeded");
  wait = Date.parse(prim().exhausted_until) - Date.now();
  assert.ok(wait > 1700000, "remaining 0 -> until the reset");
});

test("a second PAT of the SAME account is refused as reserve, with the reason", async () => {
  const g = fakeGitHub();
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  const st = await pool.init();
  const b = st.sources.find((s) => s.name === "reserve_pat");
  assert.equal(b.enabled, false);
  assert.match(b.reason, /same GitHub account as MCP_GH_PAT \(alice\).*5,000 calls\/hour per account/);
  assert.equal(st.has_reserve, false);
  assert.equal(JSON.stringify(st).includes("\"P\"") || JSON.stringify(st).includes("\"B\""), false, "no token in stats");
});

test("PAT of another account: used once the primary is down to TOKEN_RESERVE_SWITCH_AT, back after the reset", async () => {
  let t = Date.now();
  const g = fakeGitHub({ accounts: { P: "alice", B: "other" }, remaining: { P: 103 } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {}, now: () => t });
  await pool.init();
  const gh = makeGh("P", (u, i) => pool.fetch(u, i));
  for (let i = 0; i < 3; i++) assert.equal((await gh("GET", "/repos/o/r")).data.by, "P");
  assert.equal((await gh("GET", "/repos/o/r")).data.by, "B", "primary at 100 left -> reserve");
  assert.equal(pool.stats().active, "reserve_pat");
  assert.equal(pool.stats().switches, 1);
  t += 31 * 60000; // primary window reset
  g.remaining.P = 5000;
  assert.equal((await gh("GET", "/repos/o/r")).data.by, "P", "back to the primary");
});

test("rate-limited request is repeated ONCE with the reserve (GitHub did not carry it out); writes too", async () => {
  const g = fakeGitHub({ accounts: { P: "alice", B: "other" }, remaining: { P: 5000 } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  g.remaining.P = 0; // limit hit between /rate_limit refreshes
  const gh = makeGh("P", (u, i) => pool.fetch(u, i));
  const r = await gh("PUT", "/repos/o/r/contents/a.txt", { message: "m", content: "eA==" });
  assert.equal(r.data.by, "B");
  const puts = g.calls.filter((c) => c.method === "PUT");
  assert.deepEqual(puts.map((c) => c.tok), ["P", "B"]);
  assert.equal(pool.stats().retried, 1);
  assert.ok(pool.stats().sources[0].exhausted_until);
});

test("TOKEN_RESERVE_SWITCH_AT=off: never switch; the rate-limit error reaches the caller", async () => {
  const g = fakeGitHub({ accounts: { P: "alice", B: "other" }, remaining: { P: 0 } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: { TOKEN_RESERVE_SWITCH_AT: "off" } });
  await pool.init();
  const gh = makeGh("P", (u, i) => pool.fetch(u, i));
  await assert.rejects(gh("GET", "/repos/o/r"), /GitHub API 403: API rate limit exceeded/);
  assert.equal(pool.stats().switch_at, "off");
});

test("GitHub App: installation found on the allowed owner, token minted, used as reserve; stats never show tokens", async () => {
  const g = fakeGitHub({ accounts: { P: "alice" }, remaining: { P: 50 }, installs: [{ id: 5, account: { login: "someone" } }, { id: 77, account: { login: "Alice" } }] });
  const pool = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: g.fetchImpl, env: { ALLOWED_OWNERS: "alice" } });
  await pool.init();
  const mint = g.calls.find((c) => c.method === "POST");
  assert.equal(mint.u, "/app/installations/77/access_tokens");
  const gh = makeGh("P", (u, i) => pool.fetch(u, i));
  assert.equal((await gh("GET", "/repos/o/r")).data.by, "APPTOKEN", "primary under 100 -> app");
  const st = pool.stats();
  const app = st.sources.find((s) => s.name === "app");
  assert.equal(app.enabled, true);
  assert.match(app.account, /Alice \(installation 77\)/);
  assert.ok(app.token_expires_at);
  assert.equal(JSON.stringify(st).includes("APPTOKEN"), false);
  assert.ok(pool.secrets().includes("APPTOKEN"), "secrets() feeds the scrubbers");
});

test("GitHub App misconfigured: reason shown, no reserve, primary keeps working", async () => {
  const g = fakeGitHub({ installs: [] });
  const p1 = makeTokenPool({ primary: "P", appId: "1", fetchImpl: g.fetchImpl, env: {} });
  await p1.init();
  assert.match(p1.stats().sources.find((s) => s.name === "app").reason, /needs both GH_APP_ID and GH_APP_PRIVATE_KEY/);
  const p2 = makeTokenPool({ primary: "P", appId: "1", appKey: PEM, fetchImpl: g.fetchImpl, env: {} });
  await p2.init();
  assert.match(p2.stats().sources.find((s) => s.name === "app").reason, /not installed on any account/);
  assert.equal(p2.hasReserve(), false);
  assert.equal(p2.current(), "P");
});

test("official tool error 'rate limit': a read is repeated with the reserve, a write is not (note added)", async () => {
  const g = fakeGitHub({ accounts: { P: "alice", B: "other" } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  g.remaining.P = 0; // #125: /rate_limit must confirm the limit
  const seen = [];
  const official = async (url, init) => {
    const tok = init.headers.authorization.replace("Bearer ", "");
    seen.push(tok);
    const text = tok === "P" ? "failed to get repo: GET https://api.github.com/x: 403 API rate limit exceeded for user ID 1." : "ok";
    return J(200, { jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { isError: tok === "P", content: [{ type: "text", text }] } });
  };
  const call = makeCallOfficial(official, pool);
  const read = await call("http://gms/", () => pool.current(), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_file_contents", arguments: {} } });
  assert.deepEqual(seen, ["P", "B"]);
  assert.equal(read.result.isError, false);
  // primary now marked exhausted; a write goes straight to the reserve
  seen.length = 0;
  const w = await call("http://gms/", () => pool.current(), { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_or_update_file", arguments: {} } });
  assert.deepEqual(seen, ["B"]);
  assert.equal(w.result.isError, false);
});

test("gh_run reads the token per call (follows a switch) and scrubs every pool token from the output", async () => {
  const { makeGhCli } = await import("../gh-cli.mjs");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  let current = "ghp_primary_token_123";
  const envs = [];
  const exec = async (args, o) => { assert.equal(o.env.GH_TOKEN,undefined);
    const config=fs.readFileSync(path.join(o.env.GH_CONFIG_DIR,'hosts.yml'),'utf8');
    envs.push(JSON.parse(config.match(/^ +oauth_token: (.+)$/m)[1])); return { code: 0, stdout: "x ghp_primary_token_123 y ghs_app_token_456 z", stderr: "" }; };
  const c = makeGhCli({ token: () => current, secrets: () => ["ghp_primary_token_123", "ghs_app_token_456"],
    env: { ALLOWED_OWNERS: "me", PATH: "/usr/bin:/bin" }, root: fs.mkdtempSync(path.join(os.tmpdir(), "tp-")), exec });
  const r1 = await c.tools.gh_run({ owner: "me", repo: "r", args: ["release", "list"] });
  current = "ghs_app_token_456";
  await c.tools.gh_run({ owner: "me", repo: "r", args: ["release", "list"] });
  assert.deepEqual(envs, ["ghp_primary_token_123", "ghs_app_token_456"]);
  assert.equal(r1.stdout, "x *** y *** z");
});

test("official write refused for rate limit is NOT repeated; caller is told", async () => {
  const g = fakeGitHub({ accounts: { P: "alice", B: "other" } });
  const pool = makeTokenPool({ primary: "P", reservePat: "B", fetchImpl: g.fetchImpl, env: {} });
  await pool.init();
  g.remaining.P = 0; // #125: /rate_limit must confirm the limit
  const seen = [];
  const official = async (url, init) => {
    seen.push(init.headers.authorization.replace("Bearer ", ""));
    return J(200, { jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { isError: true, content: [{ type: "text", text: "403 API rate limit exceeded" }] } });
  };
  const call = makeCallOfficial(official, pool);
  const w = await call("http://gms/", () => pool.current(), { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "push_files", arguments: {} } });
  assert.deepEqual(seen, ["P"]);
  assert.match(w.result.content.at(-1).text, /next call uses the reserve token \(reserve_pat\).*Check whether this write happened/);
});

// #124: App installation tokens cannot call user-scoped endpoints (GET /user = get_me, notifications, stars, gists).
test("user-scoped calls stay on the primary while the reserve is active (if the primary has calls left)", async () => {
  const { isUserScoped } = await import("../token-pool.mjs");
  assert.equal(isUserScoped({ url: "https://api.github.com/user" }), true);
  assert.equal(isUserScoped({ url: "https://api.github.com/user/starred/o/r" }), true);
  assert.equal(isUserScoped({ url: "https://api.github.com/user?x=1" }), true);
  assert.equal(isUserScoped({ url: "/notifications" }), true);
  assert.equal(isUserScoped({ url: "https://api.github.com/gists/abc" }), true);
  assert.equal(isUserScoped({ url: "https://api.github.com/users/octocat" }), false, "another user's profile works with an App token");
  assert.equal(isUserScoped({ url: "https://api.github.com/repos/o/user" }), false);
  assert.equal(isUserScoped({ url: "https://api.github.com/repos/o/r/subscription" }), true, "#274 watching is per user");
  assert.equal(isUserScoped({ url: "https://api.github.com/repos/o/r/subscribers" }), false);
  assert.equal(isUserScoped({ tool: "get_me" }), true);
  assert.equal(isUserScoped({ tool: "get_file_contents" }), false);
  assert.equal(isUserScoped({}), false);

  const g = fakeGitHub({ accounts: { P: "alice" }, remaining: { P: 50 } });
  const pool = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: g.fetchImpl, env: { ALLOWED_OWNERS: "alice" } });
  await pool.init();
  const gh = makeGh("P", (u, i) => pool.fetch(u, i));
  assert.equal((await gh("GET", "/repos/o/r")).data.by, "APPTOKEN", "normal call: reserve");
  assert.equal((await gh("GET", "/user")).data.login, "alice", "get_me path: primary");
  assert.equal(pool.current("get_me"), "P");
  assert.equal(pool.current("list_notifications"), "P");
  assert.equal(pool.current("get_file_contents"), "APPTOKEN");
  assert.equal(pool.current(), "APPTOKEN");
  const st = pool.stats();
  assert.equal(st.active, "app", "routing a user-scoped call does not switch the pool back");
  assert.equal(st.user_scoped_on_primary, 3);
  assert.equal(st.switches, 1);

  // primary completely exhausted: nothing better to do, the reserve is used (GitHub then answers 403 for /user)
  const g2 = fakeGitHub({ accounts: { P: "alice" }, remaining: { P: 0 } });
  const p2 = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: g2.fetchImpl, env: { ALLOWED_OWNERS: "alice" } });
  await p2.init();
  assert.equal(p2.current("get_me"), "APPTOKEN");

  // official tools: the tool name reaches the token function
  const seen = [];
  const official = async (url, init) => { seen.push(init.headers.authorization.replace("Bearer ", "")); return J(200, { jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { content: [{ type: "text", text: "ok" }] } }); };
  const call = makeCallOfficial(official, pool);
  await call("http://gms/", (tool) => pool.current(tool), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_me", arguments: {} } });
  await call("http://gms/", (tool) => pool.current(tool), { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_issues", arguments: {} } });
  assert.deepEqual(seen, ["P", "APPTOKEN"]);
});

// #125: e2e on the forced App reserve: create_repository (POST /user/repos) with the App token answered
// "403 Rate Limit Exceeded" while the App had 7,136 calls left -> the App was marked exhausted for 20 minutes.
test("a 'rate limit' text with calls left is a refusal: no switch; the limit is blamed on the token really used", async () => {
  const g = fakeGitHub({ accounts: { P: "alice" }, remaining: { P: 50 } });
  const pool = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: g.fetchImpl, env: { ALLOWED_OWNERS: "alice" } });
  await pool.init();
  assert.equal(pool.current(), "APPTOKEN");
  assert.equal(pool.current("create_repository"), "P", "repos in the user account need the user token");
  assert.equal(pool.current("fork_repository"), "P");
  for (const t of ["github_support_docs_search", "list_copilot_spaces", "get_copilot_space", "projects_list", "projects_get", "projects_write"]) assert.equal(pool.current(t), "P", t);
  const seen = [];
  let reply = "failed to create: POST https://api.github.com/x: 403 Rate Limit Exceeded []";
  const official = async (url, init) => {
    seen.push(init.headers.authorization.replace("Bearer ", ""));
    return J(200, { jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { isError: true, content: [{ type: "text", text: reply }] } });
  };
  const call = makeCallOfficial(official, pool);
  const w = await call("http://gms/", (t) => pool.current(t), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "push_files", arguments: {} } });
  assert.deepEqual(seen, ["APPTOKEN"]);
  assert.match(w.result.content.at(-1).text, /app token still has \d+ calls left.*refusal.*not switched/);
  let st = pool.stats();
  assert.equal(st.active, "app");
  assert.equal(st.rate_limited, 0);
  assert.equal(st.sources.find((s) => s.name === "app").exhausted_until, null);

  // a user-scoped tool really limited on the PRIMARY: the primary is blamed, the App stays active and usable
  g.remaining.P = 0; reply = "403 API rate limit exceeded for user ID 1.";
  seen.length = 0;
  const r = await call("http://gms/", (t) => pool.current(t), { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_me", arguments: {} } });
  assert.deepEqual(seen, ["P"], "read retry only when the source changed; the App could not do get_me anyway");
  st = pool.stats();
  assert.equal(st.rate_limited, 1);
  assert.notEqual(st.sources.find((s) => s.name === "primary").exhausted_until, null, "primary marked");
  assert.equal(st.sources.find((s) => s.name === "app").exhausted_until, null, "app NOT marked");
  assert.equal(st.active, "app");
  assert.equal(r.result.isError, true);
});

for(const first of ['pin','limited'])test(`idle rollover App zero expires at reset (${first} first)`,async()=>{
  const g=fakeGitHub();let clock=Date.now();
  const pool=makeTokenPool({primary:'P',appId:'999',appKey:PEM,fetchImpl:g.fetchImpl,env:{ALLOWED_OWNERS:'alice'},now:()=>clock});
  await pool.init();const count=g.calls.length;
  const reset=Math.ceil(clock/1000)+60;
  pool.observe('app',{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(reset)},403,'');
  clock=reset*1000-1;
  assert.equal(pool.pinStorageApp(),null);assert.equal(pool.storageAppLimited(),true);
  clock++;
  if(first==='limited')assert.equal(pool.storageAppLimited(),false);
  assert.equal(typeof pool.pinStorageApp(),'function');assert.equal(pool.storageAppLimited(),false);
  assert.equal(g.calls.length,count);
});
test('reset cannot override active App cooldown or token expiry',async()=>{
  const g=fakeGitHub();let clock=Date.now();const start=clock;
  const pool=makeTokenPool({primary:'P',appId:'999',appKey:PEM,fetchImpl:g.fetchImpl,env:{ALLOWED_OWNERS:'alice'},now:()=>clock});
  await pool.init();const count=g.calls.length;
  pool.observe('app',{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(Math.floor(start/1000)+10),'retry-after':'90'},429,'');
  clock=start+20000;assert.equal(pool.pinStorageApp(),null);assert.equal(pool.storageAppLimited(),true);
  clock=start+90000;assert.equal(typeof pool.pinStorageApp(),'function');assert.equal(pool.storageAppLimited(),false);
  pool.observe('app',{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(Math.floor(start/1000)+120)},200,'');
  clock=start+3600001;assert.equal(pool.pinStorageApp(),null);assert.equal(pool.storageAppLimited(),false);
  assert.equal(g.calls.length,count);
});
