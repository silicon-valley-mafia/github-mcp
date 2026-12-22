// Self-hosted HTTP mode (runner/local-http.mjs + local.mjs with MCP_HTTP_PORT).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { httpConfig, keyIdOf } from "../local-http.mjs";
import { auditEventFor } from "../local-core.mjs";

const LOCAL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "local.mjs");
const KEY = "http-test-key-aaaaaaaaaaaa";
const KEY2 = "second-key-bbbbbbbbbbbbbbbb";

test("httpConfig: off without a port; refuses to run without a key or with short keys; safe defaults", () => {
  assert.deepEqual(httpConfig({}), { enabled: false });
  assert.match(httpConfig({ MCP_HTTP_PORT: "8080" }).error, /MCP_KEY is empty/);
  assert.match(httpConfig({ MCP_HTTP_PORT: "8080", MCP_KEY: "short" }).error, /at least 16/);
  assert.match(httpConfig({ MCP_HTTP_PORT: "99999", MCP_KEY: KEY }).error, /0\.\.65535/);
  assert.match(httpConfig({ MCP_HTTP_PORT: "abc", MCP_KEY: KEY }).error, /0\.\.65535/);
  const c = httpConfig({ MCP_HTTP_PORT: "8080", MCP_KEY: `${KEY}, ${KEY2}` });
  assert.equal(c.host, "127.0.0.1", "loopback by default: expose through your own HTTPS proxy");
  assert.equal(c.port, 8080);
  assert.deepEqual(c.keys, [KEY, KEY2]);
  assert.equal(c.maxBody, 8 * 1048576);
  assert.equal(httpConfig({ MCP_HTTP_PORT: "1", MCP_KEY: KEY, MCP_MAX_BODY_MB: "off" }).maxBody, Infinity);
  assert.equal(httpConfig({ MCP_HTTP_PORT: "1", MCP_KEY: KEY, MCP_MAX_BODY_MB: "500" }).maxBody, 8 * 1048576, "out of range = default");
  assert.equal(httpConfig({ MCP_HTTP_PORT: "1", MCP_KEY: KEY, MCP_HTTP_HOST: "0.0.0.0" }).host, "0.0.0.0");
  assert.deepEqual(httpConfig({ MCP_HTTP_PORT: "1", MCP_KEY: KEY, MCP_ALLOWED_ORIGINS: "https://A.example/ ,*" }).origins, ["https://a.example", "*"]);
});

test("audit events carry the HTTP connection id (key hash), never the key", () => {
  const ev = auditEventFor({ method: "tools/call", params: { name: "list_files", arguments: {} } }, new Date(), `http:${keyIdOf(KEY)}`);
  assert.match(ev.conn, /^http:[a-f0-9]{16}$/);
  assert.ok(!JSON.stringify(ev).includes(KEY));
});

// ---- in-process: the front with fake req / res and a fake chain (no socket needed) ----
import { makeHttpFront } from "../local-http.mjs";
import { Readable } from "node:stream";
function fakeReq(method, url, headers = {}, body = "") {
  const r = Readable.from(body ? [Buffer.from(body)] : []);
  Object.assign(r, { method, url, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) });
  return r;
}
function fakeRes() {
  const o = { status: 0, headers: {}, body: "" };
  o.writeHead = (s, h = {}) => { o.status = s; Object.assign(o.headers, h); return o; };
  o.end = (t = "") => { o.body += t; };
  return o;
}
function frontFor(over = {}) {
  const seen = [];
  const serve = async (req, res) => { // stands in for the runner chain: echoes the method, records the audit header
    let b = ""; for await (const c of req) b += c;
    const m = JSON.parse(b);
    seen.push({ method: m.method, key: req.headers["x-runner-key"], audit: req.headers["x-audit"] });
    if (m.id === undefined) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { echo: m.method } }));
  };
  const cfg = { ...httpConfig({ MCP_HTTP_PORT: "1", MCP_KEY: `${KEY},${KEY2}`, ...over }) };
  return { front: makeHttpFront({ cfg, serve, runnerKey: "rk-inproc", audit: true, version: "t" }), seen };
}
const call = async (front, ...a) => { const res = fakeRes(); await front(fakeReq(...a), res); return res; };

