import test from "node:test";
import assert from "node:assert/strict";
import { makeFullAppTool } from "../full-app-tool.mjs";
import { runWithContext, contextFromHeaders } from "../call-context.mjs";
import { fullAppHeader, catalog } from "../../worker/src/full-app.js";

// 2026-12-15 (owner): full_app runs any catalog command with the full App's installation token (runner side).
const J = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
function fakeTokens() {
  const minted = [];
  return {
    minted,
    fullAppAccounts: (name) => (name === "full" ? [{ account: "me", type: "User", installation: "1" }, { account: "friend", type: "User", installation: "2" }] : null),
    async fullAppToken({ name, account, read }) {
      if (name !== "full") return { problem: `no extra GitHub App named "${name}"` };
      if (!account) return { problem: "say which account (argument account): approved installations: me, friend" };
      if (!["me", "friend"].includes(account)) return { problem: `no approved installation on "${account}"` };
      minted.push({ account, read });
      return { token: `ghs_${read ? "ro" : "rw"}_${account}`, account, installation: account === "me" ? "1" : "2" };
    },
  };
}
function fakeGitHub() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, auth: init.headers.authorization, body: init.body });
    const u = new URL(String(url).toLowerCase().replace("registration-token", "registration-token"));
    if (u.pathname === "/repos/friend/proj/issues" && init.method === "POST") return J(201, { number: 7, title: JSON.parse(init.body).title });
    if (u.pathname === "/repos/friend/proj/issues" && init.method === "GET") {
      const page = Number(u.searchParams.get("page") || 1);
      return J(200, [{ n: page }], page < 3 ? { link: `<https://api.github.com/repos/friend/proj/issues?page=${page + 1}>; rel="next"` } : {});
    }
    if (u.pathname === "/repos/friend/proj/actions/runners/registration-token") return J(201, { token: "AABBCCDDEEFFGGHHIIJJKKLLMMNNOO", expires_at: "x" });
    if (u.pathname === "/repos/friend/gone") return J(404, { message: "Not Found" });
    return J(200, { ok: true, path: u.pathname, q: u.search });
  };
  return { calls, fetchImpl };
}
const hdr = (policy, ro = false, app = "full") => ({ "x-mcp-full-app": fullAppHeader({ on: true, app }, policy, ro) });
const ALL = { max_risk: 5, allow: [], deny: [] };
const mk = (env = { WORKER_URL: "https://w" }) => { const t = fakeTokens(), g = fakeGitHub(); const x = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: t, fetchImpl: g.fetchImpl, env, ghFor: () => async () => ({ status: 200, data: {} }) }); return { t, g, run: x.tools.full_app, x }; };
const as = (h, fn) => runWithContext(contextFromHeaders(h), fn);

test('full_app falls back only to GH_REPO owner when configured owners are empty',async()=>{
  for(const [ALLOWED_OWNERS,GH_REPO,expected] of [[undefined,'Me/r',['me']],['','ME/r',['me']],['  ','me/r',['me']],['friend','me/r',['friend']],['','',[]]]) {
    const t=fakeTokens(), g=fakeGitHub();
    const run=makeFullAppTool({appTokens:t,env:{WORKER_URL:'https://w',ALLOWED_OWNERS,GH_REPO},fetchImpl:g.fetchImpl}).tools.full_app;
    await as(hdr(ALL),async()=>{
      assert.deepEqual((await run({action:'accounts'})).accounts.map(x=>x.account),expected);
      for(const owner of ['me','friend']) {
        const result=run({command:'get-a-repository',params:{owner,repo:'r'}});
        if(expected.includes(owner)) assert.equal((await result).account,owner);
        else await assert.rejects(result,/ALLOWED_OWNERS/);
      }
      assert.deepEqual(t.minted.map(x=>x.account),expected);
    });
  }
});

