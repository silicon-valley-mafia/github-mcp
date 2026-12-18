// Platform P3: the opt-in console tail of runner/local.mjs (LOCAL_LOG_TAIL=on + LOG_KEEP_REPO), end to end with real
// child processes of runner/local.mjs against a fake GitHub Git Data API.
//
// The fake lives INSIDE the child: a preload (NODE_OPTIONS=--import) replaces fetch with an in-memory git object
// store that answers the Git Data API routes the live log uses and writes everything it saw (requests, objects,
// refs) to a state file the test reads. So no request of the child can leave the process, and no port is opened.
//
// What is proved:
//   - default (LOCAL_LOG_TAIL unset, or off): no request about the log repository, no console line about the tail,
//     no server_info.local_log_tail - although LOG_KEEP_REPO is set;
//   - on: when the server stops, ONE commit with ONE file runner-logs/<yyyy-mm>/live/run-<boot id>.txt on the log
//     repository's default branch; the name is server_info.boot.id ("local-<12 hex>"); it holds the console lines;
//   - a token and an address that reached the console are not in any stored byte (the runner's redactor);
//   - two starts write two different files; inside an Actions job the name is run-local-gha<run id>.txt, never the
//     job's own run-<run id>.txt;
//   - a refused upload does not stop or delay the exit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { liveLogConfig, localTailConfig, makeLineRing, makeLiveLog, captureConsole, makeTailSanitizer, gitBlobSha, diagLine, errorCode, DIAG_EVENTS, DIAG_LINE, LOCAL_TAIL_NAME } from "../live-log.mjs";
import { LOCAL_ID } from "../runtime-id.mjs";

const LOCAL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "local.mjs");
const MAIN_TOKEN = "main-token-CANARY-4b8d2f6a0c1e3957";
const AUDIT_TOKEN = "audit-token-CANARY-9c3e5a7b1d2f4680";
const RESERVE = "reserve-CANARY-6f2a8c4e0b1d3597";
const SECRETS = [MAIN_TOKEN, AUDIT_TOKEN, RESERVE];
const SPEC = "log-owner/log-repo";
const bodyOf = (text) => text.split("===== local-console.log =====")[1].split("\n").filter(Boolean);
const LIVE_PATH = /^runner-logs\/(\d{4}-\d{2})\/live\/run-(local-[0-9a-z]+)\.txt$/;

// ---- the preload: fetch -> an in-memory GitHub (no backticks / template text inside: it is written to a file) ----
const PRELOAD = String.raw`
import fs from "node:fs";
import { createHash } from "node:crypto";
const OUT = process.env.P3_FAKE_STATE, MODE = process.env.P3_FAKE_MODE || "", SPEC = "log-owner/log-repo";
const MAIN = process.env.MCP_GH_PAT || "";
const PRIVATE = process.env.P3_FAKE_PRIVATE || "true", SEED = process.env.P3_FAKE_SEED || "", SHARED = process.env.P3_FAKE_SHARED || "";
let conflicts = 0, atBarrier = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha1 = (b) => createHash("sha1").update(b).digest("hex");
const blobs = new Map(), trees = new Map(), commits = new Map(), refs = new Map(), log = [];
let refused = 0, n = 0;
const emptyTree = sha1(Buffer.from("tree:"));
trees.set(emptyTree, new Map());
let root = sha1(Buffer.from("commit:root"));
commits.set(root, { tree: emptyTree, parents: [], message: "root" });
if (SEED) { // the repository already holds the files another process wrote
  const t = new Map();
  for (const [p, b64] of Object.entries(JSON.parse(fs.readFileSync(SEED, "utf8")).files)) {
    const b = Buffer.from(b64, "base64");
    const sha = sha1(Buffer.concat([Buffer.from("blob " + b.length + "\0"), b]));
    blobs.set(sha, b); t.set(p, sha);
  }
  const ts = sha1(Buffer.from("tree:seed:" + [...t.keys()].join(",")));
  trees.set(ts, t);
  const cs = sha1(Buffer.from("commit:seed"));
  commits.set(cs, { tree: ts, parents: [root], message: "seed" });
  root = cs;
}
refs.set("main", root);
function save() {
  const head = refs.get("main");
  const files = {};
  for (const [p, b] of trees.get(commits.get(head).tree)) files[p] = blobs.get(b).toString("base64");
  const history = [];
  for (let c = head; c && c !== root; c = commits.get(c).parents[0]) history.push({ sha: c, message: commits.get(c).message });
  fs.writeFileSync(OUT, JSON.stringify({ log, root, head, refused, files, history,
    blobs: [...blobs.values()].map((b) => b.toString("base64")), messages: [...commits.values()].map((c) => c.message),
    paths: [...trees.values()].flatMap((t) => [...t.keys()]) }));
}
function loadShared() {
  if (!fs.existsSync(SHARED + "/store.json")) return;
  const s = JSON.parse(fs.readFileSync(SHARED + "/store.json", "utf8"));
  blobs.clear(); trees.clear(); commits.clear(); refs.clear();
  for (const [k, v] of Object.entries(s.blobs)) blobs.set(k, Buffer.from(v, "base64"));
  for (const [k, v] of Object.entries(s.trees)) trees.set(k, new Map(Object.entries(v)));
  for (const [k, v] of Object.entries(s.commits)) commits.set(k, v);
  for (const [k, v] of Object.entries(s.refs)) refs.set(k, v);
  conflicts = s.conflicts;
}
function saveShared() {
  const o = { root, conflicts, refs: Object.fromEntries(refs), commits: Object.fromEntries(commits),
    trees: Object.fromEntries([...trees].map(([k, v]) => [k, Object.fromEntries(v)])), blobs: Object.fromEntries([...blobs].map(([k, v]) => [k, v.toString("base64")])) };
  fs.writeFileSync(SHARED + "/store.tmp-" + process.pid, JSON.stringify(o));
  fs.renameSync(SHARED + "/store.tmp-" + process.pid, SHARED + "/store.json");
}
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
function answer(method, u, body) {
  const p = decodeURIComponent(u.pathname);
  if (u.host !== "api.github.com") return json(404, { message: "Not Found (not GitHub's API: answered by the test)" });
  if (p === "/user") return MODE === "usererror"
    ? json(422, { message: "bad 2001:db8::7 zzUNKNOWNSHAPE7781qq " + MAIN + " at http://10.1.2.3:8080/hook" })
    : json(200, { login: "local-user", id: 1 });
  if (p === "/rate_limit") return json(200, { resources: { core: { limit: 5000, remaining: 4999, reset: 0, used: 1 } }, rate: { limit: 5000, remaining: 4999, reset: 0, used: 1 } });
  if (p === "/search/repositories") return json(200, { total_count: 1, incomplete_results: false, items: [{ full_name: "local-user/fixture", description: "p3 fixture", html_url: "https://github.com/local-user/fixture" }] });
  if (!p.startsWith("/repos/" + SPEC)) return json(404, { message: "Not Found" });
  const rest = p.slice(("/repos/" + SPEC).length);
  let x;
  if (rest === "" && method === "GET") return json(200, { full_name: SPEC, default_branch: "main", ...(PRIVATE === "missing" ? {} : { private: PRIVATE !== "false" }) });
  if ((x = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && method === "GET") {
    const sha = refs.get(x[1]);
    return sha ? json(200, { ref: "refs/heads/" + x[1], object: { sha, type: "commit" } }) : json(404, { message: "Not Found" });
  }
  if ((x = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest)) && method === "GET") {
    const c = commits.get(x[1]);
    return c ? json(200, { sha: x[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message }) : json(404, { message: "Not Found" });
  }
  if ((x = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest)) && method === "GET") {
    const t = trees.get(x[1]);
    return t ? json(200, { sha: x[1], truncated: false, tree: [...t].map(([path, sha]) => ({ path, mode: "100644", type: "blob", sha, size: blobs.get(sha).length })) }) : json(404, { message: "Not Found" });
  }
  if ((x = /^\/contents\/(.+)$/.exec(rest)) && method === "GET") {
    const at = u.searchParams.get("ref");
    const commitSha = commits.has(at) ? at : refs.get(at);
    const tree = commitSha && trees.get(commits.get(commitSha).tree);
    if (!tree || !tree.has(x[1])) return json(404, { message: "Not Found" });
    const b = blobs.get(tree.get(x[1]));
    return json(200, { type: "file", path: x[1], name: x[1].split("/").pop(), sha: tree.get(x[1]), size: b.length, encoding: "base64", content: b.toString("base64") });
  }
  if (rest === "/git/blobs" && method === "POST") {
    const b = Buffer.from(String(body.content), body.encoding === "base64" ? "base64" : "utf8");
    const sha = sha1(Buffer.concat([Buffer.from("blob " + b.length + "\0"), b]));
    blobs.set(sha, b);
    return json(201, { sha });
  }
  if (rest === "/git/trees" && method === "POST") {
    const base = trees.get(body.base_tree);
    if (!base) return json(422, { message: "base_tree not found" });
    const t = new Map(base);
    for (const e of body.tree) {
      if (e.sha === null) t.delete(e.path);
      else if (!blobs.has(e.sha)) return json(422, { message: "tree.sha is not a known blob" });
      else t.set(e.path, e.sha);
    }
    const sha = sha1(Buffer.from("tree:" + [...t].sort().map(([q, b]) => q + "=" + b).join("\n")));
    trees.set(sha, t);
    return json(201, { sha });
  }
  if (rest === "/git/commits" && method === "POST") {
    if (!trees.has(body.tree) || !body.parents.every((q) => commits.has(q))) return json(422, { message: "bad tree or parent" });
    const sha = sha1(Buffer.from("commit:" + (++n) + ":" + body.tree + ":" + body.parents.join(",") + ":" + body.message));
    commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message });
    return json(201, { sha, tree: { sha: body.tree } });
  }
  if ((x = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === "PATCH") {
    if (!refs.has(x[1])) return json(404, { message: "Reference does not exist" });
    if (MODE === "refuse") { refused += 1; return json(403, { message: "Resource not accessible by personal access token" }); }
    const c = commits.get(body.sha);
    if (!c) return json(422, { message: "Object does not exist" });
    if (!body.force && c.parents[0] !== refs.get(x[1])) { conflicts += 1; return json(422, { message: "Update is not a fast forward" }); }
    refs.set(x[1], body.sha);
    return json(200, { ref: "refs/heads/" + x[1], object: { sha: body.sha } });
  }
  return json(404, { message: "Not Found" });
}
globalThis.fetch = async (input, init = {}) => {
  const req = typeof input === "object" && input !== null && typeof input.url === "string" && !(input instanceof URL) ? input : null;
  const u = new URL(req ? req.url : String(input));
  const method = String(init.method || (req ? req.method : "GET")).toUpperCase();
  const headers = new Headers(init.headers || (req ? req.headers : {}));
  const raw = typeof init.body === "string" ? init.body : init.body ? Buffer.from(init.body).toString("utf8") : "";
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  const token = (/^(?:Bearer|token)\s+(.+)$/i.exec(String(headers.get("authorization") || "")) || [])[1] || "";
  if (MODE === "slow" && u.pathname.startsWith("/search/")) { fs.writeFileSync(OUT + ".slow", "1"); await sleep(1500); }
  // stuck: the search request never comes back; stuckall: neither does any write to the log repository
  if ((MODE === "stuck" || MODE === "stuckall") && u.pathname.startsWith("/search/")) { fs.writeFileSync(OUT + ".slow", "1"); await sleep(600000); }
  if (MODE === "stuckall" && method !== "GET" && u.pathname.startsWith("/repos/" + SPEC)) { fs.writeFileSync(OUT + ".write", "1"); await sleep(600000); }
  // release: the search request is held until the test lets it go (the file OUT.release); releaseall: and every write
  // to the log repository never comes back
  if ((MODE === "release" || MODE === "releaseall") && u.pathname.startsWith("/search/")) { fs.writeFileSync(OUT + ".slow", "1"); while (!fs.existsSync(OUT + ".release")) await sleep(10); }
  if (MODE === "releaseall" && method !== "GET" && u.pathname.startsWith("/repos/" + SPEC)) { fs.writeFileSync(OUT + ".write", "1"); await sleep(600000); }
  let res;
  if (SHARED) {
    // two servers, ONE repository: the first ref update of each waits until both have reached theirs, so both were
    // built on the same head and exactly one of them must lose
    if (method === "PATCH" && !atBarrier) {
      atBarrier = true;
      fs.writeFileSync(SHARED + "/patch-" + process.pid, "1");
      for (const t0 = Date.now(); fs.readdirSync(SHARED).filter((n) => n.startsWith("patch-")).length < 2 && Date.now() - t0 < 10000;) await sleep(20);
    }
    for (;;) { try { fs.mkdirSync(SHARED + "/lock"); break; } catch { await sleep(5); } }
    try { loadShared(); res = answer(method, u, body); saveShared(); } finally { fs.rmdirSync(SHARED + "/lock"); }
  } else res = answer(method, u, body);
  log.push({ host: u.host, method, path: decodeURIComponent(u.pathname), token, status: res.status });
  save();
  return res;
};
save();
`;

