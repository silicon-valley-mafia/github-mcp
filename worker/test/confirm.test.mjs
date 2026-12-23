import test from "node:test";
import assert from "node:assert/strict";
import { confirmGate, elicitsForms, needsConfirm, makeState, readState, stable, describe, CONFIRM_TTL_MS } from "../src/confirm.js";

const ENV = { RUNNER_KEY: "runner-key-xxxxxxxxxxxx" };
const CAPS = { elicitation: {} };
const DEL = { owner: "o", repo: "r", branch: "old" };
const T0 = 1_800_000_000_000;

test("elicitsForms: {} and {form} yes; {url} alone, missing, wrong types no", () => {
  assert.equal(elicitsForms({ elicitation: {} }), true);
  assert.equal(elicitsForms({ elicitation: { form: {} } }), true);
  assert.equal(elicitsForms({ elicitation: { form: {}, url: {} } }), true);
  assert.equal(elicitsForms({ elicitation: { url: {} } }), false);
  assert.equal(elicitsForms({}), false);
  assert.equal(elicitsForms({ elicitation: true }), false);
  assert.equal(elicitsForms({ elicitation: [] }), false);
  assert.equal(elicitsForms(null), false);
});

test("needsConfirm follows effectOf destructive; CONFIRM_DESTRUCTIVE=off switches it off", () => {
  assert.equal(needsConfirm("delete_branch", DEL, ENV), true);
  assert.equal(needsConfirm("delete_repository", { owner: "o", repo: "r", confirm: "o/r" }, ENV), true);
  assert.equal(needsConfirm("update_ref", { owner: "o", repo: "r", ref: "main", sha: "a".repeat(40), force: true }, ENV), true);
  assert.equal(needsConfirm("update_ref", { owner: "o", repo: "r", ref: "main", sha: "a".repeat(40) }, ENV), false);
  assert.equal(needsConfirm("actions_cleanup", { owner: "o", repo: "r", confirm: "o/r", dry_run: false }, ENV), true);
  assert.equal(needsConfirm("actions_cleanup", { owner: "o", repo: "r", confirm: "o/r" }, ENV), false);
  assert.equal(needsConfirm("github_api", { method: "DELETE", path: "/repos/o/r" }, ENV), true);
  assert.equal(needsConfirm("github_api", { method: "GET", path: "/repos/o/r" }, ENV), false);
  assert.equal(needsConfirm("read_file_any_size", { owner: "o", repo: "r", path: "x" }, ENV), false);
  assert.equal(needsConfirm("delete_branch", DEL, { ...ENV, CONFIRM_DESTRUCTIVE: "OFF" }), false);
});

test("stable: key order does not matter", () => {
  assert.equal(stable({ b: 1, a: [{ d: 2, c: 3 }] }), stable({ a: [{ c: 3, d: 2 }], b: 1 }));
  assert.equal(stable({ a: undefined }), '{"a":null}');
});

test("describe names the target and deleted files, cuts long values", () => {
  assert.equal(describe("delete_branch", DEL), "delete_branch (owner: o, repo: r, branch: old)");
  const d = describe("commit_files", { owner: "o", repo: "r", files: [{ path: "a" }, { path: "b", delete: true }], message: "m" });
  assert.match(d, /deletes: \["b"\]/);
  assert.ok(describe("x", { path: "p".repeat(500) }).length < 160);
});

test("state: round trip ok; tampered, foreign, expired, other args detected", async () => {
  const s = await makeState(ENV.RUNNER_KEY, "conn1", "delete_branch", DEL, T0);
  assert.equal(await readState(ENV.RUNNER_KEY, s, "conn1", "delete_branch", { branch: "old", repo: "r", owner: "o" }, T0 + 1000), "ok");
  assert.equal(await readState(ENV.RUNNER_KEY, s, "conn2", "delete_branch", DEL, T0), "other_user");
  assert.equal(await readState(ENV.RUNNER_KEY, s, "conn1", "delete_branch", DEL, T0 + CONFIRM_TTL_MS + 1), "expired");
  assert.equal(await readState(ENV.RUNNER_KEY, s, "conn1", "delete_branch", { ...DEL, branch: "main" }, T0), "other_call");
  assert.equal(await readState("other-secret", s, "conn1", "delete_branch", DEL, T0), "bad");
  const [p, sig] = s.split(".");
  const forged = Buffer.from(JSON.stringify({ v: 1, p: "conn1", e: T0 + 9e9, d: "x" })).toString("base64url");
  assert.equal(await readState(ENV.RUNNER_KEY, `${forged}.${sig}`, "conn1", "delete_branch", DEL, T0), "bad");
  for (const junk of ["", "a", "a.b.c", `${p}.!!`, `${p}.${sig}x`, 42, null, "x".repeat(3000)]) {
    assert.equal(await readState(ENV.RUNNER_KEY, junk, "conn1", "delete_branch", DEL, T0), "bad", String(junk).slice(0, 20));
  }
});

