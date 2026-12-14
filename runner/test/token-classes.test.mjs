import test from "node:test";
import assert from "node:assert/strict";
import { makeExtraTokens, inScope, readPermissions, cleanGroups } from "../extra-tokens.mjs";
import { runWithContext, contextFromHeaders } from "../call-context.mjs";

// 2026-12-15 (owner): token classes. use = how a connection on "default" ("*") gets an extra token: full / read / off;
// scope = owner or owner/repo patterns; @groups and <App>:<account> in a connection's list; x-mcp-read-only makes extra
// tokens read-only and extra Apps mint installation tokens GitHub limits to reading.
const J = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
const KEYPEM = "-----BEGIN RSA PRIVATE KEY-----\nFAKE\n-----END RSA PRIVATE KEY-----\n";

// Fake Worker + GitHub. PATs: F (friend, push on friend/*), G (other, push on other/x + friend/shared).
// App "fapp" (id 77): installation 11 on "friend" (friend/proj), 12 on "Org2" (org2/lib); every permission write.
function fake({ tokens, groups = {} }) {
  const calls = [];
  let n = 0;
  const accounts = { F: "friend", G: "other" };
  const reach = { F: { "friend/proj": true, "friend/shared": true }, G: { "other/x": true, "friend/shared": true } };
  const fetchImpl = async (url, init = {}) => {
    const u = String(url).replace("https://api.github.com", "");
    const auth = String((init.headers || {}).authorization || "").replace(/^Bearer /, "");
    calls.push({ u, method: init.method || "GET", auth, body: init.body });
    if (String(url).startsWith("https://w.example/runner/tokens")) {
      if (init.method === "POST") return J(200, { ok: true });
      return J(200, { version: 1, prefer_default: "mine", tokens, groups });
    }
    if (u === "/user") return accounts[auth] ? J(200, { login: accounts[auth] }) : J(401, {});
    if (u.startsWith("/rate_limit")) return J(200, { resources: { core: { limit: 5000, remaining: 4000, reset: 9999999999 } } });
    if (u.startsWith("/user/repos")) {
      const page = Number(new URL("https://x" + u).searchParams.get("page"));
      return J(200, page === 1 ? Object.entries(reach[auth] || {}).map(([full_name, push]) => ({ full_name, permissions: { pull: true, push } })) : []);
    }
    if (u === "/app") return auth.startsWith("JWT:77") ? J(200, { slug: "fhelp" }) : J(401, {});
    if (u.startsWith("/app/installations?")) return J(200, [
      { id: 11, account: { login: "Friend" }, permissions: { contents: "write", workflows: "write", issues: "write", metadata: "read" } },
      { id: 12, account: { login: "Org2" }, permissions: { contents: "write", administration: "admin" } }]);
    const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(u);
    if (m) { n++; const ro = !!init.body; return J(201, { token: `ghs_${ro ? "ro" : "rw"}${m[1]}_${n}`, expires_at: new Date(Date.now() + 3600000).toISOString() }); }
    if (u.startsWith("/installation/repositories")) {
      const inst = /^ghs_r[ow](\d+)_/.exec(auth)[1];
      return J(200, { repositories: (inst === "11" ? ["Friend/proj"] : ["Org2/lib"]).map((full_name) => ({ full_name })) });
    }
    if (/^\/repos\/[^/]+\/[^/?]+$/.test(u)) return J(404, {}); // the main token reaches none of these
    return J(404, {});
  };
  return { fetchImpl, calls };
}
const pat = (name, token, extra = {}) => ({ name, token, prefer: "default", ...extra });
const app = (extra = {}) => ({ name: "fapp", kind: "app", app_id: "77", key: KEYPEM, prefer: "default",
  approved: [{ id: "11", account: "friend" }, { id: "12", account: "org2" }], ...extra });
