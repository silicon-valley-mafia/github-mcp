import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { withTasks, pickReply, TASK_HEADER } from "../tasks.mjs";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const listen = (h) => new Promise((ok) => { const s = http.createServer(h); s.listen(0, "127.0.0.1", () => ok(s)); });
const post = async (port, headers, body) => {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  return { status: r.status, text: await r.text() };
};
const until = async (cond, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };

test("pickReply: JSON and SSE", () => {
  assert.deepEqual(pickReply('{"jsonrpc":"2.0","id":1,"result":{"a":1}}', "application/json").result, { a: 1 });
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"b":2}}\n\n';
  assert.deepEqual(pickReply(sse, "text/event-stream").result, { b: 2 });
  assert.equal(pickReply("nope", "application/json"), null);
});

test("x-mcp-task: 202 at once, the call runs through the server itself (header removed), result reported to the Worker", async () => {
  const seen = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const reports = [];
  const hooks = { n: 0, enter() { this.n++; }, leave() { this.n--; } };
  let handler;
  const srv = await listen((req, res) => handler(req, res));
  const port = srv.address().port;
  const inner = async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    seen.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
    await gate;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 5, result: { content: [{ type: "text", text: "done" }] } }));
  };
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/runner/task")) { reports.push({ url: String(url), init }); return new Response("{}", { status: 200 }); }
    return fetch(url, init);
  };
  handler = withTasks(inner, { selfUrl: `http://127.0.0.1:${port}`, workerUrl: "https://w.example/", runnerKey: "rk-1234567890123456",
    keyOk: (req) => req.headers["x-runner-key"] === "rk-1234567890123456", fetchImpl, hooks });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "wait_for_checks", arguments: {} } });
  const r = await post(port, { "x-runner-key": "rk-1234567890123456", [TASK_HEADER]: ID, "x-audit": "abc" }, body);
  assert.equal(r.status, 202);
  assert.equal(JSON.parse(r.text).taskId, ID);
  await until(() => seen.length === 1);
  assert.equal(hooks.n, 1, "counted as in flight while it runs");
  assert.equal(seen[0].headers[TASK_HEADER], undefined, "no loop: the inner call is a normal one");
  assert.equal(seen[0].headers["x-runner-key"], "rk-1234567890123456");
  assert.equal(seen[0].headers["x-audit"], "abc", "the Worker's audit line travels with it");
  assert.equal(seen[0].body, body);
  release();
  await until(() => reports.length === 1 && hooks.n === 0);
  assert.equal(reports[0].url, "https://w.example/runner/task");
  assert.equal(reports[0].init.headers["x-runner-key"], "rk-1234567890123456");
  assert.deepEqual(JSON.parse(reports[0].init.body), { taskId: ID, result: { content: [{ type: "text", text: "done" }] } });
  assert.equal(handler.stats().reported, 1);
  srv.close();
});

test("no header / bad key / malformed id / no WORKER_URL -> runs normally", async () => {
  let ran = 0;
  const inner = async (req, res) => { ran++; res.writeHead(200); res.end("{}"); };
  const mk = (workerUrl) => withTasks(inner, { selfUrl: "http://127.0.0.1:1", workerUrl, runnerKey: "k", keyOk: (req) => req.headers["x-runner-key"] === "k" });
  for (const [h, headers] of [
    [mk("https://w"), { "x-runner-key": "k" }],
    [mk("https://w"), { "x-runner-key": "bad", [TASK_HEADER]: ID }],
    [mk("https://w"), { "x-runner-key": "k", [TASK_HEADER]: "../x" }],
    [mk(""), { "x-runner-key": "k", [TASK_HEADER]: ID }],
  ]) {
    const s = await listen(h);
    const r = await post(s.address().port, headers, "{}");
    assert.equal(r.status, 200);
    s.close();
  }
  assert.equal(ran, 4);
});

test("inner failure -> error reported; Worker down -> retried, then counted as report_failed", async () => {
  const reports = [];
  let fail = true;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/runner/task")) { reports.push(JSON.parse(init.body)); if (fail) throw new Error("down"); return new Response("{}"); }
    throw new Error("ECONNREFUSED");
  };
  const h = withTasks(async () => {}, { selfUrl: "http://127.0.0.1:1", workerUrl: "https://w", runnerKey: "k", keyOk: () => true, fetchImpl, retryMs: [1, 1] });
  const s = await listen(h);
  const r = await post(s.address().port, { [TASK_HEADER]: ID }, "{}");
  assert.equal(r.status, 202);
  await until(() => h.stats().report_failed === 1);
  assert.equal(reports.length, 3, "first try + 2 retries");
  assert.match(reports[0].error.message, /could not run: ECONNREFUSED/);
  s.close();
});
