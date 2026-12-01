// AUDIT_FLUSH_MS / AUDIT_LOG_DIR / AUDIT_LOG_BRANCH come from GitHub variables (unset = ""). Bad values must never
// cause a tight flush loop or a write outside the audit folder.
import test from "node:test";
import assert from "node:assert/strict";
import { auditSettings, AUDIT_DEFAULTS } from "../audit.mjs";

test("unset variables (empty strings) give the defaults", () => {
  assert.deepEqual(auditSettings({ AUDIT_FLUSH_MS: "", AUDIT_LOG_DIR: "", AUDIT_LOG_BRANCH: "" }), AUDIT_DEFAULTS);
  assert.deepEqual(auditSettings({}), AUDIT_DEFAULTS);
});

test("flush interval: 5 s .. 1 h accepted, anything else -> 30 s", () => {
  assert.equal(auditSettings({ AUDIT_FLUSH_MS: "300000" }).flushMs, 300000);
  assert.equal(auditSettings({ AUDIT_FLUSH_MS: " 5000 " }).flushMs, 5000);
  for (const bad of ["abc", "0", "-1", "4999", "3600001", "1e9", "NaN", "Infinity"]) assert.equal(auditSettings({ AUDIT_FLUSH_MS: bad }).flushMs, 30000, bad);
});

test("folder: plain relative paths only", () => {
  assert.equal(auditSettings({ AUDIT_LOG_DIR: "logs/mcp" }).dir, "logs/mcp");
  assert.equal(auditSettings({ AUDIT_LOG_DIR: "/logs/mcp/" }).dir, "logs/mcp");
  for (const bad of ["../x", "a/../b", "a//b", ".", "a b", "a\nb", "x/./y"]) assert.equal(auditSettings({ AUDIT_LOG_DIR: bad }).dir, "github-mcp-audit", JSON.stringify(bad));
});

test("branch: sane names only, else the repo's default branch", () => {
  assert.equal(auditSettings({ AUDIT_LOG_BRANCH: "audit/log" }).branch, "audit/log");
  for (const bad of ["a..b", "/x", "x/", "a b", "x.lock", "a~b"]) assert.equal(auditSettings({ AUDIT_LOG_BRANCH: bad }).branch, "", bad);
});
