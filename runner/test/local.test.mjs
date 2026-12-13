// TODO-6 #82 step 2: local stdio mode (runner/local.mjs + runner/local-core.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenFromEnv, auditEventFor, makeLineHandler, localOfficial, fakeExchange, OFFICIAL_OFF_TEXT } from "../local-core.mjs";
import { createHandler } from "../aggregator.mjs";
import { lifecycle, withLifecycleWarning } from "../server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCAL = path.join(HERE, "..", "local.mjs");

test("tokenFromEnv: MCP_GH_PAT first, then the common names; blanks skipped", () => {
  assert.deepEqual(tokenFromEnv({ GH_TOKEN: "d", GITHUB_TOKEN: "c", MCP_GH_PAT: "a" }), { token: "a", from: "MCP_GH_PAT" });
  assert.deepEqual(tokenFromEnv({ MCP_GH_PAT: "  ", GITHUB_PERSONAL_ACCESS_TOKEN: "b", GH_TOKEN: "d" }), { token: "b", from: "GITHUB_PERSONAL_ACCESS_TOKEN" });
  assert.deepEqual(tokenFromEnv({ GH_TOKEN: " d " }), { token: "d", from: "GH_TOKEN" });
  assert.deepEqual(tokenFromEnv({}), { token: "", from: null });
});

test("auditEventFor: short who/what/where fields only, never other argument values", () => {
  const at = new Date("2026-12-03T03:00:00Z");
  const ev = auditEventFor({ method: "tools/call", params: { name: "append_text", arguments: { owner: "o", repo: "r", branch: "main", path: "a.md", text: "SECRET" } } }, at);
  assert.deepEqual(ev, { at: "2026-12-03T03:00:00.000Z", conn: "local", tool: "append_text", decision: "allow", repo: "o/r", branch: "main", path: "a.md" });
  assert.ok(!JSON.stringify(ev).includes("SECRET"));
  assert.equal(auditEventFor({ method: "tools/list" }), null);
  assert.equal(auditEventFor({ method: "tools/call", params: {} }), null);
  assert.equal(auditEventFor({ method: "tools/call", params: { name: "x", arguments: { ref: "dev" } } }, at).branch, "dev");
});

test("fakeExchange: carries body + headers in, captures status + body out", async () => {
  const x = fakeExchange('{"a":1}', { "x-k": "v" });
  assert.equal(x.req.headers["x-k"], "v");
  let got = "";
  for await (const c of x.req) got += c;
  assert.equal(got, '{"a":1}');
  x.res.writeHead(202);
  x.res.end();
  assert.deepEqual(await x.result(), { status: 202, body: "" });
  assert.equal(x.ended(), true);
});

// A tiny serve() that behaves like createHandler's http(): echo for requests, 202 for notifications, key required.
function echoServe(key) {
  const seen = [];
  const serve = async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    seen.push({ headers: req.headers, msg: JSON.parse(raw) });
    const send = (s, o) => { res.writeHead(s, {}); res.end(o === undefined ? "" : JSON.stringify(o)); };
    if (req.headers["x-runner-key"] !== key) return send(401, { error: "unauthorized" });
    const m = JSON.parse(raw);
    if (m.id === undefined || m.id === null) return send(202);
    if (m.method === "boom") throw new Error("kaput");
    return send(200, { jsonrpc: "2.0", id: m.id, result: { echo: m.method } });
  };
  return { serve, seen };
}