function runLocal(t, extraEnv = {}, { lines = [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info", arguments: {} } }], drive = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p3-tail-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
  const preload = path.join(dir, "p3-preload.mjs"), state = path.join(dir, "state.json");
  fs.writeFileSync(preload, PRELOAD);
  // an allowlist: only what a process needs to start reaches the child, then the test's own settings
  const env = {};
  for (const k of ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  Object.assign(env, {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, P3_FAKE_STATE: state,
    MCP_GH_PAT: MAIN_TOKEN, RESERVE_PAT: RESERVE, AUDIT_LOG_TOKEN: AUDIT_TOKEN, AUDIT_SINK: "off", REMOTE_MCP_URL: "off", ALLOWED_OWNERS: "local-user",
    LOG_KEEP_REPO: SPEC, MCP_DATA_DIR: path.join(dir, "data"), MCP_SCRATCH_DIR: path.join(dir, "scratch"), UPLOAD_DIR: path.join(dir, "uploads"),
    ...extraEnv,
  });
  for (const k of Object.keys(env)) if (env[k] === null) delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LOCAL], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    const t0 = Date.now();
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      try {
        const replies = out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
        const r1 = replies.find((m) => m.id === 1);
        const s = JSON.parse(fs.readFileSync(state, "utf8"));
        r1 && r1.result && r1.result.content; // (the reply of message 1, when it was a tool call)
        const text = (b64) => Buffer.from(b64, "base64").toString("utf8");
        resolve({ code, signal, out, err, statePath: state, replies, ms: Date.now() - t0, info: (() => { try { return JSON.parse(r1.result.content[0].text); } catch { return null; } })(), state: s,
          files: Object.fromEntries(Object.entries(s.files).map(([p, b]) => [p, text(b)])),
          stored: [...s.blobs.map(text), ...s.messages, ...s.paths].join("\n"),
          logRepo: s.log.filter((r) => r.path.startsWith(`/repos/${SPEC}`)) });
      } catch (e) { reject(e); }
    });
    if (drive) { drive(child, { state, send: (m) => child.stdin.write(JSON.stringify(m) + "\n") }).catch(reject); return; }
    for (const l of lines) child.stdin.write((typeof l === "string" ? l : JSON.stringify(l)) + "\n");
    child.stdin.end();
  });
}
const noSecret = (r, what) => { for (const s of SECRETS) assert.ok(!r.stored.includes(s) && !r.out.includes(s), `${what}: ${s.split("-CANARY-")[0]} canary found`); };