test('full_app intersects case-insensitive deployment limits with approved installations and connection owners',async()=>{
  const t=fakeTokens(), g=fakeGitHub();
  const run=makeFullAppTool({appTokens:t,env:{WORKER_URL:'https://w',ALLOWED_OWNERS:'Me'},fetchImpl:g.fetchImpl}).tools.full_app;
  await as(hdr(ALL),async()=>{
    assert.deepEqual((await run({action:'accounts'})).accounts.map(x=>x.account),['me']);
    await assert.rejects(run({command:'get-a-repository',params:{owner:'friend',repo:'r'}}),/ALLOWED_OWNERS/);
    await assert.rejects(run({action:'graphql',graphql:'{viewer{login}}',account:'Friend'}),/ALLOWED_OWNERS/);
    await assert.rejects(run({command:'suspend-an-app-installation',params:{installation_id:2}}),/ALLOWED_OWNERS/);
    assert.equal(t.minted.length,0); assert.equal(g.calls.length,0);
    assert.equal((await run({command:'get-a-repository',params:{owner:'ME',repo:'r'}})).account,'me');
  });
  const header={'x-mcp-full-app':fullAppHeader({on:true,app:'full'},ALL,false,null,['friend'])};
  await as(header,async()=>assert.deepEqual((await run({action:'accounts'})).accounts,[]));
});
test("no header from the Worker = refused (switched off), even with every argument right", async () => {
  const { run, g } = mk();
  await as({}, async () => {
    await assert.rejects(run({ command: "create-an-issue", params: { owner: "friend", repo: "proj", title: "x" } }), /switched off/);
    await assert.rejects(run({ find: "issue" }), /switched off/);
  });
  assert.equal(g.calls.length, 0);
});

test("run: path params fill the path, other params go to the body; the account's installation token is used", async () => {
  const { run, g, t } = mk();
  await as(hdr(ALL), async () => {
    const r = await run({ command: "create-an-issue", params: { owner: "Friend", repo: "proj", title: "hello" } });
    assert.equal(r.status, 201); assert.equal(r.account, "friend"); assert.equal(r.data.title, "hello");
  });
  assert.equal(g.calls[0].url, "https://api.github.com/repos/Friend/proj/issues".replace("Friend", "Friend"));
  assert.equal(g.calls[0].auth, "Bearer ghs_rw_friend");
  assert.deepEqual(JSON.parse(g.calls[0].body), { title: "hello" });
  assert.deepEqual(t.minted, [{ account: "friend", read: false }]);
});