async function make(cfg) {
  const f = fake(cfg);
  const x = makeExtraTokens({ primary: "P", workerUrl: "https://w.example", runnerKey: "k".repeat(20), fetchImpl: f.fetchImpl, jwt: (id) => `JWT:${id}`, mask: null });
  await x.init();
  return { x, f };
}
const as = (headers, fn) => runWithContext(contextFromHeaders(headers), fn);
const name = (v) => (v ? v.name : null);

test("helpers: inScope (owner = owner/*, globs stay inside one path part), readPermissions, cleanGroups", () => {
  assert.equal(inScope([], "a/b"), true);
  assert.equal(inScope(["friend"], "friend/proj"), true);
  assert.equal(inScope(["friend"], "friend2/proj"), false);
  assert.equal(inScope(["friend/p*"], "friend/proj"), true);
  assert.equal(inScope(["friend/p*"], "friend/x"), false);
  assert.equal(inScope(["fr*"], "friend/x"), true);
  assert.equal(inScope(["*"], "a/b"), true);
  assert.equal(inScope(["a.b"], "axb/c"), false, "dots are literal");
  assert.deepEqual(readPermissions({ contents: "write", workflows: "write", profile: "write", administration: "admin", metadata: "read", x: "none" }),
    { contents: "read", administration: "read", metadata: "read" });
  assert.deepEqual(readPermissions({}), { metadata: "read" });
  assert.deepEqual(cleanGroups({ ok: ["a", "B"], "bad name": ["a"], e: "x" }), { ok: ["a", "b"] });
});

test("use on a default connection (*): full = read + write, read = reads only, off = not used", async () => {
  const { x } = await make({ tokens: [pat("f", "F", { use: "read" }), pat("g", "G", { use: "off" })] });
  await as({ "x-mcp-tokens": "*" }, async () => {
    assert.equal(name(await x.resolve({ owner: "friend", repo: "proj" })), "f", "read class: reads");
    assert.equal(await x.resolve({ owner: "friend", repo: "proj", write: true }), null, "read class: no writes");
    assert.match(x.useNamed({ name: "f", owner: "friend", repo: "proj", write: true }).problem, /read-only/);
    assert.equal(await x.resolve({ owner: "other", repo: "x" }), null, "off class: never on default");
    assert.match(x.useNamed({ name: "g", owner: "other", repo: "x" }).problem, /only listed/);
  });
  // naming them on a connection lifts the class
  await as({ "x-mcp-tokens": "f,g" }, async () => {
    assert.equal(name(await x.resolve({ owner: "friend", repo: "proj", write: true })), "f");
    assert.equal(name(await x.resolve({ owner: "other", repo: "x", write: true })), "g");
  });
  const s = x.stats().tokens;
  assert.deepEqual(s.map((t) => [t.name, t.use]), [["f", "read"], ["g", "off"]]);
});

test("records without use read as full (unchanged behaviour)", async () => {
  const { x } = await make({ tokens: [pat("f", "F")] });
  await as({ "x-mcp-tokens": "*" }, async () => {
    assert.equal(name(await x.resolve({ owner: "friend", repo: "proj", write: true })), "f");
  });
  assert.equal(x.stats().tokens[0].use, "full");
});

test("scope limits a token everywhere, even when a connection names it", async () => {
  const { x } = await make({ tokens: [pat("g", "G", { scope: ["other"] })] });
  for (const h of ["*", "g"]) await as({ "x-mcp-tokens": h }, async () => {
    assert.equal(name(await x.resolve({ owner: "other", repo: "x", write: true })), "g", h);
    assert.equal(await x.resolve({ owner: "friend", repo: "shared" }), null, h + ": outside its scope");
    assert.match(x.useNamed({ name: "g", owner: "friend", repo: "shared" }).problem, /limited to other/);
  });
  assert.deepEqual(x.stats().tokens[0].scope, ["other"]);
});

