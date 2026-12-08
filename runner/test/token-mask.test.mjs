// #184: every App installation token the runner mints is registered as an Actions mask, whole value, any length
// (stateless ghs_<APPID>_<JWT> tokens are ~520 characters with two dots).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeTokenPool, maskInActions } from "../token-pool.mjs";

const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
const seg = (n) => Buffer.from("x".repeat(n)).toString("base64url");
const STATELESS = `ghs_2631649_${seg(30)}.${seg(300)}.${seg(80)}`; // fake, shaped like GitHub's description
const J = (status, body) => new Response(JSON.stringify(body), { status });

function fakeGitHub(token) {
  return async (url) => {
    const u = String(url).replace("https://api.github.com", "");
    if (u.startsWith("/app/installations?")) return J(200, [{ id: 77, account: { login: "alice" } }]);
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(u)) return J(201, { token, expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (u === "/rate_limit") return J(200, { resources: { core: { limit: 5000, remaining: 5000, reset: Math.floor(Date.now() / 1000) + 1800 } } });
    if (u === "/user") return J(200, { login: "alice" });
    return J(200, {});
  };
}

test("fake stateless token has GitHub's shape: ghs_ prefix, two dots, longer than 400 characters", () => {
  assert.ok(STATELESS.startsWith("ghs_") && STATELESS.split(".").length === 3 && STATELESS.length > 400);
});

test("minting an App token hands the WHOLE token to the mask hook", async () => {
  const masked = [];
  const pool = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: fakeGitHub(STATELESS),
    env: { ALLOWED_OWNERS: "alice" }, mask: (t) => masked.push(t) });
  await pool.init();
  assert.deepEqual(masked, [STATELESS]);
});

test("a throwing mask hook never stops minting", async () => {
  const pool = makeTokenPool({ primary: "P", appId: "999", appKey: PEM, fetchImpl: fakeGitHub(STATELESS),
    env: { ALLOWED_OWNERS: "alice" }, mask: () => { throw new Error("boom"); } });
  await pool.init();
  const app = pool.stats().sources.find((s) => s.name === "app");
  assert.equal(app.enabled, true);
  assert.equal(app.token_format.kind, "stateless");
});

test("maskInActions writes ::add-mask:: only inside GitHub Actions, full value, one line", () => {
  const out = [];
  const w = (s) => out.push(s);
  assert.equal(maskInActions(STATELESS, { GITHUB_ACTIONS: "true" }, w), true);
  assert.deepEqual(out, [`::add-mask::${STATELESS}\n`]);
  assert.equal(maskInActions(STATELESS, {}, w), false, "not in Actions: nothing printed");
  assert.equal(maskInActions("short", { GITHUB_ACTIONS: "true" }, w), false);
  assert.equal(maskInActions("ghs_a\nb_line_break_token", { GITHUB_ACTIONS: "true" }, w), false, "never a multi-line command");
  assert.equal(out.length, 1);
});