test("line handler: requests answered, notifications / replies silent, parse errors reported, batches kept", async () => {
  const out = [];
  const { serve, seen } = echoServe("K");
  const handle = makeLineHandler({ serve, write: (o) => out.push(o), runnerKey: "K", audit: true });
  await handle('{"jsonrpc":"2.0","id":1,"method":"ping"}');
  await handle('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  await handle('{"jsonrpc":"2.0","id":7,"result":{}}');
  await handle("   ");
  await handle("{not json");
  await handle('[{"jsonrpc":"2.0","id":2,"method":"a"},{"jsonrpc":"2.0","method":"n"},{"jsonrpc":"2.0","id":3,"method":"b"}]');
  await handle("[]");
  await handle("42");
  await handle('{"jsonrpc":"2.0","id":9,"method":"boom"}');
  assert.deepEqual(out[0], { jsonrpc: "2.0", id: 1, result: { echo: "ping" } });
  assert.deepEqual(out[1], { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  assert.deepEqual(out[2], [{ jsonrpc: "2.0", id: 2, result: { echo: "a" } }, { jsonrpc: "2.0", id: 3, result: { echo: "b" } }]);
  assert.equal(out[3].error.code, -32600);
  assert.equal(out[4].error.code, -32600);
  assert.deepEqual(out[5], { jsonrpc: "2.0", id: 9, error: { code: -32603, message: "kaput" } });
  assert.equal(out.length, 6);
  // the client's reply (id 7, no method) never reached the server; every forwarded call carried the key
  assert.ok(seen.every((s) => s.headers["x-runner-key"] === "K"));
  assert.ok(!seen.some((s) => s.msg.id === 7));
});

test("line handler: X-Audit event only on tools/call and only when audit is on", async () => {
  const { serve, seen } = echoServe("K");
  const on = makeLineHandler({ serve, write: () => {}, runnerKey: "K", audit: true, now: () => new Date("2026-12-03T00:00:00Z") });
  await on('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_me","arguments":{}}}');
  await on('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
  const off = makeLineHandler({ serve, write: () => {}, runnerKey: "K", audit: false });
  await off('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_me","arguments":{}}}');
  const ev = JSON.parse(Buffer.from(seen[0].headers["x-audit"], "base64url").toString("utf8"));
  assert.deepEqual(ev, [{ at: "2026-12-03T00:00:00.000Z", conn: "local", tool: "get_me", decision: "allow" }]);
  assert.equal(seen[1].headers["x-audit"], undefined);
  assert.equal(seen[2].headers["x-audit"], undefined);
});

test("localOfficial: off -> empty list + clear error; hosted failure -> empty list (logged); hosted ok -> passed through", async () => {
  const off = localOfficial({});
  assert.deepEqual(await off("u", "t", { id: 1, method: "tools/list" }), { jsonrpc: "2.0", id: 1, result: { tools: [] } });
  const c = await off("u", "t", { id: 2, method: "tools/call", params: { name: "get_me" } });
  assert.equal(c.result.isError, true);
  assert.equal(c.result.content[0].text, OFFICIAL_OFF_TEXT);

  const logs = [];
  const bad = localOfficial({ remote: { call: async () => { throw new Error("offline"); } }, log: (m) => logs.push(m) });
  assert.deepEqual(await bad("u", "t", { id: 3, method: "tools/list" }), { jsonrpc: "2.0", id: 3, result: { tools: [] } });
  assert.match(logs[0], /offline/);
  await assert.rejects(bad("u", "t", { id: 4, method: "tools/call", params: { name: "get_me" } }), /offline/);

  const okR = { jsonrpc: "2.0", id: 5, result: { tools: [{ name: "get_me" }] } };
  const good = localOfficial({ remote: { call: async (m) => (m.method === "tools/list" ? okR : { jsonrpc: "2.0", id: m.id, result: { content: [] } }) } });
  assert.equal(await good("u", "t", { id: 5, method: "tools/list" }), okR);
  assert.deepEqual(await good("u", "t", { id: 6, method: "tools/call" }), { jsonrpc: "2.0", id: 6, result: { content: [] } });
});

test("createHandler: an empty official list is not cached, so a later tools/list picks the tools up", async () => {
  let n = 0;
  const callOfficialImpl = async () => ({ jsonrpc: "2.0", id: "list", result: { tools: n++ === 0 ? [] : [{ name: "zz_official" }] } });
  const h = createHandler({ runnerKey: "k".repeat(16), token: "t", gmsUrl: "x", tools: {}, callOfficialImpl });
  const call = async () => {
    const x = fakeExchange('{"jsonrpc":"2.0","id":1,"method":"tools/list"}', { "x-runner-key": "k".repeat(16) });
    await h.http(x.req, x.res);
    return JSON.parse((await x.result()).body).result.tools.map((t) => t.name);
  };
  assert.ok(!(await call()).includes("zz_official"));
  assert.ok((await call()).includes("zz_official"));
  assert.ok((await call()).includes("zz_official"));
  assert.equal(n, 2); // cached once non-empty
});

test("lifecycle: local mode has no time limit and never warns uploads", async () => {
  const l = lifecycle({ MCP_MODE: "local", MAX_MINUTES: "20" }, Date.now() + 10 * 3600e3);
  assert.equal(l.mode, "local");
  assert.equal(l.ends_by, null);
  assert.equal(l.handover_at, null);
  const late = Date.parse("2030-01-01T00:00:00Z");
  const r = await withLifecycleWarning(async () => ({ ok: 1 }), { MCP_MODE: "local" }, () => late)({});
  assert.deepEqual(r, { ok: 1 });
  // runner mode still warns near the end (unchanged)
  const w = await withLifecycleWarning(async () => ({ ok: 1 }), { RUNNER_T0: "1", MAX_MINUTES: "20" }, () => 1000 + 19 * 60000)({});
  assert.match(w.warning, /(stops|hands over to a new runner) in about/);
});

// ---- end to end: the real entry point as a child process, no network needed ----
function runLocal(lines, extraEnv, { closeAfterMs = 0 } = {}) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP,
      HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ...extraEnv };
    const child = spawn(process.execPath, [LOCAL], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => resolve({ code, out, err }));
    for (const l of lines) child.stdin.write(l + "\n");
    setTimeout(() => child.stdin.end(), closeAfterMs);
  });
}

test("local.mjs: no token -> exit 1 with a clear message on stderr, nothing on stdout", async () => {
  const r = await runLocal([], {});
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /MCP_GH_PAT/);
});