test("localTailConfig: off unless LOCAL_LOG_TAIL is on and LOG_KEEP_REPO is owner/repo; the run key is the boot id", () => {
  const rt = () => ({ id: "local-0a1b2c3d4e5f", kind: "local" });
  for (const v of [undefined, "", "off", "0", "no", "false", " OFF ", "False", "ON ", " maybe"]) {
    const c = localTailConfig({ LOG_KEEP_REPO: "o/r", ...(v === undefined ? {} : { LOCAL_LOG_TAIL: v }) }, rt);
    if (v === "ON ") { assert.equal(c.enabled, true, "case and spaces do not matter"); continue; }
    assert.equal(c.enabled, false, String(v));
    assert.equal(c.run_id, "", "no id is made while off");
    if (v === " maybe") { // not a recognised value: an attempt that cannot work -> said once
      assert.equal(c.why, "LOCAL_LOG_TAIL is not a recognised value (use on or off)");
      assert.equal(c.warn, true);
      continue;
    }
    assert.equal(c.why, "LOCAL_LOG_TAIL is not on");
    assert.ok(!("warn" in c), `unset and the OFF values are silent (${String(v)})`);
  }
  // an attempted ON that cannot work warns
  assert.equal(localTailConfig({ LOCAL_LOG_TAIL: "on" }, rt).warn, true);
  assert.equal(localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "nonsense" }, rt).warn, true);
  assert.equal(localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "o/r" }, () => ({ id: "local-../x", kind: "local" })).warn, true);
  // OFF wins silently even when LOG_KEEP_REPO is wrong
  assert.ok(!("warn" in localTailConfig({ LOCAL_LOG_TAIL: "off", LOG_KEEP_REPO: "nonsense" }, rt)));
  let asked = 0;
  localTailConfig({ LOG_KEEP_REPO: "o/r" }, () => { asked += 1; return rt(); });
  assert.equal(asked, 0, "off: the runtime id is not even asked for");
  assert.deepEqual(localTailConfig({ LOCAL_LOG_TAIL: "on" }, rt).why, "LOG_KEEP_REPO not set");
  assert.deepEqual(localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "nonsense" }, rt).why, "LOG_KEEP_REPO is not owner/repo");
  for (const v of ["on", "1", "true", "yes", "On"]) {
    const c = localTailConfig({ LOCAL_LOG_TAIL: v, LOG_KEEP_REPO: "o/r", LIVE_LOG_EVERY_MIN: "10", LIVE_LOG_MAX_KB: "64" }, rt);
    assert.deepEqual(c, { enabled: true, local: true, dest: { owner: "o", repo: "r" }, files: [LOCAL_TAIL_NAME], every_min: 10, max_bytes: 65536, run_id: "local-0a1b2c3d4e5f", folder: "runner-logs" });
  }
  // inside an Actions job: its own name, never the job's numeric run id
  const gha = localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "o/r" }, () => ({ id: "50241323733", kind: "actions" }));
  assert.equal(gha.run_id, "local-gha50241323733");
  assert.ok(!/^[0-9]+$/.test(gha.run_id));
  assert.equal(localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "o/r" }, () => ({ id: "local-../x", kind: "local" })).enabled, false, "an id that is not a plain name is refused");
});

test("liveLogConfig (the runner's) is unchanged: LOCAL_LOG_TAIL does not touch it", () => {
  const actions = { LOG_KEEP_REPO: "o/r", RUNNER_LOG_FILES: "/tmp/a.log,/tmp/b.log", GITHUB_RUN_ID: "123" };
  const expected = { enabled: true, dest: { owner: "o", repo: "r" }, files: ["/tmp/a.log", "/tmp/b.log"], every_min: 30, max_bytes: 262144, run_id: "123", folder: "runner-logs" };
  assert.deepEqual(liveLogConfig(actions), expected);
  assert.deepEqual(liveLogConfig({ ...actions, LOCAL_LOG_TAIL: "on", MCP_MODE: "local" }), expected);
  const pc = { LOG_KEEP_REPO: "o/r", RUNNER_LOG_FILES: "/tmp/a.log" };
  assert.equal(liveLogConfig(pc).why, "GITHUB_RUN_ID not set (not running in GitHub Actions)");
  assert.deepEqual(liveLogConfig({ ...pc, LOCAL_LOG_TAIL: "on" }), liveLogConfig(pc));
});

test("makeLineRing keeps the newest lines within the byte limit; makeLiveLog writes them under the local name", async () => {
  const ring = makeLineRing(40);
  for (let i = 0; i < 10; i++) ring.add(`line-${i}-xxxxxxxx`);
  assert.equal(ring.text(), "(... 8 earlier line(s))\nline-8-xxxxxxxx\nline-9-xxxxxxxx");
  assert.ok(ring.stats().bytes <= 40);
  const big = makeLineRing(40);
  big.add("y".repeat(500));
  assert.ok(Buffer.byteLength(big.text()) < 60, "one very long line is cut");
  const commits = [];
  const live = makeLiveLog({
    gh: async () => ({ data: { default_branch: "trunk" } }), commit: async (c) => { commits.push(c); },
    config: localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "o/r" }, () => ({ id: "local-0a1b2c3d4e5f", kind: "local" })),
    read: () => "secret-XYZ went to http://10.0.0.1/x and https://github.com/o/r", redact: (s) => s.replaceAll("secret-XYZ", "[redacted]"),
    now: () => new Date("2026-12-18T06:00:00Z"),
  });
  const r = await live.upload("stop");
  assert.equal(r.path, "runner-logs/2026-12/live/run-local-0a1b2c3d4e5f.txt");
  assert.equal(commits.length, 1);
  assert.deepEqual([commits[0].owner, commits[0].repo, commits[0].branch, commits[0].message], ["o", "r", "trunk", "runner live log: run local-0a1b2c3d4e5f (stop)"]);
  const text = commits[0].files[0].bytes.toString("utf8");
  assert.match(text, /===== local-console\.log =====\n\[redacted\] went to <address> and https:\/\/github\.com\/o\/r\n$/);
});

test("default OFF: with LOG_KEEP_REPO set but no LOCAL_LOG_TAIL (or =off) nothing is asked of the log repository and nothing new is printed or reported", async (t) => {
  const unset = await runLocal(t);
  const off = await runLocal(t, { LOCAL_LOG_TAIL: "off" });
  for (const [name, r] of [["unset", unset], ["off", off]]) {
    assert.equal(r.code, 0, name + ": " + r.err.slice(-400));
    assert.equal(r.info.mode, "local");
    assert.deepEqual(r.logRepo, [], name + ": no request about the log repository");
    assert.equal(r.state.log.filter((x) => x.method !== "GET").length, 0, name + ": no write request at all");
    assert.equal(r.state.head, r.state.root, name);
    assert.ok(!("local_log_tail" in r.info), name + ": server_info has no local_log_tail");
    assert.ok(!/local log tail: on|live log/.test(r.err), name);
  }
  assert.ok(!/local log tail/.test(unset.err), "unset: not one console line about the tail");
  // review finding 4: every recognised OFF value is as silent as unset - the console (stderr) is the same, byte for
  // byte, once the run's own temporary folder name is taken out
  const plain = (r) => r.err.replace(/p3-tail-[A-Za-z0-9_-]+/g, "p3-tail-X");
  assert.ok(plain(unset).length > 0 && /ready on stdio/.test(plain(unset)));
  assert.equal(plain(off), plain(unset), "LOCAL_LOG_TAIL=off prints exactly what unset prints");
  for (const v of ["0", "false", "no", " OFF "]) {
    const r = await runLocal(t, { LOCAL_LOG_TAIL: v });
    assert.equal(r.code, 0);
    assert.equal(plain(r), plain(unset), `LOCAL_LOG_TAIL=${JSON.stringify(v)} prints exactly what unset prints`);
    assert.deepEqual(r.logRepo, []);
    assert.ok(!("local_log_tail" in r.info));
  }
  // an attempted ON that cannot work is said once, and still does nothing
  const odd = await runLocal(t, { LOCAL_LOG_TAIL: "maybe" });
  assert.equal(odd.code, 0);
  assert.match(odd.err, /local log tail: off \(LOCAL_LOG_TAIL is not a recognised value \(use on or off\)\)/);
  assert.deepEqual(odd.logRepo, []);
  assert.ok(!("local_log_tail" in odd.info));
  // without LOG_KEEP_REPO the switch alone does nothing either
  const noRepo = await runLocal(t, { LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: null });
  assert.equal(noRepo.code, 0);
  assert.equal(noRepo.state.log.filter((x) => x.path.startsWith("/repos/")).length, 0);
  assert.match(noRepo.err, /local log tail: off \(LOG_KEEP_REPO not set\)/);
});

