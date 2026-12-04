import test from "node:test";
import assert from "node:assert/strict";
import * as A from "../aggregator.mjs";

const T = { name: "zz_args", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, additionalProperties: false } };

test("unknownArgs: declared args and wrapper args pass; anything else is named, with the accepted list", () => {
  assert.equal(A.unknownArgs(T, { owner: "o", repo: "r" }), null);
  assert.equal(A.unknownArgs(T, {}), null);
  assert.equal(A.unknownArgs(T, undefined), null);
  for (const w of A.WRAPPER_ARGS) assert.equal(A.unknownArgs(T, { owner: "o", [w]: 1 }), null, w);
  assert.deepEqual(A.WRAPPER_ARGS, ["idempotency_key", "verbosity", "fields", "all_pages", "max_items"]);
  assert.equal(A.unknownArgs(T, { owner: "o", grep: "x", Repo: "r" }),
    "unknown argument(s) grep, Repo; zz_args takes owner, repo. Nothing was read or changed.");
  // schemas that allow extra properties (or have none) are not checked
  assert.equal(A.unknownArgs({ name: "x", inputSchema: { type: "object", properties: { a: {} } } }, { b: 1 }), null);
  assert.equal(A.unknownArgs({ name: "x", inputSchema: { type: "object", additionalProperties: false } }, { b: 1 }), null);
  assert.equal(A.unknownArgs({ name: "x" }, { b: 1 }), null);
  assert.equal(A.unknownArgs(null, { b: 1 }), null);
  assert.equal(A.unknownArgs(T, ["x"]), null);
});

test("every own tool declares additionalProperties:false with properties (so the check covers them all)", () => {
  const loose = A.CUSTOM_TOOLS.filter((t) => !t.name.startsWith("zz_"))
    .filter((t) => !(t.inputSchema && t.inputSchema.additionalProperties === false && t.inputSchema.properties));
  assert.deepEqual(loose.map((t) => t.name), []);
});

test("runner handler: unknown argument refused BEFORE the tool runs; known args reach it", async () => {
  if (!A.CUSTOM_TOOLS.some((c) => c.name === T.name)) A.CUSTOM_TOOLS.push(T);
  const ran = [];
  const h = A.createHandler({ runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: { [T.name]: async (a) => { ran.push(a); return { ok: 1 }; } },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) });
  const call = async (args) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: T.name, arguments: args } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
  const bad = await call({ owner: "o", grep: "x" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /^zz_args failed: unknown argument\(s\) grep; zz_args takes owner, repo\. Nothing was read or changed\.$/);
  assert.deepEqual(ran, []);
  const good = await call({ owner: "o", repo: "r", idempotency_key: "k1" });
  assert.equal(good.isError, false);
  assert.deepEqual(ran, [{ owner: "o", repo: "r", idempotency_key: "k1" }]);
});
