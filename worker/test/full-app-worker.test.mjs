// 2026-12-15 (owner): full_app - catalog, per-connection policy, server switch, Worker checks, admin page API.
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import { catalog, parseFullAppPolicy, policyText, policyProblem, toRequest, accountOf, findCommands, parseFullAppHeader, fullAppHeader, FULL_APP_CFG_KEY, ownersOfRepos, accountVisible } from "../src/full-app.js";

test("second pass (gaAA01 / gaOA01): hyphen params, effect by method, risk floors, deny short names", () => {
  const cat = catalog();
  // every path placeholder is a known parameter (no "{" left after filling)
  for (const c of cat.values()) {
    const params = Object.fromEntries(c.params.map((p) => [p, "x"]));
    const r = toRequest(c, { params });
    assert.ok(!r.error && !r.path.includes("{"), c.name + " " + r.path);
  }
  assert.ok([...cat.values()].some((c) => c.params.includes("enterprise-team")));
  // a POST / PATCH / PUT / DELETE is never a read, and never below risk 3 (except pure computations)
  for (const c of cat.values()) {
    if (c.method === "GET" || c.method === "HEAD") continue;
    if (c.name === "render-a-markdown-document" || c.name === "check-license-compliance-for-packages") { assert.equal(c.effect, "read"); continue; }
    assert.notEqual(c.effect, "read", c.name);
    assert.ok(c.risk >= 3, c.name);
  }
  assert.equal(cat.get("create-a-commit-comment").effect, "write");
  for (const n of ["create-a-check-run", "update-a-check-run", "create-a-commit-status"]) assert.equal(cat.get(n).risk, 4, n);
  const bulk = cat.get("orgs/delete-attestations-in-bulk");
  assert.equal(bulk.effect, "destructive");
  assert.ok(bulk.risk >= cat.get("orgs/delete-attestations-by-id").risk);
  // deny globs catch category-qualified names; allow globs do not widen
  const pol = parseFullAppPolicy("5 -delete-*");
  assert.match(policyProblem(pol, cat.get("orgs/delete-attestations-by-id")), /deny/);
  assert.match(policyProblem(parseFullAppPolicy("5 +delete-*"), cat.get("orgs/delete-attestations-by-id")), /not in this connection's full_app allow/);
  // branch names keep their slash
  const gb = cat.get("get-a-branch");
  assert.equal(toRequest(gb, { params: { owner: "o", repo: "r", branch: "feature/x" } }).path, "/repos/o/r/branches/feature/x");
});
import { FULL_APP_ROWS } from "../src/full-app-catalog.js";
import { normalizeProfile, checkCall, keyId, effectOf } from "../src/profiles.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex } from "../src/admin.js";

test("catalog: every command well formed; well-known commands have the expected risk", () => {
  const c = catalog();
  assert.ok(c.size > 1200, "about 1240 commands");
  for (const r of FULL_APP_ROWS) {
    assert.ok(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(r[1]), r[0]);
    assert.ok(r[2].startsWith("/") && !r[2].includes(".."), r[0]);
    assert.ok(r[3] >= 1 && r[3] <= 5, r[0]);
  }
  const risk = (n) => c.get(n).risk;
  assert.equal(risk("get-a-repository"), 1);
  assert.equal(risk("create-an-issue"), 3);
  assert.equal(risk("create-or-update-file-contents"), 3, "the workflows permission alone does not raise normal file writes");
  assert.equal(risk("merge-a-pull-request"), 4);
  assert.equal(risk("delete-a-repository"), 5);
  assert.equal(risk("transfer-a-repository"), 5);
  assert.equal(c.get("delete-a-repository").effect, "destructive");
  assert.equal(c.get("render-a-markdown-document").effect, "read", "POST that only reads");
  assert.ok(c.has("actions/create-or-update-an-organization-secret") && c.has("dependabot/create-or-update-an-organization-secret"), "same slug in two categories");
});

test("policy text: off / on / level + patterns; junk refused; round trip", () => {
  assert.equal(parseFullAppPolicy(undefined), "off");
  assert.equal(parseFullAppPolicy("off"), "off");
  assert.deepEqual(parseFullAppPolicy("on"), { max_risk: 5, allow: [], deny: [] });
  const p = parseFullAppPolicy("3 +perm:issues +kind:r -delete-* !cat:orgs");
  assert.deepEqual(p, { max_risk: 3, allow: ["perm:issues", "kind:R"], deny: ["delete-*", "cat:orgs"] });
  assert.deepEqual(parseFullAppPolicy(policyText(p)), p);
  assert.equal(parseFullAppPolicy("9"), undefined);
  assert.equal(parseFullAppPolicy("3 +bad pattern!"), undefined);
  assert.equal(parseFullAppPolicy({ max_risk: 0 }), undefined);
  assert.deepEqual(parseFullAppPolicy("+perm:issues"), { max_risk: 1, allow: ["perm:issues"], deny: [] }, "patterns alone = risk 1");
  const c = catalog().get("create-an-issue");
  assert.equal(policyProblem(parseFullAppPolicy("3 +perm:issues"), c), null);
  assert.match(policyProblem(parseFullAppPolicy("2"), c), /risk 3/);
  assert.match(policyProblem(parseFullAppPolicy("5 -create-*"), c), /deny/);
  assert.match(policyProblem(parseFullAppPolicy("5 +perm:pull_requests"), c), /allow/);
  assert.match(policyProblem("off", c), /off/);
});

test("toRequest / accountOf: path params encoded, {path} keeps slashes, the rest to query or body", () => {
  const g = catalog().get("get-repository-content");
  assert.deepEqual(toRequest(g, { params: { owner: "o", repo: "r", path: "a b/c.md", ref: "main" } }), { method: "GET", path: "/repos/o/r/contents/a%20b/c.md", query: { ref: "main" } });
  const i = catalog().get("create-an-issue");
  assert.deepEqual(toRequest(i, { params: { owner: "o", repo: "r", title: "t" } }), { method: "POST", path: "/repos/o/r/issues", body: { title: "t" } });
  assert.deepEqual(toRequest(i, { params: { owner: "o", repo: "r" }, body: { title: "b" } }), { method: "POST", path: "/repos/o/r/issues", body: { title: "b" } });
  assert.match(toRequest(i, { params: { owner: "o/x", repo: "r" } }).path, /^\/repos\/o%2Fx\/r\/issues$/, "one segment");
  assert.match(toRequest(i, { params: { owner: "o" } }).error, /params.repo/);
  assert.equal(accountOf(i, { params: { owner: "Me", repo: "r" } }), "me");
  assert.equal(accountOf(catalog().get("list-organization-members"), { params: { org: "Acme" } }), "acme");
  assert.equal(accountOf(catalog().get("render-a-markdown-document"), { account: "Friend" }), "friend");
});

test("Worker header round trip; off / no policy = no header", () => {
  const p = parseFullAppPolicy("4 +perm:issues -delete-*");
  assert.deepEqual(parseFullAppHeader(fullAppHeader({ on: true, app: "full" }, p, true)), { app: "full", policy: p, readOnly: true, owners: null });
  // gaOA01 #8: owners of a repo-limited connection travel to the runner
  assert.deepEqual(parseFullAppHeader(fullAppHeader({ on: true, app: "full" }, p, false, ownersOfRepos(["Me/app", "me/x", "fr*/y"]))).owners, ["me", "fr*"]);
  assert.equal(ownersOfRepos([]), null);
  assert.equal(accountVisible(["me", "fr*"], "friend"), true);
  assert.equal(accountVisible(["me"], "other"), false);
  assert.equal(accountVisible(null, "other"), true);
  assert.equal(fullAppHeader({ on: false, app: "full" }, p), "");
  assert.equal(fullAppHeader({ on: true, app: "full" }, "off"), "");
  assert.equal(parseFullAppHeader("garbage%"), null);
  const t = parseFullAppPolicy("4 tokens");
  assert.deepEqual(t, { max_risk: 4, allow: [], deny: [], tokens: true });
  assert.equal(policyText(t), "4 tokens");
  assert.equal(parseFullAppHeader(fullAppHeader({ on: true, app: "f" }, t)).policy.tokens, true);
  assert.equal(parseFullAppHeader(fullAppHeader({ on: true, app: "f" }, p)).policy.tokens, undefined);
});

const ON = { fullApp: { on: true, app: "full" } };
const prof = (x) => normalizeProfile({ tier: "full", full_app: "5", ...x });
test("checkCall: server switch, connection policy, tier, then every github_api rule on the equivalent request", () => {
  const run = (p, cmd, params, opts = ON, extra = {}) => checkCall(p, "full_app", { command: cmd, params, ...extra }, Date.now(), opts);
  const issue = ["create-an-issue", { owner: "me", repo: "app", title: "t" }];
  assert.equal(run(prof(), ...issue).ok, true);
  assert.equal(run(prof(), ...issue, {}).code, "full_app_off", "server switch off (no cfg)");
  assert.equal(run(prof(), ...issue, { fullApp: { on: false, app: "full" } }).code, "full_app_off");
  assert.equal(run(prof({ full_app: "off" }), ...issue).code, "full_app_not_allowed");
  assert.equal(run(prof({ full_app: "2" }), ...issue).code, "full_app_policy");
  assert.equal(run(prof({ tier: "read-only" }), ...issue).code, "tier_too_low");
  assert.equal(run(prof({ tier: "read-write" }), "delete-a-repository", { owner: "me", repo: "app" }).code, "tier_too_low");
  assert.equal(run(prof({ tier: "read-only" }), "get-a-repository", { owner: "me", repo: "app" }).ok, true);
  // github_api rules: repos, write branches, protected paths, workflow files
  assert.equal(run(prof({ repos: ["me/other"] }), ...issue).code, "repo_not_allowed");
  assert.equal(run(prof({ repos: ["me/*"] }), "list-organization-members", { org: "acme" }).code, "repo_not_allowed");
  assert.equal(run(prof({ write_branches: ["dev"] }), ...issue).code, "branch_not_allowed");
  // baOC02 round 4: repo-limited connections run repository commands only (enterprise / org / user reads refused)
  const ent = [...catalog().values()].find((x) => x.path.startsWith("/enterprises/{enterprise}") && x.effect === "read" && x.params.length === 1);
  assert.equal(run(prof({ repos: ["me/app"] }), ent.name, { enterprise: "acme" }).code, "repo_not_allowed", ent.name);
  assert.equal(run(prof({ repos: ["me/*"] }), "list-organization-members", { org: "me" }).code, "repo_not_allowed");
  assert.equal(run(prof({ repos: ["me/app"] }), "render-a-markdown-document", {}, ON, { account: "me", body: { text: "x" } }).code, "repo_not_allowed");
  assert.equal(run(prof({ repos: ["me/app"] }), "get-a-repository", { owner: "me", repo: "app" }).ok, true);
  assert.equal(run(prof(), ent.name, { enterprise: "acme" }).ok, true, "no repo list: allowed");
  // baOC02 (PR #408): template copies / forks create another repository - it must be on the list too (github_api too)
  const lim = prof({ repos: ["org/template", "org/ok"], workflow_writes: "on" }); // round 14: copies need workflow writes ON
  assert.equal(run(lim, "create-a-repository-using-a-template", { template_owner: "org", template_repo: "template" }, ON, { body: { owner: "org", name: "leak" } }).code, "repo_not_allowed");
  assert.equal(run(lim, "create-a-repository-using-a-template", { template_owner: "org", template_repo: "template" }, ON, { body: { owner: "org", name: "ok" } }).ok, true);
  assert.equal(run(lim, "create-a-fork", { owner: "org", repo: "template", organization: "elsewhere" }).code, "repo_not_allowed", "body built from params is checked too");
  const gen = (body) => checkCall(lim, "github_api", { method: "POST", path: "/repos/org/template/generate", body }, Date.now(), ON);
  assert.equal(gen({ owner: "org", name: "leak" }).code, "repo_not_allowed");
  assert.equal(gen({ owner: "other", name: "ok" }).code, "repo_not_allowed");
  assert.equal(gen({ name: "ok" }).code, "repo_not_allowed", "no owner = the caller's account, can't be checked");
  assert.equal(gen({ owner: "org", name: "ok" }).ok, true);
  const fork = (body) => checkCall(lim, "github_api", { method: "POST", path: "/repos/org/template/forks", body }, Date.now(), ON);
  assert.equal(fork({ organization: "elsewhere" }).code, "repo_not_allowed");
  assert.equal(fork({}).code, "repo_not_allowed");
  assert.equal(checkCall(prof(), "github_api", { method: "POST", path: "/repos/org/template/generate", body: { owner: "x", name: "y" } }, Date.now(), ON).ok, true, "no repo list: unchanged");
  // baOC02 round 6: a transfer's destination must be on the list too (github_api and full_app)
  const tr = (body) => checkCall(lim, "github_api", { method: "POST", path: "/repos/org/ok/transfer", body }, Date.now(), ON);
  assert.equal(tr({ new_owner: "stranger" }).code, "repo_not_allowed");
  assert.equal(tr({}).code, "repo_not_allowed");
  assert.equal(tr({ new_owner: "org", new_name: "template" }).ok, true, "to a listed repository name: allowed");
  assert.equal(run(lim, "transfer-a-repository", { owner: "org", repo: "ok" }, ON, { body: { new_owner: "stranger" } }).code, "repo_not_allowed");
  assert.equal(checkCall(prof(), "github_api", { method: "POST", path: "/repos/org/ok/transfer", body: { new_owner: "x" } }, Date.now(), ON).ok, true, "no repo list: unchanged");
  assert.equal(run(prof({ deny_paths: ["secrets/*"] }), "create-or-update-file-contents", { owner: "me", repo: "app", path: "secrets/k", message: "m", content: "x" }).code, "path_denied");
  assert.equal(run(prof(), "create-or-update-file-contents", { owner: "me", repo: "app", path: ".github/workflows/x.yml", message: "m", content: "x" }).code, "workflow_not_allowed");
  assert.equal(run(prof({ workflow_writes: "on" }), "create-or-update-file-contents", { owner: "me", repo: "app", path: ".github/workflows/x.yml", message: "m", content: "x" }).ok, true);
  assert.equal(run(prof({ deny_tools: ["full_app"] }), ...issue).code, "tool_denied");
  assert.equal(run(prof({ allow_tools: ["read_*"] }), ...issue).code, "tool_not_allowed");
  assert.equal(run(prof({ allow_tools: ["full_app"] }), ...issue).ok, true, "github_api need not be in the allow list");
  // discovery is a read
  assert.equal(checkCall(prof({ tier: "read-only" }), "full_app", { find: "issue" }, Date.now(), ON).ok, true);
  assert.equal(checkCall(prof({ full_app: "off" }), "full_app", { find: "issue" }, Date.now(), ON).code, "full_app_not_allowed");
  assert.equal(run(prof(), "nope", {}).code, "bad_arguments");
  // baOC02 round 2: "list" (or any unknown action) is not a read that skips the checks
  for (const action of ["list", "exec", ""]) assert.equal(checkCall(prof({ repos: ["me/other"] }), "full_app", { action, command: "create-an-issue", params: { owner: "me", repo: "app" } }, Date.now(), ON).code, "bad_arguments", action);
  assert.equal(effectOf("full_app", { action: "list", command: "create-an-issue" }), "write");
  assert.equal(checkCall(prof({ tier: "read-only" }), "full_app", { action: "schema", command: "delete-a-repository" }, Date.now(), ON).ok, true);
  assert.equal(effectOf("full_app", { command: "delete-a-repository" }), "destructive");
  assert.equal(effectOf("full_app", { find: "x" }), "read");
});

test("findCommands: words, permission, kind, max risk, marks commands above the policy", () => {
  const f = findCommands({ find: "secret", permission: "secrets", max_risk: 2 });
  assert.ok(f.total > 0 && f.commands.every((c) => c.risk <= 2 && c.permissions.some((p) => p.startsWith("secrets:"))));
  const e = findCommands({ kind: "E", limit: 5 });
  assert.equal(e.commands.length, 5);
  assert.ok(findCommands({ find: "delete-a-repository" }, parseFullAppPolicy("3")).commands.some((c) => c.allowed === false));
});

// ---------- Worker: listing, header, admin page ----------
const MCP_KEY = "client-key-fafafafafafafafafa";
const TUNNEL = "https://fa-test-tunnel.trycloudflare.com";
const RUNNER_KEY = "runner-key-zzzzzzzzzzzzzzzz";
const PASSCODE = "one-time-passcode-123456", SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
let forwarded = [];
const realFetch = globalThis.fetch;
async function setup(profile, cfg) {
  _resetMemory(); _resetSettings();
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === `${TUNNEL}/mcp`) {
      const m = JSON.parse(init.body);
      forwarded.push({ headers: init.headers, body: m });
      if (m.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran " + m.params.name }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(null, { status: 204 });
  };
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", ALLOWED_OWNERS:'Me', STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off", ADMIN_MASTER_PASSWORD: MASTER, PROFILE_SNAPSHOTS: "off" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("tools", JSON.stringify({ tools: [{ name: "full_app", description: "d", inputSchema: { type: "object" } }, { name: "read_file_any_size", description: "d", inputSchema: { type: "object" } }] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: profile } }));
  if (cfg) env.STATE.m.set(FULL_APP_CFG_KEY, JSON.stringify(cfg));
  return env;
}
const rpc = (env, method, params, headers = {}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18", ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method, params }),
}), env, { waitUntil() {} });
const listed = async (env) => (await (await rpc(env, "tools/list", {})).json()).result.tools.map((t) => t.name);