test("local HTTP: only the authenticated key selects the fairness bucket", async () => {
  const cfg = httpConfig({ MCP_HTTP_PORT: "1", MCP_KEY: `${KEY},${KEY2}` });
  const seen = [];
  const serve = async (req, res) => {
    seen.push([req.headers["x-mcp-conn"],req.headers["x-mcp-tokens"]]);
    res.writeHead(200); res.end(JSON.stringify({jsonrpc:"2.0",id:1,result:{}}));
  };
  const front = makeHttpFront({cfg,serve,runnerKey:"rk-inproc"});
  for (const [key,label] of [[KEY,"first"],[KEY,"second"],[KEY2,"first"]]) {
    const res = await call(front,"POST","/mcp",{Authorization:`Bearer ${key}`,"X-MCP-Conn":label,"X-MCP-Tokens":"client"},
      rpc("tools/call",{name:"list_files",arguments:{}}));
    assert.equal(res.status,200);
  }
  assert.deepEqual(seen,[KEY,KEY,KEY2].map(key=>[`http:${keyIdOf(key)}`,undefined]));
});

test("in-process front: auth, origin, method, size, notifications, audit conn id", async () => {
  const { front, seen } = frontFor({ MCP_MAX_BODY_MB: "1", MCP_ALLOWED_ORIGINS: "https://ok.example" });
  const body = rpc("tools/call", { name: "list_files", arguments: {} });
  assert.equal((await call(front, "GET", "/health")).status, 200);
  assert.equal((await call(front, "POST", "/nope", { authorization: `Bearer ${KEY}` }, body)).status, 404);
  let r = await call(front, "POST", "/mcp", {}, body);
  assert.equal(r.status, 401);
  assert.equal(r.headers["www-authenticate"], "Bearer");
  assert.equal((await call(front, "POST", "/mcp", { authorization: "Bearer wrong-key-ccccccccccccccc" }, body)).status, 401);
  assert.equal((await call(front, "POST", "/mcp", { authorization: `Basic ${KEY}` }, body)).status, 401);
  assert.equal((await call(front, "POST", "/mcp", { authorization: `Bearer ${KEY}`, origin: "https://evil.example" }, body)).status, 403);
  assert.equal((await call(front, "POST", "/mcp", { authorization: `Bearer ${KEY}`, origin: "https://OK.example/" }, body)).status, 200, "listed origin, any case");
  assert.equal((await call(front, "GET", "/mcp", { authorization: `Bearer ${KEY}` })).status, 405);
  assert.equal((await call(front, "POST", "/mcp", { authorization: `Bearer ${KEY}`, "content-length": String(2 * 1048576) }, body)).status, 413);
  assert.equal((await call(front, "POST", "/mcp", { authorization: `Bearer ${KEY}` }, "x".repeat(1048577))).status, 413, "streamed body over the cap");
  r = await call(front, "POST", "/mcp", { authorization: `Bearer ${KEY2}` }, body);
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).result.echo, "tools/call");
  r = await call(front, "POST", "/mcp", { authorization: `Bearer ${KEY}` }, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  assert.equal(r.status, 202);
  assert.equal(r.body, "");
  r = await call(front, "POST", "/mcp", { authorization: `Bearer ${KEY}` }, "{bad");
  assert.equal(JSON.parse(r.body).error.code, -32700);
  assert.ok(seen.every((x) => x.key === "rk-inproc"), "the chain gets the in-process runner key, never the client key");
  const ev = JSON.parse(Buffer.from(seen.find((x) => x.method === "tools/call").audit, "base64url").toString())[0];
  assert.equal(ev.conn, `http:${keyIdOf(KEY)}`);
  const st = front.stats();
  assert.equal(st.unauthorized, 3);
  assert.equal(st.refused_origin, 1);
  assert.equal(st.too_large, 2);
  assert.ok(!JSON.stringify(st).includes(KEY));
});