test("ON: at the end of input one commit writes run-<boot id>.txt with the console lines to the log repository; two starts, two files", async (t) => {
  const [a, b] = await Promise.all([runLocal(t, { LOCAL_LOG_TAIL: "on" }), runLocal(t, { LOCAL_LOG_TAIL: "on" })]);
  for (const r of [a, b]) {
    assert.equal(r.code, 0, r.err.slice(-400));
    assert.match(r.info.boot.id, LOCAL_ID);
    assert.equal(r.info.local_log_tail.enabled, true);
    assert.equal(r.state.history.length, 1, "exactly one commit: " + JSON.stringify(r.state.history));
    assert.equal(r.state.history[0].message, `runner live log: run ${r.info.boot.id} (stop)`);
    const paths = Object.keys(r.files);
    assert.equal(paths.length, 1, paths.join(", "));
    const m = LIVE_PATH.exec(paths[0]);
    assert.ok(m, paths[0]);
    assert.equal(m[2], r.info.boot.id, "the file is named after this start's boot id");
    assert.equal(m[1], new Date().toISOString().slice(0, 7));
    assert.ok(!/run-\d+\.txt$/.test(paths[0]), "not a runner's run-<number>.txt");
    const text = r.files[paths[0]];
    assert.match(text, /^# live runner log \(#194\), written \d{4}-/);
    assert.match(text, /===== local-console\.log =====/);
    // the body is diagnostic records only (re-review #459 blocker 1): no console line is in it
    const body = bodyOf(text);
    for (const l of body) assert.match(l, DIAG_LINE, "not a diagnostic record: " + l);
    assert.deepEqual(body.map((l) => l.split(" ").slice(1).join(" ").replace(/ ms=\d+$/, " ms=N")), [
      "info tail_on every_min=30 max_kb=256", "info ready transport=stdio audit=off official=off owners=1",
      "info message method=tools/call outcome=ok ms=N", "info stopping signal=eof pending=0", "info unrecorded count=2"]);
    assert.ok(!/local log tail|ready on stdio|custom-github-mcp/.test(text), "no console text");
    assert.ok(r.logRepo.length > 0 && r.logRepo.every((x) => x.token === MAIN_TOKEN), "written with the server's own GitHub token");
    assert.deepEqual([...new Set(r.state.log.map((x) => x.host))], ["api.github.com"], "no request to any other host");
    noSecret(r, "on");
    assert.ok(!r.err.includes(SPEC), "the log repository's name is not printed");
  }
  assert.notEqual(a.info.boot.id, b.info.boot.id);
  assert.notEqual(Object.keys(a.files)[0], Object.keys(b.files)[0], "two starts never write the same file");
});

test("ON, allowlist: console text never reaches the commit - a token, an address, a bare IPv6, a secret of an unknown shape, a scratch path outside the home folder", async (t) => {
  // ALLOWED_OWNERS unset -> the server reads /user, the fake refuses with a message holding all of these, and the
  // server prints that message; the start-up line prints the scratch folder. So the console really holds them.
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", ALLOWED_OWNERS: null, P3_FAKE_MODE: "usererror" });
  assert.equal(r.code, 0, r.err.slice(-400));
  const canaries = [MAIN_TOKEN, "http://10.1.2.3:8080/hook", "2001:db8::7", "zzUNKNOWNSHAPE7781qq", "p3-tail-"];
  for (const c of canaries) assert.ok(r.err.includes(c), `precondition: the console (stderr) held ${c}: ` + r.err.slice(0, 700));
  assert.match(r.err, /could not read the token's account/);
  const text = Object.values(r.files)[0];
  for (const c of [...canaries, "10.1.2.3", "2001:", "UNKNOWNSHAPE", "could not read", "scratch"]) assert.ok(!r.stored.includes(c), `${c} is in a stored byte`);
  const body = bodyOf(text);
  for (const l of body) assert.match(l, DIAG_LINE, "not a diagnostic record: " + l);
  // what IS kept: that it happened (a fixed event name), and how many console lines were not recorded
  assert.ok(body.some((l) => / warn account_unreadable$/.test(l)));
  assert.ok(body.some((l) => / info unrecorded count=3$/.test(l)), body.join(" | "));
  noSecret(r, "allowlist");
});

test("diagLine: only listed events and fields; numbers, words of the field's closed list or its fixed pattern; everything else is dropped or 'other'", () => {
  const at = new Date("2026-12-18T08:00:00Z");
  assert.equal(diagLine("ready", { transport: "stdio", audit: "repo", official: "hosted", owners: 2 }, "info", at), "2026-12-18T08:00:00.000Z info ready transport=stdio audit=repo official=hosted owners=2");
  // free text can never get in: not as an event, a level, a field name or a value
  assert.equal(diagLine("/tmp/secret path 2001:db8::7", {}, "info", at), null, "an unknown event is not recorded");
  assert.equal(diagLine("constructor", {}, "info", at), null);
  assert.equal(diagLine("ready", { transport: "/srv/scratch/x", audit: "ghp_whatever", official: "2001:db8::7", owners: "12; rm" }, "LOUD /tmp", at), "2026-12-18T08:00:00.000Z info ready transport=other audit=other official=other");
  assert.equal(diagLine("ready", { "evil key": "x", note: "free text", owners: 1.6 }, "warn", at), "2026-12-18T08:00:00.000Z warn ready owners=2");
  assert.equal(diagLine("message", { method: "tools/call", outcome: "ok", ms: Infinity }, "info", at), "2026-12-18T08:00:00.000Z info message method=tools/call outcome=ok");
  assert.equal(diagLine("message", { method: "x/../../etc", outcome: { toString: () => "ok" }, ms: 1e99 }, "info", at), "2026-12-18T08:00:00.000Z info message method=other outcome=other ms=1000000000000");
  // codes: a fixed pattern
  for (const c of ["http_403", "http_502", "not_private", "private_unknown", "name_taken", "not_ours", "ref_conflict", "error"]) assert.equal(diagLine("tail_upload", { status: "failed", reason: "stop", code: c }, "warn", at), `2026-12-18T08:00:00.000Z warn tail_upload status=failed reason=stop code=${c}`);
  for (const c of ["http_999", "http_403 /home/x", "Resource not accessible", "ghp_x", ""]) assert.match(diagLine("tail_upload", { code: c }, "warn", at), / code=other$/);
  // every line it can make matches the stored-line shape
  for (const [ev, spec] of Object.entries(DIAG_EVENTS)) {
    const fields = Object.fromEntries(Object.entries(spec).map(([k, rule]) => [k, rule === "number" ? -12 : Array.isArray(rule) ? rule[rule.length - 1] : "http_404"]));
    for (const l of [diagLine(ev, fields, "error", at), diagLine(ev, {}, "info", at), diagLine(ev, Object.fromEntries(Object.keys(spec).map((k) => [k, "\u0000 free text"])), "info", at)]) assert.match(l, DIAG_LINE, l);
  }
  // errorCode: the status or a fixed word - never the message
  assert.equal(errorCode(Object.assign(new Error("Resource not accessible by /home/x token"), { status: 403 })), "http_403");
  assert.equal(errorCode(new Error("branch main moved while writing (GitHub 422)")), "ref_conflict");
  assert.equal(errorCode(new Error("branch main is at abc, not the expected def; nothing written")), "ref_conflict");
  assert.equal(errorCode(new Error("getaddrinfo ENOTFOUND my-tunnel.example")), "error");
  assert.equal(errorCode(null), "error");
});

test("local tail failures are kept as codes: last_error, the console line and the event carry no error text", async () => {
  const events = [], lines = [];
  const live = makeLiveLog({ gh: async () => ({ data: { default_branch: "main", private: true, } }), requirePrivate: true, read: () => "x", log: (m) => lines.push(m), onEvent: (e) => events.push(e),
    commit: async () => { throw Object.assign(new Error("Resource not accessible at https://secret.example/x for /srv/data"), { status: 403 }); },
    config: localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "o/r" }, () => ({ id: "local-0a1b2c3d4e5f", kind: "local" })) });
  assert.deepEqual(await live.upload("timer"), { ok: false, error: "http_403" });
  assert.equal(live.stats().last_error, "http_403");
  assert.deepEqual(lines, ["live log upload failed: http_403"]);
  assert.deepEqual(events, [{ status: "failed", reason: "timer", code: "http_403" }]);
  // the hosted runner keeps its text (unchanged)
  const hosted = makeLiveLog({ gh: async () => ({ data: { default_branch: "main" } }), read: () => "x", commit: async () => { throw new Error("boom text"); },
    config: liveLogConfig({ LOG_KEEP_REPO: "o/r", RUNNER_LOG_FILES: "/tmp/a.log", GITHUB_RUN_ID: "77" }) });
  await hosted.upload("timer");
  assert.equal(hosted.stats().last_error, "boom text");
});