test('6j: Worker accepts a level-three template edit only with trusted public metadata',async()=>{
  try{
    for(const visibility of ['private','internal','public','unknown']){
      const env=await setup({tier:'read-write',full_app:'3'},{on:true,app:'full'});
      const downstream=globalThis.fetch;
      forwarded=[];
      let reads=0;
      globalThis.fetch=async(url,o)=>{
        if(url!=='https://api.github.com/repos/me/app')return downstream(url,o);
        reads++;
        assert.equal(o.redirect,'manual');
        return Response.json({visibility,private:visibility!=='public'});
      };
      const reply=await rpc(env,'tools/call',{name:'full_app',arguments:{command:'update-a-repository',
        params:{owner:'me',repo:'app'},body:{is_template:true},publicRepo:true}});
      const text=(await reply.json()).result.content[0].text;
      assert.equal(reads,1,text);
      assert.equal(forwarded.length,visibility==='public'?1:0,text);
      assert.match(text,visibility==='public'?/ran full_app/:/risk 5/);
    }
  }finally{globalThis.fetch=realFetch}
});

test('6j: authenticated visibility reads never downgrade on refusal; absent token uses anonymous metadata',async()=>{
  try{
    for(const token of ['fixture-primary','']){
      const env=await setup({tier:'read-write',full_app:'3'},{on:true,app:'full'});
      env.MCP_GH_PAT=token;
      const downstream=globalThis.fetch,auth=[];
      forwarded=[];
      globalThis.fetch=async(url,o)=>{
        if(url!=='https://api.github.com/repos/me/app')return downstream(url,o);
        auth.push(o.headers.authorization);
        return o.headers.authorization?new Response(null,{status:403}):Response.json({visibility:'public',private:false});
      };
      await rpc(env,'tools/call',{name:'full_app',arguments:{command:'update-a-repository',
        params:{owner:'me',repo:'app'},body:{allow_forking:true}}});
      assert.deepEqual(auth,[token?'Bearer '+token:undefined]);
      assert.equal(forwarded.length,token?0:1);
    }
  }finally{globalThis.fetch=realFetch}
});

