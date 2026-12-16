// Weekly admin-event history, the I/O side (worker/src/admin-events-io.js), against a tiny
// in-memory GitHub contents API.  Run: node --test worker/test/admin-events-io.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveIdentity, listWeeks, readWeek, flushOutbox, GH_API, GH_API_VERSION, GH_USER_AGENT, GH_TIMEOUT_MS, APP_TOKEN_SKEW_MS, FLUSH_RETRIES } from "../src/admin-events-io.js";
import { outboxAdd, parseWeek, validateEventsSettings } from "../src/admin-events.js";

const TOKEN = "main-token-0123456789abcdef";
const REPO = "acme/github-mcp-config";
const CFG = Object.freeze({ repo: REPO, branch: "main" });
const NOW = Date.parse("2026-12-16T04:00:00.000Z");
const W51 = "events/2026/W51.jsonl";
const W52 = "events/2026/W52.jsonl";

const blobSha = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const line = (at, text, seq) => JSON.stringify({ at, text, seq });
const fill = (events) => events.reduce((o, e) => outboxAdd(o, e), undefined);
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// A tiny GitHub. files: { branch: { path: text | Buffer } }.
function fakeGitHub({ repo = REPO, files = { main: {} }, tokens = [TOKEN], readOnly = [], now = () => NOW } = {}) {
  const gh = {
    calls: [], commits: [], minted: [], valid: new Set(tokens), readOnly: new Set(readOnly), jwts: new Set(), installed: true, installationId: 77, hook: null,
    branches: new Map(Object.entries(files).map(([b, fs]) => [b, new Map(Object.entries(fs).map(([p, v]) => [p, Buffer.isBuffer(v) ? v : Buffer.from(v, "utf8")]))])),
    text(path, branch = "main") { const b = gh.branches.get(branch).get(path); return b === undefined ? undefined : b.toString("utf8"); },
    put(path, text, branch = "main") { gh.branches.get(branch).set(path, Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8")); },
    count(method, re) { return gh.calls.filter((c) => c.method === method && (!re || re.test(c.path))).length; },
  };
  gh.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const call = { method: init.method || "GET", path: u.pathname, ref: u.searchParams.get("ref"), headers: init.headers || {}, signal: init.signal, body: init.body === undefined ? undefined : JSON.parse(init.body), origin: u.origin };
    gh.calls.push(call);
    if (gh.hook) { const r = await gh.hook(call, gh); if (r) return r; }
    const auth = String(call.headers.authorization || "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    // --- App endpoints (JWT)
    if (call.path === `/repos/${repo}/installation`) {
      if (!gh.jwts.has(bearer)) return json(401, { message: "A JSON web token could not be decoded" });
      return gh.installed ? json(200, { id: gh.installationId, account: { login: repo.split("/")[0] } }) : json(404, { message: "Not Found" });
    }
    let m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(call.path);
    if (m) {
      if (!gh.jwts.has(bearer)) return json(401, { message: "A JSON web token could not be decoded" });
      const token = `ghs_installation${String(gh.minted.length + 1).padStart(20, "0")}`;
      const expires_at = new Date(now() + 3600000).toISOString();
      gh.minted.push({ token, expires_at, body: call.body, id: Number(m[1]) });
      gh.valid.add(token);
      return json(201, { token, expires_at, permissions: { contents: "write" }, repository_selection: "selected" });
    }
    // --- everything else needs a token
    if (!gh.valid.has(bearer)) return json(401, { message: "Bad credentials" });
    if (call.path === `/repos/${repo}`) return json(200, { full_name: repo, private: true });
    m = new RegExp(`^/repos/${repo}/branches/(.+)$`).exec(call.path);
    if (m) return gh.branches.has(decodeURIComponent(m[1])) ? json(200, { name: decodeURIComponent(m[1]) }) : json(404, { message: "Branch not found" });
    m = new RegExp(`^/repos/${repo}/contents/(.+)$`).exec(call.path);
    if (!m) return json(404, { message: "Not Found" });
    const path = decodeURIComponent(m[1]);
    if (call.method === "GET") {
      const tree = gh.branches.get(call.ref);
      if (!tree) return json(404, { message: `No commit found for the ref ${call.ref}` });
      const file = tree.get(path);
      if (file !== undefined) {
        if (String(call.headers.accept).includes("raw")) return new Response(file, { status: 200, headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" } });
        const big = file.length > 1024 * 1024;
        return json(200, { type: "file", path, sha: blobSha(file), size: file.length, encoding: big ? "none" : "base64", content: big ? "" : file.toString("base64") });
      }
      const kids = new Map();
      for (const [p, bytes] of tree) {
        if (!p.startsWith(`${path}/`)) continue;
        const rest = p.slice(path.length + 1);
        const name = rest.split("/")[0];
        if (rest.includes("/")) kids.set(name, { type: "dir", name, path: `${path}/${name}`, sha: "0".repeat(40), size: 0 });
        else kids.set(name, { type: "file", name, path: p, sha: blobSha(bytes), size: bytes.length });
      }
      return kids.size ? json(200, [...kids.values()]) : json(404, { message: "Not Found" });
    }
    if (call.method === "PUT") {
      if (gh.readOnly.has(bearer)) return json(403, { message: "Resource not accessible by personal access token" });
      const tree = gh.branches.get(call.body.branch);
      if (!tree) return json(404, { message: `Branch ${call.body.branch} not found` });
      const had = tree.get(path);
      if (had !== undefined && !call.body.sha) return json(422, { message: "Invalid request.\n\n\"sha\" wasn't supplied." });
      if (had !== undefined && call.body.sha !== blobSha(had)) return json(409, { message: `${path} does not match ${call.body.sha}` });
      if (had === undefined && call.body.sha) return json(409, { message: "sha given for a file that does not exist" });
      const bytes = Buffer.from(call.body.content, "base64");
      tree.set(path, bytes);
      gh.commits.push({ path, message: call.body.message, branch: call.body.branch, bytes: bytes.length });
      return json(had === undefined ? 201 : 200, { content: { path, sha: blobSha(bytes) }, commit: { message: call.body.message } });
    }
    return json(405, { message: "nope" });
  };
  gh.deps = { fetch: gh.fetch, now };
  return gh;
}

const allText = (v) => JSON.stringify(v);

// ---------------------------------------------------------------- the module takes everything from outside

test("admin-events-io.js uses no global fetch and no clock of its own", () => {
  const src = readFileSync(new URL("../src/admin-events-io.js", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.ok(!/(?<![.\w])fetch\s*\(/.test(code), "fetch only as deps.fetch");
  assert.ok(!/Date\.now\s*\(/.test(code), "no Date.now");
  assert.ok(!/new Date\(\s*\)/.test(code), "no new Date()");
  assert.ok(!/globalThis|process\.|console\./.test(code));
  assert.deepEqual([...code.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]), ["./admin-events.js"], "its only import is the pure core");
  assert.equal(GH_API, "https://api.github.com");
  assert.equal(GH_TIMEOUT_MS, 15000);
  assert.equal(APP_TOKEN_SKEW_MS, 300000);
  assert.equal(FLUSH_RETRIES, 3);
});

test("every GitHub call carries the headers and a timeout signal", async () => {
  const gh = fakeGitHub({ files: { main: { [W51]: `${line("2026-12-14T08:00:00.000Z", "old", 1)}\n` } } });
  const o = { seq: 1, items: [{ at: "2026-12-16T02:00:00.000Z", text: "new", seq: 2 }, { at: "2026-12-23T02:00:00.000Z", text: "next week", seq: 3 }] };
  const jwt = "jwt.for.tests";
  gh.jwts.add(jwt);
  await listWeeks(CFG, TOKEN, gh.deps);
  await readWeek(CFG, TOKEN, W51, gh.deps);
  await flushOutbox(CFG, TOKEN, o, gh.deps);
  await flushOutbox({ ...CFG, branch: "gone" }, TOKEN, o, gh.deps);
  await resolveIdentity({}, "bot", REPO, gh.deps, { loadToken: async () => ({ kind: "app", app_id: "1", key: "PEM" }), appJwt: async () => jwt, cache: new Map() });
  assert.ok(gh.calls.length >= 12);
  for (const c of gh.calls) {
    const where = `${c.method} ${c.path}`;
    assert.equal(c.origin, "https://api.github.com", where);
    assert.match(c.headers.authorization, /^Bearer \S+$/, where);
    assert.equal(c.headers["x-github-api-version"], "2022-11-28", where);
    assert.equal(c.headers["x-github-api-version"], GH_API_VERSION);
    assert.equal(c.headers["user-agent"], "custom-github-mcp", where);
    assert.equal(c.headers["user-agent"], GH_USER_AGENT);
    assert.match(c.headers.accept, /^application\/vnd\.github(\.raw)?\+json$/, where);
    assert.ok(c.signal instanceof AbortSignal, `${where} has a timeout signal`);
    assert.equal(c.headers["content-type"], c.body === undefined ? undefined : "application/json", where);
  }
  assert.ok(gh.calls.some((c) => c.method === "PUT") && gh.calls.some((c) => c.method === "POST"));
});

// ---------------------------------------------------------------- resolveIdentity

test("resolveIdentity: main is env.MCP_GH_PAT", async () => {
  const gh = fakeGitHub();
  assert.deepEqual(await resolveIdentity({ MCP_GH_PAT: TOKEN }, "main", REPO, gh.deps, {}), { token: TOKEN, who: "main" });
  assert.deepEqual(await resolveIdentity({ MCP_GH_PAT: ` ${TOKEN}\n` }, "", REPO, gh.deps), { token: TOKEN, who: "main" }, "empty identity means main; helpers may be left out");
  assert.deepEqual(await resolveIdentity({ MCP_GH_PAT: TOKEN }, undefined, REPO, gh.deps, null), { token: TOKEN, who: "main" });
  for (const env of [{}, { MCP_GH_PAT: "" }, { MCP_GH_PAT: "  " }, null, undefined]) {
    const r = await resolveIdentity(env, "main", REPO, gh.deps, {});
    assert.match(r.error, /main token \(MCP_GH_PAT\) is not set/);
    assert.equal(r.token, undefined);
  }
  assert.equal(gh.calls.length, 0, "no GitHub call for the main token");
});

test("resolveIdentity: a named PAT from the token page; an unknown name is an error", async () => {
  const gh = fakeGitHub();
  const asked = [];
  const helpers = { loadToken: async (name) => { asked.push(name); return name === "reserve" ? { token: "pat-of-reserve-123456" } : null; } };
  assert.deepEqual(await resolveIdentity({ MCP_GH_PAT: TOKEN }, "reserve", REPO, gh.deps, helpers), { token: "pat-of-reserve-123456", who: "reserve" });
  const unknown = await resolveIdentity({ MCP_GH_PAT: TOKEN }, "ghost", REPO, gh.deps, helpers);
  assert.match(unknown.error, /no token named "ghost"/);
  assert.equal(unknown.token, undefined, "never falls back to the main token");
  assert.deepEqual(asked, ["reserve", "ghost"]);
  assert.match((await resolveIdentity({ MCP_GH_PAT: TOKEN }, "x", REPO, gh.deps, {})).error, /no token named "x"/);
  assert.match((await resolveIdentity({ MCP_GH_PAT: TOKEN }, "x", REPO, gh.deps, { loadToken: async () => ({ token: "" }) })).error, /is empty/);
  const thrown = await resolveIdentity({ MCP_GH_PAT: TOKEN }, "x", REPO, gh.deps, { loadToken: async () => { throw new Error(`cannot open ${TOKEN}`); } });
  assert.match(thrown.error, /could not be read/);
  assert.ok(!thrown.error.includes(TOKEN));
  assert.equal(gh.calls.length, 0);
});

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----";
function appHelpers(gh, extra = {}) {
  const h = { jwtCalls: [], cache: new Map(), loadToken: async (name) => (name === "bot" ? { kind: "app", app_id: "123456", key: PEM } : null), ...extra };
  h.appJwt = extra.appJwt || (async (appId, pem, nowSec) => { h.jwtCalls.push({ appId, pem, nowSec }); const jwt = `eyJhbGciOiJSUzI1NiJ9.jwt${h.jwtCalls.length}.sig`; gh.jwts.add(jwt); return jwt; });
  return h;
}

test("resolveIdentity: an App mints an installation token for just this repo with contents: write", async () => {
  const gh = fakeGitHub();
  const h = appHelpers(gh);
  const r = await resolveIdentity({ MCP_GH_PAT: TOKEN }, "bot", REPO, gh.deps, h);
  assert.deepEqual(r, { token: gh.minted[0].token, who: "bot", expires_at: new Date(NOW + 3600000).toISOString(), cached: false });
  assert.deepEqual(h.jwtCalls, [{ appId: "123456", pem: PEM, nowSec: Math.floor(NOW / 1000) }], "the JWT is made with the clock that was passed in");
  assert.deepEqual(gh.calls.map((c) => `${c.method} ${c.path}`), [`GET /repos/${REPO}/installation`, "POST /app/installations/77/access_tokens"]);
  assert.equal(gh.calls[0].headers.authorization, "Bearer eyJhbGciOiJSUzI1NiJ9.jwt1.sig");
  assert.equal(gh.calls[1].headers.authorization, "Bearer eyJhbGciOiJSUzI1NiJ9.jwt1.sig");
  assert.deepEqual(gh.calls[1].body, { repositories: ["github-mcp-config"], permissions: { contents: "write" } });
  // and the token works for a flush
  const f = await flushOutbox(CFG, r, fill([{ at: "2026-12-16T02:00:00.000Z", text: "written by the App" }]), gh.deps);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.wrote, [W51]);
});

test("resolveIdentity: the App token is cached per (name, repo) until 5 minutes before it ends", async () => {
  let now = NOW;
  const gh = fakeGitHub({ now: () => now });
  const h = appHelpers(gh);
  const env = { MCP_GH_PAT: TOKEN };
  const first = await resolveIdentity(env, "bot", REPO, gh.deps, h);
  const calls = gh.calls.length;
  now = NOW + 30 * 60000;
  const again = await resolveIdentity(env, "bot", REPO, gh.deps, h);
  assert.equal(again.token, first.token);
  assert.equal(again.cached, true);
  assert.equal(again.expires_at, first.expires_at);
  assert.equal(gh.calls.length, calls, "no GitHub call for a cached token");
  assert.equal(h.jwtCalls.length, 1, "and no new JWT");
  now = NOW + 55 * 60000 - 1;
  assert.equal((await resolveIdentity(env, "bot", REPO, gh.deps, h)).cached, true, "one ms before the 5-minute mark: still cached");
  now = NOW + 55 * 60000;
  const fresh = await resolveIdentity(env, "bot", REPO, gh.deps, h);
  assert.equal(fresh.cached, false, "5 minutes before the end a new one is made");
  assert.notEqual(fresh.token, first.token);
  assert.equal(gh.minted.length, 2);
  assert.equal((await resolveIdentity(env, "bot", REPO, gh.deps, h)).token, fresh.token, "the new one is cached in its place");
  assert.equal(h.cache.size, 1);
  assert.equal((await resolveIdentity(env, "bot", "Acme/GitHub-MCP-Config", gh.deps, h)).cached, true, "the repo name is not case sensitive");
});

test("resolveIdentity: the cache is per repo and per name; without a cache every call mints", async () => {
  const gh = fakeGitHub();
  const h = appHelpers(gh);
  const other = fakeGitHub({ repo: "acme/other" });
  other.jwts = gh.jwts;
  await resolveIdentity({}, "bot", REPO, gh.deps, h);
  const r2 = await resolveIdentity({}, "bot", "acme/other", other.deps, h);
  assert.equal(r2.cached, false, "another repo gets its own token");
  assert.deepEqual(other.minted[0].body.repositories, ["other"]);
  assert.deepEqual([...h.cache.keys()].sort(), ["bot|acme/github-mcp-config", "bot|acme/other"]);
  const h2 = appHelpers(gh, { cache: undefined });
  await resolveIdentity({}, "bot", REPO, gh.deps, h2);
  await resolveIdentity({}, "bot", REPO, gh.deps, h2);
  assert.equal(h2.jwtCalls.length, 2);
  const noExpiry = appHelpers(gh);
  gh.hook = (c) => (c.method === "POST" ? json(201, { token: "ghs_withoutexpiry0000000000" }) : null);
  assert.equal((await resolveIdentity({}, "bot", REPO, gh.deps, noExpiry)).token, "ghs_withoutexpiry0000000000");
  assert.equal(noExpiry.cache.size, 0, "a token without an end time is not cached");
});

test("resolveIdentity: App problems are clear and leak neither the JWT nor the key", async () => {
  const gh = fakeGitHub();
  const h = appHelpers(gh);
  gh.installed = false;
  const notInstalled = await resolveIdentity({}, "bot", REPO, gh.deps, h);
  assert.match(notInstalled.error, /App "bot" is not installed on acme\/github-mcp-config/);
  gh.installed = true;
  gh.hook = (c) => (c.method === "POST" ? json(422, { message: `The permissions requested are not granted to this installation. Bearer ${c.headers.authorization.slice(7)}` }) : null);
  const noPerm = await resolveIdentity({}, "bot", REPO, gh.deps, h);
  assert.match(noPerm.error, /Contents: read and write/);
  assert.equal(noPerm.status, 422);
  gh.hook = (c) => (c.path.endsWith("/installation") ? json(500, { message: `boom ${c.headers.authorization}` }) : null);
  const down = await resolveIdentity({}, "bot", REPO, gh.deps, h);
  assert.equal(down.status, 500);
  gh.hook = (c) => (c.method === "POST" ? json(201, { nothing: true }) : null);
  const empty = await resolveIdentity({}, "bot", REPO, gh.deps, h);
  assert.match(empty.error, /get a token for the App "bot"/);
  gh.hook = null;
  const badKey = await resolveIdentity({}, "bot", REPO, gh.deps, appHelpers(gh, { appJwt: async () => { throw new Error(`bad key ${PEM}`); } }));
  assert.match(badKey.error, /private key of the App "bot" cannot be used/);
  assert.match((await resolveIdentity({}, "bot", REPO, gh.deps, { loadToken: h.loadToken })).error, /cannot sign in here/);
  assert.match((await resolveIdentity({}, "bot", "", gh.deps, h)).error, /repo/);
  assert.match((await resolveIdentity({}, "bot", REPO, { fetch: gh.fetch }, h)).error, /no clock/);
  for (const r of [notInstalled, noPerm, down, empty, badKey]) {
    assert.equal(r.token, undefined);
    assert.ok(!/eyJ|MIIEvQ|BEGIN RSA/.test(allText(r)), allText(r));
  }
  assert.equal(h.cache.size, 0, "nothing is cached after a failure");
});

// ---------------------------------------------------------------- listWeeks

test("listWeeks: no events folder yet -> no weeks", async () => {
  const gh = fakeGitHub({ files: { main: { "profiles/tokens.json": "{}" } } });
  assert.deepEqual(await listWeeks(CFG, TOKEN, gh.deps), { weeks: [] });
  assert.deepEqual(gh.calls.map((c) => `${c.method} ${c.path} ${c.ref || ""}`.trim()), [`GET /repos/${REPO}/contents/events main`, `GET /repos/${REPO}/branches/main`]);
});

test("listWeeks: newest first, with sha and size, over several years; other files are ignored", async () => {
  const files = {
    "events/2026/W51.jsonl": "a\n", "events/2026/W05.jsonl": "bb\n", "events/2027/W01.jsonl": "ccc\n", "events/2025/W52.jsonl": "dddd\n", "events/2026/W53.jsonl": "e\n",
    "events/index.json": "{}", "events/README.md": "x", "events/2026/notes.txt": "x", "events/2026/W99.jsonl": "x", "events/2026/W51.2.jsonl": "x", "events/old/W01.jsonl": "x", "events/2026/sub/W02.jsonl": "x", "profiles/x.json": "{}",
  };
  const gh = fakeGitHub({ files: { main: files, other: { "events/2030/W01.jsonl": "z\n" } } });
  const r = await listWeeks(CFG, { token: TOKEN }, gh.deps);
  assert.deepEqual(r.weeks.map((w) => w.key), ["2027-W01", "2026-W53", "2026-W51", "2026-W05", "2025-W52"]);
  for (const w of r.weeks) {
    assert.equal(w.sha, blobSha(Buffer.from(files[w.path])), w.path);
    assert.equal(w.size, files[w.path].length);
    assert.deepEqual(Object.keys(w), ["key", "path", "sha", "size"]);
  }
  assert.equal(gh.calls.length, 4, "one call for events/ and one per year folder");
  assert.ok(gh.calls.every((c) => c.ref === "main"));
  assert.deepEqual((await listWeeks({ repo: REPO, branch: "other" }, TOKEN, gh.deps)).weeks.map((w) => w.key), ["2030-W01"], "the branch of the settings is the one that is read");
});

test("listWeeks: a missing branch, a wrong token, a wrong repo and bad arguments are errors, not an empty list", async () => {
  const gh = fakeGitHub({ files: { main: { [W51]: "x\n" } } });
  const gone = await listWeeks({ repo: REPO, branch: "events" }, TOKEN, gh.deps);
  assert.match(gone.error, /branch events does not exist in acme\/github-mcp-config/);
  assert.equal(gone.status, 404);
  assert.equal(gone.weeks, undefined);
  const badToken = await listWeeks(CFG, "wrong-token-123", gh.deps);
  assert.equal(badToken.status, 401);
  assert.match(badToken.error, /refused the token \(401\)/);
  assert.ok(!badToken.error.includes("wrong-token-123"));
  const badRepo = await listWeeks({ repo: "acme/nothing", branch: "main" }, TOKEN, gh.deps);
  assert.equal(badRepo.status, 404);
  assert.match(badRepo.error, /repo acme\/nothing does not exist or the identity cannot see it/);
  for (const cfg of [null, {}, { repo: "x", branch: "main" }, { repo: REPO }, { repo: REPO, branch: "" }]) assert.match((await listWeeks(cfg, TOKEN, gh.deps)).error, /repo \(owner\/name\) and branch are not set/);
  for (const tok of [undefined, null, "", {}, { token: "" }, 5]) assert.match((await listWeeks(CFG, tok, gh.deps)).error, /no token/);
  assert.match((await listWeeks(CFG, TOKEN, {})).error, /no fetch was passed in/);
  gh.put("events", "a file where the folder should be");
  gh.branches.get("main").delete(W51);
  assert.match((await listWeeks(CFG, TOKEN, gh.deps)).error, /it is a file, not a folder/);
});

// ---------------------------------------------------------------- readWeek

test("readWeek: text and sha; the text is read with the raw media type", async () => {
  const text = `${line("2026-12-14T08:00:00.000Z", "one — ünï 😀", 1)}\n${line("2026-12-15T08:00:00.000Z", "two", 2)}\n`;
  const gh = fakeGitHub({ files: { main: { [W51]: text, [W52]: "other\n" } } });
  const r = await readWeek(CFG, TOKEN, W51, gh.deps);
  assert.deepEqual(r, { text, sha: blobSha(Buffer.from(text)), size: Buffer.byteLength(text) });
  assert.deepEqual(gh.calls.map((c) => `${c.path} ${c.headers.accept}`), [`/repos/${REPO}/contents/events/2026 application/vnd.github+json`, `/repos/${REPO}/contents/events/2026/W51.jsonl application/vnd.github.raw+json`], "the sha is asked first, the text second");
  assert.equal(parseWeek(r.text).total, 2);
});

test("readWeek: with the sha from the listing it is one call", async () => {
  const gh = fakeGitHub({ files: { main: { [W51]: "x\n" } } });
  const { weeks } = await listWeeks(CFG, TOKEN, gh.deps);
  const before = gh.calls.length;
  const r = await readWeek(CFG, TOKEN, weeks[0].path, gh.deps, { sha: weeks[0].sha });
  assert.deepEqual(r, { text: "x\n", sha: weeks[0].sha, size: 2 });
  assert.equal(gh.calls.length - before, 1);
  assert.match(gh.calls.at(-1).headers.accept, /raw/);
});

test("readWeek: a file that is not there is {missing}, in an existing and in a missing folder", async () => {
  const gh = fakeGitHub({ files: { main: { [W51]: "x\n" } } });
  assert.deepEqual(await readWeek(CFG, TOKEN, W52, gh.deps), { missing: true });
  assert.deepEqual(await readWeek(CFG, TOKEN, "events/2031/W01.jsonl", gh.deps), { missing: true });
  assert.deepEqual(await readWeek(CFG, TOKEN, W52, gh.deps, { sha: "f".repeat(40) }), { missing: true }, "a stale sha for a file that is gone");
  const empty = fakeGitHub();
  assert.deepEqual(await readWeek(CFG, TOKEN, W51, empty.deps), { missing: true });
});

test("readWeek: a missing branch is an error, not {missing}", async () => {
  const gh = fakeGitHub({ files: { main: { [W51]: "x\n" } } });
  const r = await readWeek({ repo: REPO, branch: "nope" }, TOKEN, W51, gh.deps);
  assert.equal(r.missing, undefined);
  assert.equal(r.missing_branch, true);
  assert.match(r.error, /branch nope does not exist/);
  assert.equal(gh.count("PUT"), 0);
  assert.equal(gh.branches.has("nope"), false);
});

test("readWeek: a file over 1 MB comes back whole", async () => {
  const lines = [];
  for (let i = 1; i <= 9000; i += 1) lines.push(line(new Date(Date.parse("2026-12-14T00:00:00Z") + i * 60000).toISOString(), `connection ${String(i).padStart(16, "0")} set: tier=read-write, repos me/TDrive me/TDrive-docs — ünïcödé ✓`, i));
  const text = lines.join("\n") + "\n";
  assert.ok(Buffer.byteLength(text) > 1024 * 1024);
  const gh = fakeGitHub({ files: { main: { [W51]: text } } });
  const r = await readWeek(CFG, TOKEN, W51, gh.deps);
  assert.equal(r.text, text);
  assert.equal(r.size, Buffer.byteLength(text));
  assert.equal(r.sha, blobSha(Buffer.from(text)));
});

test("readWeek: bytes that are not UTF-8 are an error; a BOM and CRLF are kept as they are", async () => {
  const broken = Buffer.concat([Buffer.from(`${line("2026-12-14T08:00:00.000Z", "ok", 1)}\n`), Buffer.from([0xff, 0xfe, 0xc3, 0x28]), Buffer.from("\n")]);
  const gh = fakeGitHub({ files: { main: { [W51]: broken, [W52]: "\ufeffa\r\nb\r\n" } } });
  const r = await readWeek(CFG, TOKEN, W51, gh.deps);
  assert.match(r.error, /not valid UTF-8/);
  assert.equal(r.invalid, true);
  assert.equal(r.text, undefined);
  const bom = await readWeek(CFG, TOKEN, W52, gh.deps);
  assert.equal(bom.text, "\ufeffa\r\nb\r\n");
  assert.ok(Buffer.from(bom.text, "utf8").equals(gh.branches.get("main").get(W52)), "byte for byte");
});

test("readWeek: only week file paths are read", async () => {
  const gh = fakeGitHub({ files: { main: { "profiles/tokens.json": "{}" } } });
  for (const path of ["profiles/tokens.json", "events/index.json", "events/2026/W51.jsonl/../../../x", "../events/2026/W51.jsonl", "", null, undefined, 5, "events/2026/W54.jsonl"]) assert.match((await readWeek(CFG, TOKEN, path, gh.deps)).error, /not a week file path/, String(path));
  assert.equal(gh.calls.length, 0);
});

// ---------------------------------------------------------------- flushOutbox

test("flushOutbox: an empty outbox makes no call", async () => {
  const gh = fakeGitHub();
  for (const o of [undefined, null, {}, { seq: 9, items: [], dropped: 2 }]) {
    const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
    assert.deepEqual(r.wrote, []);
    assert.deepEqual(r.errors, []);
    assert.equal(r.stopped, false);
    assert.deepEqual(r.outbox.items, []);
  }
  assert.deepEqual((await flushOutbox(CFG, TOKEN, { seq: 9, items: [], dropped: 2 }, gh.deps)).outbox, { seq: 9, items: [], dropped: 2 }, "counter and dropped are kept");
  assert.equal(gh.calls.length, 0);
});

test("flushOutbox: new week files are created, one commit per week, and the outbox is emptied", async () => {
  const gh = fakeGitHub();
  const o = fill([
    { at: "2026-12-16T02:00:00.000Z", text: "connection 3fa9 set: tier=read-only" },
    { at: "2026-12-23T02:00:00.000Z", text: "ünïcödé — 日本語 😀 \"quoted\" \\ back\nline" },
    { at: "2026-12-16T03:00:00.000Z", what: "login ok (passcode)" },
    { at: "2027-01-01T03:00:00.000Z", text: "new year, old week" },
  ]);
  const input = JSON.stringify(o);
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(r, { outbox: { seq: 4, items: [], dropped: 0 }, wrote: [W51, W52, "events/2026/W53.jsonl"], errors: [], stopped: false });
  assert.equal(JSON.stringify(o), input, "the outbox that was passed in is not changed");
  assert.equal(gh.text(W51), `${line("2026-12-16T02:00:00.000Z", "connection 3fa9 set: tier=read-only", 1)}\n${line("2026-12-16T03:00:00.000Z", "login ok (passcode)", 3)}\n`);
  assert.equal(gh.text(W52), `${line("2026-12-23T02:00:00.000Z", "ünïcödé — 日本語 😀 \"quoted\" \\ back\nline", 2)}\n`);
  assert.deepEqual(gh.commits.map((c) => [c.path, c.message, c.branch]), [[W51, "admin events 2026-W51", "main"], [W52, "admin events 2026-W52", "main"], ["events/2026/W53.jsonl", "admin events 2026-W53", "main"]]);
  const puts = gh.calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 3);
  for (const p of puts) {
    assert.deepEqual(Object.keys(p.body).sort(), ["branch", "content", "message"], "a new file is sent without a sha");
    assert.match(p.body.content, /^[A-Za-z0-9+/]+=*$/);
    assert.ok(!p.body.message.includes("connection"), "no event text in the commit message");
  }
  assert.deepEqual(parseWeek(gh.text(W52)).events.map((e) => e.text), ["ünïcödé — 日本語 😀 \"quoted\" \\ back\nline"]);
  const weeks = await listWeeks(CFG, TOKEN, gh.deps);
  assert.deepEqual(weeks.weeks.map((w) => w.key), ["2026-W53", "2026-W52", "2026-W51"]);
});

test("flushOutbox: appends to an existing file with its sha and keeps the old bytes", async () => {
  const old = `${line("2026-12-14T08:00:00.000Z", "old one", 1)}\nthis line is broken {\n${line("2026-12-14T09:00:00.000Z", "old two", 2)}`; // no last newline
  const gh = fakeGitHub({ files: { main: { [W51]: old } } });
  const o = { seq: 2, items: [{ at: "2026-12-16T02:00:00.000Z", text: "new", seq: 3 }], dropped: 0 };
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(r.wrote, [W51]);
  assert.deepEqual(r.outbox.items, []);
  assert.equal(gh.text(W51), `${old}\n${line("2026-12-16T02:00:00.000Z", "new", 3)}\n`);
  const put = gh.calls.find((c) => c.method === "PUT");
  assert.equal(put.body.sha, blobSha(Buffer.from(old)));
  assert.equal(put.body.branch, "main");
  assert.equal(gh.commits.length, 1);
});

test("flushOutbox: writes to the branch of the settings and to no other", async () => {
  const gh = fakeGitHub({ files: { main: {}, "admin/events": {} } });
  const r = await flushOutbox({ repo: REPO, branch: "admin/events" }, TOKEN, fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]), gh.deps);
  assert.deepEqual(r.wrote, [W51]);
  assert.equal(gh.text(W51, "main"), undefined);
  assert.equal(parseWeek(gh.text(W51, "admin/events")).total, 1);
  assert.ok(gh.calls.filter((c) => c.method === "GET" && /contents/.test(c.path)).every((c) => c.ref === "admin/events"));
  const viaSettings = validateEventsSettings({ repo: REPO, branch: "admin/events", identity: "main" });
  assert.equal((await flushOutbox(viaSettings.value, TOKEN, fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]), gh.deps)).errors.length, 0, "the value of validateEventsSettings is a valid cfg");
});

test("flushOutbox: a conflict on the first PUT is retried after a fresh read - no line twice, none lost", async () => {
  const mineOld = line("2026-12-14T08:00:00.000Z", "already there", 1);
  const gh = fakeGitHub({ files: { main: { [W51]: `${mineOld}\n` } } });
  const theirs = line("2026-12-16T01:00:00.000Z", "written by someone else in between", 900);
  let raced = 0;
  gh.hook = (c) => {
    if (c.method === "PUT" && !raced) { raced += 1; gh.put(W51, `${gh.text(W51)}${theirs}\n`); }
    return null; // the real handler now answers 409: the sha is stale
  };
  const o = { seq: 1, items: [{ at: "2026-12-16T02:00:00.000Z", text: "mine a", seq: 2 }, { at: "2026-12-16T03:00:00.000Z", text: "mine b", seq: 3 }], dropped: 0 };
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.wrote, [W51]);
  assert.deepEqual(r.outbox.items, []);
  assert.equal(gh.count("PUT"), 2, "one refused, one accepted");
  assert.equal(gh.text(W51), `${mineOld}\n${theirs}\n${line("2026-12-16T02:00:00.000Z", "mine a", 2)}\n${line("2026-12-16T03:00:00.000Z", "mine b", 3)}\n`);
  assert.equal(gh.commits.length, 1);
});

