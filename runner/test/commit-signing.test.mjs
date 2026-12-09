import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { isCommitCreate, addCommitter, botIdentityFrom, makeUnsignedOfficialWrites, signingWanted } from "../commit-signing.mjs";
import { runWithContext, runSigned, commitSigningRequested } from "../call-context.mjs";
import { makeTokenPool } from "../token-pool.mjs";
import { makeGh, createHandler } from "../aggregator.mjs";

const WHO = { name: "x[bot]", email: "1+x[bot]@users.noreply.github.com" };

test("isCommitCreate: git/commits POST and contents PUT/DELETE only", () => {
  assert.equal(isCommitCreate("POST", "https://api.github.com/repos/o/r/git/commits"), true);
  assert.equal(isCommitCreate("post", "/repos/o/r/git/commits"), true);
  assert.equal(isCommitCreate("PUT", "/repos/o/r/contents/a/b.txt"), true);
  assert.equal(isCommitCreate("DELETE", "/repos/o/r/contents/a.txt?x=1"), true);
  assert.equal(isCommitCreate("GET", "/repos/o/r/git/commits/abc"), false);
  assert.equal(isCommitCreate("POST", "/repos/o/r/git/trees"), false);
  assert.equal(isCommitCreate("PATCH", "/repos/o/r/git/refs/heads/main"), false);
  assert.equal(isCommitCreate("GET", "/repos/o/r/contents/a.txt"), false);
  assert.equal(isCommitCreate("PUT", "/repos/o/r/pulls/1/merge"), false, "GitHub's own merge is out of scope");
});

test("addCommitter: fills committer + author, keeps what the caller set, leaves signatures and non-JSON alone", () => {
  const b = JSON.stringify({ message: "m", tree: "t", parents: ["p"] });
  assert.deepEqual(JSON.parse(addCommitter(b, WHO)), { message: "m", tree: "t", parents: ["p"], committer: WHO, author: WHO });
  const own = { name: "me", email: "me@x" };
  assert.deepEqual(JSON.parse(addCommitter(JSON.stringify({ message: "m", author: own }), WHO)), { message: "m", author: own, committer: WHO });
  const both = JSON.stringify({ message: "m", author: own, committer: own });
  assert.equal(addCommitter(both, WHO), both, "unchanged reference");
  const signed = JSON.stringify({ message: "m", signature: "-----BEGIN PGP" });
  assert.equal(addCommitter(signed, WHO), signed);
  assert.equal(addCommitter("not json", WHO), "not json");
  const raw = Buffer.from("x");
  assert.equal(addCommitter(raw, WHO), raw);
  assert.equal(addCommitter(undefined, WHO), undefined);
  assert.deepEqual(addCommitter({ message: "m" }, WHO), { message: "m", committer: WHO, author: WHO }, "object bodies too");
});

test("botIdentityFrom: <slug>[bot] with the id+name noreply address; a fallback without a slug", () => {
  assert.deepEqual(botIdentityFrom("svm-mcp-reserve", 365248871), { name: "svm-mcp-reserve[bot]", email: "365248871+svm-mcp-reserve[bot]@users.noreply.github.com" });
  assert.deepEqual(botIdentityFrom("a", null), { name: "a[bot]", email: "a[bot]@users.noreply.github.com" });
  assert.equal(botIdentityFrom("", 1).name, "github-mcp[bot]");
});

test("signingWanted: off by default; the call's signed flag or BOT_COMMIT_SIGNING=on turn it on", async () => {
  assert.equal(signingWanted({}), false);
  assert.equal(signingWanted({ BOT_COMMIT_SIGNING: "ON" }), true);
  await runWithContext({}, async () => {
    assert.equal(commitSigningRequested(), false);
    await runSigned(async () => { assert.equal(signingWanted({}), true); });
    assert.equal(signingWanted({}), false, "only inside the signed call");
  });
});

