import test from "node:test";
import assert from "node:assert/strict";
import { CUSTOM_TOOLS } from "../aggregator.mjs";
import { addExtraTools, withBlobSha, INFO_TOOL, SERVER_VERSION, buildHandler } from "../server.mjs";
import { withCallContext } from "../call-context.mjs";
import { makeLineHandler, fakeExchange } from "../local-core.mjs";
import { decide } from "../local-rules.mjs";
import { parseRules, SCHEMA2 } from "../rules-file.mjs";
import { makeIdempotencyStore, withIdempotency } from "../idempotency.mjs";

test("server_info checks trusted tier on every call, even on a reused key", async t => {
  const runnerKey = "fixture", extra = { tool: { name: "future" }, stats: () => ({ dir: "/private/path" }) };
  const h = buildHandler({ runnerKey, token: "fixture-token", extras: [extra], remote: null });
  t.after(() => h.downloads.close());
  const serve = withIdempotency(withCallContext(h.http), makeIdempotencyStore());
  const msg = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info",
    arguments: { idempotency_key: "repeat" }, _meta: { "x-mcp-info-owner": "1" } } };
  const line = JSON.stringify(msg);
  async function local(conn = "local") {
    let reply;
    await makeLineHandler({ serve, runnerKey, conn, write: r => { reply = r; } })(line);
    return JSON.parse(reply.result.content[0].text);
  }
  assert.ok((await local()).storage.scratch_dir);
  for (const tier of ["full", "read-write", "read-only"]) {
    serve.localRules = { decide: (id, m) => decide({ connections: {}, default_tier: tier }, id, m) };
    const info = await local();
    assert.equal(info.server, "custom-github-mcp");
    assert.ok(info.uploads.max_open);
    assert.deepEqual(info.rate.identities,[]);
    for (const field of ["storage", "tokens", "git_sessions", "future"])
      assert.equal(field in info, tier === "full", field);
  }
  for (const tier of ["full", "read-write"]) {
    const doc = parseRules(JSON.stringify({ schema: SCHEMA2, default_tier: "full", connections: {}, all: { tier } }), { local: true });
    serve.localRules = { decide: (id, m) => decide(doc, id, m) };
    assert.equal("tokens" in await local(), tier === "full");
  }
  delete serve.localRules;
  assert.ok(!(await local("pc:fixture")).tokens);
  for (const headers of [{ "x-mcp-conn": "local" }, { "x-mcp-info-owner": "1" }]) {
    const x = fakeExchange(line, { "x-runner-key": runnerKey, ...headers });
    await serve(x.req, x.res);
    const { body } = await x.result();
    assert.match(body, /custom-github-mcp/);
    assert.doesNotMatch(body, /private\/path|scratch_dir|\"tokens\"/);
  }
});

test("server_info is listed once, with a strict empty schema", () => {
  addExtraTools(); addExtraTools();
  const hits = CUSTOM_TOOLS.filter((t) => t.name === "server_info");
  assert.equal(hits.length, 1);
  assert.deepEqual(INFO_TOOL.inputSchema, { type: "object", properties: {}, additionalProperties: false });
  assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+$/);
});

test("append_text results gain git_blob_sha + bytes; failures of the extra read never break the append", async () => {
  const calls = [];
  const gh = async (m, url) => { calls.push(url); return { status: 200, data: { sha: "b".repeat(40), size: 13 } }; };
  const base = async () => ({ written: true, commit: "c".repeat(40), path: "x/log.md", bytes_after: 13 });
  const r = await withBlobSha(gh, base)({ owner: "me", repo: "r", path: "x/log.md" });
  assert.equal(r.git_blob_sha, "b".repeat(40));
  assert.equal(r.bytes, 13);
  assert.match(calls[0], /\/repos\/me\/r\/contents\/x\/log\.md\?ref=c{40}$/);
  const failing = async () => { throw new Error("boom"); };
  const r2 = await withBlobSha(failing, base)({ owner: "me", repo: "r", path: "x/log.md" });
  assert.equal(r2.written, true);
  assert.equal(r2.git_blob_sha, undefined);
  const already = async () => ({ written: true, commit: "c".repeat(40), git_blob_sha: "a".repeat(40) });
  calls.length = 0;
  const r3 = await withBlobSha(gh, already)({ owner: "me", repo: "r", path: "y" });
  assert.equal(r3.git_blob_sha, "a".repeat(40));
  assert.equal(calls.length, 0);
});