test("flushOutbox: someone else wrote OUR lines in between (two flushes at once) - acked without a second copy", async () => {
  const gh = fakeGitHub({ files: { main: { [W51]: `${line("2026-12-14T08:00:00.000Z", "old", 1)}\n` } } });
  const o = { seq: 1, items: [{ at: "2026-12-16T02:00:00.000Z", text: "a", seq: 2 }, { at: "2026-12-16T03:00:00.000Z", text: "b", seq: 3 }], dropped: 0 };
  let raced = false;
  gh.hook = async (c) => {
    if (c.method !== "PUT" || raced) return null;
    raced = true;
    gh.hook = null;
    await flushOutbox(CFG, TOKEN, o, gh.deps); // the other flush wins
    gh.hook = () => null;
    return null;
  };
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.outbox.items, []);
  assert.deepEqual(r.wrote, [], "the retry found everything in the file: ack, no write");
  assert.equal(gh.commits.length, 1);
  assert.equal(parseWeek(gh.text(W51)).total, 3);
  assert.equal(gh.text(W51).split("\n").filter(Boolean).length, 3, "no line twice");
});

test("flushOutbox: 422 (\"sha\" wasn't supplied: the file appeared in between) is retried too", async () => {
  const gh = fakeGitHub();
  let raced = false;
  gh.hook = (c) => { if (c.method === "PUT" && !raced) { raced = true; gh.put(W51, `${line("2026-12-15T01:00:00.000Z", "theirs", 50)}\n`); } return null; };
  const r = await flushOutbox(CFG, TOKEN, fill([{ at: "2026-12-16T02:00:00.000Z", text: "mine" }]), gh.deps);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.wrote, [W51]);
  assert.equal(gh.text(W51), `${line("2026-12-15T01:00:00.000Z", "theirs", 50)}\n${line("2026-12-16T02:00:00.000Z", "mine", 1)}\n`);
});

