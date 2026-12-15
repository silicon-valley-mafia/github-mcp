import test from "node:test";
import assert from "node:assert/strict";
import { addExtraTools } from "../server.mjs";
import { CUSTOM_TOOLS } from "../aggregator.mjs";
import { GITHUB_TOOL, GITHUB_TOOLS_TOOL, GITHUB_CALL_TOOL } from "../../worker/src/listing.js";
import { WAKE } from "../../scripts/gen-tools-doc.mjs";

// Client-compatibility guard over every schema this server lists itself (own tools + the Worker's tools).
// Some MCP clients reject or mangle what JSON Schema allows: a type ARRAY ("type": ["string","null"]), anyOf / oneOf /
// allOf / $ref, an array without "items", a property without a type, very long descriptions (several clients cut or
// refuse tool descriptions over ~1024 characters). Schema audit 2026-12-15 (#418 / #419) left only the two
// exceptions listed below; anything new fails here instead of breaking a client after deploy.
const LONG_DESCRIPTION_OK = new Set(["patch_text", "read_file_any_size"]); // 2,058 / 1,262 chars today; shortening them is a separate change
const UNTYPED_OK = new Set(["full_app.body"]); // the REST body may be an object OR an array (a type array would be worse)
const DESC_MAX = 1024;

function tools() {
  addExtraTools();
  const seen = new Map();
  for (const t of [...CUSTOM_TOOLS, WAKE, GITHUB_TOOL, GITHUB_TOOLS_TOOL, GITHUB_CALL_TOOL]) if (t && !seen.has(t.name)) seen.set(t.name, t);
  return [...seen.values()];
}

function problems(tool) {
  const out = [];
  const walk = (s, where) => {
    if (!s || typeof s !== "object") return;
    for (const k of ["$ref", "anyOf", "oneOf", "allOf"]) if (k in s) out.push(`${where || "(root)"}: ${k}`);
    if (Array.isArray(s.type)) out.push(`${where || "(root)"}: type array ${JSON.stringify(s.type)}`);
    if (s.type === "array" && !s.items) out.push(`${where}: array without items`);
    if (s.properties) {
      for (const [k, v] of Object.entries(s.properties)) {
        const at = `${where}.${k}`;
        if (v && typeof v === "object" && !("type" in v) && !("enum" in v) && !UNTYPED_OK.has(`${tool.name}${at}`)) out.push(`${at}: no type`);
        walk(v, at);
      }
    }
    if (s.items) walk(s.items, `${where}[]`);
    if (s.additionalProperties && typeof s.additionalProperties === "object") walk(s.additionalProperties, `${where}{*}`);
  };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) out.push("bad name");
  if (!tool.inputSchema || tool.inputSchema.type !== "object") out.push("root schema is not type object");
  walk(tool.inputSchema, "");
  const d = String(tool.description || "");
  if (!d.trim()) out.push("no description");
  if (d.length > DESC_MAX && !LONG_DESCRIPTION_OK.has(tool.name)) out.push(`description ${d.length} > ${DESC_MAX} chars`);
  return out;
}

test("every listed tool schema is client-safe (no type arrays / combinators / untyped props / huge descriptions)", () => {
  const all = tools();
  assert.ok(all.length >= 35, `expected the own + Worker tools, got ${all.length}`);
  const bad = all.map((t) => [t.name, problems(t)]).filter(([, p]) => p.length);
  assert.deepEqual(bad, [], `fix these schemas (or, with a reason, add an exception at the top of this file):\n${bad.map(([n, p]) => `  ${n}: ${p.join("; ")}`).join("\n")}`);
});

test("the exceptions are still needed (remove them when fixed)", () => {
  const byName = new Map(tools().map((t) => [t.name, t]));
  for (const n of LONG_DESCRIPTION_OK) assert.ok(String(byName.get(n)?.description || "").length > DESC_MAX, `${n} is short now: drop it from LONG_DESCRIPTION_OK`);
  for (const p of UNTYPED_OK) {
    const [n, prop] = p.split(".");
    const s = byName.get(n)?.inputSchema?.properties?.[prop];
    assert.ok(s && !("type" in s), `${p} has a type now: drop it from UNTYPED_OK`);
  }
});

test("the checker itself catches each problem kind", () => {
  const mk = (props, description = "x") => ({ name: "t", description, inputSchema: { type: "object", properties: props } });
  assert.match(problems(mk({ a: { type: ["string", "null"] } })).join(), /type array/);
  assert.match(problems(mk({ a: { anyOf: [{ type: "string" }] } })).join(), /anyOf/);
  assert.match(problems(mk({ a: { type: "array" } })).join(), /without items/);
  assert.match(problems(mk({ a: { description: "no type" } })).join(), /no type/);
  assert.match(problems(mk({}, "y".repeat(DESC_MAX + 1))).join(), /description/);
  assert.match(problems(mk({ a: { type: "object", properties: { b: { type: ["integer", "string"] } } } })).join(), /\.a\.b: type array/);
  assert.deepEqual(problems(mk({ a: { type: "string", enum: ["x"] }, b: { type: "array", items: { type: "string" } } })), []);
});
