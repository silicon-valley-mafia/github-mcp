// Agent review 2026-12-13, low list (batch G-F): idempotency keys per connection, keyed calls keep the queue's
// "caller hung up" check, connect App key redacted, no prototype lookups in $<name> / token words / settings.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { makeIdempotencyStore, withIdempotency } from "../idempotency.mjs";
import { makeQueue, withQueue } from "../queue.mjs";
import { ownSecrets } from "../redact.mjs";
import { expand } from "../text-edits.mjs";
import { normRuleToken, parseInternalToken } from "../../worker/src/token-rules.js";
import { parseRunnerSetting } from "../../worker/src/runner-settings.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (id, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "create_issue", arguments: args } });
function req(obj, headers = {}) {
  const buf = Buffer.from(JSON.stringify(obj));
  return { url: "/mcp", method: "POST", headers, async *[Symbol.asyncIterator]() { yield buf; } };
}
function res() {
  const r = new EventEmitter();
  r.status = 0; r.body = ""; r.writableEnded = false; r.writableFinished = false; r.destroyed = false;
  r.writeHead = (s) => { r.status = s; return r; };
  r.end = (c) => { if (c) r.body += c; r.writableEnded = r.writableFinished = true; };
  return r;
}
function tool({ hold } = {}) {
  const s = { runs: 0 };
  s.http = async (rq, rs) => {
    const parts = []; for await (const c of rq) parts.push(c);
    const m = JSON.parse(Buffer.concat(parts).toString());
    s.runs++;
    if (hold) await hold;
    rs.writeHead(200, { "content-type": "application/json" });
    rs.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `created #${s.runs}` }] } }));
  };
  return s;
}

test("G-F: the same idempotency key from two connections = two writes; same connection = replay", async () => {
  const t = tool();
  const h = withIdempotency(t.http, makeIdempotencyStore({ ttlMs: 60000, max: 100 }));
  const a1 = res(); await h(req(call(1, { title: "x", idempotency_key: "k1" }), { "x-mcp-conn": "connA" }), a1);
  const b1 = res(); await h(req(call(2, { title: "y", idempotency_key: "k1" }), { "x-mcp-conn": "connB" }), b1);
  assert.equal(t.runs, 2, "connection B's write ran");
  assert.doesNotMatch(b1.body, /IDEMPOTENCY_CONFLICT/);
  const a2 = res(); await h(req(call(3, { title: "x", idempotency_key: "k1" }), { "x-mcp-conn": "connA" }), a2);
  assert.equal(t.runs, 2, "repeat on A is a replay");
  assert.match(a2.body, /idempotent_replay/);
});

test("G-F: a keyed call waiting in the queue is dropped when its caller hangs up, and the key stays usable", async () => {
  let release; const hold = new Promise((r) => { release = r; });
  const busy = tool({ hold });
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 10, maxWaitMs: 5000 });
  const t = tool();
  // one handler; the first (unkeyed, slow) call occupies the only slot
  const both = withQueue(async (rq, rs) => (rs.__slow ? busy.http(rq, rs) : t.http(rq, rs)), q);
  const h = withIdempotency(both, makeIdempotencyStore({ ttlMs: 60000, max: 100 }));
  const slow = res(); slow.__slow = true;
  const p1 = h(req(call(1, { title: "slow" })), slow);
  await sleep(5);
  const gone = res();
  const p2 = h(req(call(2, { title: "x", idempotency_key: "k2" }), { "x-mcp-conn": "c" }), gone);
  await sleep(5);
  gone.destroyed = true; gone.emit("close");
  await p2;
  release(); await p1;
  await sleep(5);
  assert.equal(t.runs, 0, "the keyed write never ran after its caller left");
  assert.equal(q.stats().dropped_gone, 1);
  const again = res();
  await h(req(call(3, { title: "x", idempotency_key: "k2" }), { "x-mcp-conn": "c" }), again);
  assert.equal(t.runs, 1, "a retry with the same key really runs (not OUTCOME_UNKNOWN)");
  assert.doesNotMatch(again.body, /IDEMPOTENCY_/);
});

test("G-F: GH_CONNECT_APP_PRIVATE_KEY is a server secret (also in its JSON-escaped PEM form)", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabcdefghijklmnop\n-----END RSA PRIVATE KEY-----";
  const s = ownSecrets({ GH_CONNECT_APP_PRIVATE_KEY: pem });
  assert.ok(s.includes(pem));
  assert.ok(s.includes(JSON.stringify(pem).slice(1, -1)));
});

test("G-F: $<constructor> and friends expand to nothing, like native replace", () => {
  const named = JSON.parse(JSON.stringify({ a: "A" })); // the runner hands groups over as JSON (normal object)
  assert.equal(expand("[$<a>][$<constructor>][$<toString>][$<__proto__>]", ["x"], 0, "x", named), "[A][][][]");
  assert.equal("x".replace(/(?<a>x)/, "[$<a>][$<constructor>]"), "[x][]");
});

test("G-F: inherited Object keys are not token words or runner settings", () => {
  assert.equal(normRuleToken("constructor"), "constructor", "just an extra-token NAME, not Object()");
  assert.equal(normRuleToken("toString"), "tostring", "lower-cased extra-token name, not a function");
  assert.equal(normRuleToken("__proto__"), null, "not a valid name -> null (was Object.prototype)");
  assert.match(parseInternalToken("constructor").error || "", /INTERNAL_TOKEN/);
  assert.match(parseInternalToken("*=constructor").error || "", /not auto, user or reserve/);
  assert.match(parseRunnerSetting("constructor", "5").error || "", /not a runner setting/);
  assert.match(parseRunnerSetting("__proto__", "5").error || "", /not a runner setting/);
});