test("ON inside an Actions job: the file is run-local-gha<run id>.txt, never the job's run-<run id>.txt", async (t) => {
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "424242" });
  assert.equal(r.code, 0, r.err.slice(-400));
  assert.deepEqual(r.info.boot, { id: "424242", kind: "actions" });
  assert.deepEqual(Object.keys(r.files), [`runner-logs/${new Date().toISOString().slice(0, 7)}/live/run-local-gha424242.txt`]);
  noSecret(r, "actions");
});

test("ON: a refused upload writes nothing and does not stop or delay the exit", async (t) => {
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_MODE: "refuse" });
  assert.equal(r.code, 0, r.err.slice(-400));
  assert.equal(r.info.mode, "local");
  assert.ok(r.state.refused >= 1, "the upload was tried");
  assert.equal(r.state.head, r.state.root, "nothing on the branch");
  assert.match(r.err, /live log upload failed/);
  assert.ok(r.ms < 30000, `exit in ${r.ms} ms`);
  noSecret(r, "refused");
});

// ---- review finding 3: the clean stop (drain), with a blocked commit and hand-driven timers: no real waiting ----
function drainRig({ everyMin = "5" } = {}) {
  const ring = makeLineRing(4096);
  const commits = [], gates = [];
  const t = { intervals: [], cleared: [], timeouts: [], clearedTimeouts: [] };
  const timers = {
    setInterval: (fn, ms) => { const h = { fn, ms }; t.intervals.push(h); return h; },
    clearInterval: (h) => { t.cleared.push(h); },
    setTimeout: (fn, ms) => { const h = { fn, ms }; t.timeouts.push(h); return h; },
    clearTimeout: (h) => { t.clearedTimeouts.push(h); },
  };
  const live = makeLiveLog({
    gh: async () => ({ data: { default_branch: "main" } }),
    // every commit waits until the test lets it go (gates[n]()) - or fails (gates[n](new Error(...)))
    commit: (c) => new Promise((res, rej) => { commits.push(c.files[0].bytes.toString("utf8")); gates.push((e) => (e ? rej(e) : res())); }),
    config: localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "o/r", LIVE_LOG_EVERY_MIN: everyMin }, () => ({ id: "local-0a1b2c3d4e5f", kind: "local" })),
    read: () => ring.text(), version: () => ring.seq(), timers, now: () => new Date("2026-12-18T07:00:00Z"),
  });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return { ring, commits, gates, t, live, settle };
}

test("clean stop: a timed upload that is still running holds the OLD lines; drain waits for it, then uploads the newer ones", async () => {
  const { ring, commits, gates, t, live, settle } = drainRig();
  assert.equal(live.start(), true);
  assert.equal(t.intervals.length, 1);
  assert.equal(t.intervals[0].ms, 5 * 60000);
  ring.add("first line");
  t.intervals[0].fn(); // the timer fires: an upload starts and its commit is held
  await settle();
  assert.equal(commits.length, 1);
  assert.match(commits[0], /first line/);
  ring.add("second line, printed while the upload is running");
  let done = null;
  const p = live.drain("stop", { deadlineMs: 8000 }).then((r) => { done = r; });
  await settle();
  assert.deepEqual(t.cleared, [t.intervals[0]], "the interval is stopped at once");
  assert.equal(live.start(), false, "and cannot be started again");
  assert.equal(done, null, "drain waits for the running upload");
  assert.equal(commits.length, 1, "no second commit while the first is running");
  gates[0](); // the old upload finishes
  await settle();
  assert.equal(commits.length, 2, "the newer lines get their own upload");
  assert.match(commits[1], /first line\nsecond line, printed while the upload is running/);
  assert.equal(done, null);
  gates[1]();
  await p;
  assert.deepEqual(done, { ok: true, waited: true, flushed: true, timed_out: false });
  assert.equal(t.timeouts.length, 1);
  assert.equal(t.timeouts[0].ms, 8000);
  assert.deepEqual(t.clearedTimeouts, [t.timeouts[0]], "the deadline timer is cleared");
  assert.equal(live.stats().uploads, 2);
});

test("clean stop: nothing newer than the running upload -> no second commit; nothing running -> one upload; all sent -> none; a failed upload is tried again", async () => {
  { // running, nothing newer
    const { ring, commits, gates, t, live, settle } = drainRig();
    live.start(); ring.add("only line"); t.intervals[0].fn(); await settle();
    const p = live.drain("stop");
    await settle(); gates[0]();
    assert.deepEqual(await p, { ok: true, waited: true, flushed: false, timed_out: false });
    assert.equal(commits.length, 1);
  }
  { // nothing running, lines never uploaded
    const { ring, commits, gates, live, settle } = drainRig();
    ring.add("a line");
    const p = live.drain("stop");
    await settle(); gates[0]();
    assert.deepEqual(await p, { ok: true, waited: false, flushed: true, timed_out: false });
    assert.equal(commits.length, 1);
    // a second stop: everything is already there
    assert.deepEqual(await live.drain("stop"), { ok: true, waited: false, flushed: false, timed_out: false });
    assert.equal(commits.length, 1);
  }
  { // the running upload FAILS: its lines were not saved, so the stop uploads them
    const { ring, commits, gates, t, live, settle } = drainRig();
    live.start(); ring.add("kept line"); t.intervals[0].fn(); await settle();
    const p = live.drain("stop");
    await settle(); gates[0](new Error("network down"));
    await settle();
    assert.equal(commits.length, 2, "tried again");
    assert.match(commits[1], /kept line/);
    gates[1]();
    assert.deepEqual(await p, { ok: true, waited: true, flushed: true, timed_out: false });
  }
});

test("clean stop: the deadline ends the wait when the upload never finishes, and no later upload is started", async () => {
  const { ring, commits, gates, t, live, settle } = drainRig();
  live.start(); ring.add("line 1"); t.intervals[0].fn(); await settle();
  ring.add("line 2");
  let done = null;
  const p = live.drain("stop", { deadlineMs: 1234 }).then((r) => { done = r; });
  await settle();
  assert.equal(done, null);
  assert.equal(t.timeouts[0].ms, 1234);
  t.timeouts[0].fn(); // the deadline passes (no real time)
  await p;
  assert.deepEqual(done, { ok: false, timed_out: true });
  gates[0](); // the held upload ends after the deadline
  await settle();
  assert.equal(commits.length, 1, "nothing new is started after the deadline");
});

test("captureConsole: lines are printed first, then kept; restore gives the console back and nothing more is kept", () => {
  const printed = [], kept = [];
  const original = (...a) => { printed.push(a); };
  const target = { error: original };
  const restore = captureConsole(target, (l) => kept.push(l), { now: () => new Date("2026-12-18T07:00:00Z") });
  assert.notEqual(target.error, original);
  target.error("hello", { a: 1 });
  assert.deepEqual(printed, [["hello", { a: 1 }]]);
  assert.deepEqual(kept, ["2026-12-18T07:00:00.000Z hello { a: 1 }"]);
  restore();
  assert.equal(target.error, original, "the original function is back");
  target.error("after");
  assert.equal(kept.length, 1, "nothing is kept after restore");
  assert.equal(printed.length, 2);
  restore(); // twice is harmless
  // if someone else replaced the hook meanwhile, restore leaves their function alone
  const t2 = { error: original };
  const r2 = captureConsole(t2, () => {});
  const theirs = () => {};
  t2.error = theirs;
  r2();
  assert.equal(t2.error, theirs);
  // a failing keeper never breaks printing
  const t3 = { error: original };
  captureConsole(t3, () => { throw new Error("x"); });
  t3.error("still printed");
  assert.deepEqual(printed.at(-1), ["still printed"]);
});

