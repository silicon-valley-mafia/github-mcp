import test from "node:test";
import assert from "node:assert/strict";
import { queueConfig, lockKeyFor, makeQueue, withQueue } from "../queue.mjs";
import { createHandler } from "../aggregator.mjs";

test("integration: queue ON in front of the real aggregator handler gives the same replies as queue OFF", async () => {
  const KEY = "runner-key-xxxxxxxxxxxxxxxx";
  let active = 0, maxActive = 0;
  const callOfficialImpl = async (url, token, msg) => {
    active++; maxActive = Math.max(maxActive, active);
    await sleep(10);
    active--;
    return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `did ${msg.params && msg.params.name}` }] } };
  };
  const agg = createHandler({ runnerKey: KEY, token: "t", gmsUrl: "http://x/", tools: {}, callOfficialImpl });
  const req = (id, name, args) => {
    const buf = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
    return { url: "/mcp", method: "POST", headers: { "x-runner-key": KEY }, async *[Symbol.asyncIterator]() { yield buf; } };
  };
  const send = async (h, id, name, args) => { const r = fakeRes(); await h(req(id, name, args), r); return JSON.parse(r.body); };
  const off = withQueue(agg.http, makeQueue({ enabled: false, concurrency: 1, maxPending: 0, maxWaitMs: 100 }));
  const on = withQueue(agg.http, makeQueue({ enabled: true, concurrency: 4, maxPending: 50, maxWaitMs: 5000 }));
  const a = await send(off, 1, "create_or_update_file", { owner: "o", repo: "r", branch: "main" });
  const b = await send(on, 1, "create_or_update_file", { owner: "o", repo: "r", branch: "main" });
  assert.deepEqual(b, a);
  maxActive = 0;
  const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => send(on, i + 10, "create_or_update_file", { owner: "o", repo: "r", branch: "main" })));
  assert.equal(maxActive, 1, "same-branch writes reached GitHub one at a time");
  assert.deepEqual(replies.map((r) => r.id), [10, 11, 12, 13, 14, 15]);
  maxActive = 0;
  await Promise.all(Array.from({ length: 6 }, (_, i) => send(on, i + 20, "get_file_contents", { owner: "o", repo: "r" })));
  assert.ok(maxActive > 1 && maxActive <= 4, `reads overlapped up to the limit (saw ${maxActive})`);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (name, args = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
// A task that records how many tasks ran at the same time.
function tracker() {
  let now = 0;
  const t = { max: 0, order: [] };
  t.task = (label, ms = 15) => async () => { now++; t.max = Math.max(t.max, now); t.order.push(`start:${label}`); await sleep(ms); t.order.push(`end:${label}`); now--; return label; };
  return t;
}

test("config: off by default; numbers validated with safe fallbacks", () => {
  assert.equal(queueConfig({}).enabled, false);
  assert.deepEqual(queueConfig({ QUEUE: "ON", QUEUE_CONCURRENCY: "2", QUEUE_MAX_PENDING: "5", QUEUE_MAX_WAIT_MS: "1000" }),
    { enabled: true, concurrency: 2, maxPending: 5, maxWaitMs: 1000 });
  const bad = queueConfig({ QUEUE: "on", QUEUE_CONCURRENCY: "0", QUEUE_MAX_WAIT_MS: "999999" });
  assert.equal(bad.concurrency, 4);
  assert.equal(bad.maxWaitMs, 60000);
});

test("config: unset workflow variables arrive as empty strings -> defaults (live bug 2026-12-01: '' became maxPending 0)", () => {
  const c = queueConfig({ QUEUE: "on", QUEUE_CONCURRENCY: "", QUEUE_MAX_PENDING: "", QUEUE_MAX_WAIT_MS: "  " });
  assert.deepEqual(c, { enabled: true, concurrency: 4, maxPending: 100, maxWaitMs: 60000 });
  assert.equal(queueConfig({ QUEUE: "on", QUEUE_MAX_PENDING: "0" }).maxPending, 0, "an explicit 0 is still allowed");
});

test("lock keys: reads none; writes per owner/repo#branch (case-insensitive); repo-less writes per tool", () => {
  assert.equal(lockKeyFor(call("get_file_contents", { owner: "O", repo: "R" })), null);
  assert.equal(lockKeyFor(call("create_or_update_file", { owner: "O", repo: "R", branch: "refs/heads/dev" })), "o/r#dev");
  assert.equal(lockKeyFor(call("commit_files", { owner: "o", repo: "r" })), "o/r#*");
  assert.equal(lockKeyFor(call("create_gist", {})), "tool:create_gist");
  assert.equal(lockKeyFor({ method: "tools/list" }), null);
});

test("off: run() calls straight through, no limits", async () => {
  const q = makeQueue({ enabled: false, concurrency: 1, maxPending: 0, maxWaitMs: 100 });
  const t = tracker();
  await Promise.all([1, 2, 3].map((i) => q.run("o/r#main", t.task(i))));
  assert.equal(t.max, 3);
});

test("concurrency limit is never exceeded, even when many slots free up at once", async () => {
  const q = makeQueue({ enabled: true, concurrency: 2, maxPending: 100, maxWaitMs: 5000 });
  const t = tracker();
  const r = await Promise.all(Array.from({ length: 10 }, (_, i) => q.run(null, t.task(i, 5 + (i % 3)))));
  assert.equal(t.max, 2);
  assert.equal(r.length, 10);
  assert.equal(q.stats().running, 0);
  assert.equal(q.stats().finished, 10);
});

test("same branch writes run one at a time in arrival order; other branches and reads overlap", async () => {
  const q = makeQueue({ enabled: true, concurrency: 8, maxPending: 100, maxWaitMs: 5000 });
  const t = tracker();
  await Promise.all([
    q.run("o/r#main", t.task("m1")), q.run("o/r#main", t.task("m2")), q.run("o/r#main", t.task("m3")),
    q.run("o/r#dev", t.task("d1")), q.run(null, t.task("read")),
  ]);
  const idx = (s) => t.order.indexOf(s);
  assert.ok(idx("end:m1") < idx("start:m2") && idx("end:m2") < idx("start:m3"), "main writes serialised in order");
  assert.ok(idx("start:d1") < idx("end:m1") && idx("start:read") < idx("end:m1"), "dev write and read overlap main");
});

test("a waiting write does not block calls behind it that need other keys", async () => {
  const q = makeQueue({ enabled: true, concurrency: 3, maxPending: 100, maxWaitMs: 5000 });
  const t = tracker();
  const a = q.run("k", t.task("a", 40));
  const b = q.run("k", t.task("b", 5)); // waits for a
  await sleep(1);
  const c = q.run("other", t.task("c", 5)); // must not wait behind b
  await c;
  assert.ok(!t.order.includes("end:a"), "c finished while a was still running");
  assert.ok(!t.order.includes("start:b"), "b is still waiting for a");
  await Promise.all([a, b]);
});

test("QUEUE_FULL when too many are waiting; QUEUE_TIMEOUT after the max wait; slots freed after errors", async () => {
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 1, maxWaitMs: 30 });
  const slow = q.run(null, () => sleep(80));
  const waiter = q.run(null, async () => "never").catch((e) => e.code);
  await assert.rejects(q.run(null, async () => 1), (e) => e.code === "QUEUE_FULL");
  assert.equal(await waiter, "QUEUE_TIMEOUT");
  await slow;
  await assert.rejects(q.run(null, async () => { throw new Error("tool broke"); }), /tool broke/);
  assert.equal(await q.run("k", async () => "ok"), "ok", "slot and lock released after an error");
  const s = q.stats();
  assert.equal(s.refused_full, 1);
  assert.equal(s.timed_out, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.running, 0);
  assert.equal(s.locked, 0);
});

