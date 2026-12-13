import test from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { extraAdmin, runnerTokens, loadExtra, publicView, saveRunnerStatus, loadRunnerStatus } from "../src/extra-tokens.js";
import { normalizePem, appJwtWeb, validAppId } from "../src/app-key.js";

// 2026-12-13 (owner): add a GitHub App on the admin page like an extra PAT (App ID + private key).
const KEY = "runner-key-0123456789abcdef";
const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM1 = privateKey.export({ type: "pkcs1", format: "pem" }); // what GitHub hands out
const PEM8 = privateKey.export({ type: "pkcs8", format: "pem" });
const other = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
const kv = () => { const m = new Map(); return { m, get: async (k, t) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; };
const J = (status, body) => new Response(JSON.stringify(body), { status });
const verify = (jwt) => {
  const [h, b, s] = jwt.split(".");
  return nodeCrypto.createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url"));
};
// Fake GitHub: accepts only a JWT signed by our key with iss 4242.
const gh = (installs = [{ id: 1, account: { login: "Friend" } }, { id: 2, account: { login: "acme" } }]) => async (url, init) => {
  const jwt = String(init.headers.authorization).replace("Bearer ", "");
  const ok = verify(jwt) && JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).iss === "4242";
  if (!ok) return J(401, { message: "A JSON web token could not be decoded" });
  if (String(url) === "https://api.github.com/app") return J(200, { slug: "friend-helper", name: "Friend helper", owner: { login: "friend" } });
  if (String(url).startsWith("https://api.github.com/app/installations")) return J(200, installs);
  return J(404, {});
};

test("app-key: PKCS#1 and PKCS#8 keys sign a JWT node can verify; escapes and junk handled", async () => {
  for (const pem of [PEM1, PEM8, PEM1.replace(/\n/g, "\\n"), "  \r\n" + PEM1.replace(/\n/g, "\r\n") + "  "]) {
    const jwt = await appJwtWeb("4242", pem, 1_800_000_000);
    assert.ok(verify(jwt), "signature verifies");
    const body = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
    assert.deepEqual(body, { iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: "4242" });
  }
  assert.equal(normalizePem("hello"), null);
  assert.equal(normalizePem("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"), null);
  assert.ok(validAppId("4242") && validAppId("Iv23liABCdef12") && !validAppId("12a") && !validAppId(""));
});

test("add_app: checked with GitHub, sealed, never shown; runner gets the key; remove works", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  const a = await extraAdmin(env, { action: "add_app", name: "Friend-App", app_id: "4242", private_key: PEM1, prefer: "this" }, { fetchImpl: gh() });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.deepEqual(a.added, { name: "friend-app", account: "friend-helper[bot]", expires: "never", installs: 2, installations: ["Friend", "acme"] });
  const t = a.tokens[0];
  assert.equal(t.kind, "app"); assert.equal(t.app_id, "4242"); assert.equal(t.hint, "App friend-helper"); assert.equal(t.prefer, "this");
  assert.equal(t.app_owner, "friend"); assert.equal(t.installs, 2);
  const body = PEM1.split("\n")[1];
  assert.ok(!JSON.stringify(a).includes(body), "the page never gets the key");
  assert.ok(![...env.STATE.m.values()].join("").includes(body), "KV holds no plain key");
  assert.ok(!JSON.stringify(publicView(await loadExtra(env))).includes(body));
  const r = await runnerTokens(env);
  assert.equal(r.tokens.length, 1);
  assert.equal(r.tokens[0].kind, "app"); assert.equal(r.tokens[0].app_id, "4242"); assert.equal(r.tokens[0].prefer, "this");
  assert.ok(r.tokens[0].key.includes(body) && r.tokens[0].key.startsWith("-----BEGIN RSA PRIVATE KEY-----"));
  assert.equal(r.tokens[0].token, undefined);
  // same App twice / same name / limits
  assert.equal((await extraAdmin(env, { action: "add_app", name: "again", app_id: "4242", private_key: PEM1 }, { fetchImpl: gh() })).status, 409);
  assert.equal((await extraAdmin(env, { action: "add_app", name: "friend-app", app_id: "4242", private_key: PEM1 }, { fetchImpl: gh() })).status, 409);
  // the rule editor knows the App name
  assert.equal((await extraAdmin(env, { action: "rules", rules: "friend/* = friend-app only" })).ok, true);
  assert.equal((await extraAdmin(env, { action: "prefer", name: "friend-app", prefer: "mine" })).tokens[0].prefer, "mine");
  assert.equal((await extraAdmin(env, { action: "remove", name: "friend-app" })).tokens.length, 0);
});

test("add_app refusals: bad name / App ID / key, wrong key for the App, non-PEM text", async () => {
  const env = { STATE: kv(), RUNNER_KEY: KEY };
  const f = { fetchImpl: gh() };
  assert.match((await extraAdmin(env, { action: "add_app", name: "main", app_id: "4242", private_key: PEM1 }, f)).error, /name/);
  assert.match((await extraAdmin(env, { action: "add_app", name: "a", app_id: "x1", private_key: PEM1 }, f)).error, /App ID/);
  assert.match((await extraAdmin(env, { action: "add_app", name: "a", app_id: "4242", private_key: "ghp_" + "A".repeat(36) }, f)).error, /private key/);
  assert.match((await extraAdmin(env, { action: "add_app", name: "a", app_id: "4242", private_key: other }, f)).error, /rejected/);
  assert.match((await extraAdmin(env, { action: "add_app", name: "a", app_id: "4243", private_key: PEM1 }, f)).error, /rejected/);
  assert.match((await extraAdmin(env, { action: "add_app", name: "a", app_id: "4242", private_key: "x".repeat(10001) }, f)).error, /10,000/);
  assert.match((await extraAdmin(env, { action: "add_app", name: "a", app_id: "4242", private_key: PEM1, prefer: "both" }, f)).error, /prefer/);
  assert.equal((await loadExtra(env)).tokens.length, 0);
});

test("runner status keeps kind + installs for App rows", async () => {
  const env = { STATE: kv() };
  await saveRunnerStatus(env, { tokens: [{ name: "friend-app", source: "admin", enabled: true, account: "friend-helper[bot]", repos: 3, kind: "app", installs: 2 },
    { name: "pat", source: "admin", enabled: true, account: "x", repos: 1 }] });
  const s = await loadRunnerStatus(env);
  assert.equal(s.tokens[0].kind, "app"); assert.equal(s.tokens[0].installs, 2);
  assert.equal(s.tokens[1].kind, undefined);
});
