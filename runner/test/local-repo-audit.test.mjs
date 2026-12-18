// Platform P1: the DIRECT local -> GitHub audit path, end to end, with real child processes of runner/local.mjs
// (stdio AND the local HTTP mode) against a fake GitHub Git Data API on loopback. No Worker, no real GitHub.
//
// How the child reaches the fake API without a source change: the child is started with a small preload
// (NODE_OPTIONS=--import) that sends EVERY outgoing fetch to the loopback server and names the host it was meant for
// in the header x-p1-host. So nothing in this file can reach the internet; a request to any host but api.github.com
// is answered 404 and listed.
//
// What is proved (the brief's list):
//   - one tools/call (server_info) -> exactly ONE attributed JSONL event at github-mcp-audit/YYYY-MM/YYYY-MM-DD.jsonl
//     on the configured branch (AUDIT_LOG_REPO + AUDIT_LOG_BRANCH), committed through blobs -> tree -> commit -> ref;
//   - no token, no argument payload and no secret canary in ANY committed byte: one canary travels in params._meta
//     of the server_info call, another one is the VALUE of a real argument (search.query) of a call that succeeds;
//     the only requests that may carry the argument canary are the search requests themselves (main token);
//   - every request about the audit repo carried the separate AUDIT_LOG_TOKEN, never the main token;
//   - AUDIT_SINK=off and AUDIT_SINK=file controls: nothing is written to GitHub;
//   - a failed write (the ref update is refused) writes nothing; after recovery the SAME event (matched by its trace
//     id against the refused candidate commit) is committed exactly once - counted from the fake repository's
//     branch, never from the child's memory;
//   - stdio: end of input flushes before the child exits (flush interval 600000 ms there, so only the end of input
//     can explain the commit); HTTP: the flush TIMER (5000 ms, the smallest valid value) writes while the child is
//     alive, checked before the child is killed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const LOCAL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "local.mjs");
const MAIN_TOKEN = "main-token-CANARY-1f3a9c5e7b2d4f60"; // MCP_GH_PAT: must never be used for, or written to, the audit repo
const AUDIT_TOKEN = "audit-token-CANARY-8e6c4a2f0b1d3f57"; // AUDIT_LOG_TOKEN: the separate credential
const HTTP_KEY = "http-key-CANARY-5d7f9b1c3e2a4068"; // MCP_KEY of the HTTP mode
const ARG_CANARY = "argument-CANARY-zq7731-payload"; // sent with the tool call (params._meta)
const ENV_CANARY = "env-secret-CANARY-77aa55cc33ee11"; // a secret-looking variable of the child (RESERVE_PAT)
const QUERY_CANARY = "querycanary8842kd91payload"; // the VALUE of a real tool argument (search.query)
const SECRETS = [MAIN_TOKEN, AUDIT_TOKEN, HTTP_KEY, ARG_CANARY, ENV_CANARY, QUERY_CANARY];
const EOF_FLUSH_MS = 600000; // stdio case: the timer cannot fire during the test, so only end of input can flush
const TRACE_A = "a1b2c3d4e5f60718293a4b5c6d7e8f90", TRACE_B = "0f9e8d7c6b5a41322314051607180919";
const OWNER = "audit-owner", REPO = "audit-logs", BRANCH = "audit-branch", SPEC = `${OWNER}/${REPO}`;
const FLUSH_MS = 5000; // the smallest value auditSettings() accepts
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha1 = (b) => createHash("sha1").update(b).digest("hex");
const gitBlobSha = (b) => sha1(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b]));
async function until(cond, what, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > ms) assert.fail(`waited ${ms} ms for: ${what}`);
    await sleep(50);
  }
}