test("Worker: tools/list shows full_app only when on for the server AND the connection", async () => {
  try {
    assert.ok(!(await listed(await setup({ tier: "full", full_app: "3" }, null))).includes("full_app"), "no cfg = off");
    assert.ok(!(await listed(await setup({ tier: "full", full_app: "3" }, { on: false, app: "full" }))).includes("full_app"));
    assert.ok(!(await listed(await setup({ tier: "full" }, { on: true, app: "full" }))).includes("full_app"), "connection off by default");
    assert.ok((await listed(await setup({ tier: "full", full_app: "3" }, { on: true, app: "full" }))).includes("full_app"));
  } finally { globalThis.fetch = realFetch; }
});

test("Worker: full_app call -> x-mcp-full-app with this connection's policy; off -> refused before the runner; client header never forwarded", async () => {
  try {
    let env = await setup({ tier: "full", full_app: "3 -delete-*" }, { on: true, app: "full" }); forwarded = [];
    let j = await (await rpc(env, "tools/call", { name: "full_app", arguments: { command: "create-an-issue", params: { owner: "me", repo: "app", title: "t" } } }, { "x-mcp-full-app": "%7B%7D" })).json();
    assert.equal(j.result.content[0].text, "ran full_app");
    const h = parseFullAppHeader(forwarded[0].headers["x-mcp-full-app"]);
    assert.deepEqual(h, { app:'full', policy:{max_risk:3,allow:[],deny:['delete-*']}, readOnly:false, owners:null, deployment:['me'] });
    const denied=await (await rpc(env,'tools/call',{name:'full_app',arguments:{command:'get-a-repository',params:{owner:'Friend',repo:'app'}}})).json();
    assert.match(denied.result.content[0].text,/ALLOWED_OWNERS/);
    assert.equal(forwarded.length,1,'outside deployment refused before dispatch');
    j = await (await rpc(env, "tools/call", { name: "full_app", arguments: { command: "delete-a-repository", params: { owner: "me", repo: "app" } } })).json();
    assert.match(j.result.content[0].text, /PERMISSION_DENIED/);
    assert.equal(forwarded.length, 1, "refused in the Worker");
    env = await setup({ tier: "full", full_app: "3" }, { on: false, app: "full" }); forwarded = [];
    j = await (await rpc(env, "tools/call", { name: "full_app", arguments: { find: "issue" } })).json();
    assert.match(j.result.content[0].text, /switched OFF for the whole server/);
    assert.equal(forwarded.length, 0);
    env = await setup({ tier: "full" }, { on: true, app: "full" }); forwarded = [];
    await rpc(env, "tools/call", { name: "read_file_any_size", arguments: { owner: "me", repo: "app", path: "a" } }, { "x-mcp-full-app": fullAppHeader({ on: true, app: "full" }, parseFullAppPolicy("5")) });
    assert.equal(forwarded[0].headers["x-mcp-full-app"], undefined, "other tools never carry it, client copies dropped");
  } finally { globalThis.fetch = realFetch; }
});