test("flushOutbox: a file that keeps changing gives up after 1 + 3 tries, keeps that week queued and goes on with the next", async () => {
  const gh = fakeGitHub();
  let n = 0;
  gh.hook = (c) => (c.method === "PUT" && c.path.endsWith("W51.jsonl") ? (n += 1, json(409, { message: "is at 0000 but expected 1111" })) : null);
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "stuck" }, { at: "2026-12-23T02:00:00.000Z", text: "next week" }]);
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.equal(n, 4);
  assert.equal(n, FLUSH_RETRIES + 1);
  assert.deepEqual(r.wrote, [W52]);
  assert.deepEqual(r.outbox.items.map((e) => e.text), ["stuck"], "only the week that was written is acked");
  assert.equal(r.stopped, false);
  assert.deepEqual(r.errors.map((e) => [e.path, e.status]), [[W51, 409]]);
  assert.match(r.errors[0].error, /kept changing \(4 tries\); the events stay queued/);
  gh.hook = null;
  const later = await flushOutbox(CFG, TOKEN, r.outbox, gh.deps);
  assert.deepEqual(later.outbox.items, []);
  assert.deepEqual(later.wrote, [W51]);
});

test("flushOutbox: retry after a partial success - lines already in the file are acked without a write", async () => {
  const gh = fakeGitHub();
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-23T02:00:00.000Z", text: "b" }, { at: "2026-12-30T02:00:00.000Z", text: "c" }]);
  let puts = 0;
  gh.hook = (c) => (c.method === "PUT" && (puts += 1) === 2 ? json(500, { message: "Server Error" }) : null);
  const first = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(first.wrote, [W51]);
  assert.equal(first.stopped, true);
  assert.deepEqual(first.errors.map((e) => [e.path, e.status]), [[W52, 500]]);
  assert.deepEqual(first.outbox.items.map((e) => e.text), ["b", "c"]);
  gh.hook = null;
  // The caller could not save the acked outbox: the retry starts from the FULL one.
  const calls = gh.calls.length;
  const second = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.wrote, [W52, "events/2026/W53.jsonl"], "W51 is not written again");
  assert.deepEqual(second.outbox.items, []);
  assert.equal(gh.calls.slice(calls).filter((c) => c.method === "PUT").length, 2);
  assert.equal(gh.commits.filter((c) => c.path === W51).length, 1);
  for (const p of [W51, W52, "events/2026/W53.jsonl"]) assert.equal(gh.text(p).split("\n").filter(Boolean).length, 1, p);
  const third = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(third.wrote, []);
  assert.deepEqual(third.outbox.items, []);
  assert.equal(gh.commits.length, 3, "a third flush of the same outbox writes nothing");
});

