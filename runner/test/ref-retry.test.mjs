// TODO #111: official ref-moving writes are retried on "not a fast forward" (GitHub read-after-write lag).
import test from "node:test";
import assert from "node:assert/strict";
import { callWithRefRetry, isRefRace, refRetryTries, REF_RETRY_TOOLS } from "../ref-retry.mjs";

const call = (name, args = {}) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
const ok = (text = "{\"ref\":\"refs/heads/x\"}") => ({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text }] } });
const err = (text) => ({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text }], isError: true } });
const RACE = "failed to update reference: Update is not a fast forward"; // exact text seen live 2026-12-05
const fresh = () => ({ retried: 0, recovered: 0, gave_up: 0, last: null });
const noSleep = async () => {};

// fake upstream: replies[] in order; records every call
function upstream(replies) {
  const seen = [];
  return { seen, fn: async (m) => { seen.push(m); return replies[Math.min(seen.length - 1, replies.length - 1)]; } };
}

test("push_files: one ref race, then success -> caller sees the success; same message sent twice", async () => {
  const u = upstream([err(RACE), ok()]);
  const stats = fresh();
  const m = call("push_files", { owner: "o", repo: "r", branch: "b", files: [] });
  const out = await callWithRefRetry(u.fn, m, { tries: 4, sleep: noSleep, stats });
  assert.equal(out.result.isError, undefined);
  assert.equal(u.seen.length, 2);
  assert.equal(u.seen[1], m, "the retry repeats the identical call");
  assert.deepEqual([stats.retried, stats.recovered, stats.gave_up], [1, 1, 0]);
  assert.equal(stats.last.tries, 2);
});

test("every ref-moving official write is covered", async () => {
  for (const name of ["push_files", "create_or_update_file", "delete_file"]) {
    assert.ok(REF_RETRY_TOOLS.has(name), name);
    const u = upstream([err(RACE), ok()]);
    const out = await callWithRefRetry(u.fn, call(name), { tries: 4, sleep: noSleep, stats: fresh() });
    assert.equal(u.seen.length, 2, name);
    assert.ok(!out.result.isError, name);
  }
});

test("gives up after `tries` and returns the last error unchanged", async () => {
  const u = upstream([err(RACE)]);
  const stats = fresh();
  const out = await callWithRefRetry(u.fn, call("push_files"), { tries: 4, sleep: noSleep, stats });
  assert.equal(u.seen.length, 4);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /not a fast forward/);
  assert.deepEqual([stats.retried, stats.recovered, stats.gave_up], [3, 0, 1]);
});

test("waits 0.5 / 1.5 / 3 s between tries", async () => {
  const waits = [];
  const u = upstream([err(RACE)]);
  await callWithRefRetry(u.fn, call("delete_file"), { tries: 4, sleep: async (ms) => { waits.push(ms); }, stats: fresh() });
  assert.deepEqual(waits, [500, 1500, 3000]);
});

test("not retried: other tools, other errors, successes, tries=1", async () => {
  for (const [m, reply, tries] of [
    [call("create_issue"), err(RACE), 4],                                   // not a ref-moving tool
    [call("merge_pull_request"), err(RACE), 4],
    [call("push_files"), err("422 Validation Failed: path is invalid"), 4], // real error: never repeated
    [call("create_or_update_file"), err("409 Conflict: sha does not match"), 4], // stale sha given by the caller
    [call("push_files"), err("404 Not Found"), 4],
    [call("push_files"), ok(), 4],
    [call("push_files"), err(RACE), 1],                                      // REF_RETRY_TRIES=1 = off
  ]) {
    const u = upstream([reply, ok()]);
    const stats = fresh();
    const out = await callWithRefRetry(u.fn, m, { tries, sleep: noSleep, stats });
    assert.equal(u.seen.length, 1, `${m.params.name}: ${reply.result.content[0].text}`);
    assert.equal(out, reply);
    assert.deepEqual([stats.retried, stats.gave_up], [0, 0]);
  }
});

test("non-tools/call messages pass straight through", async () => {
  const u = upstream([err(RACE)]);
  const m = { jsonrpc: "2.0", id: 1, method: "tools/list", params: { name: "push_files" } };
  await callWithRefRetry(u.fn, m, { tries: 4, sleep: noSleep, stats: fresh() });
  assert.equal(u.seen.length, 1);
});

test("isRefRace: known race texts yes; success / other errors / malformed no", () => {
  for (const t of [RACE, // Generic reference errors are not evidence of a rejected update.
    "refs/heads/b is at 0123456789abcdef0123456789abcdef01234567 but expected 89abcdef0123456789abcdef0123456789abcdef",
    "Update is NOT A FAST-FORWARD"]) assert.ok(isRefRace(err(t)), t);
  assert.ok(!isRefRace(ok(RACE)), "isError must be true");
  for (const t of ["Reference update failed", "Reference cannot be updated", "404 Not Found", "422 Validation Failed", "rate limit exceeded", "409 Conflict: sha does not match"]) {
    assert.ok(!isRefRace(err(t)), t);
  }
  for (const v of [null, undefined, {}, { result: {} }, { result: { isError: true } }, { error: { message: RACE } }]) {
    assert.ok(!isRefRace(v));
  }
});

test("REF_RETRY_TRIES: default 4, 1..6 accepted, junk -> default", () => {
  assert.equal(refRetryTries({}), 4);
  assert.equal(refRetryTries({ REF_RETRY_TRIES: "" }), 4);
  assert.equal(refRetryTries({ REF_RETRY_TRIES: "1" }), 1);
  assert.equal(refRetryTries({ REF_RETRY_TRIES: "6" }), 6);
  for (const v of ["0", "7", "2.5", "x", "-1"]) assert.equal(refRetryTries({ REF_RETRY_TRIES: v }), 4, v);
});
