// Owner decisions 2026-12-14 on the agent review: G6 (docs-regen runs branch code without secrets).
// (All-protocol-versions rule: worker/test/protocol.test.mjs.)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("G6 docs-regen: branch scripts run in a job with no secrets; the job with MCP_GH_PAT runs no branch code", () => {
  const y = fs.readFileSync(new URL("../../.github/workflows/docs-regen.yml", import.meta.url), "utf8");
  const gen = y.slice(y.indexOf("\n  generate:"), y.indexOf("\n  commit:"));
  const commit = y.slice(y.indexOf("\n  commit:"));
  assert.ok(gen.length > 100 && commit.length > 100, "two jobs");
  assert.doesNotMatch(gen, /secrets\./, "generate job has no secrets");
  assert.doesNotMatch(gen, /environment:/, "generate job has no environment (environment secrets)");
  assert.match(gen, /persist-credentials: false/);
  assert.match(gen, /node scripts\/gen-tools-doc\.mjs/);
  assert.doesNotMatch(commit, /\bnode\b|npm |npx |scripts\//, "commit job runs no repository script");
  assert.match(commit, /secrets\.MCP_GH_PAT/);
  assert.match(commit, /git rev-parse HEAD\)" = "\$WANT"/, "branch must not have moved");
  assert.match(commit, /only docs\/ allowed/, "patch paths checked before git apply");
  assert.ok(commit.indexOf("git apply --numstat") < commit.indexOf("git apply --index"), "checked before applied");
});