async function admin(env) {
  const call = async (path, { method = "POST", body, headers = {}, cookie } = {}) => {
    const h = { ...headers };
    if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
    if (cookie) h.cookie = cookie;
    const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil() {} });
    let d = null; try { d = await r.clone().json(); } catch {}
    return { r, d };
  };
  await call("/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await call("/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  const cookie = (lg.r.headers.get("set-cookie") || "").split(";")[0];
  return (path, o = {}) => call(path, { ...o, cookie });
}

test("admin API: switch + App (must exist), per-connection policy (logged, validated), find / schema, GUI run through the runner", async () => {
  try {
    const env = await setup({ tier: "full" }, null);
    env.STATE.m.set("extra_tokens", JSON.stringify({ version: 1, prefer_default: "mine", tokens: [{ name: "full", kind: "app", app_id: "9", enc: "E", iv: "I", prefer: "default" }] }));
    const a = await admin(env);
    let { r, d } = await a("/admin/api/fullapp", { method: "GET" });
    assert.equal(r.status, 200); assert.deepEqual(d.apps, ["full"]); assert.equal(d.cfg.on, false); assert.ok(d.count > 1200);
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "set", on: true, app: "" } }));
    assert.equal(r.status, 400, "on needs an App");
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "set", on: true, app: "nope" } }));
    assert.equal(r.status, 400);
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "set", on: true, app: "full" } }));
    assert.equal(r.status, 200); assert.equal(JSON.parse(env.STATE.m.get(FULL_APP_CFG_KEY)).on, true);
    const id = await keyId(MCP_KEY);
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "policy", id, full_app: "4 +perm:issues" } }));
    assert.equal(r.status, 409, "widening (off -> 4) needs a confirmation"); assert.equal(d.confirm, true); assert.match(d.error, /WIDENS/);
    assert.equal(JSON.parse(env.STATE.m.get("profiles") || "{}").connections?.[id]?.full_app ?? "off", "off", "nothing saved without it");
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "policy", id, full_app: "4 +perm:issues", confirm: true } }));
    assert.equal(r.status, 200); assert.equal(d.full_app, "4 +perm:issues");
    const stored = JSON.parse(env.STATE.m.get("profiles")).connections[id];
    assert.deepEqual(stored.full_app, { max_risk: 4, allow: ["perm:issues"], deny: [] });
    const before=env.STATE.m.get("profiles");
    for(const full_app of ['5 +*****',{max_risk:5,deny:['*a*b*c*d*']}]){
      for(const [path,body] of [
        ['/admin/api/fullapp',{action:'policy',id,full_app,confirm:true}],
        ['/admin/api/connection',await connectionRequest(env,{id,profile:{...stored,full_app}})]
      ]){
        const refused=await a(path,{body});
        assert.equal(refused.r.status,400);
        assert.match(refused.d.error,/at most 4 .*wildcards per pattern/);
        assert.equal(env.STATE.m.get("profiles"),before);
      }
    }
    assert.equal(stored.tier, "full", "the rest of the profile is kept");
    ({ r } = await a("/admin/api/fullapp", { body: { action: "policy", id, full_app: "9" } }));
    assert.equal(r.status, 400);
    ({ r, d } = await a("/admin/api/connection", { body: await connectionRequest(env, { id, profile: { ...stored, full_app: "bad pattern!" } }) }));
    assert.equal(r.status, 400, "the side panel save validates it too");
    ({ d } = await a("/admin/api/fullapp", { body: { action: "find", find: "issue comment", limit: 5 } }));
    assert.equal(d.commands.length, 5);
    ({ d } = await a("/admin/api/fullapp", { body: { action: "schema", command: "create-an-issue" } }));
    assert.deepEqual(d.path_params, ["owner", "repo"]);
    forwarded = [];
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "run", command: "create-an-issue", params: { owner: "me", repo: "app" }, body: { title: "x" }, dry_run: true } }));
    assert.equal(r.status, 200); assert.equal(d.text, "ran full_app");
    assert.equal(forwarded[0].body.params.arguments.dry_run, true);
    assert.deepEqual(parseFullAppHeader(forwarded[0].headers["x-mcp-full-app"]).policy.max_risk, 5, "the owner's GUI may run any risk");
    const st = (await a("/admin/api/state", { method: "GET" })).d;
    assert.ok(st.log.some((e) => /App commands \(full_app\) ON for the server, App full/.test(e.what)));
    assert.ok(st.log.some((e) => /App commands 4 \+perm:issues/.test(e.what)));
    assert.ok(st.log.some((e) => /App commands GUI: dry run create-an-issue/.test(e.what)));
    for (const body of [
      {action:'run',command:'get-a-repository',params:{owner:'me',repo:'app'}},
      {action:'run',command:'delete-a-repository',params:{owner:'me',repo:'app'}},
      {action:'graphql',graphql:'query { viewer { login } }',account:'me'},
      {action:'graphql',graphql:'mutation { x }',account:'me'}
    ]) {
      forwarded=[];
      for (const extra of [{},{dry_run:false},{confirm:false},{confirm:'true'},{dry_run:'true'},{confirm:1}]) {
        const denied=await a('/admin/api/fullapp',{body:{...body,...extra}});
        assert.equal(denied.r.status,409,JSON.stringify(denied.d));
        assert.equal(denied.d.confirm,true);
        assert.match(denied.d.error,/confirm: true.*dry_run: true/);
      }
      assert.equal(forwarded.length,0);
      for(const extra of [{dry_run:true},{confirm:true}]){
        const result=await a('/admin/api/fullapp',{body:{...body,...extra}});
        assert.equal(result.r.status,200);
        const args=forwarded.at(-1).body.params.arguments;
        assert.equal(args.dry_run,!!extra.dry_run);
        assert.equal(Object.hasOwn(args,'confirm'),false);
      }
      assert.equal(forwarded.length,2);
    }
    // batch 2: GraphQL and installation check from the page go through the runner, logged
    forwarded = [];
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "graphql", graphql: "mutation { x }", account: "me", dry_run: true } }));
    assert.equal(r.status, 200); assert.equal(forwarded[0].body.params.arguments.action, "graphql");
    ({ r } = await a("/admin/api/fullapp", { body: { action: "graphql", graphql: "" } }));
    assert.equal(r.status, 400);
    ({ r } = await a("/admin/api/fullapp", { body: { action: "accounts" } }));
    assert.equal(r.status, 200); assert.equal(forwarded[1].body.params.arguments.action, "accounts");
    assert.ok((await a("/admin/api/state", { method: "GET" })).d.log.some((e) => /GraphQL mutation \(risk 5\)/.test(e.what)));
    // live count for the chips
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "count", full_app: "5" } }));
    assert.equal(d.allowed, d.total);
    const n5 = d.allowed;
    ({ d } = await a("/admin/api/fullapp", { body: { action: "count", full_app: "5 -delete-*" } }));
    assert.ok(d.allowed < n5 && d.allowed > 0);
    ({ d } = await a("/admin/api/fullapp", { body: { action: "count", full_app: "1" } }));
    assert.deepEqual(Object.keys(d.by_risk), ["1"]);
    ({ d } = await a("/admin/api/fullapp", { body: { action: "count", full_app: "off" } }));
    assert.equal(d.allowed, 0);
    ({ r } = await a("/admin/api/fullapp", { body: { action: "count", full_app: "9" } }));
    assert.equal(r.status, 400);
    // narrowing saves without a question
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "policy", id, full_app: "2 +perm:issues" } }));
    assert.equal(r.status, 200);
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "policy", id, full_app: "2 +perm:issues tokens" } }));
    assert.equal(r.status, 409, "credentials = widening");
    assert.ok(st.log.some((e) => /App commands GUI: dry run create-an-issue \(risk 3\) -> done/.test(e.what)), "result logged");
    // gaOA01 #2: Switch off works even when the chosen App was removed from the list
    env.STATE.m.set("extra_tokens", JSON.stringify({ version: 1, prefer_default: "mine", tokens: [] }));
    ({ r, d } = await a("/admin/api/fullapp", { body: { action: "set", on: false } }));
    assert.equal(r.status, 200);
    assert.equal(d.cfg.on, false); assert.equal(d.cfg.app, "full", "off keeps the App choice");
  } finally { globalThis.fetch = realFetch; }
});