// ---- review finding 1: clean before cutting, private destination only ----
test("sanitizer: own secrets (also rotated-out ones), secret shapes whatever REDACT_PATTERNS says, addresses, tunnel hosts, home paths", () => {
  let current = ["first-secret-AAAA1111bbbb"];
  const clean = makeTailSanitizer({ env: { REDACT_PATTERNS: "off", MCP_GH_PAT: "env-token-CCCC2222dddd" }, secrets: () => current, home: "/home/alice" });
  assert.equal(clean("a first-secret-AAAA1111bbbb b env-token-CCCC2222dddd c"), "a [redacted: server secret] b [redacted: server secret] c");
  // rotation: the old value is no longer reported by secrets(), and is still removed; the new one is removed too
  current = ["second-secret-EEEE3333ffff"];
  assert.equal(clean("old first-secret-AAAA1111bbbb new second-secret-EEEE3333ffff"), "old [redacted: server secret] new [redacted: server secret]");
  // git basic-auth form of a secret
  assert.ok(!clean(Buffer.from("x-access-token:second-secret-EEEE3333ffff").toString("base64")).includes("eC1hY2Nlc3M"));
  // shapes: REDACT_PATTERNS=off and no tool name - still removed
  const ghp = "ghp_" + "a1B2".repeat(9);
  assert.equal(clean(`token ${ghp} end`), "token [redacted: github-token] end");
  assert.match(clean("key AKIAABCDEFGHIJKLMNOP"), /\[redacted: aws-key-id\]/);
  // addresses: other sites, tunnel / Worker hosts without a scheme, IPv4; github.com stays
  assert.equal(clean("at https://my-tunnel.trycloudflare.com/mcp and https://github.com/o/r"), "at <address> and https://github.com/o/r");
  assert.equal(clean("host quick-brown-fox.trycloudflare.com or my-worker.someone.workers.dev down"), "host <address> or <address> down");
  assert.equal(clean("connect ECONNREFUSED 192.168.1.20:8443"), "connect ECONNREFUSED <address>");
  // private machine paths
  assert.equal(clean("ENOENT /home/alice/projects/x.txt"), "ENOENT <home>/projects/x.txt");
  assert.equal(clean("ENOENT /Users/bob/x and C:\\Users\\Carol Smith\\AppData and /home/dave/y"), "ENOENT <home>/x and <home> Smith\\AppData and <home>/y");
  // cleaning twice changes nothing more
  const once = clean(`x ${ghp} https://a.example/b /home/alice/z`);
  assert.equal(clean(once), once);
});

test("sanitizer runs BEFORE the cut: a secret lying across the cut point of a very long line leaves no piece behind", () => {
  const SECRET = "straddle-SECRET-0123456789abcdef";
  const clean = makeTailSanitizer({ env: {}, secrets: () => [SECRET], home: "" });
  const max = 400, cut = Math.floor(max / 4); // makeLineRing cuts a too-long line at max/4 characters
  for (let before = cut - SECRET.length; before <= cut; before++) { // every position of the secret across the cut
    const ring = makeLineRing(max);
    ring.add(clean("x".repeat(before) + SECRET + "y".repeat(1000)));
    const kept = ring.text();
    assert.ok(Buffer.byteLength(kept) <= max);
    for (let n = 6; n <= SECRET.length; n++) assert.ok(!kept.includes(SECRET.slice(0, n)), `a ${n}-character piece of the secret was kept (secret at ${before})`);
  }
  // what would happen the other way round (cut first): a piece of the secret survives - the reason for the order
  const raw = makeLineRing(max);
  raw.add("x".repeat(cut - 10) + SECRET + "y".repeat(1000));
  assert.ok(clean(raw.text()).includes(SECRET.slice(0, 10)), "cut-then-clean leaves the first characters of the secret");
});

// a small GitHub for makeLiveLog: one repository, files by path, a head that moves with every commit
function tinyRepo({ isPrivate = true } = {}) {
  const r = { files: new Map(), head: 1, commits: [], asked: [], log: [], isPrivate, moveOnce: false };
  r.gh = async (method, p) => {
    r.asked.push(p);
    if (p === "/repos/o/r") return { data: { default_branch: "main", ...(r.isPrivate === "missing" ? {} : { private: r.isPrivate }) } };
    if (p === "/repos/o/r/git/ref/heads/main") return { data: { object: { sha: `head${r.head}` } } };
    const m = /^\/repos\/o\/r\/contents\/(.+)\?ref=(.+)$/.exec(p);
    if (m) {
      if (!r.files.has(m[1])) throw Object.assign(new Error("Not Found"), { status: 404 });
      return { data: { sha: gitBlobSha(r.files.get(m[1])) } };
    }
    throw new Error("unexpected " + p);
  };
  r.commit = async ({ files, expectedHead }) => {
    if (r.moveOnce) { r.moveOnce = false; r.head++; }
    if (expectedHead !== `head${r.head}`) throw new Error(`branch main is at head${r.head}, not the expected ${expectedHead}; nothing written`);
    for (const f of files) r.files.set(f.path, f.bytes);
    r.head++; r.commits.push(files.map((f) => f.path));
  };
  r.live = (extra = {}) => makeLiveLog({ gh: r.gh, commit: r.commit, log: (m) => r.log.push(m), read: () => `tail ${r.commits.length}`, requirePrivate: true, claim: true,
    config: localTailConfig({ LOCAL_LOG_TAIL: "on", LOG_KEEP_REPO: "o/r" }, () => ({ id: "424242", kind: "actions" })), now: () => new Date("2026-12-18T07:00:00Z"), ...extra });
  return r;
}
const NAME = "runner-logs/2026-12/live/run-local-gha424242.txt";

test("private destination: public or unknown -> one line, uploads stop for good, no commit; private -> uploaded, and checked again before every upload", async () => {
  for (const [isPrivate, why] of [[false, "the log repository is not private"], ["missing", "could not confirm that the log repository is private"], [null, "could not confirm that the log repository is private"]]) {
    const r = tinyRepo({ isPrivate });
    const live = r.live();
    assert.deepEqual(await live.upload("timer"), { ok: false, blocked: why });
    assert.deepEqual(await live.upload("timer"), { skipped: why });
    assert.deepEqual(await live.drain("stop"), { ok: true, waited: false, flushed: true, timed_out: false });
    assert.deepEqual(r.commits, [], "nothing was committed");
    assert.deepEqual(r.asked, ["/repos/o/r"], "only the repository was asked, once: no ref, no content, no blob");
    assert.deepEqual(r.log, [`local log tail: uploads stopped (${why})`], "one line");
    assert.equal(live.stats().blocked, why);
    assert.equal(live.start(), false, "and no timer is started any more");
  }
  const r = tinyRepo();
  const live = r.live();
  assert.equal((await live.upload("timer")).ok, true);
  r.isPrivate = false; // the repository is made public later
  assert.deepEqual(await live.upload("timer"), { ok: false, blocked: "the log repository is not private" });
  assert.equal(r.commits.length, 1, "no second write");
  // the hosted runner's call (no requirePrivate, no claim) is as before: one repository question, then the commit
  const h = tinyRepo({ isPrivate: false });
  const hosted = makeLiveLog({ gh: h.gh, commit: async (c) => { h.commits.push(c); }, read: () => "x", config: liveLogConfig({ LOG_KEEP_REPO: "o/r", RUNNER_LOG_FILES: "/tmp/a.log", GITHUB_RUN_ID: "77" }) });
  assert.equal((await hosted.upload("timer")).ok, true);
  assert.equal((await hosted.upload("timer")).ok, true);
  assert.deepEqual(h.asked, ["/repos/o/r"]);
  assert.equal(h.commits.length, 2);
  assert.ok(!("expectedHead" in h.commits[0]), "no new field in the hosted commit call");
  assert.match(h.commits[0].files[0].path, /\/live\/run-77\.txt$/);
});

