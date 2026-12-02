// #79 part 4: the runner unwraps github / github_call calls the Worker forwarded unchanged (x-mcp-unwrap), BEFORE the
// memory guard / idempotency / queue wrappers, with the same functions the Worker uses.
import test from "node:test";
import assert from "node:assert/strict";
import { unwrapMessage, withUnwrap, UNWRAP_HEADER } from "../unwrap.mjs";
import { unwrapPrefix } from "../../worker/src/listing.js";
import { withIdempotency, makeIdempotencyStore } from "../idempotency.mjs";

function req(body, headers = {}, url = "/mcp") {
  const buf = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return { url, method: "POST", headers: { "content-type": "application/json", ...headers }, async *[Symbol.asyncIterator]() { yield buf; } };
}
function res() {
  const r = { status: 0, body: "", headers: {} };
  r.writeHead = (s, h) => { r.status = s; Object.assign(r.headers, h || {}); return r; };
  r.write = (c) => { r.body += String(c); return true; };
  r.end = (c) => { if (c) r.body += String(c); r.writableFinished = true; };
  r.on = () => {}; r.off = () => {};
  return r;
}
async function readAll(rq) { const cs = []; for await (const c of rq) cs.push(Buffer.from(c)); return Buffer.concat(cs).toString("utf8"); }
const github = (inner, id = 9) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "github", arguments: inner } });

test("unwrapMessage = the Worker's unwrap (same function, same result)", () => {
  const m = github({ tool: "list_commits", arguments: { owner: "o", repo: "r" } });
  assert.deepEqual(unwrapMessage(m).msg.params, unwrapPrefix(m.params).params);
  assert.equal(unwrapMessage(github({ api: { path: "/x" } })).msg.params.name, "github_api");
  assert.equal(unwrapMessage(github({ gh: { args: ["run", "list"] } })).msg.params.name, "gh_run");
  const c = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "github_call", arguments: { name: "get_me", arguments: {} } } };
  assert.equal(unwrapMessage(c).msg.params.name, "get_me");
  const plain = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_me", arguments: {} } };
  assert.equal(unwrapMessage(plain).msg, plain, "other calls untouched");
  assert.match(unwrapMessage(github({ tool: "a", api: {} })).error, /^github: give exactly one of .* Nothing was read or changed\.$/);
});

test("with the header: downstream sees the inner call; header removed; content-length updated", async () => {
  let seen = null;
  const h = withUnwrap(async (rq, rs) => { seen = { headers: rq.headers, body: JSON.parse(await readAll(rq)) }; rs.end("{}"); });
  await h(req(github({ tool: "list_commits", arguments: { owner: "o", repo: "r" } }), { [UNWRAP_HEADER]: "1" }), res());
  assert.equal(seen.body.params.name, "list_commits");
  assert.deepEqual(seen.body.params.arguments, { owner: "o", repo: "r" });
  assert.equal(seen.headers[UNWRAP_HEADER], undefined);
  assert.equal(seen.headers["content-length"], String(Buffer.byteLength(JSON.stringify(seen.body))));
});

test("without the header nothing is read or changed (old Worker / direct calls)", async () => {
  let seenReq = null;
  const original = req(github({ tool: "list_commits", arguments: {} }));
  const h = withUnwrap(async (rq, rs) => { seenReq = rq; rs.end("{}"); });
  await h(original, res());
  assert.equal(seenReq, original);
});

test("a bad prefix call is answered as a tool error, downstream never called", async () => {
  let called = false;
  const h = withUnwrap(async () => { called = true; });
  const rs = res();
  await h(req(github({ tool: "x", gh: {} }, 77), { [UNWRAP_HEADER]: "1" }), rs);
  assert.equal(called, false);
  const j = JSON.parse(rs.body);
  assert.equal(j.id, 77);
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /exactly one of/);
});

test("unparsable body is passed on as-is (the handler reports the parse error)", async () => {
  let body = null;
  const h = withUnwrap(async (rq, rs) => { body = await readAll(rq); rs.end(""); });
  await h(req("{not json", { [UNWRAP_HEADER]: "1" }), res());
  assert.equal(body, "{not json");
});

test("idempotency keys inside github {tool, arguments} work: unwrap runs before the idempotency wrapper", async () => {
  let runs = 0;
  const tool = async (rq, rs) => {
    const m = JSON.parse(await readAll(rq));
    runs++;
    assert.equal(m.params.arguments.idempotency_key, undefined, "key removed before the tool");
    rs.writeHead(200, { "content-type": "application/json" });
    rs.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `run ${runs}` }], isError: false } }));
  };
  const h = withUnwrap(withIdempotency(tool, makeIdempotencyStore()));
  const call = github({ tool: "append_text", arguments: { owner: "o", repo: "r", path: "a", branch: "main", message: "m", text: "t", idempotency_key: "k-1" } });
  const a = res(); await h(req(call, { [UNWRAP_HEADER]: "1" }), a);
  const b = res(); await h(req({ ...call, id: 10 }, { [UNWRAP_HEADER]: "1" }), b);
  assert.equal(runs, 1, "second call replayed, not run again");
  assert.match(JSON.parse(b.body).result.content[0].text, /run 1/);
});

test("server.mjs wires unwrap OUTSIDE memory guard / idempotency / queue (they must see the inner call)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(src, /const guarded = withMemoryGuard\(deduped, memory\);\s*\n(?:\s*\/\/.*\n)*\s*const unwrapped = withUnwrap\(guarded\);/);
  assert.match(src, /const gated = \(req, res\) => \(keyOk\(req\) \? unwrapped\(req, res\) : h\.http\(req, res\)\);/);
});