test("policy enforced again on the runner: risk, deny, allow; read-only connection = read token, no writes", async () => {
  const { run, g, t } = mk();
  await as(hdr({ max_risk: 2, allow: [], deny: [] }), async () => {
    await assert.rejects(run({ command: "create-an-issue", params: { owner: "friend", repo: "proj" } }), /risk 3.*up to risk 2/);
    await assert.rejects(run({ command: "delete-a-repository", params: { owner: "friend", repo: "proj" } }), /risk 5/);
  });
  await as(hdr({ max_risk: 5, allow: [], deny: ["delete-*"] }), async () => {
    await assert.rejects(run({ command: "delete-a-repository", params: { owner: "friend", repo: "proj" } }), /deny pattern "delete-\*"/);
  });
  await as(hdr({ max_risk: 5, allow: ["perm:issues"], deny: [] }), async () => {
    await assert.rejects(run({ command: "get-a-repository", params: { owner: "friend", repo: "proj" } }), /not in this connection's full_app allow/);
  });
  await as(hdr(ALL, true), async () => {
    await assert.rejects(run({ command: "create-an-issue", params: { owner: "friend", repo: "proj" } }), /read-only/);
    const r = await run({ command: "list-repository-issues", params: { owner: "friend", repo: "proj" } });
    assert.equal(r.status, 200);
  });
  assert.equal(g.calls.length, 1, "only the allowed read reached GitHub");
  assert.deepEqual(t.minted, [{ account: "friend", read: true }]);
});

test("workflow files, .git and server code are refused for writes (like github_api)", async () => {
  const { run, g } = mk();
  await as(hdr(ALL), async () => {
    await assert.rejects(run({ command: "create-or-update-file-contents", params: { owner: "friend", repo: "proj", path: ".github/workflows/x.yml", message: "m", content: "eA==" } }), /workflow files are off limits/);
    await assert.rejects(run({ command: "create-or-update-file-contents", params: { owner: "friend", repo: "proj", path: ".git/config", message: "m", content: "eA==" } }), /\.git/);
  });
  await as({ ...hdr(ALL), "x-mcp-workflows": "1" }, async () => {
    const r = await run({ command: "create-or-update-file-contents", params: { owner: "friend", repo: "proj", path: ".github/workflows/x.yml", message: "m", content: "eA==" } });
    assert.equal(r.status, 200);
    assert.equal(new URL(g.calls[0].url).pathname, "/repos/friend/proj/contents/.github/workflows/x.yml", "slashes kept in {path}");
  });
});

test("bad values: traversal in a path param, missing param, unknown command, user-token-only command", async () => {
  const { run, g } = mk();
  const userOnly = [...catalog().values()].find((c) => !c.installation && !c.jwt);
  await as(hdr(ALL), async () => {
    await assert.rejects(run({ command: "get-a-repository", params: { owner: "..", repo: "x" } }), /not a valid value/);
    await assert.rejects(run({ command: "get-a-repository", params: { owner: "a" } }), /needs params.repo/);
    await assert.rejects(run({ command: "no-such-thing" }), /unknown command/);
    if (userOnly) await assert.rejects(run({ command: userOnly.name, params: Object.fromEntries(userOnly.params.map((p) => [p, "x"])) }), /user sign-ins|signed in/);
  });
  assert.equal(g.calls.length, 0);
});

test("account: from owner / org, else argument, else the only installation; unknown account refused", async () => {
  const { run, g } = mk();
  await as(hdr(ALL), async () => {
    await assert.rejects(run({ command: "render-a-markdown-document", body: { text: "x" } }), /say which account/);
    await assert.rejects(run({ command: "get-a-repository", params: { owner: "stranger", repo: "x" } }), /no approved installation on "stranger"/);
    const r = await run({ command: "get-a-repository", params: { owner: "me", repo: "x" } });
    assert.equal(r.account, "me");
  });
  assert.equal(g.calls.length, 1);
});

test("baOC02 round 2: an unknown action never runs the command", async () => {
  const { run, g } = mk();
  await as(hdr(ALL), async () => {
    for (const action of ["list", "LIST", "", "exec"]) await assert.rejects(run({ action, command: "create-an-issue", params: { owner: "friend", repo: "proj", title: "x" } }), /action must be/, action);
    assert.ok((await run({ action: "find", command: "create-an-issue", find: "issue" })).total > 0, "find with a command still only finds");
  });
  assert.equal(g.calls.length, 0);
});

test("dry run: the request, nothing sent, no token minted", async () => {
  const { run, g, t } = mk();
  await as(hdr(ALL), async () => {
    const r = await run({ command: "create-an-issue", params: { owner: "friend", repo: "proj", title: "t" }, dry_run: true });
    assert.deepEqual(r.request, { method: "POST", path: "/repos/friend/proj/issues", body: { title: "t" } });
    assert.equal(r.account, "friend"); assert.equal(r.risk, 3);
  });
  assert.equal(g.calls.length, 0); assert.equal(t.minted.length, 0);
});

test("all_pages follows GitHub's next links (same host only); tokens in replies hidden unless show_tokens", async () => {
  const { run } = mk();
  await as(hdr(ALL), async () => {
    const r = await run({ command: "list-repository-issues", params: { owner: "friend", repo: "proj" }, all_pages: true });
    assert.equal(r.pages, 3); assert.deepEqual(r.data.map((x) => x.n), [1, 2, 3]);
    const t1 = await run({ command: "create-a-registration-token-for-a-repository", params: { owner: "friend", repo: "proj" } });
    assert.notEqual(t1.data.token, "AABBCCDDEEFFGGHHIIJJKKLLMMNNOO");
    const t2 = await run({ command: "create-a-registration-token-for-a-repository", params: { owner: "friend", repo: "proj" }, show_tokens: true });
    assert.notEqual(t2.data.token, "AABBCCDDEEFFGGHHIIJJKKLLMMNNOO", "baOC02: the caller alone can't reveal credentials");
    assert.match(t2.note, /may not see credentials/);
  });
  await as(hdr({ ...ALL, tokens: true }), async () => {
    const t3 = await run({ command: "create-a-registration-token-for-a-repository", params: { owner: "friend", repo: "proj" }, show_tokens: true });
    assert.equal(t3.data.token, "AABBCCDDEEFFGGHHIIJJKKLLMMNNOO", "owner allowed credentials for this connection");
  });
});

test("GitHub errors come back as tool errors naming command and account", async () => {
  const { run } = mk();
  await as(hdr(ALL), async () => {
    await assert.rejects(run({ command: "get-a-repository", params: { owner: "friend", repo: "gone" } }), /404 for get-a-repository .* on friend: Not Found/);
  });
});

test("find / schema / accounts / permissions", async () => {
  const { run } = mk();
  await as(hdr({ max_risk: 3, allow: [], deny: [] }), async () => {
    const f = await run({ find: "branch protection" });
    assert.ok(f.total > 3 && f.commands.every((c) => /protect/.test(c.command + c.path)));
    assert.ok(f.commands.some((c) => c.allowed === false), "commands above this connection's level are marked");
    const s = await run({ action: "schema", command: "delete-a-repository" });
    assert.deepEqual(s.path_params, ["owner", "repo"]); assert.equal(s.allowed_for_this_connection, false);
    assert.match(s.docs, /^https:\/\/docs\.github\.com\/en\/rest\/repos\/repos#delete-a-repository$/);
    assert.deepEqual((await run({ action: "accounts" })).accounts.map((a) => a.account), ["me", "friend"]);
    assert.ok((await run({ action: "permissions" })).permissions.length >= 100);
  });
});

test("local mode without a Worker: FULL_APP_TOOL=on + FULL_APP_NAME; with WORKER_URL the env switch is ignored", async () => {
  const a = mk({ FULL_APP_TOOL: "on", FULL_APP_NAME: "full", FULL_APP_MAX_RISK: "1" });
  await as({}, async () => {
    assert.equal((await a.run({ command: "get-a-repository", params: { owner: "me", repo: "x" } })).status, 200);
    await assert.rejects(a.run({ command: "create-an-issue", params: { owner: "me", repo: "x" } }), /up to risk 1/);
  });
  const b = mk({ WORKER_URL: "https://w", FULL_APP_TOOL: "on", FULL_APP_NAME: "full" });
  await as({}, async () => { await assert.rejects(b.run({ command: "get-a-repository", params: { owner: "me", repo: "x" } }), /switched off/); });
});

test("second pass: secret-scanning secrets hidden, object pages merged + truncation flag, binary replies, owner-limited accounts", async () => {
  const pages = [];
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/secret-scanning/alerts/1")) return J(200, { number: 1, secret: "s3cr3t-value", secret_type: "x" });
    if (u.pathname.endsWith("/actions/runs")) {
      const page = Number(u.searchParams.get("page") || 1); pages.push(page);
      return J(200, { total_count: 99, workflow_runs: [{ id: page }] }, { link: `<https://api.github.com${u.pathname}?page=${page + 1}>; rel="next"` });
    }
    if (u.pathname.endsWith("/zipball/main")) return new Response(new Uint8Array([80, 75, 3, 4, 0, 1]), { status: 200, headers: { "content-type": "application/zip" } });
    if (u.pathname.endsWith("/issues/5")) return J(500, { message: "boom" });
    return J(200, {});
  };
  const t = fakeTokens();
  const run = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: t, fetchImpl, env: { WORKER_URL: "https://w" }, ghFor: () => async () => ({ status: 200, data: {} }) }).tools.full_app;
  await as(hdr(ALL), async () => {
    const a = await run({ command: "get-a-secret-scanning-alert", params: { owner: "me", repo: "r", alert_number: 1 } });
    assert.notEqual(a.data.secret, "s3cr3t-value");
    assert.equal(a.data.secret_type, "x");
    const l = await run({ command: "list-workflow-runs-for-a-repository", params: { owner: "me", repo: "r" }, all_pages: true });
    assert.equal(l.data.workflow_runs.length, 20);
    assert.equal(l.data.total_count, 99);
    assert.equal(l.truncated, true);
    assert.match(l.next, /page=21/);
    const z = await run({ command: "download-a-repository-archive-zip", params: { owner: "me", repo: "r", ref: "main" } });
    assert.equal(z.binary.bytes, 6);
    assert.equal(z.binary.content_type, "application/zip");
  });
  // tokens word lets the owner-approved connection see the secret
  await as(hdr({ ...ALL, tokens: true }), async () => {
    const a = await run({ command: "get-a-secret-scanning-alert", params: { owner: "me", repo: "r", alert_number: 1 }, show_tokens: true });
    assert.equal(a.data.secret, "s3cr3t-value");
  });
  // repo-limited connection: only the installations of its owners are listed / usable
  const h = { "x-mcp-full-app": fullAppHeader({ on: true, app: "full" }, ALL, false, ["me"]) };
  await as(h, async () => {
    const acc = await run({ action: "accounts" });
    assert.deepEqual(acc.accounts.map((x) => x.account), ["me"]);
    await assert.rejects(run({ command: "get-a-repository", params: { owner: "friend", repo: "x" } }), /not one of this connection/);
    await assert.rejects(run({ command: "render-a-markdown-document", body: { text: "x" } }), (e) => !/friend/.test(e.message));
  });
});