function start(extraEnv) {
  const env = { PATH: process.env.PATH, Path: process.env.Path, SYSTEMROOT: process.env.SYSTEMROOT, SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    MCP_GH_PAT: "ghp_local_test_not_real", REMOTE_MCP_URL: "off", ALLOWED_OWNERS: "zq-owner-7731", MCP_HTTP_PORT: "0", MCP_KEY: `${KEY},${KEY2}`, ...extraEnv };
  const child = spawn(process.execPath, [LOCAL], { env, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no start within 30 s: ${err}`)), 30000);
    child.stderr.on("data", (c) => {
      err += c;
      const m = /ready on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(err);
      if (m) { clearTimeout(t); resolve(`http://127.0.0.1:${m[1]}`); }
    });
    child.on("exit", (code) => { clearTimeout(t); reject(new Error(`exited ${code}: ${err}`)); });
  });
  return { child, ready, stderr: () => err };
}
const stop = (child) => new Promise((r) => { if (child.exitCode !== null) return r(); child.on("exit", r); child.kill("SIGTERM"); });
const rpc = (method, params, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const post = (base, body, headers = {}) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const auth = (k = KEY) => ({ authorization: `Bearer ${k}` });

test("HTTP mode end to end: health, keys, Origin, method, notifications, tools, server_info", { timeout: 60000 }, async () => {
  const s = start({});
  try {
    const base = await s.ready;
    const h = await (await fetch(`${base}/health`)).json();
    assert.equal(h.mode, "local-http");
    assert.equal(JSON.stringify(h).includes("zq-owner-7731"), false, "health tells nothing about the account");

    let r = await post(base, rpc("tools/list"));
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), "Bearer");
    r = await post(base, rpc("tools/list"), auth("wrong-key-ccccccccccccccc"));
    assert.equal(r.status, 401);
    r = await post(base, rpc("tools/list"), { authorization: KEY }); // no "Bearer "
    assert.equal(r.status, 401);
    r = await post(base, rpc("tools/list"), { ...auth(), origin: "https://evil.example" });
    assert.equal(r.status, 403, "browser pages from other origins are refused even with a key");
    r = await fetch(`${base}/mcp`, { headers: auth() });
    assert.equal(r.status, 405);
    r = await fetch(`${base}/other`, { headers: auth() });
    assert.equal(r.status, 404);

    r = await post(base, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), auth());
    assert.equal(r.status, 202);
    assert.equal(await r.text(), "");
    r = await post(base, "{not json", auth());
    assert.equal((await r.json()).error.code, -32700);

    const init = await (await post(base, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }), auth(KEY2))).json();
    assert.ok(init.result.serverInfo, "second key works too");
    const list = await (await post(base, rpc("tools/list", {}, 2), auth())).json();
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes("server_info"));
    assert.ok(!names.includes("run_command"), "run_command never offered without RUN_COMMAND");
    const info = JSON.parse((await (await post(base, rpc("tools/call", { name: "server_info", arguments: {} }, 3), auth())).json()).result.content[0].text);
    assert.equal(info.mode, "local");
    assert.equal(info.http.enabled, true);
    assert.equal(info.http.host, "127.0.0.1");
    assert.equal(info.http.keys, 2);
    assert.ok(info.http.unauthorized >= 3);
    assert.equal(info.http.refused_origin, 1);
    assert.ok(!JSON.stringify(info).includes(KEY), "server_info never shows a key");
  } finally { await stop(s.child); }
});

test("HTTP mode: body cap answers 413 before parsing; run_command needs RUN_COMMAND_HTTP=on as well", { timeout: 60000 }, async () => {
  const node = path.basename(process.execPath).replace(/\.exe$/i, "").toLowerCase();
  const a = start({ MCP_MAX_BODY_MB: "1", RUN_COMMAND: "on", RUN_COMMAND_ALLOW: node });
  try {
    const base = await a.ready;
    const big = rpc("tools/call", { name: "server_info", arguments: { pad: "x".repeat(1100000) } });
    const r = await post(base, big, auth());
    assert.equal(r.status, 413);
    assert.match((await r.json()).error.message, /REQUEST_TOO_LARGE/);
    const list = await (await post(base, rpc("tools/list"), auth())).json();
    assert.ok(!list.result.tools.some((t) => t.name === "run_command"), "remote callers: off unless RUN_COMMAND_HTTP=on");
    const info = JSON.parse((await (await post(base, rpc("tools/call", { name: "server_info", arguments: {} }), auth())).json()).result.content[0].text);
    assert.match(info.run_command.reason, /RUN_COMMAND_HTTP/);
  } finally { await stop(a.child); }
  const b = start({ RUN_COMMAND: "on", RUN_COMMAND_ALLOW: node, RUN_COMMAND_HTTP: "on" });
  try {
    const base = await b.ready;
    const list = await (await post(base, rpc("tools/list"), auth())).json();
    assert.ok(list.result.tools.some((t) => t.name === "run_command"));
  } finally { await stop(b.child); }
});

test("HTTP mode without a key does not start (exit 1, reason on stderr)", { timeout: 30000 }, async () => {
  const s = start({ MCP_KEY: "" });
  await assert.rejects(s.ready, /exited 1: .*MCP_KEY is empty/s);
});
