// numArg + the tools that use it: below the minimum is refused with the name and the rule, before any GitHub call.
import test from "node:test";
import assert from "node:assert/strict";
import { numArg } from "../num-arg.mjs";
import { makeExtraTools } from "../extra-tools.mjs";
import { errKindOf } from "../audit.mjs";

process.env.ALLOWED_OWNERS = "me";

test("numArg: default, refuse below min / not a number, cap above max", () => {
  assert.equal(numArg(undefined, "limit", 1, 50, 20), 20);
  assert.equal(numArg(null, "limit", 1, 50, 20), 20);
  assert.equal(numArg("", "limit", 1, 50, 20), 20);
  assert.equal(numArg("7", "limit", 1, 50, 20), 7);
  assert.equal(numArg(2.6, "limit", 1, 50, 20), 3);
  assert.equal(numArg(999, "limit", 1, 50, 20), 50);
  assert.equal(numArg(0, "context", 0, 3, 0), 0);
  assert.throws(() => numArg(0, "limit", 1, 50, 20), /^Error: limit 0: give 1 or more \(at most 50\)$/);
  assert.throws(() => numArg(-4, "offset", 1, Number.MAX_SAFE_INTEGER, 1), /^Error: offset -4: give 1 or more$/);
  assert.throws(() => numArg("abc", "limit", 1, 50, 20), /^Error: limit must be a number \(got "abc"\)$/);
  assert.throws(() => numArg([1], "limit", 1, 50, 20), /limit must be a number/);
});

test("grep_repo refuses max_matches 0 / context -1 / max_line_chars 5 before downloading anything", async () => {
  const calls = [];
  const t = makeExtraTools({ gh: async (m, u) => { calls.push(`${m} ${u}`); return { status: 200, data: {} }; } });
  await assert.rejects(t.grep_repo({ owner: "me", repo: "r", pattern: "x", max_matches: 0 }), /max_matches 0: give 1 or more \(at most 2000\)/);
  await assert.rejects(t.grep_repo({ owner: "me", repo: "r", pattern: "x", context: -1 }), /context -1: give 0 or more \(at most 3\)/);
  await assert.rejects(t.grep_repo({ owner: "me", repo: "r", pattern: "x", max_line_chars: 5 }), /max_line_chars 5: give 20 or more/);
  await assert.rejects(t.grep_repo({ owner: "me", repo: "r", pattern: "x", max_file_bytes: 0 }), /max_file_bytes 0: give 1 or more/);
  assert.deepEqual(calls, []);
});

test("audit: numArg refusals are bad_args", () => {
  const reply = (text) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } });
  assert.equal(errKindOf(reply("grep_repo failed: max_matches 0: give 1 or more (at most 2000)")), "bad_args");
  assert.equal(errKindOf(reply("search failed: limit must be a number (got \"x\")")), "bad_args");
});