// ---- token pool: the app's commit-creating requests carry the bot as committer ----
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" } });
function fakeGitHub() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const tok = String((init.headers || {}).authorization || "").replace(/^Bearer /, "");
    const u = String(url).replace("https://api.github.com", "");
    calls.push({ u, method: init.method || "GET", tok, body: init.body });
    if (u === "/user") return tok === "P" ? J(200, { login: "alice" }) : J(401, {});
    if (u.startsWith("/app/installations?")) return J(200, [{ id: 7, account: { login: "alice" } }]);
    if (/^\/app\/installations\/7\/access_tokens$/.test(u)) return new Response(JSON.stringify({ token: "APP", expires_at: new Date(Date.now() + 3600000).toISOString() }), { status: 201 });
    if (u === "/app") return J(200, { slug: "svm-test" });
    if (u === "/users/svm-test%5Bbot%5D") return J(200, { id: 42, login: "svm-test[bot]" });
    if (u === "/rate_limit") return J(200, { resources: { core: { limit: 5000, remaining: 4000, reset: Math.floor(Date.now() / 1000) + 1800 } } });
    return J(201, { sha: "c1" });
  };
  return { fetchImpl, calls };
}
const commitBodies = (g) => g.calls.filter((c) => c.method === "POST" && c.u.endsWith("/git/commits")).map((c) => ({ tok: c.tok, body: JSON.parse(c.body) }));

test("pool: a commit made with the app token names the bot as committer (no GitHub signature); PAT commits untouched", async () => {
  const g = fakeGitHub();
  const pool = makeTokenPool({ primary: "P", appId: "9", appKey: PEM, fetchImpl: g.fetchImpl, env: { ALLOWED_OWNERS: "alice" } });
  await pool.init();
  const gh = makeGh("P", (u, i) => pool.fetch(u, i));
  await runWithContext({ tokenChoice: "reserve" }, () => gh("POST", "/repos/alice/r/git/commits", { message: "m", tree: "t", parents: ["p"] }));
  await runWithContext({ tokenChoice: "user" }, () => gh("POST", "/repos/alice/r/git/commits", { message: "m2", tree: "t", parents: ["p"] }));
  const [app, pat] = commitBodies(g);
  assert.equal(app.tok, "APP");
  const bot = { name: "svm-test[bot]", email: "42+svm-test[bot]@users.noreply.github.com" };
  assert.deepEqual(app.body.committer, bot);
  assert.deepEqual(app.body.author, bot);
  assert.equal(pat.tok, "P");
  assert.equal(pat.body.committer, undefined, "a personal token's commit is never signed by GitHub - left alone");
  // contents API too, and the identity is looked up once
  await runWithContext({ tokenChoice: "reserve" }, () => gh("PUT", "/repos/alice/r/contents/a.txt", { message: "m", content: "eA==" }));
  const put = g.calls.find((c) => c.method === "PUT");
  assert.deepEqual(JSON.parse(put.body).committer, bot);
  assert.equal(g.calls.filter((c) => c.u === "/app").length, 1, "bot identity cached");
  // reads are never touched
  await runWithContext({ tokenChoice: "reserve" }, () => gh("GET", "/repos/alice/r/git/commits/abc"));
  assert.equal(g.calls.at(-1).body, undefined);
  assert.ok(pool.stats().commit_signing.unsigned >= 2);
});

test("pool: signed: true (runSigned) or BOT_COMMIT_SIGNING=on leaves the app's commit for GitHub to sign", async () => {
  for (const mode of ["call", "env"]) {
    const g = fakeGitHub();
    const env = { ALLOWED_OWNERS: "alice", ...(mode === "env" ? { BOT_COMMIT_SIGNING: "on" } : {}) };
    const pool = makeTokenPool({ primary: "P", appId: "9", appKey: PEM, fetchImpl: g.fetchImpl, env });
    await pool.init();
    const gh = makeGh("P", (u, i) => pool.fetch(u, i));
    const go = () => gh("POST", "/repos/alice/r/git/commits", { message: "m", tree: "t", parents: ["p"] });
    await runWithContext({ tokenChoice: "reserve" }, () => (mode === "call" ? runSigned(go) : go()));
    const [app] = commitBodies(g);
    assert.equal(app.tok, "APP");
    assert.equal(app.body.committer, undefined, `${mode}: no committer -> GitHub signs`);
    assert.equal(app.body.author, undefined);
  }
});

