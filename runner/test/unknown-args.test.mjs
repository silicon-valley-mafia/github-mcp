import test from "node:test";
import assert from "node:assert/strict";
import * as A from "../aggregator.mjs";

const T = { name: "zz_args", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, additionalProperties: false } };

test("unknownArgs: declared args and wrapper args pass; anything else is named, with the accepted list", () => {
  assert.equal(A.unknownArgs(T, { owner: "o", repo: "r" }), null);
  assert.equal(A.unknownArgs(T, {}), null);
  assert.equal(A.unknownArgs(T, undefined), null);
  assert.deepEqual(A.OWN_PASS_ARGS, ["idempotency_key"]);
  assert.deepEqual(A.OFFICIAL_PASS_ARGS, ["idempotency_key", "verbosity", "all_pages", "max_items", "keep_fields"]);
  assert.equal(A.unknownArgs(T, { owner: "o", idempotency_key: "k" }), null);
  // wrapper args of the OFFICIAL path are not consumed for own tools: refused, not silently ignored
  for (const w of ["verbosity", "all_pages", "max_items", "fields"]) {
    assert.equal(A.unknownArgs(T, { owner: "o", [w]: 1 }), `unknown argument(s) ${w}; zz_args takes owner, repo. Nothing was read or changed.`, w);
  }
  // an own tool that DECLARES one of them (github_api: verbosity / fields / all_pages) keeps it
  assert.equal(A.unknownArgs({ ...T, inputSchema: { ...T.inputSchema, properties: { ...T.inputSchema.properties, verbosity: {} } } }, { verbosity: "lean" }), null);
  assert.equal(A.unknownArgs(T, { owner: "o", grep: "x", Repo: "r" }),
    "unknown argument(s) grep, Repo (did you mean repo for Repo?); zz_args takes owner, repo. Nothing was read or changed.");
  // schemas that allow extra properties (or have none) are not checked
  assert.equal(A.unknownArgs({ name: "x", inputSchema: { type: "object", properties: { a: {} } } }, { b: 1 }), null);
  assert.equal(A.unknownArgs({ name: "x", inputSchema: { type: "object", additionalProperties: false } }, { b: 1 }), null);
  assert.equal(A.unknownArgs({ name: "x" }, { b: 1 }), null);
  assert.equal(A.unknownArgs(null, { b: 1 }), null);
  assert.equal(A.unknownArgs(T, ["x"]), null);
});

test("unknownArgs official: schemas without additionalProperties are strict; explicit true opts out; empty = no arguments", () => {
  const O = { name: "list_issues", inputSchema: { type: "object", properties: { owner: {}, repo: {}, state: {} } } };
  assert.equal(A.unknownArgs(O, { owner: "o", label: "bug" }), null, "own-tool rule: needs additionalProperties:false");
  assert.equal(A.unknownArgs(O, { owner: "o", label: "bug" }, { official: true }),
    "unknown argument(s) label; list_issues takes owner, repo, state. Nothing was read or changed.");
  assert.equal(A.unknownArgs(O, { owner: "o", state: "OPEN", all_pages: true, verbosity: "lean" }, { official: true }), null);
  assert.equal(A.unknownArgs(O, { owner: "o", fields: ["x"] }, { official: true }),
    "unknown argument(s) fields; list_issues takes owner, repo, state. Nothing was read or changed.", "fields is no wrapper arg");
  assert.equal(A.unknownArgs({ ...O, inputSchema: { ...O.inputSchema, additionalProperties: true } }, { x: 1 }, { official: true }), null);
  assert.equal(A.unknownArgs({ name: "get_me", inputSchema: { type: "object", properties: {} } }, { x: 1 }, { official: true }),
    "unknown argument(s) x; get_me takes no arguments. Nothing was read or changed.");
  assert.equal(A.unknownArgs({ name: "g", inputSchema: { type: "object" } }, { x: 1 }, { official: true }), null, "no properties: not checked");
  assert.equal(A.unknownArgs({ name: "g", inputSchema: { type: "object", properties: "bad" } }, { x: 1 }, { official: true }), null);
});