// ---- the fake GitHub: an in-memory git object store behind the Git Data API routes the audit append uses ----
async function fakeGitHub() {
  const blobs = new Map(), trees = new Map(), commits = new Map(), refs = new Map();
  const log = []; // every request: { host, method, path, token }
  const g = { blobs, trees, commits, refs, log, failRefUpdates: false, refused: 0, refusedShas: [], n: 0 };
  const emptyTree = sha1(Buffer.from("tree:"));
  trees.set(emptyTree, new Map());
  const root = sha1(Buffer.from("commit:root"));
  commits.set(root, { tree: emptyTree, parents: [], message: "root" });
  refs.set(`${SPEC}:${BRANCH}`, root);
  refs.set(`${SPEC}:main`, root);
  g.root = root;
  g.head = (branch = BRANCH) => refs.get(`${SPEC}:${branch}`);
  g.filesAt = (commitSha) => new Map([...trees.get(commits.get(commitSha).tree)].map(([p, b]) => [p, blobs.get(b)]));
  // the commits on a branch, newest first, down to (not including) the root
  g.history = (branch = BRANCH) => { const out = []; for (let c = g.head(branch); c && c !== root; c = commits.get(c).parents[0]) out.push(c); return out; };
  g.auditRequests = () => log.filter((r) => r.path.startsWith(`/repos/${SPEC}`));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const u = new URL(req.url, "http://x");
    const host = String(req.headers["x-p1-host"] || "(direct)");
    const token = (/^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "")) || [])[1] || "";
    // seen = everything of the request a value could hide in (decoded path + query, and the body)
    let seen = req.url;
    try { seen = decodeURIComponent(req.url); } catch {}
    log.push({ host, method: req.method, path: u.pathname, token, seen: seen + "\n" + raw.toString("latin1") });
    const send = (status, obj, type = "application/json") => { res.writeHead(status, { "content-type": type }); res.end(Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
    if (host !== "api.github.com") return send(404, { message: "Not Found (not GitHub's API: answered by the test)" });
    if (u.pathname === "/user") return send(200, { login: "local-user", id: 1 });
    if (u.pathname === "/rate_limit") return send(200, { resources: { core: { limit: 5000, remaining: 4999, reset: 0, used: 1 } }, rate: { limit: 5000, remaining: 4999, reset: 0, used: 1 } });
    // the fixture answer of the search tool (a read with the MAIN token, nothing to do with the audit repository)
    if (u.pathname === "/search/repositories" && req.method === "GET") return send(200, { total_count: 1, incomplete_results: false, items: [{ full_name: "local-user/fixture", description: "p1 fixture", html_url: "https://github.com/local-user/fixture" }] });
    const m = new RegExp(`^/repos/${OWNER}/${REPO}(/.*)?$`).exec(decodeURIComponent(u.pathname));
    if (!m) return send(404, { message: "Not Found" });
    if (token !== AUDIT_TOKEN) return send(404, { message: "Not Found" }); // a private repo the main token cannot see
    const rest = m[1] || "";
    let body = null;
    try { body = raw.length ? JSON.parse(raw.toString("utf8")) : null; } catch { body = null; }
    if (rest === "" && req.method === "GET") return send(200, { full_name: SPEC, default_branch: "main", private: true });
    let x;
    if ((x = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && req.method === "GET") {
      const sha = refs.get(`${SPEC}:${x[1]}`);
      return sha ? send(200, { ref: `refs/heads/${x[1]}`, object: { sha, type: "commit" } }) : send(404, { message: "Not Found" });
    }
    if ((x = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest)) && req.method === "GET") {
      const c = commits.get(x[1]);
      return c ? send(200, { sha: x[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message }) : send(404, { message: "Not Found" });
    }
    if ((x = /^\/contents\/(.+)$/.exec(rest)) && req.method === "GET") {
      const at = u.searchParams.get("ref");
      const commitSha = commits.has(at) ? at : refs.get(`${SPEC}:${at}`);
      const tree = commitSha && trees.get(commits.get(commitSha).tree);
      if (!tree) return send(404, { message: "No commit found for the ref" });
      const p = x[1];
      if (tree.has(p)) {
        const b = blobs.get(tree.get(p));
        return /raw/.test(String(req.headers.accept || "")) ? send(200, b, "application/octet-stream") : send(200, { type: "file", path: p, name: p.split("/").pop(), sha: tree.get(p), size: b.length, encoding: "base64", content: b.toString("base64") });
      }
      const kids = new Map();
      for (const [fp, bsha] of tree) if (fp.startsWith(p + "/")) {
        const name = fp.slice(p.length + 1).split("/")[0];
        kids.set(name, fp === `${p}/${name}` ? { type: "file", name, path: fp, sha: bsha, size: blobs.get(bsha).length } : { type: "dir", name, path: `${p}/${name}`, sha: sha1(Buffer.from(`dir:${p}/${name}`)), size: 0 });
      }
      return kids.size ? send(200, [...kids.values()]) : send(404, { message: "Not Found" });
    }
    if (rest === "/git/blobs" && req.method === "POST") {
      const b = Buffer.from(String(body.content), body.encoding === "base64" ? "base64" : "utf8");
      const sha = gitBlobSha(b);
      blobs.set(sha, b);
      return send(201, { sha });
    }
    if (rest === "/git/trees" && req.method === "POST") {
      const base = trees.get(body.base_tree);
      if (!base) return send(422, { message: "base_tree not found" });
      const t = new Map(base);
      for (const e of body.tree) {
        if (e.sha === null) t.delete(e.path);
        else if (!blobs.has(e.sha)) return send(422, { message: "tree.sha is not a known blob" });
        else t.set(e.path, e.sha);
      }
      const sha = sha1(Buffer.from("tree:" + [...t].sort().map(([p, b]) => `${p}=${b}`).join("\n")));
      trees.set(sha, t);
      return send(201, { sha });
    }
    if (rest === "/git/commits" && req.method === "POST") {
      if (!trees.has(body.tree) || !body.parents.every((p) => commits.has(p))) return send(422, { message: "bad tree or parent" });
      const sha = sha1(Buffer.from(`commit:${++g.n}:${body.tree}:${body.parents.join(",")}:${body.message}`));
      commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message });
      return send(201, { sha, tree: { sha: body.tree } });
    }
    if ((x = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && req.method === "PATCH") {
      const key = `${SPEC}:${x[1]}`;
      if (!refs.has(key)) return send(404, { message: "Reference does not exist" });
      if (g.failRefUpdates) { g.refused += 1; g.refusedShas.push(String(body && body.sha)); return send(503, { message: "Temporary service failure" }); // auth denials now pause; this test exercises transient recovery }
      const c = commits.get(body.sha);
      if (!c) return send(422, { message: "Object does not exist" });
      if (!body.force && c.parents[0] !== refs.get(key)) return send(422, { message: "Update is not a fast forward" });
      refs.set(key, body.sha);
      return send(200, { ref: `refs/heads/${x[1]}`, object: { sha: body.sha } });
    }
    return send(404, { message: "Not Found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  g.port = server.address().port;
  g.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  return g;
}

// ---- one child of runner/local.mjs ----
function workDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-audit-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
  return dir;
}
function startLocal(t, g, dir, extra = {}) {
  // the preload: every fetch of the child goes to the loopback fake; the intended host travels in x-p1-host
  const preload = path.join(dir, "p1-preload.mjs");
  fs.writeFileSync(preload, `const real = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const req = typeof input === "object" && input !== null && typeof input.url === "string" && !(input instanceof URL) ? input : null;
  const u = new URL(req ? req.url : String(input));
  const headers = new Headers(init.headers || (req ? req.headers : {}));
  headers.set("x-p1-host", u.host);
  return real("http://127.0.0.1:${g.port}" + u.pathname + u.search, { method: init.method || (req ? req.method : "GET"), headers, body: init.body, signal: init.signal, redirect: "manual" });
};
`);
  // a clean environment: nothing of the surrounding CI job (its tokens, its audit or MCP settings) reaches the child
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(MCP_|GH_|GITHUB_|AUDIT_|USAGE_|RUNNER_KEY|RESERVE_PAT|EXTRA_GH_PATS|REMOTE_MCP_URL|GMS_URL|ALLOWED_OWNERS|UPLOAD_DIR|NODE_OPTIONS|RUN_COMMAND|CONFIG_TOKEN)/i.test(k)) env[k] = v;
  Object.assign(env, {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    MCP_GH_PAT: MAIN_TOKEN, AUDIT_LOG_TOKEN: AUDIT_TOKEN, AUDIT_LOG_REPO: SPEC, AUDIT_LOG_BRANCH: BRANCH, AUDIT_FLUSH_MS: String(FLUSH_MS),
    RESERVE_PAT: ENV_CANARY, REMOTE_MCP_URL: "off", ALLOWED_OWNERS: "local-user",
    MCP_DATA_DIR: path.join(dir, "data"), MCP_SCRATCH_DIR: path.join(dir, "scratch"), UPLOAD_DIR: path.join(dir, "uploads"),
    ...extra,
  });
  const child = spawn(process.execPath, [LOCAL], { env, stdio: ["pipe", "pipe", "pipe"] });
  const c = { child, out: "", err: "", exit: null, lines: [] };
  child.stdout.on("data", (d) => { c.out += d; c.lines = c.out.split("\n").filter(Boolean); });
  child.stderr.on("data", (d) => { c.err += d; });
  c.exited = new Promise((r) => child.on("exit", (code, signal) => { c.exit = { code, signal }; r(c.exit); }));
  t.after(() => { if (!c.exit) child.kill("SIGKILL"); });
  c.ready = () => until(() => / ready on /.test(c.err) || (c.exit && assert.fail(`the child stopped early: ${c.err.slice(-600)}`)), "the child is ready");
  c.send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  c.reply = (id) => until(() => { for (const l of c.lines) { try { const m = JSON.parse(l); if (m.id === id) return m; } catch {} } return null; }, `the reply to message ${id}`);
  return c;
}
// server_info takes no arguments (additionalProperties: false), so the payload canary travels beside them, in the
// call's _meta: it reaches the child with the call and must not reach the audit repository.
// trace: a W3C trace id (32 hex) the audit event keeps, so one call can be told from another on the branch.
const CALL = (id, trace) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "server_info", arguments: {}, _meta: { "p1-payload": ARG_CANARY, ...(trace ? { traceparent: `00-${trace}-00f067aa0ba902b7-01` } : {}) } } });
// A real argument VALUE: search.query (not one of the audited fields owner / repo / branch / path). The fake answers
// the search with a fixture, so the call succeeds.
const SEARCH = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "search", arguments: { query: `p1 ${QUERY_CANARY}`, kinds: ["repos"], limit: 1 } } });
const infoOf = (reply) => JSON.parse(reply.result.content[0].text);
// the child's exit, or null after ms (the losing timer is cleared, so it cannot keep the test process alive)
function exitWithin(c, ms = 30000) {
  let timer;
  return Promise.race([c.exited, new Promise((r) => { timer = setTimeout(() => r(null), ms); })]).finally(() => clearTimeout(timer));
}
const eventsAt = (g, commitSha) => {
  const out = [];
  for (const [p, bytes] of g.filesAt(commitSha)) if (p.endsWith(".jsonl")) for (const line of bytes.toString("utf8").split("\n").filter(Boolean)) out.push({ path: p, event: JSON.parse(line) });
  return out;
};

