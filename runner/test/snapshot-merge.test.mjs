import test from "node:test";
import assert from "node:assert/strict";
import { mergeSnapshot } from "../../scripts/snapshot-official-tools.mjs";

test("snapshot --merge: adds new official tools, replaces known ones, keeps the rest, skips own tools (F8)", () => {
  const current = { snapshot_date: "2026-12-01", source: "S", count: 2, tools: [{ name: "a", keep: 1 }, { name: "c", old: 1 }] };
  const tools = [
    { name: "b", description: "d [custom-github-mcp: paging note]", annotations: { readOnlyHint: true, title: "B" },
      inputSchema: { properties: { x: { type: "string", "x-mcp-header": "h" }, verbosity: { type: "string" } }, required: ["x"] } },
    { name: "c", inputSchema: { properties: {} } },
    { name: "own_tool", inputSchema: { properties: {} } },
    { name: "no_schema" },
  ];
  const r = mergeSnapshot(current, tools, { skip: new Set(["own_tool"]), date: "2026-12-11" });
  assert.deepEqual(r.added, ["b"]);
  assert.deepEqual(r.replaced, ["c"]);
  assert.deepEqual(r.snapshot.tools.map((t) => t.name), ["a", "b", "c"]);
  assert.equal(r.snapshot.count, 3);
  assert.equal(r.snapshot.source, "S", "source line kept");
  assert.equal(r.snapshot.snapshot_date, "2026-12-11");
  assert.deepEqual(r.snapshot.tools[0], { name: "a", keep: 1 }, "untouched entry kept as is");
  const b = r.snapshot.tools[1];
  assert.equal(b.description, "d", "our paging note is cut");
  assert.deepEqual(b.wrappers, ["verbosity"]);
  assert.deepEqual(b.properties, { x: { type: "string" } }, "x-mcp-header stripped, wrapper args folded");
  assert.equal(b.read_only, true);
  assert.equal(r.snapshot.tools[2].old, undefined, "replaced entry rebuilt");
  assert.deepEqual(Object.keys(r.snapshot), ["snapshot_date", "source", "count", "tools"]);
});
