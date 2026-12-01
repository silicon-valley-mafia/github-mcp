// TODO-6: a call still WAITING in the queue when its caller hangs up (Worker forward timeout, client gone) is dropped
// and never runs later; a call that already started is never interrupted.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { makeQueue, withQueue } from "../queue.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("run(): abort while waiting -> CLIENT_GONE, fn never runs, slot/lock state clean, next waiter proceeds", async () => {
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 10, maxWaitMs: 5000 });
  let release;
  const first = q.run("o/r#main", () => new Promise((r) => { release = r; }));
  const ac = new AbortController();
  let ran = false;
  const second = q.run("o/r#main", async () => { ran = true; }, ac.signal);
  const third = q.run("o/r#main", async () => "third ran");
  await sleep(5);
  ac.abort();
  await assert.rejects(second, (e) => e.code === "CLIENT_GONE");
  assert.equal(q.stats().waiting, 1, "only the third call still waits");
  release(); await first;
  assert.equal(await third, "third ran");
  assert.equal(ran, false, "the dropped write never ran");
  const s = q.stats();
  assert.equal(s.dropped_gone, 1);
  assert.equal(s.running, 0);
  assert.equal(s.locked, 0);
});

test("run(): already-aborted signal -> dropped at once, even with a free slot", async () => {
  const q = makeQueue({ enabled: true, concurrency: 4, maxPending: 10, maxWaitMs: 5000 });
  const ac = new AbortController(); ac.abort();
  let ran = false;
  await assert.rejects(q.run(null, async () => { ran = true; }, ac.signal), (e) => e.code === "CLIENT_GONE");
  assert.equal(ran, false);
});

test("run(): abort AFTER the call started does not interrupt it", async () => {
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 10, maxWaitMs: 5000 });
  const ac = new AbortController();
  const p = q.run("k", async () => { await sleep(20); return "done"; }, ac.signal);
  await sleep(5);
  ac.abort();
  assert.equal(await p, "done");
  assert.equal(q.stats().dropped_gone, 0);
});

test("run(): the timeout timer is cleared when a waiter leaves (no late QUEUE_TIMEOUT / double count)", async () => {
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 10, maxWaitMs: 30 });
  let release;
  const first = q.run(null, () => new Promise((r) => { release = r; }));
  const ac = new AbortController();
  const w = q.run(null, async () => 1, ac.signal).catch((e) => e.code);
  await sleep(5); ac.abort();
  assert.equal(await w, "CLIENT_GONE");
  await sleep(50);
  assert.equal(q.stats().timed_out, 0);
  release(); await first;
});

// A response object like Node's ServerResponse: emits "close"; writableFinished once end() ran.
function liveRes() {
  const res = new EventEmitter();
  Object.assign(res, { status: 0, body: "", writableFinished: false, writableEnded: false, destroyed: false,
    writeHead(s) { res.status = s; }, end(c) { if (c) res.body += c; res.writableEnded = res.writableFinished = true; res.emit("close"); } });
  return res;
}
function fakeReq(body) {
  const buf = Buffer.from(body);
  return { url: "/mcp", method: "POST", headers: {}, async *[Symbol.asyncIterator]() { yield buf; } };
}

test("withQueue: caller hangs up while its write waits -> the tool is never called, nothing is written back", async () => {
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 10, maxWaitMs: 5000 });
  const calls = [];
  let release;
  const inner = async (req, res) => {
    const parts = []; for await (const c of req) parts.push(c);
    const id = JSON.parse(Buffer.concat(parts).toString()).id;
    calls.push(id);
    if (id === 1) await new Promise((r) => { release = r; });
    res.writeHead(200); res.end(`{"id":${id}}`);
  };
  const h = withQueue(inner, q);
  const args = { owner: "o", repo: "r", branch: "main", path: "a.txt", content: "x" };
  const r1 = liveRes(); const p1 = h(fakeReq(JSON.stringify(call("create_or_update_file", args, 1))), r1);
  await sleep(5);
  const r2 = liveRes(); const p2 = h(fakeReq(JSON.stringify(call("create_or_update_file", args, 2))), r2);
  await sleep(5);
  r2.destroyed = true; r2.emit("close"); // the Worker gave up on call 2
  await p2;
  assert.equal(r2.body, "", "nothing written to a closed connection");
  release(); await p1;
  await sleep(10);
  assert.deepEqual(calls, [1], "call 2 never reached the tool");
  assert.equal(q.stats().dropped_gone, 1);
  // a normal call afterwards still works and its own 'close' after end() changes nothing
  const r3 = liveRes();
  await h(fakeReq(JSON.stringify(call("create_or_update_file", args, 3))), r3);
  assert.equal(r3.body, '{"id":3}');
  assert.equal(q.stats().dropped_gone, 1);
  assert.equal(r3.listenerCount("close"), 0, "listener removed");
});
