import test from "node:test";
import assert from "node:assert/strict";
import { FIELD_SPECS, parseFields, project, addFieldSchemas, withFields } from "../fields.mjs";
import { shapeObject } from "../shaping.mjs";

const file = (i) => ({ path: `d/f${i}.txt`, type: "file", size: 10 + i, git_blob_sha: "a".repeat(40), mime: "text/plain", over_1mib: false });
const listOut = (n) => ({ ref: "main", path: "d", count: n, offset: 0, returned: n, next_offset: null, files: Array.from({ length: n }, (_, i) => file(i)) });

test("parseFields: array, comma string, dedupe, path always kept, empty = all", () => {
  const s = FIELD_SPECS.list_files;
  assert.deepEqual([...parseFields(["size", "size"], s, "list_files")], ["path", "size"]);
  assert.deepEqual([...parseFields("size, mime", s, "list_files")], ["path", "size", "mime"]);
  assert.equal(parseFields(undefined, s, "list_files"), null);
  assert.equal(parseFields("", s, "list_files"), null);
  assert.equal(parseFields([], s, "list_files"), null);
});

test("unknown field refused with the allowed list", () => {
  assert.throws(() => parseFields(["size", "sha256"], FIELD_SPECS.list_files, "list_files"), /unknown field\(s\) sha256; allowed: path, type, size/);
});

test("project keeps only chosen keys per item; the rest of the reply untouched", () => {
  const r = project(listOut(3), FIELD_SPECS.list_files, new Set(["path", "size"]));
  assert.deepEqual(r.files[1], { path: "d/f1.txt", size: 11 });
  assert.equal(r.count, 3); assert.equal(r.next_offset, null); assert.equal(r.ref, "main");
  assert.deepEqual(r.fields, ["path", "size"]);
  assert.equal(project(listOut(1), FIELD_SPECS.list_files, null).files[0].mime, "text/plain");
});

test("withFields: strips fields before the tool sees it; validates before any read", async () => {
  let seen; let calls = 0;
  const tools = withFields({ list_files: async (a) => { calls++; seen = a; return listOut(2); }, other: async (a) => a });
  const r = await tools.list_files({ owner: "o", repo: "r", fields: ["size"] });
  assert.deepEqual(seen, { owner: "o", repo: "r" });
  assert.deepEqual(Object.keys(r.files[0]), ["path", "size"]);
  await assert.rejects(tools.list_files({ fields: "nope" }), /unknown field/);
  assert.equal(calls, 1, "invalid fields = no GitHub read");
  assert.deepEqual(await tools.other({ fields: 1 }), { fields: 1 }, "other tools untouched");
});

test("grep_repo: before/after dropped unless asked", async () => {
  const tools = withFields({ grep_repo: async () => ({ match_count: 1, matches: [{ path: "a", line: 3, text: "x", before: ["w"], after: ["y"] }] }) });
  const r = await tools.grep_repo({ fields: ["line", "text"] });
  assert.deepEqual(r.matches[0], { path: "a", line: 3, text: "x" });
});

test("addFieldSchemas: copies, in place, enum lists the allowed names, idempotent", () => {
  const orig = { name: "list_files", inputSchema: { type: "object", properties: { owner: {} } } };
  const arr = [{ name: "x" }, orig];
  addFieldSchemas(arr);
  assert.notEqual(arr[1], orig);
  assert.equal(orig.inputSchema.properties.fields, undefined);
  assert.deepEqual(arr[1].inputSchema.properties.fields.items.enum, FIELD_SPECS.list_files.fields);
  const again = arr[1]; addFieldSchemas(arr); assert.equal(arr[1], again);
});

test("projection lets ~3x more items fit the reply budget", () => {
  const big = listOut(2000);
  const full = shapeObject(big, "list_files", { enabled: true, maxChars: 50000 }, null);
  const slim = shapeObject(project(big, FIELD_SPECS.list_files, new Set(["path"])), "list_files", { enabled: true, maxChars: 50000 }, null);
  assert.ok(slim.files.length > full.files.length * 3, `${slim.files.length} vs ${full.files.length}`);
});
