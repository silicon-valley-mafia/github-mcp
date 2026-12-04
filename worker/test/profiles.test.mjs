import test from "node:test";
import assert from "node:assert/strict";
import {
  baseEffect, effectOf, annotationsFor, titleFor, normalizeProfile, glob, toolVisible, filterTools, checkCall,
  keyId, loadProfiles, profileFor, seedExistingKeys, rateOk, _resetRate,
} from "../src/profiles.js";

function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}

test("classification: reads, writes, destructive, unknown = write", () => {
  for (const t of ["get_me", "list_branches", "search_code", "issue_read", "read_file_any_size", "grep_repo", "server_info"]) assert.equal(baseEffect(t), "read", t);
  for (const t of ["create_branch", "commit_files", "append_text", "issue_write", "push_files", "something_new"]) assert.equal(baseEffect(t), "write", t);
  for (const t of ["delete_file", "delete_branch", "delete_repository", "merge_pull_request", "remove_automation_from_group"]) assert.equal(baseEffect(t), "destructive", t);
});

test("arguments can upgrade a write to destructive", () => {
  assert.equal(effectOf("update_ref", { force: true }), "destructive");
  assert.equal(effectOf("update_ref", {}), "write");
  assert.equal(effectOf("copy_path", { move: true }), "destructive");
  assert.equal(effectOf("commit_files", { files: [{ path: "a", text: "x" }, { path: "b", delete: true }] }), "destructive");
  assert.equal(effectOf("label_write", { method: "delete" }), "destructive");
  assert.equal(effectOf("label_write", { method: "create" }), "write");
});