// ---- what the fake repository holds ----
const today = () => new Date().toISOString().slice(0, 10);
const AUDIT_PATH = /^github-mcp-audit\/(\d{4}-\d{2})\/(\d{4}-\d{2}-\d{2})\.jsonl$/;
// the audit events on the branch: [{ path, event }] from every .jsonl file of the head commit
function eventsOn(g, branch = BRANCH) {
  const out = [];
  for (const [p, bytes] of g.filesAt(g.head(branch))) if (p.endsWith(".jsonl")) for (const line of bytes.toString("utf8").split("\n").filter(Boolean)) out.push({ path: p, event: JSON.parse(line) });
  return out;
}
const calls = (evs) => evs.filter((x) => x.event.tool === "server_info");
function assertNoSecret(g, what) {
  // EVERY object the fake store holds (blobs of every commit, commit messages, paths), not only the head
  const all = [...g.blobs.values()].map((b) => b.toString("latin1")).join("\n") + [...g.commits.values()].map((c) => c.message).join("\n") + [...g.trees.values()].map((t) => [...t.keys()].join("\n")).join("\n");
  for (const s of SECRETS) assert.ok(!all.includes(s), `${what}: a committed byte holds ${s.split("-CANARY-")[0]} canary`);
  assert.doesNotMatch(all, /Bearer |authorization|ghp_|github_pat_/i, what + ": no credential-looking text");
}
function assertCredential(g, what) {
  const reqs = g.auditRequests();
  assert.ok(reqs.length > 0, what + ": the audit repository was used");
  assert.deepEqual([...new Set(reqs.map((r) => r.token))], [AUDIT_TOKEN], what + ": every request about the audit repository carried the separate AUDIT_LOG_TOKEN");
  // the main token: never on the audit repository, and it never writes (a tool such as search may READ other
  // repositories with it - that is its job)
  const main = g.log.filter((r) => r.token === MAIN_TOKEN);
  assert.deepEqual(main.filter((r) => r.path.startsWith(`/repos/${SPEC}`) || r.path.toLowerCase().includes(REPO)).map((r) => `${r.method} ${r.path}`), [], what + ": the main token was never used on the audit repository");
  assert.deepEqual(main.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`), [], what + ": the main token made no write request");
  assert.deepEqual([...new Set(g.log.map((r) => r.host))].filter((h) => h !== "api.github.com"), [], what + ": no request to any other host");
}
function assertOneEvent(g, conn, what) {
  const evs = eventsOn(g), mine = calls(evs);
  assert.equal(mine.length, 1, `${what}: exactly one server_info event on ${BRANCH}: ${JSON.stringify(evs.map((x) => x.event))}`);
  const { path: p, event: e } = mine[0];
  const m = AUDIT_PATH.exec(p);
  assert.ok(m, what + ": path " + p);
  assert.equal(m[2].slice(0, 7), m[1], what + ": the month folder is the day's month");
  assert.equal(e.at.slice(0, 10), m[2], what + ": the file is the event's own UTC day");
  assert.ok(Math.abs(Date.parse(e.at) - Date.now()) < 120000, what + ": stamped now");
  // attributed: who (conn), what (tool), the decision and how it ended
  assert.match(e.conn, conn, what + ": attributed to the connection");
  assert.deepEqual([e.tool, e.decision, e.outcome], ["server_info", "allow", "ok"], what);
  assert.ok(Number.isFinite(e.ms) && e.ms >= 0, what + ": duration");
  assert.ok(!("arguments" in e) && !("args" in e) && !("_meta" in e) && !JSON.stringify(e).includes("p1-payload"), what + ": no call payload");
  // really committed on the configured branch (not the default one), as a fast-forward chain from the root
  assert.notEqual(g.head(), g.root, what + ": the branch moved");
  assert.equal(g.head("main"), g.root, what + ": the default branch was not written");
  for (const c of g.history()) assert.match(g.commits.get(c).message, /^audit: \d+ event\(s\)$/);
  return e;
}

test("stdio: one tools/call -> exactly one attributed event on the configured branch, written with the separate token; end of input flushes before exit", async (t) => {
  const g = await fakeGitHub();
  t.after(() => g.close());
  // flush interval 600000 ms: the timer cannot fire while this test runs, so only the end of input explains a commit
  const c = startLocal(t, g, workDir(t), { AUDIT_FLUSH_MS: String(EOF_FLUSH_MS) });
  await c.ready();
  assert.match(c.err, /audit: repo/, "the repo sink is on");
  c.send(CALL(1));
  const info = infoOf(await c.reply(1));
  assert.equal(info.mode, "local");
  // a second call whose ARGUMENT VALUE is a canary; it must succeed (the fixture result comes back)
  c.send(SEARCH(2));
  const sr = await c.reply(2);
  assert.ok(sr.result && !sr.result.isError && JSON.stringify(sr.result).includes("local-user/fixture"), "the search call succeeded: " + JSON.stringify(sr).slice(0, 400));
  assert.ok(g.log.some((r) => r.path === "/search/repositories" && r.seen.includes(QUERY_CANARY)), "the argument value really reached the tool (it is in the search request)");
  assert.equal(g.head(), g.root, "nothing is written at call time: the events wait for a flush");
  assert.equal(g.auditRequests().filter((r) => r.method !== "GET").length, 0, "no write to the audit repository before the end of input");
  const t0 = Date.now();
  c.child.stdin.end(); // the MCP client went away
  const exit = await exitWithin(c, 30000);
  assert.ok(exit, "the child exits after end of input");
  assert.equal(exit.code, 0, c.err.slice(-400));
  assert.ok(Date.now() - t0 < EOF_FLUSH_MS / 10, "flushed by the end of input: far inside the 600000 ms interval");
  const e = assertOneEvent(g, /^local$/, "stdio");
  // the search call is on record too, once, with no trace of its argument value
  const sev = eventsOn(g).filter((x) => x.event.tool === "search");
  assert.equal(sev.length, 1, "exactly one search event");
  assert.deepEqual([sev[0].event.conn, sev[0].event.decision, sev[0].event.outcome], ["local", "allow", "ok"]);
  assert.ok(!("query" in sev[0].event) && !("arguments" in sev[0].event), "the search event has no argument field: " + JSON.stringify(sev[0].event));
  // the argument value went to GitHub's search only (main token): never to the audit repository, in path, query or body
  const carriers = g.log.filter((r) => r.seen.includes(QUERY_CANARY));
  assert.ok(carriers.length >= 1 && carriers.every((r) => r.method === "GET" && r.path.startsWith("/search/") && r.token !== AUDIT_TOKEN), "only the search requests carry the argument value: " + JSON.stringify(carriers.map((r) => [r.method, r.path])));
  for (const r of g.auditRequests()) for (const s of [QUERY_CANARY, ARG_CANARY]) assert.ok(!r.seen.includes(s), `no request about the audit repository carries a payload canary (${r.method} ${r.path})`);
  assert.equal(g.history().length, 1, "one commit");
  assert.equal(g.refused, 0);
  assertCredential(g, "stdio");
  assertNoSecret(g, "stdio");
  for (const s of SECRETS) assert.ok(!c.out.includes(s) && !c.err.includes(s), "the child printed no secret");
  assert.ok(!c.err.includes(SPEC), "the audit repository's name is never printed");
  assert.equal(e.at.slice(0, 10) <= today(), true);
});

test("HTTP mode: the flush TIMER (5000 ms) commits the event while the child is alive - checked before the child is killed", async (t) => {
  const g = await fakeGitHub();
  t.after(() => g.close());
  const c = startLocal(t, g, workDir(t), { MCP_HTTP_PORT: "0", MCP_KEY: HTTP_KEY });
  await c.ready();
  const port = Number(/ready on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(c.err)[1]);
  const t0 = Date.now();
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${HTTP_KEY}` }, body: JSON.stringify(CALL(7)) });
  assert.equal(r.status, 200);
  assert.equal(infoOf(await r.json()).mode, "local");
  assert.equal(g.head(), g.root, "nothing is written at call time");
  await until(() => g.head() !== g.root, "the timer flush moved the branch", 4 * FLUSH_MS); // the one deadline
  assert.equal(c.exit, null, `the child is still running: this write came from its timer, not from a shutdown (${Date.now() - t0} ms)`);
  const head = g.head();
  // FINDING (reported, not fixed here: no src change in P1): the docs and runner/local-http.mjs say the HTTP
  // connection id is "http:<16-hex key id>" (21 characters), but runner/audit.mjs cuts conn at 16 characters, so the
  // committed id is "http:" + the FIRST 11 hex digits of that key id. Pinned as it is today; it still names the key
  // (a prefix of sha256(key)) and never holds the key itself.
  const keyId = createHash("sha256").update(HTTP_KEY).digest().subarray(0, 8).toString("hex");
  const e = assertOneEvent(g, /^http:[a-f0-9]{11}$/, "http");
  assert.equal(e.conn, `http:${keyId}`.slice(0, 16), "the id is the start of the key id of the key that was used");
  assert.ok(!e.conn.includes(HTTP_KEY));
  assertCredential(g, "http");
  assertNoSecret(g, "http");
  // only now is the child killed (no graceful shutdown): what was written stays, nothing is added
  c.child.kill("SIGKILL");
  await c.exited;
  assert.equal(g.head(), head, "the kill wrote nothing");
  assert.equal(calls(eventsOn(g)).length, 1);
  for (const s of SECRETS) assert.ok(!c.err.includes(s), "the child printed no secret");
});