test("batch 2: accounts list missing permissions; a GitHub 403 names the missing permission; dry run shows it", async () => {
  const perms = { me: { issues: "read", metadata: "read", contents: "write" } };
  const tok = {
    fullAppAccounts: () => [{ account: "me", type: "User", installation: "1", permissions: perms.me }, { account: "friend", type: "User", installation: "2", permissions: null }],
    async fullAppToken({ account }) { return { token: "ghs_x", account, installation: "1", perms: perms[account] || null }; },
  };
  const fetchImpl = async () => J(403, { message: "Resource not accessible by integration" });
  const run = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: tok, fetchImpl, env: { WORKER_URL: "https://w" }, ghFor: () => async () => ({ status: 200, data: {} }) }).tools.full_app;
  await as(hdr(ALL), async () => {
    const a = await run({ action: "accounts" });
    const me = a.accounts.find((x) => x.account === "me");
    assert.ok(me.missing_permissions > 50 && me.missing.includes("issues:write (has read)"));
    assert.equal(a.accounts.find((x) => x.account === "friend").missing_permissions, undefined);
    assert.equal(me.permissions, undefined, "raw permission objects are not echoed");
    await assert.rejects(run({ command: "create-an-issue", params: { owner: "me", repo: "r", title: "t" } }), /lacks issues:write/);
    const d = await run({ command: "create-an-issue", params: { owner: "me", repo: "r", title: "t" }, dry_run: true });
    assert.deepEqual(d.installation_lacks, ["issues:write"]);
    assert.ok(d.permissions_needed.includes("issues:write"));
  });
});