test("gate: ordinary calls pass, destructive calls fail closed without a signing root", async () => {
  assert.deepEqual(await confirmGate({ env: ENV, name: "get_me", args: {}, outer: {}, caps: CAPS, principal: "c" }), { pass: true });
  assert.deepEqual(await confirmGate({ env: ENV, name: "delete_branch", args: DEL, outer: {}, caps: {}, principal: "c" }), { pass: true });
  for(const env of [{},{RUNNER_KEY:'short'},{SIGNING_KEY_MODE:'separate',MCP_SIGNING_KEY:'short'}]){
    assert.deepEqual(await confirmGate({env,name:'get_me',args:{},caps:CAPS}),{pass:true});
    for(const caps of [CAPS,{}]){
      const result=await confirmGate({env,name:"delete_branch",args:DEL,outer:{},caps,principal:"c"});
      assert.equal(result.pass,undefined);
      assert.equal(result.error.code,-32603);
      assert.match(result.error.message,/no signing root.*Nothing was changed/);
    }
  }
  let reads=0;
  const env={get RUNNER_KEY(){reads++;throw Error('unavailable')}};
  assert.deepEqual(await confirmGate({env,name:'get_me',args:{},caps:CAPS}),{pass:true});
  assert.equal(reads,0);
  assert.equal((await confirmGate({env,name:'delete_branch',args:DEL,caps:CAPS})).error.code,-32603);
  assert.equal(reads,1);
});

test("gate: ask -> accept runs; decline / cancel / unticked cancel; tamper is an error", async () => {
  const g = await confirmGate({ env: ENV, name: "delete_branch", args: DEL, outer: {}, caps: CAPS, principal: "c", now: T0 });
  assert.equal(g.ask.resultType, "input_required");
  const req = g.ask.inputRequests.confirm;
  assert.equal(req.method, "elicitation/create");
  assert.equal(req.params.mode, "form");
  assert.match(req.params.message, /delete_branch \(owner: o, repo: r, branch: old\)/);
  assert.equal(req.params.requestedSchema.properties.confirm.type, "boolean");
  const rs = g.ask.requestState;
  const again = (inputResponses, extra = {}) => confirmGate({ env: ENV, name: "delete_branch", args: DEL, outer: { requestState: rs, inputResponses }, caps: CAPS, principal: "c", now: T0 + 5000, ...extra });
  assert.deepEqual(await again({ confirm: { action: "accept", content: { confirm: true } } }), { pass: true, confirmed: true });
  assert.match((await again({ confirm: { action: "accept", content: { confirm: false } } })).cancel, /^CANCELLED_BY_USER.*Nothing was changed/);
  assert.match((await again({ confirm: { action: "decline" } })).cancel, /answer: decline/);
  assert.match((await again({ confirm: { action: "cancel" } })).cancel, /answer: cancel/);
  assert.ok((await again(undefined)).ask, "state without an answer asks again");
  assert.ok((await again({ confirm: { action: "accept", content: { confirm: true } } }, { now: T0 + CONFIRM_TTL_MS + 1 })).ask.inputRequests.confirm.params.message.startsWith("The earlier confirmation request expired"));
  assert.ok((await again({ confirm: { action: "accept", content: { confirm: true } } }, { args: { ...DEL, branch: "main" } })).ask, "other arguments -> asked again");
  assert.equal((await again({ confirm: { action: "accept", content: { confirm: true } } }, { principal: "d" })).error.code, -32602);
  const bad = await confirmGate({ env: ENV, name: "delete_branch", args: DEL, outer: { requestState: rs + "A", inputResponses: { confirm: { action: "accept", content: { confirm: true } } } }, caps: CAPS, principal: "c", now: T0 });
  assert.equal(bad.error.code, -32602);
});