test("annotations follow the classification", () => {
  assert.deepEqual(annotationsFor("get_me"), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.equal(annotationsFor("commit_files").idempotentHint, false);
  assert.equal(annotationsFor("delete_branch").idempotentHint, false);
  assert.equal(annotationsFor("delete_branch").destructiveHint, true);
});

test("default profile is read-only; tiers gate effects with a reason naming the setting", () => {
  const p = normalizeProfile({});
  assert.equal(p.tier, "read-only");
  assert.equal(checkCall(p, "get_me").ok, true);
  const r = checkCall(p, "commit_files", { owner: "o", repo: "r", branch: "main", files: [] });
  assert.equal(r.ok, false); assert.equal(r.code, "tier_too_low"); assert.match(r.reason, /read-write/);
  const rw = normalizeProfile({ tier: "read-write" });
  assert.equal(checkCall(rw, "commit_files", { files: [{ path: "a" }] }).ok, true);
  const d = checkCall(rw, "delete_branch", { owner: "o", repo: "r", branch: "x" });
  assert.equal(d.ok, false); assert.match(d.reason, /full/);
  assert.equal(checkCall(normalizeProfile({ tier: "full" }), "delete_branch", {}).ok, true);
});

test("allow / deny lists, repos, write branches, protected paths, disabled, expiry", () => {
  const p = normalizeProfile({ tier: "full", deny_tools: ["delete_*"], repos: ["me/agent-*", "me/sandbox"], write_branches: ["agent/*"], deny_paths: [".github/*", "*.key"] });
  assert.equal(checkCall(p, "delete_branch", {}).code, "tool_denied");
  assert.equal(checkCall(p, "get_file_contents", { owner: "me", repo: "other" }).code, "repo_not_allowed");
  assert.equal(checkCall(p, "get_file_contents", { owner: "me", repo: "agent-webchat" }).ok, true);
  assert.equal(checkCall(p, "commit_files", { owner: "me", repo: "sandbox", branch: "main", files: [] }).code, "branch_not_allowed");
  assert.equal(checkCall(p, "commit_files", { owner: "me", repo: "sandbox", branch: "agent/x", files: [{ path: "a.txt" }] }).ok, true);
  assert.equal(checkCall(p, "commit_files", { owner: "me", repo: "sandbox", branch: "agent/x", files: [{ path: "secret.key" }] }).code, "path_denied");
  // reads are not limited by write branches / protected paths
  assert.equal(checkCall(p, "read_file_any_size", { owner: "me", repo: "sandbox", ref: "main", path: ".github/x" }).ok, true);
  const allow = normalizeProfile({ tier: "full", allow_tools: ["get_*"] });
  assert.equal(checkCall(allow, "list_branches", {}).code, "tool_not_allowed");
  assert.equal(checkCall(normalizeProfile({ tier: "full", enabled: false }), "get_me").code, "connection_disabled");
  assert.equal(checkCall(normalizeProfile({ tier: "full", expires_at: "2026-01-01T00:00:00Z" }), "get_me", {}, Date.parse("2026-02-01")).code, "connection_expired");
});

test("tools/list is filtered and annotated per profile", () => {
  const tools = [{ name: "get_me" }, { name: "commit_files" }, { name: "delete_branch" }, { name: "get_x", annotations: { title: "X" } }];
  assert.deepEqual(filterTools(normalizeProfile({}), tools).map((t) => t.name), ["get_me", "get_x"]);
  assert.deepEqual(filterTools(normalizeProfile({ tier: "read-write" }), tools).map((t) => t.name), ["get_me", "commit_files", "get_x"]);
  const all = filterTools(normalizeProfile({ tier: "full" }), tools);
  assert.equal(all.length, 4);
  assert.equal(all[3].annotations.title, "X");
  assert.equal(all[3].title, "X", "a server-given title is kept, also as the tool's top-level title");
  assert.equal(all[3].annotations.readOnlyHint, true);
  // ours get a generated title in both places (MCP 2025-06-18 Tool.title; older clients read annotations.title)
  assert.equal(all[0].title, "Get me"); assert.equal(all[0].annotations.title, "Get me");
  assert.equal(all[1].annotations.idempotentHint, false);
  // official hints win over ours
  const off = filterTools(normalizeProfile({ tier: "full" }), [{ name: "get_y", title: "Y tool", annotations: { idempotentHint: false, readOnlyHint: true } }])[0];
  assert.equal(off.title, "Y tool"); assert.equal(off.annotations.title, "Y tool"); assert.equal(off.annotations.idempotentHint, false);
});

test("titleFor: words, acronyms, first word capitalised", () => {
  assert.equal(titleFor("read_file_any_size"), "Read file any size");
  assert.equal(titleFor("github_api"), "GitHub API");
  assert.equal(titleFor("gh_run"), "gh CLI run");
  assert.equal(titleFor("read_pull_requests"), "Read pull requests");
  assert.equal(titleFor("wait_for_checks"), "Wait for checks");
  assert.equal(titleFor("undo_commit"), "Undo commit");
  assert.equal(titleFor(""), "");
  assert.equal(toolVisible(normalizeProfile({ tier: "full", deny_tools: ["commit_*"] }), "commit_files"), false);
});

test("glob is anchored, case-insensitive, escapes regex characters", () => {
  assert.equal(glob("a.b", "aXb"), false);
  assert.equal(glob("Me/*", "me/repo"), true);
  assert.equal(glob("main", "main2"), false);
});

test("connection id is a short stable hash, never the key", async () => {
  const id = await keyId("a-very-secret-client-key-123");
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(id, await keyId("a-very-secret-client-key-123"));
  assert.notEqual(id, await keyId("another-very-secret-key-1234"));
});

test("existing keys are seeded full exactly once; new keys fall back to read-only (or DEFAULT_TIER)", async () => {
  const env = { STATE: kv() };
  const r1 = await seedExistingKeys(env, ["k1-aaaaaaaaaaaaaaaa", "k2-bbbbbbbbbbbbbbbb"]);
  assert.equal(r1.seeded, true);
  const data = await loadProfiles(env);
  assert.equal(profileFor(data, await keyId("k1-aaaaaaaaaaaaaaaa")).tier, "full");
  assert.equal(profileFor(data, await keyId("new-cccccccccccccccc")).tier, "read-only");
  assert.equal(profileFor(data, await keyId("new-cccccccccccccccc"), { DEFAULT_TIER: "read-write" }).tier, "read-write");
  const r2 = await seedExistingKeys(env, ["k3-dddddddddddddddd"]);
  assert.equal(r2.seeded, false);
  assert.equal(profileFor(await loadProfiles(env), await keyId("k3-dddddddddddddddd")).tier, "read-only");
});

test("calls-per-minute limit", () => {
  _resetRate();
  const t = 1_000_000;
  assert.equal(rateOk("c", 2, t), true);
  assert.equal(rateOk("c", 2, t + 1), true);
  assert.equal(rateOk("c", 2, t + 2), false);
  assert.equal(rateOk("c", 2, t + 60_001), true);
  assert.equal(rateOk("c", null, t), true);
});
