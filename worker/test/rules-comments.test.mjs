// 2026-12-11 (owner): comment lines in the per-repository token rules - accepted, and kept on the admin page.
import test from "node:test";
import assert from "node:assert/strict";
import { parseRepoRules, ruleText } from "../src/token-rules.js";
import { extraAdmin, rulesTextOf } from "../src/extra-tokens.js";

const kv = () => { const m = new Map(); return { async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };

test("parser: whole-line and trailing # comments are ignored", () => {
  const p = parseRepoRules("# my repos\nme/a = reserve   # bot commits here\n\n  # spare\nme/b* = main only #note");
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.rules.map(ruleText), ["me/a = reserve", "me/b* = main only"]);
});

test("admin save keeps the text as typed, comments included; a reload shows it again", async () => {
  const env = { STATE: kv() };
  const text = "# work repos use the bot\nme/a = reserve  # since Dec\n\n# friend\nme/b = main";
  const r = await extraAdmin(env, { action: "rules", rules: text });
  assert.equal(r.ok, true);
  assert.equal(r.repo_rules_text, text);
  assert.deepEqual(r.repo_rules.map(ruleText), ["me/a = reserve", "me/b = main"]);
  const again = await extraAdmin(env, { action: "nonsense" }).catch(() => null);
  void again;
  const { loadExtra, publicView } = await import("../src/extra-tokens.js");
  assert.equal(publicView(await loadExtra(env)).repo_rules_text, text);
});

test("raw text that no longer matches the rules falls back to the rules written out", () => {
  const d = { repo_rules: parseRepoRules("me/a = reserve").rules, repo_rules_raw: "# old\nme/z = main" };
  assert.equal(rulesTextOf(d), "me/a = reserve");
  assert.equal(rulesTextOf({ repo_rules: [], repo_rules_raw: "" }), "");
  assert.equal(rulesTextOf({ repo_rules: [], repo_rules_raw: "# nothing yet" }), "# nothing yet", "comments only = no rules");
});

test("very long text is refused", async () => {
  const r = await extraAdmin({ STATE: kv() }, { action: "rules", rules: "# x\n".repeat(6000) });
  assert.equal(r.status, 400);
});