test("a refused write keeps the event and writes nothing; after recovery the same event is committed exactly once", async (t) => {
  const g = await fakeGitHub();
  t.after(() => g.close());
  g.failRefUpdates = true; // GitHub refuses the ref update (blobs, tree and commit objects are still accepted)
  const c = startLocal(t, g, workDir(t));
  await c.ready();
  c.send(CALL(1, TRACE_A)); // the call whose write is refused: trace A
  await c.reply(1);
  await until(() => g.refused >= 1, "the first flush tried and was refused", 4 * FLUSH_MS);
  assert.equal(c.exit, null);
  assert.equal(g.head(), g.root, "the branch did not move: nothing is on record yet");
  assert.equal(eventsOn(g).length, 0, "no event is readable on the branch (dangling objects do not count)");
  // the candidate commit GitHub refused: it holds the first call's event (trace A), and only that call
  const candidate = calls(eventsAt(g, g.refusedShas[0]));
  assert.equal(candidate.length, 1, "the refused commit held exactly the first call");
  const first = candidate[0];
  assert.equal(first.event.trace, TRACE_A, "the refused event is the first call: " + JSON.stringify(first.event));
  // the child knows it failed and still holds the event. The refusal is counted by the fake before the child has
  // read the answer, so the status is asked again (status calls carry no trace) until the failure shows.
  let a = null, polls = 0;
  await until(async () => {
    polls += 1;
    c.send(CALL(100 + polls));
    a = infoOf(await c.reply(100 + polls)).audit_log;
    if (a && a.failures >= 1 && a.buffered >= 1) return true;
    await sleep(200);
    return false;
  }, "server_info reports the failed write", 10000);
  assert.equal(a.written, 0, "nothing is counted as written: " + JSON.stringify(a));
  assert.ok(!JSON.stringify(a).includes(SPEC) && !JSON.stringify(a).includes(AUDIT_TOKEN), "the reported error names neither the repository nor the token");
  c.send(CALL(2, TRACE_B)); // a later call: trace B
  await c.reply(2);
  // recovery
  const refused = g.refused;
  g.failRefUpdates = false;
  c.child.stdin.end();
  const exit = await exitWithin(c, 30000);
  assert.ok(exit && exit.code === 0, "clean exit after the flush: " + c.err.slice(-300));
  assert.equal(g.refused, refused, "no further refusal");
  const evs = calls(eventsOn(g));
  const withTrace = (tr) => evs.filter((x) => x.event.trace === tr);
  assert.equal(withTrace(TRACE_A).length, 1, "the refused call is on the branch exactly once (no loss, no duplicate from the retry)");
  assert.deepEqual(withTrace(TRACE_A)[0].event, first.event, "it is the SAME event, field for field, as in the refused commit");
  assert.equal(withTrace(TRACE_A)[0].path, first.path, "in the same day file");
  assert.equal(withTrace(TRACE_B).length, 1, "the later call is on the branch exactly once");
  assert.equal(evs.length, 2 + polls, `every call once: the refused one, ${polls} status call(s), the later one`);
  assert.equal(evs.filter((x) => !x.event.trace).length, polls, "the status calls carry no trace");
  assert.ok(evs.every((x) => AUDIT_PATH.test(x.path) && x.event.conn === "local" && x.event.outcome === "ok"));
  assert.notEqual(g.head(), g.root, "the ref update really succeeded");
  assert.equal(g.head("main"), g.root);
  assertCredential(g, "recovery");
  assertNoSecret(g, "recovery");
});