test("flushOutbox: 403 stops at once, keeps the outbox and says what is wrong - without the token", async () => {
  const gh = fakeGitHub({ tokens: [TOKEN, "read-only-token-98765"], readOnly: ["read-only-token-98765"] });
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-23T02:00:00.000Z", text: "b" }]);
  const r = await flushOutbox(CFG, "read-only-token-98765", o, gh.deps);
  assert.equal(r.stopped, true);
  assert.deepEqual(r.wrote, []);
  assert.deepEqual(r.outbox, o);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].status, 403);
  assert.equal(r.errors[0].path, W51);
  assert.match(r.errors[0].error, /GitHub refused \(403\) - the identity may not write contents of acme\/github-mcp-config/);
  assert.equal(gh.count("PUT"), 1, "the second week is not tried");
  assert.equal(gh.commits.length, 0);
  assert.ok(!allText(r).includes("read-only-token-98765"));
});

test("flushOutbox: 401 and a wrong repo stop with a clear error and keep the outbox", async () => {
  const gh = fakeGitHub();
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-23T02:00:00.000Z", text: "b" }]);
  const bad = await flushOutbox(CFG, "expired-token-55555", o, gh.deps);
  assert.deepEqual([bad.stopped, bad.wrote, bad.errors[0].status], [true, [], 401]);
  assert.match(bad.errors[0].error, /refused the token \(401\) - the identity chosen for the event files is wrong or its token has expired/);
  assert.deepEqual(bad.outbox, o);
  assert.equal(gh.calls.length, 1, "one call, then stop");
  assert.ok(!allText(bad).includes("expired-token-55555"));
  const wrongRepo = await flushOutbox({ repo: "acme/typo", branch: "main" }, TOKEN, o, gh.deps);
  assert.deepEqual([wrongRepo.stopped, wrongRepo.wrote, wrongRepo.errors[0].status], [true, [], 404]);
  assert.match(wrongRepo.errors[0].error, /repo acme\/typo does not exist or the identity cannot see it/);
  assert.deepEqual(wrongRepo.outbox, o);
  assert.equal(gh.count("PUT"), 0);
  assert.ok(!allText(wrongRepo).includes(TOKEN));
});

