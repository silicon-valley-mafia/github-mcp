import test from "node:test";
import assert from "node:assert/strict";
test('IDEMPOTENCY_BUSY counts down mean service time minus oldest age to one second', () => {
  let t = 0;
  const store = makeIdempotencyStore({ ttlMs: 60000, max: 10 }, () => t);
  for (const ms of [6000, 10000]) {
    const call = store.begin('sample-' + ms, 'hash');
    t += ms;
    call.finish('{}', true);
  }
  for (let i=0; i<500; i++) assert.equal(store.begin(String(i), 'hash').kind, 'run');
  const busy = () => store.begin('overflow', 'hash');
  assert.deepEqual(busy(), {kind:'busy', seconds:8});
  t += 3000;
  assert.equal(busy().seconds, 5);
  t += 6000;
  assert.equal(busy().seconds, 1);
});

import { addKeyToSchemas, argsHash, makeIdempotencyStore, withIdempotency, idempotencyConfig, ARG } from "../idempotency.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function fakeReq(obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  return { url: "/mcp", method: "POST", headers: {}, async *[Symbol.asyncIterator]() { yield buf; } };
}
function fakeRes() {
  const r = { status: 0, body: "", writeHead(s) { r.status = s; }, end(c) { if (c) r.body += c; } };
  return r;
}
const call = (id, name, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

// A fake tool server that counts executions and echoes the arguments it received.
function toolServer({ delay = 0, failTimes = 0 } = {}) {
  const s = { runs: 0, seen: [] };
  s.http = async (req, res) => {
    const parts = []; for await (const c of req) parts.push(c);
    const m = JSON.parse(Buffer.concat(parts).toString());
    if (m.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [
        { name: "get_me", inputSchema: { type: "object", properties: {} } },
        { name: "create_issue", inputSchema: { type: "object", properties: { title: { type: "string" } }, additionalProperties: false } },
      ] } }));
    }
    s.runs++; s.seen.push(m.params.arguments);
    if (delay) await sleep(delay);
    const fail = s.runs <= failTimes;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { isError: fail, content: [{ type: "text", text: fail ? "boom" : `created #${s.runs}` }] } }));
  };
  return s;
}
const text = (r) => JSON.parse(r.body).result.content[0].text;

test("schemas: write tools get the optional key, reads do not, existing schemas untouched otherwise", () => {
  const out = addKeyToSchemas([
    { name: "get_file_contents", inputSchema: { type: "object", properties: { path: {} } } },
    { name: "create_issue", inputSchema: { type: "object", properties: { title: {} }, required: ["title"] } },
  ]);
  assert.equal(out[0].inputSchema.properties[ARG], undefined);
  assert.ok(out[1].inputSchema.properties[ARG]);
  assert.deepEqual(out[1].inputSchema.required, ["title"], "key stays optional");
});