test("batch 2: graphql action with the App token - query risk 2, mutation risk 4, read-only refuses mutations", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body), auth: init.headers.authorization }); return J(200, { data: { viewer: { login: "bot" } } }); };
  const run = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: fakeTokens(), fetchImpl, env: { WORKER_URL: "https://w" }, ghFor: () => async () => ({ status: 200, data: {} }) }).tools.full_app;
  await as({ ...hdr(ALL), "x-mcp-workflows": "1" }, async () => {
    const q = await run({ action: "graphql", graphql: "query { viewer { login } }", account: "me" });
    assert.equal(q.command, "graphql-query"); assert.equal(q.risk, 2); assert.equal(q.data.data.viewer.login, "bot");
    assert.equal(sent[0].url, "https://api.github.com/graphql"); assert.equal(sent[0].auth, "Bearer ghs_rw_me");
    const m = await run({ graphql: "mutation($id:ID!){ addDiscussionComment(input:{discussionId:$id, body:\"x\"}){ clientMutationId } }", variables: { id: "D_1" }, account: "me" });
    assert.equal(m.command, "graphql-mutation"); assert.equal(m.risk, 5);
    assert.deepEqual(sent[1].body.variables, { id: "D_1" });
  });
  await as(hdr({ max_risk: 3, allow: [], deny: [] }), async () => {
    await assert.rejects(run({ action: "graphql", graphql: "mutation { x }", account: "me" }), /risk 5/);
    assert.equal((await run({ action: "graphql", graphql: "{ viewer { login } }", account: "me" })).risk, 2);
  });
  await as(hdr({ max_risk: 5, allow: [], deny: ["graphql-*"] }), async () => {
    await assert.rejects(run({ action: "graphql", graphql: "{ viewer { login } }", account: "me" }), /deny/);
  });
  await as(hdr(ALL, true), async () => {
    await assert.rejects(run({ action: "graphql", graphql: "mutation { x }", account: "me" }), /read-only/);
  });
  assert.equal(sent.length, 3);
});