test("controls: AUDIT_SINK=off writes nothing anywhere; AUDIT_SINK=file writes the event to the local folder and nothing to GitHub", async (t) => {
  for (const mode of ["off", "file"]) {
    const g = await fakeGitHub();
    const dir = workDir(t);
    const fileDir = path.join(dir, "audit-files");
    const c = startLocal(t, g, dir, { AUDIT_SINK: mode, AUDIT_FILE_DIR: fileDir });
    await c.ready();
    assert.match(c.err, new RegExp(`audit: ${mode}`), mode);
    c.send(CALL(1));
    assert.equal(infoOf(await c.reply(1)).mode, "local");
    c.child.stdin.end();
    const exit = await exitWithin(c, 30000);
    assert.ok(exit && exit.code === 0, mode + ": clean exit");
    assert.equal(g.auditRequests().length, 0, mode + ": the audit repository was never contacted, although AUDIT_LOG_REPO and AUDIT_LOG_TOKEN are set");
    assert.equal(g.log.filter((r) => r.method !== "GET").length, 0, mode + ": no write request of any kind");
    assert.equal(g.log.filter((r) => r.token === AUDIT_TOKEN).length, 0, mode + ": the audit token was not sent");
    assert.equal(g.head(), g.root, mode);
    assert.equal(g.blobs.size, 0, mode + ": not even an object");
    const files = fs.existsSync(fileDir) ? fs.readdirSync(fileDir, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")) : [];
    if (mode === "off") assert.deepEqual(files, [], "off: no local file either");
    else {
      assert.equal(files.length, 1, "file: one day file: " + files.join(", "));
      const text = fs.readFileSync(path.join(fileDir, files[0]), "utf8");
      const evs = text.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.tool === "server_info");
      assert.equal(evs.length, 1, "file: exactly one event");
      assert.deepEqual([evs[0].conn, evs[0].decision, evs[0].outcome], ["local", "allow", "ok"]);
      for (const s of SECRETS) assert.ok(!text.includes(s), "file: no secret in the local log");
    }
    await g.close();
  }
});
