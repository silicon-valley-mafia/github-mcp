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
import { liveLogConfig, localTailConfig, makeLineRing, makeLiveLog, captureConsole, LOCAL_TAIL_NAME } from "../live-log.mjs";
import { LOCAL_ID } from "../runtime-id.mjs";

const LOCAL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "local.mjs");
const MAIN_TOKEN = "main-token-CANARY-4b8d2f6a0c1e3957";
const AUDIT_TOKEN = "audit-token-CANARY-9c3e5a7b1d2f4680";
const RESERVE = "reserve-CANARY-6f2a8c4e0b1d3597";
const SECRETS = [MAIN_TOKEN, AUDIT_TOKEN, RESERVE];
const SPEC = "log-owner/log-repo";
const LIVE_PATH = /^runner-logs\/(\d{4}-\d{2})\/live\/run-(local-[0-9a-z]+)\.txt$/;

// ---- the preload: fetch -> an in-memory GitHub (no backticks / template text inside: it is written to a file) ----
const PRELOAD = String.raw`
import fs from "node:fs";
import { createHash } from "node:crypto";
const OUT = process.env.P3_FAKE_STATE, MODE = process.env.P3_FAKE_MODE || "", SPEC = "log-owner/log-repo";
const MAIN = process.env.MCP_GH_PAT || "";
const sha1 = (b) => createHash("sha1").update(b).digest("hex");
const blobs = new Map(), trees = new Map(), commits = new Map(), refs = new Map(), log = [];
let refused = 0, n = 0;
const emptyTree = sha1(Buffer.from("tree:"));
trees.set(emptyTree, new Map());
const root = sha1(Buffer.from("commit:root"));
commits.set(root, { tree: emptyTree, parents: [], message: "root" });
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
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
function answer(method, u, body) {
  const p = decodeURIComponent(u.pathname);
  if (u.host !== "api.github.com") return json(404, { message: "Not Found (not GitHub's API: answered by the test)" });
  if (p === "/user") return MODE === "usererror"
    ? json(422, { message: "bad " + MAIN + " at http://10.1.2.3:8080/hook" })
    : json(200, { login: "local-user", id: 1 });
  if (p === "/rate_limit") return json(200, { resources: { core: { limit: 5000, remaining: 4999, reset: 0, used: 1 } }, rate: { limit: 5000, remaining: 4999, reset: 0, used: 1 } });
  if (!p.startsWith("/repos/" + SPEC)) return json(404, { message: "Not Found" });
  const rest = p.slice(("/repos/" + SPEC).length);
  let x;
  if (rest === "" && method === "GET") return json(200, { full_name: SPEC, default_branch: "main", private: true });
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
    if (!body.force && c.parents[0] !== refs.get(x[1])) return json(422, { message: "Update is not a fast forward" });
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
  const res = answer(method, u, body);
  log.push({ host: u.host, method, path: decodeURIComponent(u.pathname), token, status: res.status });
  save();
  return res;
};
save();
`;

function runLocal(t, extraEnv = {}, { lines = [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info", arguments: {} } }] } = {}) {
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
        const text = (b64) => Buffer.from(b64, "base64").toString("utf8");
        resolve({ code, signal, out, err, ms: Date.now() - t0, info: r1 && r1.result ? JSON.parse(r1.result.content[0].text) : null, state: s,
          files: Object.fromEntries(Object.entries(s.files).map(([p, b]) => [p, text(b)])),
          stored: [...s.blobs.map(text), ...s.messages, ...s.paths].join("\n"),
          logRepo: s.log.filter((r) => r.path.startsWith(`/repos/${SPEC}`)) });
      } catch (e) { reject(e); }
    });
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
    assert.match(text, /local log tail: on \(local-[0-9a-f]{12}; every 30 min and on stop\)/);
    assert.match(text, /ready on stdio/, "the console lines of this process are in it");
    assert.ok(r.logRepo.length > 0 && r.logRepo.every((x) => x.token === MAIN_TOKEN), "written with the server's own GitHub token");
    assert.deepEqual([...new Set(r.state.log.map((x) => x.host))], ["api.github.com"], "no request to any other host");
    noSecret(r, "on");
    assert.ok(!r.err.includes(SPEC), "the log repository's name is not printed");
  }
  assert.notEqual(a.info.boot.id, b.info.boot.id);
  assert.notEqual(Object.keys(a.files)[0], Object.keys(b.files)[0], "two starts never write the same file");
});

test("ON: a token and an address that reached the console are scrubbed before the upload", async (t) => {
  // ALLOWED_OWNERS unset -> the server reads /user, the fake refuses with a message holding the token and an address,
  // and the server prints that message: the console now really holds both.
  const r = await runLocal(t, { LOCAL_LOG_TAIL: "on", ALLOWED_OWNERS: null, P3_FAKE_MODE: "usererror" });
  assert.equal(r.code, 0, r.err.slice(-400));
  assert.ok(r.err.includes(MAIN_TOKEN) && r.err.includes("http://10.1.2.3:8080/hook"), "precondition: the console (stderr) held the token and the address: " + r.err.slice(0, 600));
  const text = Object.values(r.files)[0];
  assert.match(text, /could not read the token's account/);
  assert.match(text, /\[redacted: server secret\]/);
  assert.match(text, /<address>/);
  assert.ok(!text.includes("10.1.2.3"));
  noSecret(r, "scrub");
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