test("flushOutbox: a missing branch is a clear error; no branch is created and nothing is written", async () => {
  const gh = fakeGitHub({ files: { main: { [W51]: "x\n" } } });
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]);
  const r = await flushOutbox({ repo: REPO, branch: "events" }, TOKEN, o, gh.deps);
  assert.equal(r.stopped, true);
  assert.deepEqual(r.wrote, []);
  assert.deepEqual(r.outbox, o);
  assert.match(r.errors[0].error, /branch events does not exist in acme\/github-mcp-config; create it or choose another branch/);
  assert.equal(r.errors[0].status, 404);
  assert.equal(gh.count("PUT"), 0);
  assert.equal(gh.count("POST"), 0);
  assert.deepEqual([...gh.branches.keys()], ["main"]);
  assert.equal(gh.text(W51), "x\n");
});

test("flushOutbox: a branch that goes away between read and write, and a token that can read but not write (404 on PUT)", async () => {
  const gh = fakeGitHub();
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]);
  gh.hook = (c) => { if (c.method === "PUT") { gh.branches.set("gone", gh.branches.get("main")); gh.branches.delete("main"); } return null; };
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.equal(r.stopped, true);
  assert.match(r.errors[0].error, /branch main does not exist/);
  assert.deepEqual(r.outbox, o);
  const gh2 = fakeGitHub();
  gh2.hook = (c) => (c.method === "PUT" ? json(404, { message: "Not Found" }) : null);
  const r2 = await flushOutbox(CFG, TOKEN, o, gh2.deps);
  assert.match(r2.errors[0].error, /can read acme\/github-mcp-config but may not write to it/);
  assert.deepEqual(r2.outbox, o);
});