test("local.mjs end to end over stdio: protocol, owner check, server_info, audit file, clean stdout", { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-"));
  const auditDir = path.join(tmp, "audit");
  const lines = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "server_info", arguments: {} } }),
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_file_any_size", arguments: { owner: "someone-else", repo: "x", path: "README.md" } } }),
    JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_me", arguments: {} } }),
    "this is not json",
  ];
  const r = await runLocal(lines, {
    MCP_GH_PAT: "ghp_local_mode_test_not_a_real_token", REMOTE_MCP_URL: "off", ALLOWED_OWNERS: "only-me",
    AUDIT_SINK: "file", AUDIT_FILE_DIR: auditDir, MCP_SCRATCH_DIR: path.join(tmp, "scratch"),
    // keep the start-up GitHub calls short whatever the network does
    HTTPS_PROXY: "", TOKEN_RESERVE_SWITCH_AT: "off",
  });
  assert.equal(r.code, 0, r.err);
  const msgs = r.out.trim().split("\n").map((l) => JSON.parse(l)); // every stdout line is one JSON message
  const byId = new Map(msgs.filter((m) => m.id !== null && m.id !== undefined).map((m) => [m.id, m]));
  assert.equal(msgs.length, 6, r.out);
  assert.equal(byId.get(1).result.serverInfo.name, "custom-github-mcp-runner");
  const names = byId.get(2).result.tools.map((t) => t.name);
  for (const n of ["server_info", "read_file_any_size", "append_text", "commit_files", "git_session_open"]) assert.ok(names.includes(n), n);
  const append = byId.get(2).result.tools.find((t) => t.name === "append_text");
  assert.ok(append.inputSchema.properties.idempotency_key, "idempotency_key offered locally too");
  const info = JSON.parse(byId.get(3).result.content[0].text);
  assert.equal(info.mode, "local");
  assert.equal(info.lifecycle.mode, "local");
  assert.deepEqual(info.allowed_owners, ["only-me"]);
  assert.equal(info.audit_log.sink, "file");
  // 2026-12-13: why a write failed and how many events were lost were not shown (last_error has the repo name hidden)
  assert.deepEqual([info.audit_log.dropped, info.audit_log.last_error], [0, null]);
  assert.equal(info.storage.scratch_dir, path.join(tmp, "scratch"));
  assert.equal(byId.get(4).result.isError, true);
  assert.match(byId.get(4).result.content[0].text, /not allowed/);
  assert.equal(byId.get(5).result.isError, true); // official tools off
  assert.match(byId.get(5).result.content[0].text, /official GitHub MCP tools are off/);
  assert.ok(msgs.some((m) => m.id === null && m.error && m.error.code === -32700));
  assert.match(r.err, /ready on stdio/);
  assert.ok(!r.out.includes("ghp_local_mode_test"), "token never printed");
  assert.ok(!r.err.includes("ghp_local_mode_test"), "token never logged");
  // audit file written on exit: one line per tools/call with outcome + duration
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
  walk(auditDir);
  const evs = files.filter((f) => f.endsWith(".jsonl")).flatMap((f) => fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  assert.deepEqual(evs.map((e) => e.tool).sort(), ["get_me", "read_file_any_size", "server_info"]);
  // #160 part 2: the day's usage rollup is written next to the lines (github-mcp-usage/<yyyy-mm>/<day>.json)
  const rollups = files.filter((f) => /github-mcp-usage[\\/]\d{4}-\d\d[\\/]\d{4}-\d\d-\d\d\.json$/.test(f));
  assert.equal(rollups.length, 1, files.join(", "));
  assert.equal(JSON.parse(fs.readFileSync(rollups[0], "utf8")).events, 3);
  assert.ok(evs.every((e) => e.conn === "local" && e.decision === "allow" && Number.isFinite(e.ms)));
  assert.equal(evs.find((e) => e.tool === "server_info").outcome, "ok");
  assert.equal(evs.find((e) => e.tool === "read_file_any_size").outcome, "error");
  assert.equal(evs.find((e) => e.tool === "read_file_any_size").repo, "someone-else/x");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("local.mjs: AUDIT_SINK=off writes no audit files", { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "local-mcp-"));
  const r = await runLocal([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info", arguments: {} } })], {
    MCP_GH_PAT: "ghp_x", REMOTE_MCP_URL: "off", ALLOWED_OWNERS: "me", AUDIT_SINK: "off", AUDIT_FILE_DIR: path.join(tmp, "audit"),
    MCP_DATA_DIR: path.join(tmp, "data"), MCP_SCRATCH_DIR: path.join(tmp, "scratch"),
  });
  assert.equal(r.code, 0, r.err);
  const info = JSON.parse(JSON.parse(r.out.trim()).result.content[0].text);
  assert.equal(info.audit_log.enabled, false);
  assert.ok(!fs.existsSync(path.join(tmp, "audit")));
  assert.ok(!fs.existsSync(path.join(tmp, "data", "audit")));
  fs.rmSync(tmp, { recursive: true, force: true });
});
