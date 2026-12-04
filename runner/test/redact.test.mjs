// runner/redact.mjs (#83 item 34): own secrets always, secret shapes per REDACT_PATTERNS, JSON stays valid.
import test from "node:test";
import assert from "node:assert/strict";
import { makeRedactor, ownSecrets, redactMode, toolOf, withRedaction, PATTERNS } from "../redact.mjs";

const PAT = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"; // 36 after the prefix, fake
const FINE = "github_pat_" + "11AAAAAAA0abcdefghijkl_" + "x".repeat(59); // fake fine-grained shape
// Fakes are built from pieces so no scanner sees a whole secret in this file.
const KEY = "-----BEGIN RSA " + "PRIVATE KEY-----\nfakefakefake\nabc\n-----END RSA " + "PRIVATE KEY-----";
const AWS = "AKIA" + "ABCDEFGHIJKLMNOP";
const env = (x = {}) => ({ MCP_GH_PAT: "srv-token-0123456789abcdef", RUNNER_KEY: "rk-0123456789abcd", ...x });
const reply = (text) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });

test("mode: default logs, on/off accepted, junk -> logs", () => {
  assert.equal(redactMode({}), "logs");
  assert.equal(redactMode({ REDACT_PATTERNS: " ON " }), "on");
  assert.equal(redactMode({ REDACT_PATTERNS: "off" }), "off");
  assert.equal(redactMode({ REDACT_PATTERNS: "yes" }), "logs");
});

test("own secrets: env + pool, basic-auth form, escaped PEM, short values ignored, longest first", () => {
  const s = ownSecrets({ MCP_GH_PAT: "srv-token-0123456789abcdef", RUNNER_KEY: "short", GH_APP_PRIVATE_KEY: "line1-aaaaaa\nline2-bbbbbb" }, () => ["pool-token-xyz0123456789", 7, "tiny"]);
  assert.ok(s.includes("srv-token-0123456789abcdef"));
  assert.ok(s.includes(Buffer.from("x-access-token:srv-token-0123456789abcdef").toString("base64")));
  assert.ok(s.includes("pool-token-xyz0123456789"));
  assert.ok(s.includes("line1-aaaaaa\\nline2-bbbbbb"), "PEM as it appears inside JSON");
  assert.ok(!s.includes("short") && !s.includes("tiny"));
  for (let i = 1; i < s.length; i++) assert.ok(s[i - 1].length >= s[i].length);
});

test("own secret is redacted in EVERY tool's reply, even exact-content tools and mode off", () => {
  for (const mode of ["logs", "on", "off"]) {
    const r = makeRedactor({ env: env({ REDACT_PATTERNS: mode }), extraSecrets: () => ["pool-token-xyz0123456789"] });
    for (const tool of ["read_file_any_size", "get_me", null]) {
      const out = r.redact(reply("a srv-token-0123456789abcdef b pool-token-xyz0123456789 c " + Buffer.from("x-access-token:srv-token-0123456789abcdef").toString("base64")), tool);
      assert.ok(!out.includes("srv-token-0123456789abcdef") && !out.includes("pool-token-xyz0123456789"), `${mode}/${tool}`);
      assert.equal(JSON.parse(out).result.content[0].text.split("[redacted: server secret]").length, 4);
    }
  }
  const r = makeRedactor({ env: env() });
  r.redact("srv-token-0123456789abcdef srv-token-0123456789abcdef", "x");
  assert.equal(r.stats().own_secret_hits, 2);
});