test("flushOutbox: a server error, a rate limit and no answer stop and keep the outbox", async () => {
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }, { at: "2026-12-23T02:00:00.000Z", text: "b" }]);
  const down = fakeGitHub();
  down.hook = () => json(503, { message: "Service Unavailable" });
  const r1 = await flushOutbox(CFG, TOKEN, o, down.deps);
  assert.deepEqual([r1.stopped, r1.errors.length, r1.errors[0].status, down.calls.length], [true, 1, 503, 1]);
  assert.match(r1.errors[0].error, /GitHub answered 503 \(GitHub: Service Unavailable\)/);
  assert.deepEqual(r1.outbox, o);
  const limited = fakeGitHub();
  limited.hook = () => json(403, { message: "API rate limit exceeded for installation" }, { "x-ratelimit-remaining": "0" });
  const r2 = await flushOutbox(CFG, TOKEN, o, limited.deps);
  assert.match(r2.errors[0].error, /rate limit reached; try again later/);
  assert.deepEqual(r2.outbox, o);
  const secondary = fakeGitHub();
  secondary.hook = (c) => (c.method === "PUT" ? json(429, { message: "slow down" }, { "retry-after": "60" }) : null);
  assert.match((await flushOutbox(CFG, TOKEN, o, secondary.deps)).errors[0].error, /rate limit/);
  const offline = await flushOutbox(CFG, TOKEN, o, { fetch: async () => { throw new TypeError(`fetch failed for Bearer ${TOKEN}`); }, now: () => NOW });
  assert.deepEqual([offline.stopped, offline.errors[0].status], [true, 0]);
  assert.match(offline.errors[0].error, /GitHub could not be reached/);
  assert.deepEqual(offline.outbox, o);
  assert.ok(!allText(offline).includes(TOKEN));
  const weird = fakeGitHub();
  weird.hook = () => new Response("<html>bad gateway</html>", { status: 502 });
  assert.equal((await flushOutbox(CFG, TOKEN, o, weird.deps)).errors[0].status, 502, "an answer that is not JSON does not break it");
});