test("App-level commands (kind A): signed with the App key, refused for repo-limited connections, secrets hidden", async () => {
  const calls = [];
  const tok = { ...fakeTokens(), async fullAppJwtFetch({ name, method, path, body }) {
    calls.push({ name, method, path, body });
    if (path === "/app/hook/config") return { response: J(200, { url: "https://h", secret: "whsec", content_type: "json" }) };
    return { response: J(path.endsWith("/suspended") ? 204 : 200, path.endsWith("/suspended") ? undefined : [{ id: 1, account: { login: "me" } }]) };
  } };
  const run = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: tok, fetchImpl: async () => J(500, {}), env: { WORKER_URL: "https://w" }, ghFor: () => async () => ({ status: 200, data: {} }) }).tools.full_app;
  await as(hdr(ALL), async () => {
    const l = await run({ command: "list-installations-for-the-authenticated-app" });
    assert.equal(l.signed_with, "the App's key"); assert.equal(l.data[0].id, 1);
    const h = await run({ command: "get-a-webhook-configuration-for-an-app" });
    assert.notEqual(h.data.secret, "whsec");
    const s = await run({ command: "suspend-an-app-installation", params: { installation_id: 1 } });
    assert.equal(s.status, 204);
    assert.deepEqual(calls.map((c) => c.method + " " + c.path), ["GET /app/installations", "GET /app/hook/config", "PUT /app/installations/1/suspended"]);
  });
  await as(hdr({ max_risk: 4, allow: [], deny: [] }), async () => {
    await assert.rejects(run({ command: "suspend-an-app-installation", params: { installation_id: 1 } }), /risk 5/);
  });
  await as(hdr(ALL, true), async () => {
    await assert.rejects(run({ command: "suspend-an-app-installation", params: { installation_id: 1 } }), /read-only/);
  });
  await as({ "x-mcp-full-app": fullAppHeader({ on: true, app: "full" }, ALL, false, ["me"]) }, async () => {
    await assert.rejects(run({ command: "list-installations-for-the-authenticated-app" }), /limited to listed repositories/);
  });
  assert.equal(calls.length, 3);
});

test("risk by arguments on the runner: a description edit runs at risk 3, a rename does not", async () => {
  const { run, g } = mk();
  await as(hdr({ max_risk: 3, allow: [], deny: [] }), async () => {
    const r = await run({ command: "update-a-repository", params: { owner: "friend", repo: "proj" }, body: { description: "new" } });
    assert.equal(r.risk, 3);
    await assert.rejects(run({ command: "update-a-repository", params: { owner: "friend", repo: "proj" }, body: { name: "x" } }), /risk 5/);
  });
  assert.equal(g.calls.length, 1);
});

test("dry run names unknown / missing fields from the REST description", async () => {
  const { run } = mk();
  await as(hdr(ALL), async () => {
    const d = await run({ command: "create-an-issue", params: { owner: "friend", repo: "proj" }, body: { titel: "x" }, dry_run: true });
    assert.deepEqual(d.unknown_body_fields, ["titel"]);
    assert.deepEqual(d.missing_required_body_fields, ["title"]);
  });
});

test("user-token commands run with the signed-in user's token; never for repo-limited; expired sign-in refused", async () => {
  const userOnly = [...catalog().values()].find((c) => !c.installation && !c.jwt && c.method === "GET" && c.params.length === 0);
  assert.ok(userOnly, "a user-token GET without path params exists");
  const calls = [];
  const tok = { ...fakeTokens(),
    fullAppUsers: () => [{ login: "me", expires: null }],
    fullAppUserToken({ login }) {
      if (login && login !== "me") return { problem: `user "${login}" is not signed in` };
      return { token: "ghu_me", account: "me" };
    } };
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), auth: init.headers.authorization }); return J(200, [{ email: "x" }]); };
  const run = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: tok, fetchImpl, env: { WORKER_URL: "https://w" }, ghFor: () => async () => ({ status: 200, data: {} }) }).tools.full_app;
  await as(hdr(ALL), async () => {
    const r = await run({ command: userOnly.name });
    assert.equal(r.account, "me");
    assert.equal(calls[0].auth, "Bearer ghu_me");
    await assert.rejects(run({ command: userOnly.name, account: "friend" }), /not signed in/);
    const a = await run({ action: "accounts" });
    assert.deepEqual(a.signed_in_users, [{ login: "me", expires: null }]);
  });
  await as({ "x-mcp-full-app": fullAppHeader({ on: true, app: "full" }, ALL, false, ["me"]) }, async () => {
    await assert.rejects(run({ command: userOnly.name }), /signed-in user, and this connection is limited/);
    assert.equal((await run({ action: "accounts" })).signed_in_users, undefined);
  });
  assert.equal(calls.length, 1);
});