test("patterns: logs mode = log tools only; on = all but exact-content tools; off = none", () => {
  const text = `token ${PAT} and ${FINE} and ${AWS} and ${KEY} end`;
  const logs = makeRedactor({ env: env() });
  const outLog = JSON.parse(logs.redact(reply(text), "get_job_logs")).result.content[0].text;
  assert.equal(outLog, "token [redacted: github-token] and [redacted: github-token] and [redacted: aws-key-id] and [redacted: private-key] end");
  assert.equal(logs.redact(reply(text), "get_me"), reply(text), "logs mode leaves other tools alone");
  for (const t of ["wait_for_checks", "gh_run"]) assert.ok(!logs.redact(reply(text), t).includes(PAT), t);
  assert.deepEqual(logs.stats().by_kind, { "github-token": 6, "aws-key-id": 3, "private-key": 3 });
  const on = makeRedactor({ env: env({ REDACT_PATTERNS: "on" }) });
  assert.ok(!on.redact(reply(text), "get_me").includes(PAT));
  assert.ok(!on.redact(reply(text), null).includes(PAT), "unknown tool (error, other method) is scanned");
  assert.equal(on.redact(reply(text), "read_file_any_size"), reply(text), "exact reads untouched");
  assert.equal(on.redact(reply(text), "get_file_contents"), reply(text));
  assert.equal(on.redact(KEY, "get_me"), "[redacted: private-key]", "raw (unescaped) newlines inside the key too");
  const off = makeRedactor({ env: env({ REDACT_PATTERNS: "off" }) });
  assert.equal(off.redact(reply(text), "get_job_logs"), reply(text));
});

test("each shape matches its kind and leaves near-misses alone", () => {
  const hit = { "github-token": [PAT, FINE, "ghs_" + "a".repeat(36)], "aws-key-id": [AWS, "ASIA" + "0123456789ABCDEF"],
    "slack-token": ["xoxb-1234567890-abcdef"], "google-api-key": ["AIza" + "B".repeat(35)], "openai-style-key": ["sk-proj-" + "c".repeat(40)] };
  const miss = ["ghp_short", "AKIAabcdefghijklmnop", "sk-short", "ghx_" + "a".repeat(36), "-----BEGIN PUBLIC KEY-----x-----END PUBLIC KEY-----"];
  for (const [kind, xs] of Object.entries(hit)) for (const x of xs) {
    assert.ok(PATTERNS.some(([k, re]) => k === kind && new RegExp(re.source).test(`a ${x} b`)), `${kind}: ${x}`);
  }
  for (const x of miss) assert.ok(!PATTERNS.some(([, re]) => new RegExp(re.source).test(`a ${x} b`)), `should not match ${x}`);
});

test("toolOf: plain call, github/github_call wrappers, non-calls", () => {
  const call = (name, args) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  assert.equal(toolOf(call("get_job_logs", {})), "get_job_logs");
  assert.equal(toolOf(call("github", { tool: "get_job_logs" })), "get_job_logs");
  assert.equal(toolOf(call("github_call", { name: "gh_run" })), "gh_run");
  assert.equal(toolOf(call("github", { api: {} })), "github_api");
  assert.equal(toolOf(call("github", { gh: {} })), "gh_run");
  assert.equal(toolOf(JSON.stringify({ method: "tools/list" })), null);
  assert.equal(toolOf("{bad"), null);
});

test("withRedaction: replays the request unchanged and redacts the reply body", async () => {
  const r = makeRedactor({ env: env() });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_job_logs", arguments: { x: 1 } } });
  let seen = null;
  const inner = async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    seen = { body: Buffer.concat(chunks).toString("utf8"), h: req.headers["x-runner-key"], m: req.method, u: req.url };
    res.writeHead(200, {}); res.end(reply(`log ${PAT} srv-token-0123456789abcdef`));
  };
  const req = (async function* () { yield Buffer.from(body.slice(0, 10)); yield Buffer.from(body.slice(10)); })();
  req.headers = { "x-runner-key": "k" }; req.method = "POST"; req.url = "/mcp";
  let out = null;
  await withRedaction(inner, r)(req, { writeHead: () => {}, end: (b) => { out = b; } });
  assert.deepEqual(seen, { body, h: "k", m: "POST", u: "/mcp" });
  assert.equal(JSON.parse(out).result.content[0].text, "log [redacted: github-token] [redacted: server secret]");
  // empty end() and Buffer bodies
  let ended = "unset";
  await withRedaction(async (_q, s) => s.end(), r)(Object.assign((async function* () {})(), { headers: {} }), { end: (b) => { ended = b; } });
  assert.equal(ended, undefined);
  await withRedaction(async (_q, s) => s.end(Buffer.from("x srv-token-0123456789abcdef")), r)(Object.assign((async function* () {})(), { headers: {} }), { end: (b) => { ended = b; } });
  assert.equal(ended, "x [redacted: server secret]");
});