test("flushOutbox: a call that hangs is given up after the timeout", async () => {
  const hang = (url, init) => new Promise((resolve, reject) => { init.signal.addEventListener("abort", () => reject(init.signal.reason)); });
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]);
  const t0 = performance.now();
  const r = await flushOutbox(CFG, TOKEN, o, { fetch: hang, now: () => NOW, timeoutMs: 40 });
  assert.ok(performance.now() - t0 < 5000);
  assert.equal(r.stopped, true);
  assert.match(r.errors[0].error, /no answer from GitHub within/);
  assert.deepEqual(r.outbox, o);
});

test("flushOutbox: a file that is not UTF-8 is never rewritten", async () => {
  const broken = Buffer.from([0x7b, 0xff, 0xfe, 0x0a]);
  const gh = fakeGitHub({ files: { main: { [W51]: broken } } });
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]);
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.equal(r.stopped, true);
  assert.match(r.errors[0].error, /not valid UTF-8; it is left as it is/);
  assert.deepEqual(r.outbox, o);
  assert.equal(gh.count("PUT"), 0);
  assert.ok(gh.branches.get("main").get(W51).equals(broken));
});

test("flushOutbox: appending to a file over 1 MB keeps every old byte", async () => {
  const lines = [];
  for (let i = 1; i <= 9000; i += 1) lines.push(line(new Date(Date.parse("2026-12-14T00:00:00Z") + i * 60000).toISOString(), `connection ${String(i).padStart(16, "0")} set: tier=read-write, repos me/TDrive me/TDrive-docs — ünïcödé ✓ 😀`, i));
  const old = Buffer.from(`\ufeff${lines.join("\n")}\n`, "utf8");
  assert.ok(old.length > 1024 * 1024);
  const gh = fakeGitHub({ files: { main: { [W51]: old } } });
  let o = { seq: 9000, items: [], dropped: 0 };
  for (let i = 0; i < 25; i += 1) o = outboxAdd(o, { at: new Date(Date.parse("2026-12-20T12:00:00Z") + i * 1000).toISOString(), text: `new ${i} ✓` });
  const r = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.outbox.items, []);
  const now = gh.branches.get("main").get(W51);
  assert.ok(now.subarray(0, old.length).equals(old), "old part unchanged, byte for byte (BOM included)");
  assert.equal(now.subarray(old.length).toString("utf8"), o.items.map((e) => `${line(e.at, e.text, e.seq)}\n`).join(""));
  assert.equal(gh.calls.find((c) => c.method === "PUT").body.sha, blobSha(old));
  assert.match(gh.calls.find((c) => /W51\.jsonl$/.test(c.path) && c.method === "GET").headers.accept, /raw/);
  const again = await flushOutbox(CFG, TOKEN, o, gh.deps);
  assert.deepEqual(again.wrote, []);
  assert.equal(gh.commits.length, 1);
});