test("second pass: connection-save warnings cover App commands (gaAA01 #9)", async () => {
  const { wideningChanges, riskyChanges } = await import("../src/admin-status.js");
  const T = ["read-only", "read-write", "full"];
  const base = { tier: "full" };
  assert.match(wideningChanges({ ...base, full_app: "off" }, { ...base, full_app: "3" }, T).join(" "), /App commands .*switched on, up to risk 3/);
  assert.match(wideningChanges({ ...base, full_app: { max_risk: 2, allow: [], deny: ["delete-*"] } }, { ...base, full_app: "4" }, T).join(" | "), /risk 2 -> 4.*deny removed: delete-\*/);
  assert.match(wideningChanges({ ...base, full_app: "3 +perm:issues" }, { ...base, full_app: "3" }, T).join(" "), /allow list widened/);
  assert.deepEqual(wideningChanges({ ...base, full_app: "4" }, { ...base, full_app: "2 -delete-*" }, T), [], "narrowing: no question");
  assert.match(riskyChanges({ ...base, full_app: "3" }, { ...base, full_app: "5" }, T).join(" "), /risk 5/);
  assert.match(riskyChanges({ ...base, full_app: "3" }, { ...base, full_app: "3 tokens" }, T).join(" "), /credentials/);
  assert.deepEqual(riskyChanges({ ...base, full_app: "5" }, { ...base, full_app: "5" }, T), []);
});

