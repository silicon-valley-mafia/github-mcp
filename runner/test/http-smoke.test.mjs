// scripts/http-smoke.mjs (container CI + owners' own deployments): passes against the real HTTP front, and each broken
// server below must be caught. No sockets: fetch is routed in-process into makeHttpFront.
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { smoke } from "../../scripts/http-smoke.mjs";
import { httpConfig, makeHttpFront } from "../local-http.mjs";

const KEY = "smoke-key-aaaaaaaaaaaaaaaa";

function fakeReq(method, url, headers, body) {
  const r = Readable.from(body ? [Buffer.from(body)] : []);
  Object.assign(r, { method, url, headers: Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v])) });
  return r;
}
function fakeRes() {
  const o = { status: 0, headers: {}, body: "" };
  o.writeHead = (s, h = {}) => { o.status = s; Object.assign(o.headers, h); return o; };
  o.setHeader = (k, v) => { o.headers[k] = v; };
  o.end = (t = "") => { o.body += t; };
  return o;
}
// serve = the runner chain stand-in; `info` is what server_info returns
function chain({ info = { mode: "local", http: { enabled: true } }, tools = ["server_info", "list_files"] } = {}) {
  return async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const m = JSON.parse(b);
    if (m.id === undefined) { res.writeHead(202); res.end(); return; }
    let result;
    if (m.method === "initialize") result = { protocolVersion: "2025-06-18", serverInfo: { name: "custom-github-mcp", version: "t" }, capabilities: {} };
    else if (m.method === "tools/list") result = { tools: tools.map((name) => ({ name })) };
    else result = { content: [{ type: "text", text: JSON.stringify(info) }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  };
}
function fetchFor(front, { mutate } = {}) {
  return async (u, init = {}) => {
    const { pathname } = new URL(u);
    const res = fakeRes();
    await front(fakeReq(init.method || "GET", pathname, init.headers, init.body), res);
    let { status, body } = res;
    if (mutate) ({ status, body } = mutate(pathname, init, { status, body }));
    return new Response(status === 202 || status === 204 ? null : body, { status });
  };
}
const realFront = (serve = chain()) => makeHttpFront({ cfg: httpConfig({ MCP_HTTP_PORT: "1", MCP_KEY: KEY }), serve, runnerKey: "rk", audit: false, version: "t" });

test("smoke passes against the real HTTP front", async () => {
  const r = await smoke("http://x/", KEY, { owner: "zq-owner-7731", fetchImpl: fetchFor(realFront()) });
  assert.equal(r.ok, true, JSON.stringify(r.results.filter((x) => !x.ok)));
  assert.ok(r.results.length >= 9);
});

test("smoke catches broken servers", async (t) => {
  const cases = {
    "no auth on /mcp": { mutate: (p, init, o) => (p === "/mcp" && !String((init.headers || {}).authorization || "").endsWith(KEY) ? { status: 200, body: o.body || "{}" } : o) },
    "wrong key accepted": { mutate: (p, init, o) => (p === "/mcp" && String((init.headers || {}).authorization || "").includes("wrong-") ? { status: 200, body: "{}" } : o) },
    "initialize answers 500 (body still looks fine)": { mutate: (p, init, o) => (p === "/mcp" && String(init.body).includes("\"initialize\"") ? { ...o, status: 500 } : o) },
    "initialize without serverInfo": { mutate: (p, init, o) => (p === "/mcp" && String(init.body).includes("\"initialize\"") ? { ...o, body: "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}" } : o) },
    "health leaks owner": { mutate: (p, _i, o) => (p === "/health" ? { ...o, body: JSON.stringify({ ...JSON.parse(o.body), owners: "zq-owner-7731" }) } : o) },
    "health wrong mode": { mutate: (p, _i, o) => (p === "/health" ? { ...o, body: JSON.stringify({ ...JSON.parse(o.body), mode: "runner" }) } : o) },
    "health down": { mutate: (p, _i, o) => (p === "/health" ? { status: 503, body: o.body } : o) },
    "notification not 202": { mutate: (p, init, o) => (p === "/mcp" && !String(init.body).includes("\"id\"") ? { status: 200, body: "{}" } : o) },
    "server_info leaks key": { serve: chain({ info: { mode: "local", http: { enabled: true }, k: KEY } }) },
    "server_info stdio mode": { serve: chain({ info: { mode: "local", http: { enabled: false } } }) },
    "server_info runner mode": { serve: chain({ info: { mode: "runner", http: { enabled: true } } }) },
    "tools/list without server_info": { serve: chain({ tools: ["list_files"] }) },
  };
  for (const [name, c] of Object.entries(cases)) {
    await t.test(name, async () => {
      const r = await smoke("http://x", KEY, { owner: "zq-owner-7731", fetchImpl: fetchFor(realFront(c.serve), { mutate: c.mutate }) });
      assert.equal(r.ok, false, `${name} was not caught`);
    });
  }
});

test("smoke: unreachable server is a failure, not a crash", async () => {
  const r = await smoke("http://x", KEY, { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal(r.ok, false);
  assert.match(r.results.at(-1).detail, /ECONNREFUSED/);
});