test("flushOutbox: bad arguments stop before any call", async () => {
  const gh = fakeGitHub();
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]);
  for (const [cfg, tok] of [[null, TOKEN], [{ repo: "nope", branch: "main" }, TOKEN], [CFG, ""], [CFG, null], [CFG, {}]]) {
    const r = await flushOutbox(cfg, tok, o, gh.deps);
    assert.equal(r.stopped, true);
    assert.equal(r.errors.length, 1);
    assert.deepEqual(r.outbox, o);
  }
  assert.equal(gh.calls.length, 0);
  const noFetch = await flushOutbox(CFG, TOKEN, o, undefined);
  assert.match(noFetch.errors[0].error, /no fetch was passed in/);
  assert.deepEqual(noFetch.outbox, o);
});

test("the token never shows up in any result, whatever GitHub answers", async () => {
  const o = fill([{ at: "2026-12-16T02:00:00.000Z", text: "a" }]);
  for (const status of [400, 401, 403, 404, 409, 422, 429, 500]) {
    const gh = fakeGitHub();
    gh.hook = (c) => json(status, { message: `echo ${c.headers.authorization} and token=${TOKEN} again ${TOKEN}` });
    const results = [await flushOutbox(CFG, TOKEN, o, gh.deps), await listWeeks(CFG, TOKEN, gh.deps), await readWeek(CFG, TOKEN, W51, gh.deps)];
    for (const r of results) assert.ok(!allText(r).includes(TOKEN), `${status}: ${allText(r)}`);
  }
});

// ---------------------------------------------------------------- the whole way

test("end to end: App identity, flush over a year boundary, listing and reading back", async () => {
  let now = NOW;
  const gh = fakeGitHub({ tokens: [], now: () => now });
  const h = appHelpers(gh);
  const settings = validateEventsSettings({ repo: REPO, branch: "main", identity: "bot" });
  assert.equal(settings.ok, true);
  let outbox;
  const log = (at, what) => { outbox = outboxAdd(outbox, { at, what }, { now }); };
  log("2026-12-27T23:59:59.999Z", "last ms of W52");
  log("2026-12-28T00:00:00.000Z", "first ms of W53");
  log("2027-01-03T23:59:59.999Z", "extra token: ghp_0123456789abcdefghijABCDEFGHIJ012345 added");
  log("2027-01-04T00:00:00.000Z", "first ms of 2027-W01");
  const id = await resolveIdentity({}, settings.value.identity, settings.value.repo, gh.deps, h);
  const r = await flushOutbox(settings.value, id, outbox, gh.deps);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.outbox.items, []);
  assert.deepEqual(r.wrote, ["events/2026/W52.jsonl", "events/2026/W53.jsonl", "events/2027/W01.jsonl"]);
  now += 10 * 60000;
  const id2 = await resolveIdentity({}, "bot", REPO, gh.deps, h);
  assert.equal(id2.cached, true);
  const list = await listWeeks(settings.value, id2, gh.deps);
  assert.deepEqual(list.weeks.map((w) => w.key), ["2027-W01", "2026-W53", "2026-W52"]);
  const w53 = await readWeek(settings.value, id2, list.weeks[1].path, gh.deps, { sha: list.weeks[1].sha });
  assert.deepEqual(parseWeek(w53.text).events.map((e) => e.text), ["extra token: [redacted] added", "first ms of W53"]);
  assert.equal(gh.minted.length, 1);
  assert.ok(gh.calls.filter((c) => c.method === "PUT").every((c) => c.headers.authorization === `Bearer ${gh.minted[0].token}`));
});