test("strictArgsMode: all (default) | own | off", () => {
  assert.equal(A.strictArgsMode(undefined), "all");
  assert.equal(A.strictArgsMode(""), "all");
  assert.equal(A.strictArgsMode(" OFF "), "off");
  assert.equal(A.strictArgsMode("Own"), "own");
  assert.equal(A.strictArgsMode("nonsense"), "all");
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

// One handler with an official server that lists list_issues and records every tools/call it receives.
function officialRig({ listOk = true } = {}) {
  const sent = []; let lists = 0;
  const callOfficialImpl = async (_u, _t, msg) => {
    if (msg.method === "tools/list") { lists++; return { jsonrpc: "2.0", id: msg.id, result: { tools: listOk ? [{ name: "list_issues", inputSchema: { type: "object", properties: { owner: {}, repo: {} } } }] : [] } }; }
    sent.push(msg.params); return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "[]" }], isError: false } };
  };
  if (!A.CUSTOM_TOOLS.some((c) => c.name === T.name)) A.CUSTOM_TOOLS.push(T);
  const h = A.createHandler({ runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x", tools: { [T.name]: async () => ({ ok: 1 }) }, callOfficialImpl });
  const call = async (name, args) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
  return { sent, call, lists: () => lists, h };
}

test("official tools: unknown argument refused before GitHub's server is called; known + wrapper args forwarded; stats", async () => {
  const saved = { ...A.argStats };
  try {
    A.argStats.mode = "all"; A.argStats.refused_official = 0; A.argStats.refused_own = 0;
    const r = officialRig();
    const bad = await r.call("list_issues", { owner: "o", repo: "r", label: "bug" });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /^list_issues failed: unknown argument\(s\) label; list_issues takes owner, repo\./);
    assert.deepEqual(r.sent, []);
    assert.equal(A.argStats.refused_official, 1); assert.equal(A.argStats.last_refused, "list_issues");
    const ok = await r.call("list_issues", { owner: "o", repo: "r", all_pages: true });
    assert.equal(ok.isError, false);
    assert.deepEqual(r.sent, [{ name: "list_issues", arguments: { owner: "o", repo: "r", all_pages: true } }]);
    // a tool the list does not know is forwarded unchanged (GitHub's server answers it)
    await r.call("zz_unlisted", { anything: 1 });
    assert.equal(r.sent.length, 2);
    assert.equal(r.lists(), 1, "official list loaded once, then cached");
    await r.call(T.name, { owner: "o", nope: 1 });
    assert.equal(A.argStats.refused_own, 1);
  } finally { Object.assign(A.argStats, saved); }
});

test("STRICT_ARGS own: official not checked; off: nothing checked", async () => {
  const saved = { ...A.argStats };
  try {
    A.argStats.mode = "own";
    const r = officialRig();
    assert.equal((await r.call("list_issues", { owner: "o", label: "bug" })).isError, false);
    assert.equal(r.lists(), 0, "own mode never loads the official list");
    assert.equal((await r.call(T.name, { owner: "o", nope: 1 })).isError, true);
    A.argStats.mode = "off";
    assert.equal((await r.call(T.name, { owner: "o", nope: 1 })).isError, false);
  } finally { Object.assign(A.argStats, saved); }
});

test("official list missing: loaded at most once a minute, calls still forwarded", async () => {
  const saved = { ...A.argStats };
  try {
    A.argStats.mode = "all";
    const r = officialRig({ listOk: false });
    await r.call("list_issues", { owner: "o", label: "bug" });
    await r.call("list_issues", { owner: "o", label: "bug" });
    assert.equal(r.lists(), 1);
    assert.equal(r.sent.length, 2);
    r.h.state.argListTried = Date.now() - 61000;
    await r.call("list_issues", { owner: "o" });
    assert.equal(r.lists(), 2);
  } finally { Object.assign(A.argStats, saved); }
});