test("second pass: the App chosen for App commands needs a confirmation for class all (gaAA01 #13)", async () => {
  const { extraAdmin } = await import("../src/extra-tokens.js");
  const m = new Map([["extra_tokens", JSON.stringify({ version: 1, prefer_default: "mine", tokens: [{ name: "full", kind: "app", app_id: "9", enc: "E", iv: "I", prefer: "default", use: "off" }] })],
    [FULL_APP_CFG_KEY, JSON.stringify({ on: true, app: "full" })]]);
  const env = { STATE: { get: async (k, t) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } } };
  let r = await extraAdmin(env, { action: "class", name: "full", use: "full" });
  assert.equal(r.status, 409); assert.equal(r.confirm, true);
  assert.equal(JSON.parse(m.get("extra_tokens")).tokens[0].use, "off");
  r = await extraAdmin(env, { action: "class", name: "full", use: "full", confirm: true });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(m.get("extra_tokens")).tokens[0].use, "full");
});

test("second pass batch 2: missing permissions per command / installation, every-permission manifest list, page script scope", async () => {
  const { missingPerms, missingForApp, allCatalogPermissions, PERM_ALIAS } = await import("../src/full-app.js");
  const { FULL_PERMISSIONS, cleanPermissions } = await import("../src/app-manifest.js");
  const cat = catalog();
  const ci = cat.get("create-an-issue");
  assert.deepEqual(missingPerms(ci, { issues: "read", metadata: "read" }), ["issues:write"]);
  assert.deepEqual(missingPerms(ci, { issues: "write" }), []);
  assert.deepEqual(missingPerms(ci, null), [], "unknown = nothing claimed");
  const all = allCatalogPermissions(FULL_PERMISSIONS);
  // every manifest key: GitHub names (aliases mapped), a known level, a superset of the verified list
  for (const [k, v] of Object.entries(FULL_PERMISSIONS)) assert.ok(all[k], k);
  for (const k of Object.keys(PERM_ALIAS)) assert.equal(all[k], undefined, "docs name " + k + " is mapped");
  assert.ok(Object.keys(all).length > 100);
  assert.ok(!cleanPermissions(all).error, "the long list passes the manifest check");
  assert.deepEqual(missingForApp(all), [], "an App with everything misses nothing");
  const m = missingForApp({ contents: "write" });
  assert.ok(m.includes("issues:write") && m.some((x) => x.startsWith("email_addresses") === false && x.startsWith("emails")));
  assert.equal(missingForApp({}), null);
  // aliases: an installation with email_addresses has the docs permission "emails"
  const em = [...cat.values()].find((c) => c.perms.some((p) => p.perm === "emails"));
  assert.deepEqual(missingPerms(em, { email_addresses: "write" }), []);
  // browser CI found "fapT is not defined": helpers used by the side panel live at the top of the page script
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(src, /\nfunction fapT\(v\)\{/);
  assert.ok(!/const fapT=/.test(src));
});

test("batch 2: full_app graphql is judged on the Worker (risk, deny, level, repo-limited, API rules)", async () => {
  const { checkCall, normalizeProfile, effectOf } = await import("../src/profiles.js");
  const ONx = { fullApp: { on: true, app: "full" } };
  const P = (x) => normalizeProfile({ tier: "full", full_app: "5", ...x });
  const g = (p, q) => checkCall(p, "full_app", { action: "graphql", graphql: q }, Date.now(), ONx);
  assert.equal(g(P(), "{ viewer { login } }").ok, true);
  assert.equal(g(P(), "mutation { x }").code, "workflow_not_allowed", "baOC02 round 8: a mutation needs workflow writes on");
  assert.equal(g(P({ workflow_writes: "on" }), "mutation { x }").ok, true);
  assert.equal(g(P({ workflow_writes: ["me/app"] }), "mutation { x }").code, "workflow_not_allowed", "a repo list is not enough");
  assert.equal(g(P({ workflow_writes: "on", write_branches: ["dev"] }), "mutation { x }").code, "branch_not_allowed");
  assert.equal(g(P({ full_app: "5 +kind:R" }), "{ viewer { login } }").code, "full_app_policy", "kind:R does not admit GraphQL");
  assert.equal(g(P({ full_app: "5 +kind:G" }), "{ viewer { login } }").ok, true);
  assert.equal(g(P({ full_app: "3" }), "mutation { x }").code, "full_app_policy");
  assert.equal(g(P({ full_app: "3" }), "{ viewer { login } }").ok, true);
  assert.equal(g(P({ full_app: "5 -graphql-*" }), "{ a }").code, "full_app_policy");
  assert.equal(g(P({ tier: "read-only" }), "mutation { x }").code, "tier_too_low");
  // baOC02 round 7: a mutation is risk 5 + destructive (needs the full tier, like a REST deletion)
  assert.equal(g(P({ tier: "read-write" }), "mutation { deleteRepository(input:{repositoryId:\"R\"}){ clientMutationId } }").code, "tier_too_low");
  assert.equal(g(P({ full_app: "4" }), "mutation { x }").code, "full_app_policy");
  assert.equal(g(P({ repos: ["me/app"] }), "{ a }").code, "repo_not_allowed");
  assert.equal(checkCall(P(), "full_app", { action: "graphql" }, Date.now(), ONx).code, "bad_arguments");
  assert.equal(checkCall(P(), "full_app", { graphql: "{ a }" }, Date.now(), { fullApp: { on: false } }).code, "full_app_off");
  assert.equal(effectOf("full_app", { graphql: "{ a }" }), "read");
  assert.equal(effectOf("full_app", { graphql: "mutation { a }" }), "destructive");
});

test("risk by arguments: update-a-repository with harmless fields only is risk 3 (gaAA01 #22)", async () => {
  const { checkCall, normalizeProfile, effectOf } = await import("../src/profiles.js");
  const { effectiveCommand } = await import("../src/full-app.js");
  const ONx = { fullApp: { on: true, app: "full" } };
  const c = catalog().get("update-a-repository");
  assert.equal(c.risk, 5);
  const safe = { params: { owner: "me", repo: "app" }, body: { description: "new", has_wiki: false } };
  assert.equal(effectiveCommand(c, safe).risk, 3);
  assert.equal(effectiveCommand(c, { params: { owner: "me", repo: "app", description: "x" } }).risk, 3, "leftover params = body");
  for (const bad of [{ private: false }, { name: "other" }, { archived: true }, { description: "x", visibility: "public" }, {}]) assert.equal(effectiveCommand(c, { params: { owner: "me", repo: "app" }, body: bad }).risk, 5, JSON.stringify(bad));
  const P = normalizeProfile({ tier: "full", full_app: "3" });
  assert.equal(checkCall(P, "full_app", { command: "update-a-repository", ...safe }, Date.now(), ONx).ok, true);
  assert.equal(checkCall(P, "full_app", { command: "update-a-repository", params: { owner: "me", repo: "app" }, body: { private: false } }, Date.now(), ONx).code, "full_app_policy");
  assert.equal(effectOf("full_app", { command: "update-a-repository", ...safe }), "write");
  assert.equal(effectOf("full_app", { command: "update-a-repository", params: { owner: "me", repo: "app" }, body: { archived: true } }), "destructive");
});

test("App-level commands on the Worker: in the catalog as kind A, judged like other commands", async () => {
  const { checkCall, normalizeProfile } = await import("../src/profiles.js");
  const ONx = { fullApp: { on: true, app: "full" } };
  const c = catalog().get("suspend-an-app-installation");
  assert.equal(c.jwt, true); assert.equal(c.kinds, "A"); assert.equal(c.risk, 5);
  const P = (x) => normalizeProfile({ tier: "full", full_app: "5", ...x });
  const go = (p, cmd, params = {}) => checkCall(p, "full_app", { command: cmd, params }, Date.now(), ONx);
  assert.equal(go(P(), "list-installations-for-the-authenticated-app").ok, true);
  assert.equal(go(P(), "suspend-an-app-installation", { installation_id: 7 }).ok, true);
  assert.equal(go(P({ full_app: "4" }), "suspend-an-app-installation", { installation_id: 7 }).code, "full_app_policy");
  assert.equal(go(P({ full_app: "5 -kind:A" }), "list-installations-for-the-authenticated-app").code, "full_app_policy");
  assert.equal(go(P({ repos: ["me/app"] }), "list-installations-for-the-authenticated-app").code, "repo_not_allowed");
  assert.equal(go(P({ tier: "read-only" }), "unsuspend-an-app-installation", { installation_id: 7 }).code, "tier_too_low");
  assert.equal(findCommands({ kind: "A" }).total, 10);
});

test("admin pages load only their own data (gaAA01 #18); /admin/all loads everything", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(src, /const onPage=\(\.\.\.v\)=>VIEW==="all"\|\|v\.indexOf\(VIEW\)>=0;/);
  for (const [fn, pages] of [["xLoad", '"tokens","apps"'], ["cLoad", '"apps"'], ["bLoad", '"maintenance"'], ["faLoad", '"overview","commands"']])
    assert.ok(src.includes(`async function ${fn}(){if(!onPage(${pages}))return;`), fn);
});