function fakeReq(body, url = "/mcp") {
  const buf = Buffer.from(body);
  return { url, method: "POST", headers: {}, async *[Symbol.asyncIterator]() { yield buf; } };
}
function fakeRes() {
  const res = { status: 0, body: "", writeHead(s) { res.status = s; }, end(c) { if (c) res.body += c; } };
  return res;
}

test("withQueue: off returns the same handler; on replays the body and answers refusals as retryable tool errors", async () => {
  const inner = async (req, res) => { const parts = []; for await (const c of req) parts.push(c); res.writeHead(200); res.end(Buffer.concat(parts).toString()); };
  assert.equal(withQueue(inner, makeQueue({ enabled: false, concurrency: 1, maxPending: 0, maxWaitMs: 100 })), inner);
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 0, maxWaitMs: 100 });
  const h = withQueue(inner, q);
  const body = JSON.stringify(call("commit_files", { owner: "o", repo: "r", branch: "main" }));
  const r1 = fakeRes();
  await h(fakeReq(body), r1);
  assert.equal(r1.body, body, "tool handler got the exact body");
  // occupy the only slot, then a second call is refused at once (maxPending 0)
  let release;
  const busy = q.run(null, () => new Promise((r) => { release = r; }));
  const r2 = fakeRes();
  await h(fakeReq(body), r2);
  const out = JSON.parse(r2.body);
  assert.equal(out.id, 1);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /^QUEUE_FULL \(retryable\).*Nothing was read or changed/);
  release(); await busy;
  const r3 = fakeRes();
  await h(fakeReq(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })), r3);
  assert.match(r3.body, /tools\/list/, "non-call methods pass through");
});