test("@groups expand in a connection's list; unknown groups give nothing", async () => {
  const { x } = await make({ tokens: [pat("f", "F", { use: "off" }), pat("g", "G", { use: "off" })], groups: { friends: ["f"] } });
  await as({ "x-mcp-tokens": "@friends" }, async () => {
    assert.equal(name(await x.resolve({ owner: "friend", repo: "proj", write: true })), "f");
    assert.equal(await x.resolve({ owner: "other", repo: "x" }), null, "g is not in the group");
  });
  await as({ "x-mcp-tokens": "@nobody" }, async () => {
    assert.equal(await x.resolve({ owner: "friend", repo: "proj" }), null);
  });
});

test("read-only connection (x-mcp-read-only: 1): named tokens read, never write", async () => {
  const { x } = await make({ tokens: [pat("f", "F")] });
  await as({ "x-mcp-tokens": "f", "x-mcp-read-only": "1" }, async () => {
    assert.equal(name(await x.resolve({ owner: "friend", repo: "proj" })), "f");
    assert.equal(await x.resolve({ owner: "friend", repo: "proj", write: true }), null);
    assert.match(x.useNamed({ name: "f", owner: "friend", repo: "proj", write: true }).problem, /read-only/);
  });
  assert.equal(contextFromHeaders({ "x-mcp-read-only": "true" }).readOnly, false, "only the exact value 1");
});

test("App: class off by default on '*'; <App>:<account> picks one installation; <App>:* every one", async () => {
  const { x } = await make({ tokens: [app({ use: "off" })] });
  await as({ "x-mcp-tokens": "*" }, async () => {
    assert.equal(await x.resolve({ owner: "friend", repo: "proj" }), null);
  });
  await as({ "x-mcp-tokens": "fapp:friend" }, async () => {
    const w = await x.resolve({ owner: "friend", repo: "proj", write: true });
    assert.equal(name(w), "fapp"); assert.match(w.token, /^ghs_rw11_/);
    assert.equal(await x.resolve({ owner: "org2", repo: "lib" }), null, "the other installation is not named");
    assert.match(x.useNamed({ name: "fapp", owner: "org2", repo: "lib" }).problem, /may not use/);
  });
  await as({ "x-mcp-tokens": "fapp:*" }, async () => {
    assert.match((await x.resolve({ owner: "org2", repo: "lib", write: true })).token, /^ghs_rw12_/);
  });
});

test("App read level: a separate installation token minted with read permissions only (workflows dropped)", async () => {
  const { x, f } = await make({ tokens: [app({ use: "read" })] });
  await as({ "x-mcp-tokens": "*" }, async () => {
    const r = await x.resolve({ owner: "friend", repo: "proj" });
    assert.match(r.token, /^ghs_ro11_/, "read-only token, not the full one");
    assert.equal(await x.resolve({ owner: "friend", repo: "proj", write: true }), null);
  });
  const mint = f.calls.find((c) => c.u === "/app/installations/11/access_tokens" && c.body);
  assert.deepEqual(JSON.parse(mint.body), { permissions: { contents: "read", issues: "read", metadata: "read" } });
  // a full connection naming it still gets the write token; both are cached separately
  await as({ "x-mcp-tokens": "fapp" }, async () => {
    const w = await x.resolve({ owner: "friend", repo: "proj", write: true });
    assert.match(w.token, /^ghs_rw11_/);
    const again = await x.resolve({ owner: "friend", repo: "proj" });
    assert.match(again.token, /^ghs_rw11_/, "full level reads with the full token");
  });
  await as({ "x-mcp-tokens": "fapp", "x-mcp-read-only": "1" }, async () => {
    const r1 = await x.resolve({ owner: "friend", repo: "proj" });
    const r2 = await x.resolve({ owner: "friend", repo: "proj" });
    assert.match(r1.token, /^ghs_ro11_/);
    assert.equal(r1.token, r2.token, "cached");
    assert.equal(x.nameOf(r1.token), "fapp");
    assert.ok(x.secrets().includes(r1.token), "masked in output");
  });
});