// ---- official writes rerouted when they would use the app token ----
function routeRig({ tokenName = "app", existing = {}, rule = null, extra = null } = {}) {
  const commits = [];
  const gh = async (method, url) => {
    const m = /\/contents\/(.+)\?ref=/.exec(url);
    const p = m ? decodeURIComponent(m[1]) : "";
    if (existing[p] === "dir") return { status: 200, data: [] };
    if (existing[p]) return { status: 200, data: { sha: existing[p] } };
    return { status: 404, data: null };
  };
  const commitChanges = async (_gh, a) => {
    const files = await a.build("HEAD1");
    commits.push({ ...a, files });
    const out = {};
    for (const f of files) if (!f.delete) out[f.path] = { blob_sha: "b-" + f.path, bytes: f.bytes.length };
    return { commit: "C" + commits.length, files: out };
  };
  const pool = { current: () => "TOK", nameOf: () => tokenName,
    ruleToken: () => (rule === "error" ? { error: "REPO_TOKEN_RULE: no" } : rule ? { name: rule, token: "R", src: { name: rule } } : null),
    extraFor: async () => (extra ? { name: extra, token: "X" } : null) };
  const route = makeUnsignedOfficialWrites({ gh, pool, commitChanges, env: {}, stats: { routed_official: 0, route_errors: 0 } });
  return { route, commits };
}
const parse = (r) => JSON.parse(r.content[0].text);

test("official route: push_files / create_or_update_file / delete_file run as our own commit when the app token would be used", async () => {
  const { route, commits } = routeRig({ existing: { "old.txt": "s-old" } });
  const base = { owner: "o", repo: "r", branch: "main", message: "msg" };
  let r = await route("push_files", { ...base, files: [{ path: "/a.md", content: "A" }, { path: "b/c.md", content: "C" }] });
  assert.equal(r.isError, false);
  assert.deepEqual(commits[0].files.map((f) => [f.path, f.bytes.toString()]), [["a.md", "A"], ["b/c.md", "C"]]);
  assert.equal(parse(r).object.sha, "C1");
  assert.equal(parse(r).unsigned_bot_commit, true);
  r = await route("create_or_update_file", { ...base, path: "new.txt", content: "n" });
  assert.equal(parse(r).content.sha, "b-new.txt");
  assert.equal(parse(r).commit.sha, "C2");
  r = await route("create_or_update_file", { ...base, path: "old.txt", content: "u", sha: "s-old" });
  assert.equal(r.isError, false, "update with the right sha");
  r = await route("delete_file", { ...base, path: "old.txt" });
  assert.equal(r.isError, false);
  assert.equal(commits.at(-1).files[0].delete, true);
  assert.equal(parse(r).content, null);
});