// ---- through the Worker ----
import worker, { _resetMemory } from "../src/index.js";
import { _resetRate } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(extra = {}) {
  _resetMemory(); _resetRate();
  return {
    MCP_KEY: KEY, RUNNER_KEY: "runner-key-xxxxxxxxxxxx", GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", PROFILES: "off", ...extra,
    STATE: kv({ tools: { hash: "h", tools: [{ name: "delete_branch" }], at: 1 }, runner: { url: TUNNEL, run_id: "1", at: Date.now() } }),
  };
}
let calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {}, body: init.body });
  if (String(url).endsWith("/audit")) return new Response("{}", { status: 200 });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran" }] } }), { headers: { "content-type": "application/json" } });
};
const waits = [];
const ctx = { waitUntil(p) { waits.push(p); } };
const runs = () => calls.filter((c) => c.url === `${TUNNEL}/mcp`);
const decode = (h) => JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
async function modernCall(env, params, caps = CAPS) {
  const p = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": caps } };
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + KEY, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": p.name },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: p }),
  }), env, ctx);
  await Promise.all(waits.splice(0));
  return { status: r.status, body: await r.json() };
}

test("worker: modern + elicitation -> input_required, runner not called; yes -> runs once, clean body, audited user_confirmed", async () => {
  calls = [];
  const env = setup();
  const first = await modernCall(env, { name: "delete_branch", arguments: DEL });
  assert.equal(first.body.result.resultType, "input_required");
  assert.equal(first.body.result.inputRequests.confirm.method, "elicitation/create");
  assert.equal(runs().length, 0, "nothing reached the runner");
  const rs = first.body.result.requestState;
  const second = await modernCall(env, { name: "delete_branch", arguments: DEL, requestState: rs, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } });
  assert.equal(second.body.result.resultType, "complete");
  assert.equal(second.body.result.content[0].text, "ran");
  assert.equal(runs().length, 1);
  const sent = JSON.parse(runs()[0].body);
  assert.equal(sent.params.name, "delete_branch");
  assert.equal(sent.params.requestState, undefined);
  assert.equal(sent.params.inputResponses, undefined);
  assert.equal(decode(runs()[0].headers["x-audit"]).at(-1).code, "user_confirmed");
});

test("worker: decline -> CANCELLED_BY_USER, runner never asked; tampered state -> -32602", async () => {
  calls = [];
  const env = setup();
  const first = await modernCall(env, { name: "delete_branch", arguments: DEL });
  const rs = first.body.result.requestState;
  const no = await modernCall(env, { name: "delete_branch", arguments: DEL, requestState: rs, inputResponses: { confirm: { action: "decline" } } });
  assert.equal(no.body.result.isError, true);
  assert.match(no.body.result.content[0].text, /^CANCELLED_BY_USER/);
  assert.equal(runs().length, 0);
  // flaky fix 2026-12-13 (macOS CI): the old "last two chars -> AA" was sometimes no change at all (state already
  // ended in AA, or only base64 padding bits changed). Flip one character in the middle: always a real change.
  const mid = Math.floor(rs.length / 2);
  const tampered = rs.slice(0, mid) + (rs[mid] === "A" ? "B" : "A") + rs.slice(mid + 1);
  assert.notEqual(tampered, rs);
  const bad = await modernCall(env, { name: "delete_branch", arguments: DEL, requestState: tampered, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } });
  assert.equal(bad.body.error.code, -32602);
  assert.equal(runs().length, 0);
});

test("worker: github prefix tool is gated by its INNER tool", async () => {
  calls = [];
  const env = setup();
  const first = await modernCall(env, { name: "github", arguments: { tool: "delete_branch", arguments: DEL } });
  assert.equal(first.body.result.resultType, "input_required");
  const ok = await modernCall(env, { name: "github", arguments: { tool: "delete_branch", arguments: DEL }, requestState: first.body.result.requestState, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } });
  assert.equal(ok.body.result.content[0].text, "ran");
  assert.equal(JSON.parse(runs()[0].body).params.name, "delete_branch");
});

test("worker: no elicitation capability, CONFIRM_DESTRUCTIVE=off, or a read -> runs at once", async () => {
  calls = [];
  let r = await modernCall(setup(), { name: "delete_branch", arguments: DEL }, {});
  assert.equal(r.body.result.content[0].text, "ran");
  r = await modernCall(setup({ CONFIRM_DESTRUCTIVE: "off" }), { name: "delete_branch", arguments: DEL });
  assert.equal(r.body.result.content[0].text, "ran");
  r = await modernCall(setup(), { name: "read_file_any_size", arguments: { owner: "o", repo: "r", path: "x" } });
  assert.equal(r.body.result.content[0].text, "ran");
  assert.equal(runs().length, 3);
});
