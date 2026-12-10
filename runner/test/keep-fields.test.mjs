import test from "node:test";
import assert from "node:assert/strict";
import { augmentTool, makeVerbosity, keepReply, KEEP_IGNORED } from "../verbosity.mjs";

const issues = { issues: [
  { number: 1, title: "a", body: "long text", user: { login: "me", avatar_url: "x", site_admin: false }, labels: [{ name: "bug", color: "f00" }] },
  { number: 2, title: "b", body: "more", user: { login: "you", avatar_url: "y", site_admin: false }, labels: [] },
], pageInfo: { hasNextPage: false } };
const textReply = (v) => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(v) }] } });
function wrapped(reply) {
  const seen = [];
  const inner = async (u, t, body) => { seen.push(body); return typeof reply === "function" ? reply(body) : reply; };
  return { call: makeVerbosity({ defaultLevel: "full" }).official(inner), seen };
}
const callMsg = (args, name = "list_issues") => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

test("augmentTool advertises keep_fields on read-only tools, not on writes, never twice", () => {
  const ro = { name: "list_issues", inputSchema: { type: "object", properties: { owner: { type: "string" } } } };
  const a = augmentTool(ro);
  assert.equal(a.inputSchema.properties.keep_fields.type, "array");
  const wr = { name: "create_issue", inputSchema: { type: "object", properties: { owner: { type: "string" } } } };
  assert.equal(augmentTool(wr).inputSchema.properties.keep_fields, undefined);
  const own = { name: "get_x", inputSchema: { type: "object", properties: { keep_fields: { type: "string", description: "theirs" } } } };
  assert.equal(augmentTool(own).inputSchema.properties.keep_fields.description, "theirs");
});

test("keep_fields: stripped before forwarding, each list item projected, dotted paths", async () => {
  const w = wrapped(textReply(issues));
  const r = await w.call("u", "t", callMsg({ owner: "me", repo: "r", keep_fields: ["number", "user.login", "labels.name"] }));
  assert.deepEqual(w.seen[0].params.arguments, { owner: "me", repo: "r" }, "keep_fields never reaches GitHub's server");
  const out = JSON.parse(r.result.content[0].text);
  assert.deepEqual(out.issues, [
    { number: 1, user: { login: "me" }, labels: [{ name: "bug" }] },
    { number: 2, user: { login: "you" }, labels: [] },
  ]);
  assert.deepEqual(out.pageInfo, { hasNextPage: false }, "the wrapper's other keys stay");
});

test("keep_fields with verbosity: both apply; comma text accepted", async () => {
  const w = wrapped(textReply(issues));
  const r = await w.call("u", "t", callMsg({ verbosity: "lean", keep_fields: "number,user" }));
  assert.deepEqual(w.seen[0].params.arguments, {});
  const out = JSON.parse(r.result.content[0].text);
  assert.deepEqual(out.issues, [{ number: 1, user: "me" }, { number: 2, user: "you" }]);
});

test("keep_fields: a single object is projected", async () => {
  const w = wrapped(textReply({ number: 7, title: "t", body: "b", state: "open" }));
  const r = await w.call("u", "t", callMsg({ keep_fields: ["number", "state"] }, "issue_read"));
  assert.deepEqual(JSON.parse(r.result.content[0].text), { number: 7, state: "open" });
});

test("keep_fields: bad values refused before GitHub is asked", async () => {
  for (const bad of [[], ["__proto__"], 5, ["a b"]]) {
    const w = wrapped(textReply(issues));
    const r = await w.call("u", "t", callMsg({ keep_fields: bad }));
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /^list_issues: keep_fields.*nothing was read$/);
    assert.equal(w.seen.length, 0);
  }
});

test("keep_fields: errors and plain text pass through untouched", async () => {
  const err = { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "{\"message\":\"Not Found\"}" }] } };
  assert.equal(await keepReply(err, ["number"]), err);
  const plain = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "no JSON here" }] } };
  const noted = await keepReply(plain, ["number"]);
  assert.deepEqual(noted.result.content[0], plain.result.content[0], "original content untouched");
  assert.equal(noted.result.content[1].text, KEEP_IGNORED);
  assert.equal(await keepReply(plain, null), plain);
});
