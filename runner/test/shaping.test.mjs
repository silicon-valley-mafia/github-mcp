import test from "node:test";
import assert from "node:assert/strict";
import { shapingConfig, fitJson, shapeText, shapeReply, shapeObject, makeShaper, DEFAULT_MAX_CHARS } from "../shaping.mjs";

const cfg = { enabled: true, maxChars: 10000 };
const items = (n) => Array.from({ length: n }, (_, i) => ({ number: i + 1, title: `issue number ${i + 1} with some words`, state: "open" }));

test("config: default, range, off", () => {
  assert.deepEqual(shapingConfig({}), { enabled: true, maxChars: DEFAULT_MAX_CHARS });
  assert.deepEqual(shapingConfig({ OUTPUT_MAX_CHARS: "50000" }), { enabled: true, maxChars: 50000 });
  assert.equal(shapingConfig({ OUTPUT_MAX_CHARS: "5" }).maxChars, DEFAULT_MAX_CHARS); // out of range = default
  assert.equal(shapingConfig({ OUTPUT_MAX_CHARS: "abc" }).maxChars, DEFAULT_MAX_CHARS);
  assert.equal(shapingConfig({ OUTPUT_MAX_CHARS: "off" }).enabled, false);
  assert.equal(shapingConfig({ OUTPUT_MAX_CHARS: "0" }).enabled, false);
});

test("small JSON untouched", () => {
  const r = fitJson({ a: [1, 2, 3] }, 10000);
  assert.equal(r.info, null);
});

test("top-level list trimmed, JSON stays valid, counts honest", () => {
  const r = shapeText(JSON.stringify(items(500)), 10000);
  assert.ok(r.text.length <= 10000);
  const v = JSON.parse(r.text);
  assert.equal(r.info.kind, "list");
  assert.equal(r.info.total, 500);
  assert.equal(r.info.returned, v.length);
  assert.ok(v.length > 10 && v.length < 500);
  assert.deepEqual(v[0], items(1)[0]); // keeps the FIRST items, in order
});

test("nested list (e.g. {total_count, workflow_runs:[...]}) trimmed at its path", () => {
  const r = shapeText(JSON.stringify({ total_count: 500, workflow_runs: items(500) }), 10000);
  const v = JSON.parse(r.text);
  assert.equal(v.total_count, 500);
  assert.equal(r.info.at, "workflow_runs");
  assert.equal(v.workflow_runs.length, r.info.returned);
});

test("one long string (log): head and tail kept, middle cut, JSON valid", () => {
  const log = "START\n" + "x".repeat(50000) + "\nEND-ERROR-LINE";
  const r = shapeText(JSON.stringify({ job_id: 1, logs_content: log }), 10000);
  const v = JSON.parse(r.text);
  assert.equal(r.info.kind, "text");
  assert.ok(v.logs_content.startsWith("START"));
  assert.ok(v.logs_content.endsWith("END-ERROR-LINE"));
  assert.match(v.logs_content, /characters cut by the reply budget/);
  assert.ok(r.text.length <= 10000);
});

test("plain text over budget: head kept + raw info", () => {
  const r = shapeText("diff --git\n" + "+line\n".repeat(5000), 10000);
  assert.equal(r.info.kind, "raw");
  assert.ok(r.text.startsWith("diff --git"));
  assert.ok(r.text.length <= 10000);
});

test("shapeReply: note added, structuredContent kept in step, exempt tools untouched", () => {
  const big = { total_count: 500, items: items(500) };
  const reply = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(big) }], structuredContent: big, isError: false } };
  const stats = { trimmed: 0 };
  const out = shapeReply(reply, "search_issues", cfg, stats);
  assert.equal(out.result.content.length, 2);
  assert.match(out.result.content[1].text, /^OUTPUT TRIMMED by custom-github-mcp .* showing \d+ of 500 items of items/);
  assert.equal(out.result.structuredContent.items.length, JSON.parse(out.result.content[0].text).items.length);
  assert.equal(stats.trimmed, 1);
  assert.equal(shapeReply(reply, "read_file_any_size", cfg, stats), reply);
  assert.equal(shapeReply(reply, "search_issues", { enabled: false, maxChars: 0 }, stats), reply);
  assert.equal(stats.trimmed, 1);
});

test("shapeReply: resource items and small replies untouched", () => {
  const reply = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }, { type: "resource", resource: { uri: "x", text: "y".repeat(50000) } }] } };
  assert.equal(shapeReply(reply, "get_file_contents", cfg, null), reply);
});

test("shapeObject: own tools get _output_trimmed; arrays wrapped", () => {
  const o = shapeObject({ ref: "main", count: 3000, files: items(3000) }, "list_files", cfg, null);
  assert.equal(o.ref, "main");
  assert.match(o._output_trimmed, /showing \d+ of 3000 items of files/);
  const a = shapeObject(items(3000), "x", cfg, null);
  assert.ok(Array.isArray(a.items));
  assert.equal(shapeObject({ small: 1 }, "x", cfg, null).small, 1);
});

test("makeShaper wraps official, remote and own tools; non-call methods pass through", async () => {
  const sh = makeShaper(cfg);
  const big = JSON.stringify(items(800));
  const off = sh.official(async (_u, _t, body) => ({ jsonrpc: "2.0", id: body.id, result: body.method === "tools/list" ? { tools: [{ name: big }] } : { content: [{ type: "text", text: big }] } }));
  const listed = await off("u", "t", { id: 1, method: "tools/list" });
  assert.equal(listed.result.tools[0].name, big); // tools/list never shaped
  const called = await off("u", "t", { id: 2, method: "tools/call", params: { name: "list_issues" } });
  assert.equal(called.result.content.length, 2);
  const rem = sh.remote({ call: async () => ({ result: { content: [{ type: "text", text: big }] } }) });
  assert.equal((await rem.call({ method: "tools/call", params: { name: "z" } })).result.content.length, 2);
  assert.equal(sh.remote(null), null);
  const own = sh.tools({ list_files: async () => ({ files: items(800) }) });
  assert.ok((await own.list_files({}))._output_trimmed);
  assert.equal(sh.stats().trimmed, 3);
});