test("fields from the REST description: schema lists query / body fields; dry-run hints", async () => {
  const { fieldsOf, fieldHints, schemaOf, toRequest: tr } = await import("../src/full-app.js");
  const ci = catalog().get("create-an-issue");
  const f = fieldsOf(ci);
  assert.ok(f.body.some((x) => x.name === "title" && x.required));
  assert.equal(f.body_required, true);
  assert.ok(schemaOf(ci).fields.body.length > 3);
  const li = catalog().get("list-repository-issues");
  assert.deepEqual(fieldsOf(li).query.find((x) => x.name === "state").enum, ["open", "closed", "all"]);
  assert.deepEqual(fieldHints(ci, tr(ci, { params: { owner: "o", repo: "r" }, body: { titel: "x" } })), { unknown_body_fields: ["titel"], missing_required_body_fields: ["title"] });
  assert.deepEqual(fieldHints(ci, tr(ci, { params: { owner: "o", repo: "r", title: "x" } })), {});
  assert.deepEqual(fieldHints(li, tr(li, { params: { owner: "o", repo: "r" }, query: { stat: "open" } })), { unknown_query_fields: ["stat"] });
  // every command with fields is a catalog command
  const { FULL_APP_FIELDS } = await import("../src/full-app-fields.js");
  for (const k of Object.keys(FULL_APP_FIELDS)) assert.ok(catalog().has(k), k);
});