test("official route: same refusals as GitHub (missing / wrong sha, missing file, folder) and nothing committed", async () => {
  const { route, commits } = routeRig({ existing: { "old.txt": "s-old", d: "dir" } });
  const base = { owner: "o", repo: "r", branch: "main", message: "msg" };
  let r = await route("create_or_update_file", { ...base, path: "old.txt", content: "u" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /"sha" wasn't supplied.*nothing written/);
  r = await route("create_or_update_file", { ...base, path: "old.txt", content: "u", sha: "nope" });
  assert.match(r.content[0].text, /does not match nope.*nothing written/);
  r = await route("delete_file", { ...base, path: "gone.txt" });
  assert.match(r.content[0].text, /not found on main/);
  r = await route("create_or_update_file", { ...base, path: "d", content: "x" });
  assert.match(r.content[0].text, /is a folder/);
  assert.equal(commits.length, 0);
});

test("official route: not taken for a personal token, a signed call, other tools or incomplete arguments", async () => {
  const base = { owner: "o", repo: "r", branch: "main", message: "msg", path: "a", content: "x" };
  assert.equal(await routeRig({ tokenName: "primary" }).route("create_or_update_file", base), null);
  const { route } = routeRig();
  assert.equal(await runWithContext({}, () => runSigned(() => route("create_or_update_file", base))), null);
  assert.equal(await route("merge_pull_request", { owner: "o", repo: "r", pullNumber: 1 }), null);
  assert.equal(await route("create_or_update_file", { ...base, branch: undefined }), null, "GitHub gives its own error");
  assert.equal(await route("push_files", { ...base, files: [] }), null);
});

test("official route follows the same token order as the official path: repo rule, extra token, current pick", async () => {
  const base = { owner: "o", repo: "r", branch: "main", message: "msg", path: "n.txt", content: "x" };
  // pool default is the PAT, but a repository rule sends this repo to the app -> ours (else GitHub would sign)
  let r = await routeRig({ tokenName: "primary", rule: "app" }).route("create_or_update_file", base);
  assert.equal(r && r.isError, false, "rule -> app is rerouted");
  // pool default is the app, but the rule says main -> official tool unchanged (a PAT commit is never signed)
  assert.equal(await routeRig({ tokenName: "app", rule: "primary" }).route("create_or_update_file", base), null);
  // an extra token (friend's PAT) serves the repo -> official tool unchanged
  assert.equal(await routeRig({ tokenName: "app", extra: "friend" }).route("create_or_update_file", base), null);
  // an 'only' rule that cannot run -> the official path reports it; we step aside
  assert.equal(await routeRig({ tokenName: "app", rule: "error" }).route("create_or_update_file", base), null);
});

// ---- the handler: `signed` is taken off the arguments and turns signing on for that call only ----
async function call(h, key, msg) {
  const body = Buffer.from(JSON.stringify(msg));
  const req = { method: "POST", url: "/mcp", headers: { "x-runner-key": key }, async *[Symbol.asyncIterator]() { yield body; } };
  let out = "";
  const res = { writeHead() {}, end(s) { out = s || ""; } };
  await h.http(req, res);
  return JSON.parse(out);
}

test("handler: signed is stripped before the argument check and only that call is signed", async () => {
  const key = "k".repeat(20);
  const seen = [];
  const tools = { read_file_any_size: async (a) => { seen.push({ args: a, signed: commitSigningRequested() }); return { ok: true }; } };
  const h = createHandler({ runnerKey: key, token: "T", gmsUrl: "http://x/", tools, callOfficialImpl: async () => ({ result: { tools: [] } }) });
  let r = await call(h, key, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file_any_size", arguments: { signed: true } } });
  assert.equal(r.result.isError, false, JSON.stringify(r));
  r = await call(h, key, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_file_any_size", arguments: {} } });
  assert.deepEqual(seen, [{ args: {}, signed: true }, { args: {}, signed: false }]);
  // official calls: the route sees the signed flag too and steps aside
  const routed = [];
  const h2 = createHandler({ runnerKey: key, token: "T", gmsUrl: "http://x/", tools: {}, callOfficialImpl: async (_u, _t, m) => ({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "official" }], isError: false } }),
    officialCommitRoute: async (name, args) => { routed.push({ name, args, signed: commitSigningRequested() }); return commitSigningRequested() ? null : { content: [{ type: "text", text: "ours" }], isError: false }; } });
  r = await call(h2, key, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_or_update_file", arguments: { path: "a", signed: true } } });
  assert.equal(r.result.content[0].text, "official");
  r = await call(h2, key, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_or_update_file", arguments: { path: "a" } } });
  assert.equal(r.result.content[0].text, "ours");
  assert.deepEqual(routed.map((x) => [x.args, x.signed]), [[{ path: "a" }, true], [{ path: "a" }, false]]);
});
