// #153: GitHub App installation tokens are now stateless ghs_<APPID>_<JWT> (~520 characters). The runner must treat
// them as opaque: shape redaction removes the WHOLE token, own-secret redaction (and its git basic form) still works,
// and server_info reports the format without the token.
import test from "node:test";
import assert from "node:assert/strict";
import { makeRedactor, PATTERNS } from "../redact.mjs";
import { tokenFormat } from "../token-pool.mjs";

const b64u = (n, c) => Array.from({ length: n }, (_, i) => c[i % c.length]).join("");
const ALPHA = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_";
// header.payload.signature, ending in "-" on purpose (no \b after it)
const JWT = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9." + b64u(330, ALPHA) + "." + b64u(141, ALPHA) + "-";
const STATELESS = "ghs_2631649_" + JWT;
const CLASSIC = "ghs_" + "Q".repeat(36);
const env = (o = {}) => ({ ...o });

test("fake token looks like GitHub's description: ghs_ prefix, ~520 chars, two dots", () => {
  assert.ok(STATELESS.length > 500 && STATELESS.length < 560, String(STATELESS.length));
  assert.equal((STATELESS.match(/\./g) || []).length, 2);
});

test("shape redaction removes the whole stateless token, nothing of it is left", () => {
  const red = makeRedactor({ env: env({ REDACT_PATTERNS: "on" }) });
  for (const wrap of [(t) => `token ${t} end`, (t) => `Authorization: token ${t}`, (t) => `"${t}"`, (t) => `x=${t}.`, (t) => `${t}`]) {
    const out = red.redact(wrap(STATELESS), "get_job_logs");
    assert.ok(out.includes("[redacted: github-token]"), out.slice(0, 80));
    for (const piece of [JWT.slice(0, 20), JWT.slice(200, 230), JWT.slice(-25), "2631649_eyJ"]) assert.ok(!out.includes(piece), `leaked ${piece}`);
  }
  // JSON stays valid when the token sits in a JSON string
  const json = JSON.stringify({ result: { content: [{ type: "text", text: `log ${STATELESS} done` }] } });
  const out = red.redact(json, "get_job_logs");
  assert.equal(JSON.parse(out).result.content[0].text, "log [redacted: github-token] done");
  // a user-to-server token in the same form (announced) too; the classic form still works
  assert.equal(red.redact(`a ${"ghu_12_" + JWT} b`, "get_job_logs"), "a [redacted: github-token] b");
  assert.equal(red.redact(`a ${CLASSIC} b`, "get_job_logs"), "a [redacted: github-token] b");
});

test("near-misses stay: other prefixes, short values", () => {
  for (const x of ["ghx_12_" + JWT, "ghs_short.a.b", "ghs_" + "a".repeat(20)]) {
    assert.ok(!PATTERNS.some(([, re]) => new RegExp(re.source).test(`a ${x} b`)), `should not match ${x.slice(0, 20)}`);
  }
});

test("own-secret redaction: the live stateless app token and its git basic form, in every tool, even with patterns off", () => {
  const red = makeRedactor({ env: env({ REDACT_PATTERNS: "off" }), extraSecrets: () => [STATELESS] });
  const basic = Buffer.from(`x-access-token:${STATELESS}`).toString("base64");
  assert.equal(red.redact(`t=${STATELESS}`, "read_file_any_size"), "t=[redacted: server secret]");
  assert.equal(red.redact(`AUTHORIZATION: basic ${basic}`, "gh_run"), "AUTHORIZATION: basic [redacted: server secret]");
});

test("tokenFormat: kind + length only, never the token", () => {
  assert.deepEqual(tokenFormat(STATELESS), { kind: "stateless", length: STATELESS.length });
  assert.deepEqual(tokenFormat(CLASSIC), { kind: "classic", length: 40 });
  assert.equal(tokenFormat(null), null);
  assert.equal(tokenFormat("a.b").kind, "unknown");
  assert.ok(!JSON.stringify(tokenFormat(STATELESS)).includes("ghs_"));
});