// ---- review finding 2: the file belongs to one process ----
test("name ownership: create-only; an existing name -> one fresh name; taken twice -> stop; our own file is updated; a changed file is never overwritten", async () => {
  { // free name: created, then updated while it is still ours
    const r = tinyRepo();
    const live = r.live();
    assert.deepEqual((await live.upload("timer")).path, NAME);
    assert.equal((await live.upload("timer")).ok, true);
    assert.deepEqual(r.commits, [[NAME], [NAME]]);
    assert.equal(r.files.get(NAME).toString(), "# live runner log (#194), written 2026-12-18T07:00:00.000Z; last 256 KB of each file\n\n===== local-console.log =====\ntail 1\n");
  }
  { // the name exists (another process of the same Actions run): a fresh suffix, the other file untouched
    const r = tinyRepo();
    r.files.set(NAME, Buffer.from("someone else's tail"));
    const live = r.live({ random: () => "0123456789ab" });
    const FRESH = "runner-logs/2026-12/live/run-local-gha424242-0123456789ab.txt";
    assert.equal((await live.upload("timer")).path, FRESH);
    assert.equal((await live.upload("timer")).path, FRESH, "and it stays with that name");
    assert.equal(r.files.get(NAME).toString(), "someone else's tail");
    assert.deepEqual(r.commits, [[FRESH], [FRESH]]);
    assert.deepEqual(r.log, []);
  }
  { // forced clash: the fresh name exists too -> stop, nothing written
    const r = tinyRepo();
    r.files.set(NAME, Buffer.from("A"));
    r.files.set("runner-logs/2026-12/live/run-local-gha424242-0123456789ab.txt", Buffer.from("B"));
    const live = r.live({ random: () => "0123456789ab" });
    const why = "the tail file name is already taken, twice; nothing is overwritten";
    assert.deepEqual(await live.upload("timer"), { ok: false, blocked: why });
    assert.deepEqual(await live.upload("stop"), { skipped: why });
    assert.deepEqual(r.commits, []);
    assert.deepEqual([...r.files.values()].map(String), ["A", "B"]);
    assert.deepEqual(r.log, [`local log tail: uploads stopped (${why})`]);
  }
  { // our file was changed by someone else -> stop, never overwritten; deleted counts the same
    for (const change of ["edit", "delete"]) {
      const r = tinyRepo();
      const live = r.live();
      await live.upload("timer");
      if (change === "edit") r.files.set(NAME, Buffer.from("changed by another writer")); else r.files.delete(NAME);
      const why = "the tail file is no longer the one this server wrote; it is not overwritten";
      assert.deepEqual(await live.upload("timer"), { ok: false, blocked: why }, change);
      assert.equal(r.commits.length, 1, change);
      if (change === "edit") assert.equal(r.files.get(NAME).toString(), "changed by another writer"); else assert.ok(!r.files.has(NAME));
      assert.deepEqual(r.log, [`local log tail: uploads stopped (${why})`]);
    }
  }
  { // the branch moves between the check and the commit: checked again, then written (still create-only)
    const r = tinyRepo();
    const live = r.live();
    r.moveOnce = true;
    assert.equal((await live.upload("timer")).ok, true);
    assert.deepEqual(r.commits, [[NAME]]);
    assert.equal(r.asked.filter((p) => p.includes("/git/ref/")).length, 2, "the head was read twice");
  }
});

test("children: a public or unknown log repository gets nothing - not one object - and the server says so once and exits cleanly", async (t) => {
  for (const [mode, why] of [["false", "the log repository is not private"], ["missing", "could not confirm that the log repository is private"]]) {
    const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_PRIVATE: mode });
    assert.equal(r.code, 0, r.err.slice(-400));
    assert.equal(r.info.mode, "local");
    assert.equal(r.state.blobs.length, 0, mode + ": no blob was uploaded");
    assert.equal(r.state.log.filter((x) => x.method !== "GET").length, 0, mode + ": no write request");
    assert.equal(r.state.head, r.state.root);
    assert.equal(r.err.split("\n").filter((l) => l.includes("local log tail: uploads stopped")).length, 1, mode + ": one line");
    assert.ok(r.err.includes(`uploads stopped (${why})`), r.err.slice(-300));
  }
});

test("children: two servers in ONE Actions run (same GITHUB_RUN_ID) write two different files; the first one's file is not touched", async (t) => {
  const env = { LOCAL_LOG_TAIL: "on", GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "424242" };
  const month = new Date().toISOString().slice(0, 7);
  const first = `runner-logs/${month}/live/run-local-gha424242.txt`;
  const a = await runLocal(t, env);
  assert.equal(a.code, 0, a.err.slice(-400));
  assert.deepEqual(Object.keys(a.files), [first]);
  // the second server starts against the repository as the first one left it
  const b = await runLocal(t, { ...env, P3_FAKE_SEED: a.statePath });
  assert.equal(b.code, 0, b.err.slice(-400));
  const names = Object.keys(b.files).sort();
  assert.equal(names.length, 2, names.join(", "));
  assert.ok(names.includes(first));
  names.sort((x, y) => x.length - y.length); // the first server's (shorter) name first
  assert.match(names[1], new RegExp(`^runner-logs/${month}/live/run-local-gha424242-[0-9a-f]{12}\\.txt$`));
  assert.equal(b.files[first], a.files[first], "the first server's file is byte for byte what it wrote");
  assert.notEqual(b.files[names[1]], a.files[first]);
  assert.equal(b.state.history.length, 1, "one commit by the second server");
  assert.ok(!/uploads stopped/.test(b.err));
});

// ---- re-review #459 blocker 3: an orderly signal lets the running calls end before capture is detached ----
test("SIGTERM with a call still running: the call ends, is answered, and its record is in the final tail", { skip: process.platform === "win32" ? "Windows has no orderly SIGTERM for a child process" : false }, async (t) => {
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_MODE: "slow" }, { drive: async (child, { state, send }) => {
    send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { query: "p3 slow", kinds: ["repos"], limit: 1 } } });
    for (const t0 = Date.now(); !fs.existsSync(state + ".slow"); ) { // the call is running: its GitHub request is being held
      if (Date.now() - t0 > 20000) throw new Error("the search request never started");
      await new Promise((res) => setTimeout(res, 20));
    }
    child.kill("SIGTERM"); // stdin stays open: only the signal stops the server
  } });
  assert.equal(r.code, 0, r.err.slice(-400));
  const reply = r.replies.find((m) => m.id === 1);
  assert.ok(reply && reply.result && !reply.result.isError && JSON.stringify(reply.result).includes("local-user/fixture"), "the running call was answered: " + JSON.stringify(reply).slice(0, 300));
  const body = bodyOf(Object.values(r.files)[0]);
  for (const l of body) assert.match(l, DIAG_LINE, l);
  const stopAt = body.findIndex((l) => / info stopping signal=sigterm pending=1$/.test(l));
  const callAt = body.findIndex((l) => / info message method=tools\/call outcome=ok ms=\d+$/.test(l));
  assert.ok(stopAt >= 0, "the stop is on record, with one call running: " + body.join(" | "));
  assert.ok(callAt > stopAt, "the call's record comes AFTER the stop and is in the final tail: " + body.join(" | "));
  assert.ok(Number(/ms=(\d+)$/.exec(body[callAt])[1]) >= 1000, "it is the held call");
  assert.equal(r.state.history.length, 1, "one final upload");
});

// ---- final re-review #459 blocker 3: a signal AFTER the end of input, one time limit, repeated signals ----
// All three send a real SIGTERM / SIGINT to the child and need the server's own handler to run. Windows cannot deliver
// such a signal to a child process (child.kill() ends it at once, no handler runs), so they are skipped there.
const NO_SIGNALS = process.platform === "win32" ? "Windows has no orderly SIGTERM / SIGINT for a child process" : false;
const SEARCH = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { query: "p3 held", kinds: ["repos"], limit: 1 } } };
const waitFor = async (what, ok, ms = 20000) => {
  for (const t0 = Date.now(); !ok(); ) {
    if (Date.now() - t0 > ms) throw new Error("never happened: " + what);
    await new Promise((res) => setTimeout(res, 20));
  }
};

test("end of input FIRST with a call that never ends, then SIGTERM: the stop is bounded by the one time limit and the tail is written", { skip: NO_SIGNALS }, async (t) => {
  const LIMIT = 3000;
  let killedAt = 0, exitedAt = 0;
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_MODE: "stuck", AUDIT_SHUTDOWN_MS: String(LIMIT) }, { drive: async (child, { state, send }) => {
    child.once("close", () => { exitedAt = Date.now(); });
    send(SEARCH);
    await waitFor("the search request", () => fs.existsSync(state + ".slow"));
    child.stdin.end(); // the end of input comes first: the server now waits for the running call, without a limit
    await new Promise((res) => setTimeout(res, 400));
    assert.equal(child.exitCode, null, "the end of input alone does not stop a server whose call is still running");
    killedAt = Date.now();
    child.kill("SIGTERM");
    setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 100).unref(); // a second one changes nothing
  } });
  assert.equal(r.code, 0, r.err.slice(-400));
  assert.equal(r.signal, null, "the server ended by itself, it was not killed");
  const took = exitedAt - killedAt;
  assert.ok(took <= LIMIT, `stopped ${took} ms after the signal (limit ${LIMIT} ms)`);
  assert.ok(took >= LIMIT / 2 - 100, `the held call was waited for, for its share of the limit (${took} ms)`);
  assert.ok(!r.replies.some((m) => m.id === 1), "the held call was never answered");
  assert.equal(r.state.history.length, 1, "the final tail was written: one commit");
  const body = bodyOf(Object.values(r.files)[0]);
  for (const l of body) assert.match(l, DIAG_LINE, l);
  const eofAt = body.findIndex((l) => / info stopping signal=eof pending=1$/.test(l));
  const sigAt = body.findIndex((l) => / info stopping signal=sigterm pending=1$/.test(l));
  assert.ok(eofAt >= 0 && sigAt > eofAt, "the end of input came first, then the signal - both on record: " + body.join(" | "));
  assert.equal(body.filter((l) => / stopping signal=sigterm /.test(l)).length, 1, "two SIGTERMs, one record");
  assert.ok(!body.some((l) => / message method=tools\/call /.test(l)), "the held call has no record: it never ended");
});