test("argsHash ignores key order", () => {
  assert.equal(argsHash("t", { a: 1, b: { c: 2, d: 3 } }), argsHash("t", { b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(argsHash("t", { a: 1 }), argsHash("u", { a: 1 }));
});

test("no key: passes straight through (key never required)", async () => {
  const s = toolServer();
  const h = withIdempotency(s.http, makeIdempotencyStore());
  await h(fakeReq(call(1, "create_issue", { title: "x" })), fakeRes());
  await h(fakeReq(call(2, "create_issue", { title: "x" })), fakeRes());
  assert.equal(s.runs, 2);
});

test("dry_run:true never takes the key: every dry run runs, the real call with the same key then runs once (#83 item 30)", async () => {
  const s = toolServer();
  const h = withIdempotency(s.http, makeIdempotencyStore());
  const r1 = fakeRes(); await h(fakeReq(call(1, "commit_files", { title: "x", dry_run: true, [ARG]: "k-9" })), r1);
  await h(fakeReq(call(2, "commit_files", { title: "x", dry_run: true, [ARG]: "k-9" })), fakeRes());
  assert.equal(s.runs, 2);
  assert.deepEqual(s.seen[0], { title: "x", dry_run: true }, "key removed before the tool sees the arguments");
  assert.equal(JSON.parse(r1.body).id, 1);
  const r3 = fakeRes(); await h(fakeReq(call(3, "commit_files", { title: "x", plan: "p", [ARG]: "k-9" })), r3);
  await h(fakeReq(call(4, "commit_files", { title: "x", plan: "p", [ARG]: "k-9" })), fakeRes());
  assert.equal(s.runs, 3, "real call ran once, its repeat was a replay (no conflict with the dry runs)");
  assert.equal(text(r3), "created #3");
});

test("same key + same args: runs once, repeat gets the first reply (new id, marked replay); key never reaches the tool", async () => {
  const s = toolServer();
  const h = withIdempotency(s.http, makeIdempotencyStore());
  const r1 = fakeRes(); await h(fakeReq(call(1, "create_issue", { title: "x", [ARG]: "k-1" })), r1);
  const r2 = fakeRes(); await h(fakeReq(call(7, "create_issue", { [ARG]: "k-1", title: "x" })), r2);
  assert.equal(s.runs, 1);
  assert.deepEqual(s.seen[0], { title: "x" });
  assert.equal(text(r2), "created #1");
  const m2 = JSON.parse(r2.body);
  assert.equal(m2.id, 7);
  assert.equal(m2.result._meta.idempotent_replay, true);
  assert.equal(JSON.parse(r1.body).result._meta, undefined, "first reply is not marked");
});

test("same key + different args or tool: IDEMPOTENCY_CONFLICT, nothing runs", async () => {
  const s = toolServer();
  const h = withIdempotency(s.http, makeIdempotencyStore());
  await h(fakeReq(call(1, "create_issue", { title: "x", [ARG]: "k" })), fakeRes());
  const r = fakeRes(); await h(fakeReq(call(2, "create_issue", { title: "DIFFERENT", [ARG]: "k" })), r);
  assert.match(text(r), /^IDEMPOTENCY_CONFLICT/);
  const r3 = fakeRes(); await h(fakeReq(call(3, "update_issue", { title: "x", [ARG]: "k" })), r3);
  assert.match(text(r3), /^IDEMPOTENCY_CONFLICT/);
  assert.equal(s.runs, 1);
});

test("repeat that arrives while the first is still running waits for it and does not run again", async () => {
  const s = toolServer({ delay: 30 });
  const h = withIdempotency(s.http, makeIdempotencyStore());
  const a = fakeRes(), b = fakeRes();
  await Promise.all([
    h(fakeReq(call(1, "create_issue", { title: "x", [ARG]: "race" })), a),
    (async () => { await sleep(5); await h(fakeReq(call(2, "create_issue", { title: "x", [ARG]: "race" })), b); })(),
  ]);
  assert.equal(s.runs, 1);
  assert.equal(text(b), "created #1");
  assert.equal(JSON.parse(b.body).id, 2);
});

test("failed first call is not remembered: the retry really runs", async () => {
  const s = toolServer({ failTimes: 1 });
  const h = withIdempotency(s.http, makeIdempotencyStore());
  const r1 = fakeRes(); await h(fakeReq(call(1, "create_issue", { title: "x", [ARG]: "k" })), r1);
  assert.equal(text(r1), "boom");
  const r2 = fakeRes(); await h(fakeReq(call(2, "create_issue", { title: "x", [ARG]: "k" })), r2);
  assert.equal(text(r2), "created #2");
  assert.equal(s.runs, 2);
});

test("invalid key refused before running", async () => {
  const s = toolServer();
  const h = withIdempotency(s.http, makeIdempotencyStore());
  const r = fakeRes(); await h(fakeReq(call(1, "create_issue", { title: "x", [ARG]: "has space" })), r);
  assert.match(text(r), /^IDEMPOTENCY_KEY_INVALID/);
  assert.equal(s.runs, 0);
});

test("tools/list replies are rewritten with the key on write tools", async () => {
  const s = toolServer();
  const h = withIdempotency(s.http, makeIdempotencyStore());
  const r = fakeRes(); await h(fakeReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }), r);
  const tools = JSON.parse(r.body).result.tools;
  assert.equal(tools.find((t) => t.name === "get_me").inputSchema.properties[ARG], undefined);
  assert.ok(tools.find((t) => t.name === "create_issue").inputSchema.properties[ARG]);
});

test("store: TTL expiry and size cap; config defaults treat blank as unset", () => {
  let t = 0;
  const st = makeIdempotencyStore({ ttlMs: 100, max: 2 }, () => t);
  st.begin("a", "h").finish("{}", true);
  st.begin("b", "h").finish("{}", true);
  st.begin("c", "h").finish("{}", true);
  assert.equal(st.stats().entries, 2, "oldest dropped at the cap");
  assert.equal(st.begin("a", "h").kind, "run", "a was evicted");
  t = 1000;
  assert.equal(st.begin("b", "h").kind, "run", "b expired");
  assert.deepEqual(idempotencyConfig({ IDEMPOTENCY_TTL_MS: "", IDEMPOTENCY_MAX: " " }), { ttlMs: 86400000, max: 2000 });
});