test("baOC02 round 8: a GraphQL mutation needs workflow writes on (runner second check)", async () => {
  const sent = [];
  const run = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: fakeTokens(), fetchImpl: async (u, i) => { sent.push(u); return J(200, { data: {} }); }, env: { WORKER_URL: "https://w" }, ghFor: () => async () => ({ status: 200, data: {} }) }).tools.full_app;
  await as(hdr(ALL), async () => {
    await assert.rejects(run({ action: "graphql", graphql: "mutation { createCommitOnBranch(input:{}) { clientMutationId } }", account: "me" }), /workflow writes ON/);
    assert.equal((await run({ action: "graphql", graphql: "{ viewer { login } }", account: "me" })).risk, 2, "queries need nothing more");
  });
  assert.equal(sent.length, 1);
});

test("round 13: sync-a-fork (merge-upstream) is refused unless workflow writes are on", async () => {
  const calls = [];
  const run = makeFullAppTool({ allowedOwners:'me,friend,stranger,x', appTokens: fakeTokens(), env: { WORKER_URL: "https://w" }, ghFor: () => async (m, p) => { calls.push([m, p]); return { status: 200, data: { merge_type: "fast-forward" } }; } }).tools.full_app;
  const args = { command: "sync-a-fork-branch-with-the-upstream-repository", params: { owner: "me", repo: "app", branch: "main" } };
  await as(hdr(ALL), async () => { await assert.rejects(run(args), /workflow writes ON/); });
  await as(hdr(ALL), async () => { await assert.rejects(run({ command: "create-a-fork", params: { owner: "me", repo: "app" } }), /workflow writes ON/); });
  assert.equal(calls.filter(([m, p]) => /merge-upstream/.test(String(p))).length, 0, "nothing sent");
  await as({ ...hdr(ALL), "x-mcp-workflows": "1" }, async () => { await run(args).catch((e) => assert.doesNotMatch(String(e.message), /workflow writes ON/)); });
});

