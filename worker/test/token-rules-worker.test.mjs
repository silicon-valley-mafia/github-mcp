// TODO #156 / #157: the Worker stores per-repository token rules and the internal-actions choice next to the extra
// tokens (KV "extra_tokens"), validates them, shows them to the admin page and sends them to the runner.
import test from "node:test";
import assert from "node:assert/strict";
import { extraAdmin, runnerTokens, publicView, loadExtra } from "../src/extra-tokens.js";

const kv = () => { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const envOf = () => ({ STATE: kv(), RUNNER_KEY: "r".repeat(32) });

test("rules: saved (text), normalised, shown as text, sent to the runner; version bumps", async () => {
  const env = envOf();
  const r = await extraAdmin(env, { action: "rules", rules: "Me/App = app\nme/* = main only\n# comment" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.repo_rules, [{ repo: "me/app", token: "reserve", only: false }, { repo: "me/*", token: "main", only: true }]);
  // 2026-12-11: shown as typed (comments kept); the rules themselves (above, and for the runner) stay normalised
  assert.equal(r.repo_rules_text, "Me/App = app\nme/* = main only\n# comment");
  const rt = await runnerTokens(env);
  assert.deepEqual(rt.repo_rules, r.repo_rules);
  assert.equal(rt.version, 1);
  const cleared = await extraAdmin(env, { action: "rules", rules: "" });
  assert.deepEqual(cleared.repo_rules, []);
  assert.equal((await runnerTokens(env)).version, 2, "the runner sees a new version");
});

test("rules: bad lines and unknown extra names are refused, nothing written; secret names via known", async () => {
  const env = envOf();
  for (const bad of ["me = main", "me/a = ", "me/a = main maybe"]) {
    const r = await extraAdmin(env, { action: "rules", rules: bad });
    assert.equal(r.status, 400, bad);
  }
  const u = await extraAdmin(env, { action: "rules", rules: "me/a = friend" });
  assert.equal(u.status, 400);
  assert.match(u.error, /no extra token named "friend"/);
  assert.equal(env.STATE.m.size, 0, "nothing written");
  const ok = await extraAdmin(env, { action: "rules", rules: "me/a = friend", known: ["friend"] });
  assert.equal(ok.ok, true, "a token from the secret EXTRA_GH_PATS (reported by the runner) is known");
});

test("internal: saved canonical, invalid refused, shown and sent; unknown action names both new ones", async () => {
  const env = envOf();
  const r = await extraAdmin(env, { action: "internal", value: "audit=reserve,labels=auto,guards=auto" });
  assert.equal(r.internal_token, "audit=reserve,labels=auto,guards=auto,polling=reserve,logs=reserve");
  assert.equal((await extraAdmin(env, { action: "internal", value: "audit=user,labels=user,guards=user,polling=user,logs=user" })).internal_token, "user");
  assert.equal((await extraAdmin(env, { action: "internal", value: "audit=auto,labels=auto,guards=auto,polling=reserve" })).internal_token, "");
  assert.equal((await extraAdmin(env, { action: "internal", value: "audit=auto,labels=auto,guards=auto,polling=auto,logs=auto" })).internal_token, "auto", "#164: all auto is stored as such");
  const bad = await extraAdmin(env, { action: "internal", value: "backups=reserve" });
  assert.equal(bad.status, 400);
  await extraAdmin(env, { action: "internal", value: "reserve" });
  assert.equal((await runnerTokens(env)).internal_token, "reserve");
  assert.equal(publicView(await loadExtra(env)).internal_token, "reserve");
  assert.match((await extraAdmin(env, { action: "nope" })).error, /rules or internal/);
});

test("stored junk is cleaned on load (bad rules dropped, bad internal value = auto)", async () => {
  const env = envOf();
  await env.STATE.put("extra_tokens", JSON.stringify({ version: 4, tokens: [], repo_rules: [{ repo: "me/a", token: "main" }, { repo: "bad", token: "main" }], internal_token: "nonsense" }));
  const d = await loadExtra(env);
  assert.deepEqual(d.repo_rules, [{ repo: "me/a", token: "main", only: false }]);
  assert.equal(d.internal_token, "");
});