test("baOC02 round 5: every command (App-level too) takes its risk from scripts/full-app-risk.json overrides", async () => {
  const fs = await import("node:fs");
  const rules = JSON.parse(fs.readFileSync(new URL("../../scripts/full-app-risk.json", import.meta.url), "utf8"));
  const ov = rules.slug_overrides.map((o) => ({ re: new RegExp(o.pattern), risk: o.risk }));
  let checked = 0;
  for (const c of catalog().values()) {
    const short = c.name.split("/").pop();
    if (rules.pure_post && rules.pure_post.includes(short)) continue;
    const o = ov.find((x) => x.re.test(c.name) || x.re.test(short));
    if (!o) continue;
    const want = c.method === "GET" || c.method === "HEAD" ? o.risk : Math.max(o.risk, 3);
    assert.equal(c.risk, want, c.name);
    checked++;
  }
  assert.ok(checked > 50);
  for (const n of ["unsuspend-an-app-installation", "update-a-webhook-configuration-for-an-app", "suspend-an-app-installation"]) assert.equal(catalog().get(n).risk, 5, n);
});

test("round 9: reads that return file contents, diffs or archives are risk 2; a custom accept raises a risk-1 read to 2", async () => {
  const { effectiveCommand } = await import("../src/full-app.js");
  const all = [...catalog().values()];
  const one = parseFullAppPolicy("1");
  const fs = await import("node:fs");
  const rules = JSON.parse(fs.readFileSync(new URL("../../scripts/full-app-risk.json", import.meta.url), "utf8"));
  const ruleOf = (n) => rules.slug_overrides.find((o) => new RegExp(o.pattern).test(n));
  for (const n of ["get-a-blob", "get-a-tree", "get-a-commit-object", "get-repository-content", "get-a-repository-readme",
    "download-a-repository-archive-zip", "download-a-repository-archive-tar", "get-a-commit", "compare-two-commits", "get-a-release-asset",
    "list-pull-requests-files", "get-a-review-comment-for-a-pull-request", "list-review-comments-in-a-repository", "list-review-comments-on-a-pull-request", "list-comments-for-a-pull-request-review",
    "download-step-logs-for-a-workflow-run-job", "download-an-artifact", "get-an-environment-variable", "list-environment-variables"]) {
    const c = all.find((x) => x.name === n);
    assert.ok(c, n);
    assert.equal(c.risk, 2, n);
    assert.equal(ruleOf(n) && ruleOf(n).risk, 2, `${n}: the rule lives in scripts/full-app-risk.json (regenerate the catalog after editing it)`);
    assert.match(policyProblem(one, c), /risk 2/, n);
    assert.equal(policyProblem(parseFullAppPolicy("2"), c), null, n);
  }
  const pr = all.find((x) => x.name === "get-a-pull-request");
  assert.equal(pr.risk, 1);
  assert.equal(effectiveCommand(pr, { owner: "o", repo: "r", pull_number: 1 }).risk, 1);
  assert.equal(effectiveCommand(pr, { owner: "o", repo: "r", pull_number: 1, accept: "application/vnd.github+json" }).risk, 1);
  const diff = effectiveCommand(pr, { owner: "o", repo: "r", pull_number: 1, accept: "application/vnd.github.diff" });
  assert.equal(diff.risk, 2);
  assert.match(policyProblem(one, diff), /risk 2/);
});

test("round 11: user-token commands are refused by the Worker while the App's user sign-in switch is off", () => {
  const p = prof();
  const run = (cfg) => checkCall(p, "full_app", { command: "accept-a-repository-invitation", params: { invitation_id: 1 } }, Date.now(), { fullApp: cfg });
  assert.equal(run({ on: true, app: "full", user_signin: false }).code, "user_signin_off");
  assert.match(run({ on: true, app: "full", user_signin: false }).reason, /switched off/);
  assert.notEqual(run({ on: true, app: "full", user_signin: true }).code, "user_signin_off");
  assert.equal(checkCall(p, "full_app", { command: "create-an-issue", params: { owner: "me", repo: "app", title: "t" } }, Date.now(), { fullApp: { on: true, app: "full", user_signin: false } }).ok, true, "installation commands not affected");
});

test("round 13: sync-a-fork (merge-upstream) needs workflow writes ON", () => {
  const args = { command: "sync-a-fork-branch-with-the-upstream-repository", params: { owner: "me", repo: "app", branch: "main" } };
  assert.equal(checkCall(prof(), "full_app", args, Date.now(), ON).code, "workflow_not_allowed");
  assert.notEqual(checkCall(prof({ workflow_writes: "on" }), "full_app", args, Date.now(), ON).code, "workflow_not_allowed");
  // round 14: create a fork / create from a template too; listing forks (GET) is not affected
  const fork = { command: "create-a-fork", params: { owner: "me", repo: "app" } };
  assert.equal(checkCall(prof(), "full_app", fork, Date.now(), ON).code, "workflow_not_allowed");
  const tpl = { command: "create-a-repository-using-a-template", params: { template_owner: "me", template_repo: "tpl", name: "new" } };
  assert.equal(checkCall(prof(), "full_app", tpl, Date.now(), ON).code, "workflow_not_allowed");
  assert.notEqual(checkCall(prof(), "full_app", { command: "list-forks", params: { owner: "me", repo: "app" } }, Date.now(), ON).code, "workflow_not_allowed");
});
