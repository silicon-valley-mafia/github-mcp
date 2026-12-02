import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { makeMemoryGuard, withMemoryGuard, memoryPct, memConfig, RESTART_EXIT_CODE } from "../memory-guard.mjs";
import { supervise } from "../supervise.mjs";

// TODO-6 #79 parts 2 + 6: refuse new calls when memory is high, restart the server cleanly when idle and higher.
const GB = 1073741824;
const mem = (pct) => ({ heapUsed: pct / 100 * GB, heapLimit: GB, rss: 0.1 * GB, total: 8 * GB });

function fakeReq(body, url = "/mcp") {
  const buf = Buffer.from(JSON.stringify(body));
  return { url, method: "POST", headers: {}, async *[Symbol.asyncIterator]() { yield buf; } };
}
function fakeRes() {
  const r = { status: 0, body: "", writeHead(s) { r.status = s; }, end(b) { r.body = b || ""; r.writableEnded = true; } };
  return r;
}
const call = (name, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });

test("memConfig defaults, off, bounds", () => {
  assert.deepEqual(memConfig({}), { refusePct: 85, restartPct: 92 });
  assert.deepEqual(memConfig({ MEM_REFUSE_PCT: "off", MEM_RESTART_PCT: "70" }), { refusePct: Infinity, restartPct: 70 });
  const c = memConfig({ MEM_REFUSE_PCT: "100" });
  assert.equal(c.refusePct, 85);
  assert.match(c.warnings[0], /MEM_REFUSE_PCT: 100 is outside 30\.\.99/);
});

test("memoryPct takes the worse of heap and RSS/RAM (file buffers live outside the heap)", () => {
  assert.equal(memoryPct({ heapUsed: 10, heapLimit: 100, rss: 50, total: 100 }), 50);
  assert.equal(memoryPct({ heapUsed: 90, heapLimit: 100, rss: 5, total: 100 }), 90);
});

test("above MEM_REFUSE_PCT a tool call is refused before it runs; server_info still answers; GC tried first", async () => {
  let pct = 90, gcs = 0, ran = [];
  const g = makeMemoryGuard({ env: {}, read: () => mem(pct), gc: () => { gcs++; }, onRestart: () => {} });
  const h = withMemoryGuard(async (req, res) => { for await (const _ of req) {} ran.push(1); res.writeHead(200); res.end("{}"); }, g);
  let res = fakeRes();
  await h(fakeReq(call("upload_chunk")), res);
  assert.equal(ran.length, 0, "tool not called");
  const out = JSON.parse(res.body);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /^RUNNER_LOW_MEMORY \(retryable\): .*90% .*MEM_REFUSE_PCT = 85%.*Nothing was read or changed/);
  assert.equal(gcs, 1, "a GC was tried before refusing");
  res = fakeRes();
  await h(fakeReq(call("server_info")), res);
  assert.equal(ran.length, 1, "server_info passes");
  pct = 40;
  res = fakeRes();
  await h(fakeReq(call("upload_chunk", 2)), res);
  assert.equal(ran.length, 2, "below the line: runs");
  assert.equal(g.stats().refused, 1);
  assert.equal(g.stats().peak_pct, 90);
});

test("GC that frees enough memory lets the call through", async () => {
  let pct = 90;
  const g = makeMemoryGuard({ env: {}, read: () => mem(pct), gc: () => { pct = 50; }, onRestart: () => {} });
  assert.equal(g.admit("commit_files"), null);
});

test("restart only when above MEM_RESTART_PCT AND nothing is running; then new calls get RUNNER_RESTARTING", async () => {
  let pct = 95, restarts = 0;
  const g = makeMemoryGuard({ env: {}, read: () => mem(pct), gc: () => {}, onRestart: () => { restarts++; } });
  g.enter();
  assert.equal(g.tick(), false, "a call is running: wait");
  assert.equal(restarts, 0);
  g.leave(); // leave() checks again
  assert.equal(restarts, 1);
  assert.equal(g.restarting, true);
  assert.match(g.admit("list_files"), /^RUNNER_RESTARTING \(retryable\)/);
  assert.equal(g.tick(), false, "only once");
  assert.equal(restarts, 1);
});

test("off switches: MEM_REFUSE_PCT=off never refuses, MEM_RESTART_PCT=off never restarts", () => {
  let restarts = 0;
  const g = makeMemoryGuard({ env: { MEM_REFUSE_PCT: "off", MEM_RESTART_PCT: "off" }, read: () => mem(99), onRestart: () => { restarts++; } });
  assert.equal(g.admit("upload_chunk"), null);
  assert.equal(g.tick(), false);
  assert.equal(restarts, 0);
  assert.equal(g.stats().refuse_pct, "off");
});

test("non tools/call requests pass untouched", async () => {
  const g = makeMemoryGuard({ env: {}, read: () => mem(99), onRestart: () => {} });
  let ran = 0;
  const h = withMemoryGuard(async (req, res) => { ran++; res.end("{}"); }, g);
  await h(fakeReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }), fakeRes());
  await h({ url: "/status", method: "GET", headers: {}, async *[Symbol.asyncIterator]() {} }, fakeRes());
  assert.equal(ran, 2);
});

function fakeChild(code) {
  const c = new EventEmitter();
  c.killed = [];
  c.kill = (s) => { c.killed.push(s); setImmediate(() => c.emit("exit", null, s)); };
  if (code !== undefined) setImmediate(() => c.emit("exit", code, null));
  return c;
}

test("supervisor: exit 75 -> started again at once (RUNNER_RESTARTS counts up); other code ends it", async () => {
  const codes = [RESTART_EXIT_CODE, RESTART_EXIT_CODE, 3];
  const seen = [];
  const code = await supervise({ start: (n) => { seen.push(n); return fakeChild(codes.shift()); }, maxRestarts: 5, log: () => {}, signals: new EventEmitter() });
  assert.deepEqual(seen, [0, 1, 2]);
  assert.equal(code, 3);
});

test("supervisor: too many restarts -> exit 1 (visible red run)", async () => {
  const code = await supervise({ start: () => fakeChild(RESTART_EXIT_CODE), maxRestarts: 2, log: () => {}, signals: new EventEmitter() });
  assert.equal(code, 1);
});

test("supervisor: SIGTERM is passed to the server and the supervisor ends with 0, no restart", async () => {
  const sig = new EventEmitter();
  let child, starts = 0;
  const p = supervise({ start: () => { starts++; child = fakeChild(); return child; }, log: () => {}, signals: sig });
  await new Promise((r) => setImmediate(r));
  sig.emit("SIGTERM");
  assert.equal(await p, 0);
  assert.deepEqual(child.killed, ["SIGTERM"]);
  assert.equal(starts, 1);
});

test("run.sh starts the supervisor and cleans every scratch folder on exit", () => {
  const sh = fs.readFileSync(new URL("../run.sh", import.meta.url), "utf8");
  assert.match(sh, /node runner\/supervise\.mjs > agg\.log/);
  assert.doesNotMatch(sh, /node runner\/server\.mjs/);
  assert.match(sh, /rm -rf .*custom-mcp-uploads.*git-sessions.*gh-cli/);
});