test("one time limit for the whole stop: a call that never ends AND a last upload that never ends take one shutdown limit together, not two", { skip: NO_SIGNALS }, async (t) => {
  const LIMIT = 3000;
  let killedAt = 0, exitedAt = 0;
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_MODE: "stuckall", AUDIT_SHUTDOWN_MS: String(LIMIT) }, { drive: async (child, { state, send }) => {
    child.once("close", () => { exitedAt = Date.now(); });
    send(SEARCH);
    await waitFor("the search request", () => fs.existsSync(state + ".slow"));
    killedAt = Date.now();
    child.kill("SIGTERM"); // stdin stays open
  } });
  assert.equal(r.code, 0, r.err.slice(-400));
  assert.equal(r.signal, null);
  const took = exitedAt - killedAt;
  assert.ok(fs.existsSync(r.statePath + ".write"), "the last upload was started (and held)");
  assert.ok(took <= LIMIT, `the whole stop took ${took} ms: at most ONE limit of ${LIMIT} ms`);
  assert.ok(took >= LIMIT / 2 - 100, `both waits really ran (${took} ms)`);
  assert.equal(r.state.head, r.state.root, "nothing reached the branch");
});

test("end of input, then SIGTERM, and the held call ends DURING the signal's wait: the last writes still run inside the ONE time limit, and the tail is written", { skip: NO_SIGNALS }, async (t) => {
  // The end of input started its own wait for the call (no limit); the signal started the bounded one. When the call
  // ends, both waits end together - the last writes must get what is left of the signal's limit, not a fresh one.
  const LIMIT = 3000, RELEASE = 600;
  const run = async (mode) => {
    let killedAt = 0, exitedAt = 0;
    const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_MODE: mode, AUDIT_SHUTDOWN_MS: String(LIMIT) }, { drive: async (child, { state, send }) => {
      child.once("close", () => { exitedAt = Date.now(); });
      send(SEARCH);
      await waitFor("the search request", () => fs.existsSync(state + ".slow"));
      child.stdin.end();
      await new Promise((res) => setTimeout(res, 300));
      assert.equal(child.exitCode, null);
      killedAt = Date.now();
      child.kill("SIGTERM");
      await new Promise((res) => setTimeout(res, RELEASE));
      fs.writeFileSync(state + ".release", "1"); // the call ends now, in the middle of the signal's wait
    } });
    assert.equal(r.code, 0, mode + ": " + r.err.slice(-400));
    assert.equal(r.signal, null, mode);
    return { r, took: exitedAt - killedAt };
  };
  { // the last upload never comes back: the whole stop still ends inside one limit
    const { r, took } = await run("releaseall");
    assert.ok(fs.existsSync(r.statePath + ".write"), "the last upload was started (and held)");
    assert.ok(took >= RELEASE, `the call was waited for (${took} ms)`);
    assert.ok(took <= LIMIT + 150, `the whole stop took ${took} ms: at most ONE limit of ${LIMIT} ms`);
    assert.ok(r.replies.some((m) => m.id === 1 && m.result && !m.result.isError), "the call was answered");
    assert.equal(r.state.head, r.state.root, "nothing reached the branch");
  }
  { // the last upload works: it is written, once, with the call's record in it, soon after the call ended
    const { r, took } = await run("release");
    assert.ok(took >= RELEASE && took < LIMIT / 2 + 500, `no waiting after the call ended (${took} ms)`);
    assert.ok(r.replies.some((m) => m.id === 1 && m.result && !m.result.isError), "the call was answered");
    assert.equal(r.state.history.length, 1, "the final tail was written: one commit");
    const body = bodyOf(Object.values(r.files)[0]);
    for (const l of body) assert.match(l, DIAG_LINE, l);
    const sigAt = body.findIndex((l) => / info stopping signal=sigterm pending=1$/.test(l));
    const callAt = body.findIndex((l) => / info message method=tools\/call outcome=ok ms=\d+$/.test(l));
    assert.ok(sigAt >= 0 && callAt > sigAt, "the call's record comes after the stop and is in the final tail: " + body.join(" | "));
    assert.equal(body.filter((l) => / stopping /.test(l)).length, 2, "one record for the end of input, one for the signal");
  }
});

test("repeated signals: SIGTERM, SIGTERM, SIGINT with a call still running -> one stop, one 'stopping' record, one final upload", { skip: NO_SIGNALS }, async (t) => {
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_MODE: "slow" }, { drive: async (child, { state, send }) => {
    send(SEARCH);
    await waitFor("the search request", () => fs.existsSync(state + ".slow"));
    child.kill("SIGTERM"); // stdin stays open
    await new Promise((res) => setTimeout(res, 150));
    child.kill("SIGTERM");
    child.kill("SIGINT");
  } });
  assert.equal(r.code, 0, r.err.slice(-400));
  assert.equal(r.signal, null);
  const reply = r.replies.find((m) => m.id === 1);
  assert.ok(reply && reply.result && !reply.result.isError, "the running call was still answered");
  assert.equal(r.state.history.length, 1, "one final upload");
  const body = bodyOf(Object.values(r.files)[0]);
  for (const l of body) assert.match(l, DIAG_LINE, l);
  assert.deepEqual(body.filter((l) => / stopping /.test(l)).map((l) => l.split(" ").slice(1).join(" ")), ["info stopping signal=sigterm pending=1"], body.join(" | "));
  assert.equal(body.filter((l) => / message method=tools\/call outcome=ok /.test(l)).length, 1, "the call is recorded once");
});

// ---- re-review #459 blocker 2: two servers stop at the same moment against ONE repository ----
test("two servers stopping together on one repository: one ref update loses (422), is rebuilt on the new head, and BOTH files are there with their last lines", async (t) => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "p3-shared-"));
  t.after(() => { try { fs.rmSync(shared, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
  const [a, b] = await Promise.all([runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_SHARED: shared }), runLocal(t, { LOCAL_LOG_TAIL: "on", P3_FAKE_SHARED: shared })]);
  for (const r of [a, b]) { assert.equal(r.code, 0, r.err.slice(-400)); assert.ok(!/uploads stopped|upload failed/.test(r.err), r.err.slice(-300)); }
  const store = JSON.parse(fs.readFileSync(path.join(shared, "store.json"), "utf8"));
  assert.ok(store.conflicts >= 1, "the two final ref updates really collided (a 422 was answered)");
  const head = store.commits[store.refs.main];
  const files = Object.fromEntries(Object.entries(store.trees[head.tree]).map(([p, sha]) => [p, Buffer.from(store.blobs[sha], "base64").toString("utf8")]));
  const month = new Date().toISOString().slice(0, 7);
  assert.deepEqual(Object.keys(files).sort(), [a, b].map((r) => `runner-logs/${month}/live/run-${r.info.boot.id}.txt`).sort(), "two files, one per server");
  for (const text of Object.values(files)) {
    const body = bodyOf(text);
    assert.ok(body.some((l) => / info stopping signal=eof pending=0$/.test(l)), "its last lines are in it: " + body.join(" | "));
    assert.ok(body.some((l) => / info message method=tools\/call outcome=ok ms=\d+$/.test(l)));
  }
  let n = 0;
  for (let c = store.refs.main; c !== store.root; c = store.commits[c].parents[0]) n++;
  assert.equal(n, 2, "two commits, one on top of the other: nothing was forced, nothing lost");
});