const request={command:'get-a-repository',params:{owner:'me',repo:'proj'}};
const query={action:'graphql',graphql:'{viewer{login}}',account:'me'};
const appRead={command:'get-the-authenticated-app'};
function isolated(fetchImpl,allowedOwners='me'){
  const appTokens={...fakeTokens(),async fullAppJwtFetch({path,method}){
    return {response:await fetchImpl(path,{method})};
  }};
  return makeFullAppTool({appTokens,allowedOwners,fetchImpl,env:{WORKER_URL:'https://w'}}).tools.full_app;
}
test('pending requests include allowed or approved accounts; deliveries require both',()=>as(hdr(ALL),async()=>{
  const run=isolated(async path=>J(200,path.endsWith('deliveries')?
    [{installation_id:1},{installation_id:2},{installation_id:3},{installation_id:1,account:{login:'friend'}},{}]:
    [{account:{login:'Me'}},{account:{login:'friend'}},{account:{login:'pending'}},{account:{login:'other'}},{}]),'me,pending');
  assert.deepEqual((await run({command:'list-deliveries-for-an-app-webhook'})).data,[{installation_id:1}]);
  assert.deepEqual((await run({command:'list-installation-requests-for-the-authenticated-app'})).data,[{account:{login:'Me'}},{account:{login:'friend'}},{account:{login:'pending'}}]);
}));
test('oversized text returns a bounded prefix across REST, GraphQL and JWT',()=>as(hdr(ALL),async()=>{
  for(const args of [request,query,appRead]){
    for(const declared of ['8000001','1',null]){
      let cancelled=false;
      const run=isolated(async()=>new Response(new ReadableStream({
        pull(c){c.enqueue(new Uint8Array(1000000).fill(97))},cancel(){cancelled=true}
      }),{headers:declared?{'content-length':declared}:{}}));
      const reply=await run(args);
      assert.equal(reply.truncated,true);
      assert.equal(reply.data.truncated_text.length,8000000);
      assert.equal(cancelled,true);
    }
  }
  const binary=isolated(async()=>new Response(null,{headers:{'content-type':'application/zip','content-length':'8888888'}}));
  const declared=(await binary(request)).binary;
  assert.equal(declared.bytes,8888888);
  assert.match(declared.note,/save it with fetch_url/);
  const streamed=isolated(async()=>new Response(new ReadableStream({
    start(c){for(let n=0;n<10;n++)c.enqueue(new Uint8Array(900000));c.close()}
  }),{headers:{'content-type':'application/zip'}}));
  assert.equal((await streamed(request)).binary.bytes,9000000);
  const write=isolated(async()=>new Response('a'.repeat(7999999)+'éé',{status:201}));
  const reply=await write({command:'create-an-issue',params:{owner:'me',repo:'proj',title:'a'}});
  assert.equal(reply.status,201);
  assert.equal(reply.truncated,true);
  assert.equal(reply.data.truncated_text.length,7999999);
  const exact=isolated(async()=>new Response('é'.repeat(4000000)));
  assert.equal((await exact(request)).data.length,4000000);
}));
test('REST and GraphQL writes use manual redirects, identify destination once without query secrets',()=>as(hdr(ALL),async()=>{
  const calls=[];
  const run=isolated(async(url,init)=>{
    calls.push(init);
    return J(307,{}, {location:'https://api.github.com/repos/me/new?token=private'});
  });
  for(const args of [query,{command:'create-an-issue',params:{owner:'me',repo:'proj',title:'a'}},
    {command:'suspend-an-app-installation',params:{installation_id:1}}])
    await assert.rejects(run(args),e=>/307.*repos\/me\/new.*retry/.test(e.message)&&!e.message.includes('private'));
  assert.equal(calls.length,3);
  for(const c of calls.slice(0,2)){assert.equal(c.redirect,'manual');assert.ok(c.signal instanceof AbortSignal)}
}));
test('additional response credentials and GitHub error text are redacted',()=>as(hdr(ALL),async()=>{
  const marker='ghp_'+'a'.repeat(36);
  const ok=isolated(async()=>J(200,{nested:[{access_token:'secret1',refresh_token:'secret2',password:'secret3'}]}));
  assert.doesNotMatch(JSON.stringify((await ok(request)).data),/secret[123]/);
  const bad=isolated(async()=>J(400,{message:`denied ${marker}`}));
  for(const args of [request,appRead,query])await assert.rejects(bad(args),e=>e.message.includes('denied')&&!e.message.includes(marker));
  const partial=isolated(async()=>J(200,{data:{ok:true},errors:[{message:marker,path:['viewer'],extensions:{code:'DENIED',password:'secret1'}}]}));
  const result=(await partial(query)).data;
  assert.equal(result.data.ok,true);
  assert.deepEqual(result.errors[0].path,['viewer']);
  assert.equal(result.errors[0].extensions.code,'DENIED');
  assert.doesNotMatch(JSON.stringify(result),/ghp_|secret1/);
}));

test('cut page retains earlier pages and masks the unfinished secret',()=>as(hdr(ALL),async()=>{
  let count=0;
  const run=isolated(async()=>++count===1?J(200,[{id:1}],{link:'<https://api.github.com/repos/me/proj/issues?page=2>; rel="next"'}):
    new Response('[{"password":"never-visible'+'x'.repeat(8000000)));
  const r=await run({command:'list-repository-issues',params:{owner:'me',repo:'proj'},all_pages:true});
  assert.deepEqual(r.data,[{id:1}]);
  assert.equal(r.pages,2);
  assert.equal(r.truncated,true);
  assert.doesNotMatch(r.partial_page.truncated_text,/never-visible/);
}));
test('truncated App lists never return raw unfiltered text',()=>as(hdr(ALL),async()=>{
  const run=isolated(async()=>new Response('[{"account":{"login":"me"}},{"account":{"login":"other"}},{"field":"'+'x'.repeat(8000000)));
  const r=await run({command:'list-installation-requests-for-the-authenticated-app'});
  assert.equal(r.truncated,true);
  assert.deepEqual(r.data,[{account:{login:'me'}}]);
}));
