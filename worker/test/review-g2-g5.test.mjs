// Security review G1 (Worker side), G2-G5 (2026-12-13): each case was accepted before the fix.
import test from "node:test";
import assert from "node:assert/strict";
import { graphqlIsWrite, checkCall, normalizeProfile, parseGhCall, effectOf, toolVisible } from "../src/profiles.js";

const ro = normalizeProfile({ tier: "read-only" });
const rw = normalizeProfile({ tier: "read-write" });

test("G1: git_run that changes the session needs a write level; looking stays a read", () => {
  // (log --output=... is refused by the runner itself: runner/test/review-g1.test.mjs)
  for (const args of [["add", "-A"], ["commit", "-m", "x"], ["rebase", "--exe", "id", "HEAD~1"], ["branch", "new"]]) {
    assert.equal(checkCall(ro, "git_run", { session_id: "x", args }).code, "tier_too_low", args.join(" "));
    assert.equal(checkCall(rw, "git_run", { session_id: "x", args }).ok, true, args.join(" "));
  }
  for (const args of [["status"], ["log", "--oneline", "-5"], ["diff"], ["branch", "-r"], ["fetch", "origin", "main"]]) {
    assert.equal(checkCall(ro, "git_run", { session_id: "x", args }).ok, true, args.join(" "));
  }
  assert.equal(checkCall(ro, "git_session_write", { session_id: "x", files: [{ path: "a", text: "b" }] }).code, "tier_too_low");
  assert.equal(effectOf("git_run", {}), "write");
  assert.equal(toolVisible(ro, "git_run"), true);
});

test("G2: a mutation hidden by quotes in comments, \\r comment ends or open strings counts as a write", () => {
  assert.equal(graphqlIsWrite('# "\nmutation { deleteRef(input:{refId:"x"}) { clientMutationId } }\n# "'), true);
  assert.equal(graphqlIsWrite("#\rmutation { a }"), true);
  assert.equal(graphqlIsWrite('query { a(x: "unterminated) }\nmutation { b }'), true, "open string fails closed");
  assert.equal(graphqlIsWrite('query { a(x: """open) }'), true);
  assert.equal(graphqlIsWrite('query { a(x: "ab\\\nmutation { b }") }'), true);
  assert.equal(checkCall(ro, "github_api", { graphql: '# "\nmutation { a }\n# "' }).code, "tier_too_low");
  // still reads
  assert.equal(graphqlIsWrite('query { a(x: "mutation \\" here") } # mutation'), false);
  assert.equal(graphqlIsWrite('query { a(x: """mutation\n\\""" more""") }'), false);
  assert.equal(graphqlIsWrite("{ viewer { login } }"), false);
});

test("G3: -R / --repo / --hostname / --web can't hide as the value of a text option", () => {
  const base = { owner: "me", repo: "pub" };
  for (const args of [["pr", "comment", "1", "--body", "--body", "-R", "other/private"], ["pr", "comment", "1", "--body", "-R", "other/private"],
    ["pr", "comment", "1", "--body", "--repo=other/private"], ["pr", "comment", "1", "--jq", "-Rother/private"],
    ["pr", "comment", "1", "-b", "-b", "--hostname", "evil"], ["pr", "view", "1", "-q", "-q", "--web"]]) {
    assert.ok(parseGhCall({ ...base, args }).error, args.join(" "));
    assert.equal(checkCall(normalizeProfile({ tier: "full", repos: ["me/pub"] }), "gh_run", { ...base, args }).code, "bad_arguments", args.join(" "));
  }
  // secret scope options hidden behind a used-up text value
  assert.ok(parseGhCall({ ...base, args: ["variable", "set", "X", "--body", "--body", "--org", "o"] }).error);
  // normal text still works
  assert.equal(parseGhCall({ ...base, args: ["pr", "comment", "1", "--body", "see https://example.com -- ok"] }).effect, "write");
  assert.equal(parseGhCall({ ...base, args: ["issue", "create", "-t", "title", "-b", "--not an option"] }).effect, "write");
});

test("G4: a repo-limited connection can't read other repositories by id, search or account-wide tools", () => {
  const p = normalizeProfile({ tier: "full", repos: ["me/pub"] });
  for (const path of ["/repositories/123/contents/README.md", "/repositories/123", "/gists", "/notifications"]) {
    assert.equal(checkCall(p, "github_api", { path }).code, "repo_not_allowed", path);
  }
  assert.equal(checkCall(p, "github_api", { path: "/search/code?q=repo:other/private+token" }).code, "repo_not_allowed");
  assert.equal(checkCall(p, "github_api", { path: "/search/code", query: { q: "token" } }).code, "repo_not_allowed");
  assert.equal(checkCall(p, "github_api", { path: "/search/code?q=repo:me/pub+token" }).ok, true);
  assert.equal(checkCall(p, "search_code", { query: "repo:other/private token" }).code, "repo_not_allowed");
  assert.equal(checkCall(p, "search_code", { query: "repo:me/pub (repo:other/private) token" }).code, "repo_not_allowed");
  assert.equal(checkCall(p, "search_code", { query: "token" }).code, "repo_not_allowed");
  assert.equal(checkCall(p, "search_code", { query: "repo:me/pub token" }).ok, true);
  for (const t of ["list_notifications", "list_gists", "create_gist"]) assert.equal(checkCall(p, t, {}).code, "repo_not_allowed", t);
  assert.equal(checkCall(p, "list_gists", { owner: "me", repo: "pub" }).code, "repo_not_allowed");
  assert.equal(checkCall(p, "list_notifications", { owner: "me", repo: "pub" }).ok, true);
  // without a repo list nothing changes
  assert.equal(checkCall(normalizeProfile({ tier: "full" }), "github_api", { path: "/repositories/123" }).ok, true);
  assert.equal(checkCall(normalizeProfile({ tier: "full" }), "search_code", { query: "token" }).ok, true);
});

test("G5: protected paths can't be bypassed by github_api, .., %xx or tools that change unnamed files", () => {
  const p = normalizeProfile({ tier: "full", deny_paths: ["secret/*"] });
  assert.equal(checkCall(p, "github_api", { method: "PUT", path: "/repos/me/pub/contents/secret/x", body: { message: "m", content: "" } }).code, "path_denied");
  assert.equal(checkCall(p, "github_api", { method: "PUT", path: "/repos/me/pub/contents/SECRET/x", body: {} }).code, "path_denied");
  assert.equal(checkCall(p, "github_api", { method: "PUT", path: "/repos/me/pub/contents/secr%65t/x", body: {} }).code, "path_denied");
  assert.equal(checkCall(p, "create_or_update_file", { owner: "me", repo: "pub", path: "a/../secret/x", branch: "main" }).code, "path_denied");
  assert.equal(checkCall(p, "create_or_update_file", { owner: "me", repo: "pub", path: "./a/./../secret/x", branch: "main" }).code, "path_denied");
  assert.equal(checkCall(p, "create_or_update_file", { owner: "me", repo: "pub", path: "secr%65t/x", branch: "main" }).code, "path_denied");
  for (const t of ["update_ref", "undo_commit", "merge_pull_request", "update_pull_request_branch"]) {
    assert.equal(checkCall(p, t, { owner: "me", repo: "pub", branch: "main", ref: "main", sha: "a".repeat(40), pullNumber: 1 }).code, "path_denied", t);
  }
  for (const path of ["/repos/me/pub/git/refs/heads/main", "/repos/me/pub/merges", "/repos/me/pub/pulls/1/merge", "/repos/me/pub/pulls/1/update-branch"]) {
    assert.equal(checkCall(p, "github_api", { method: "PUT", path, body: {} }).code, "path_denied", path);
  }
  assert.equal(checkCall(p, "gh_run", { owner: "me", repo: "pub", args: ["pr", "merge", "1"] }).code, "path_denied");
  // allowed paths and reads still pass
  assert.equal(checkCall(p, "github_api", { method: "PUT", path: "/repos/me/pub/contents/docs/a.md", body: {} }).ok, true);
  assert.equal(checkCall(p, "github_api", { path: "/repos/me/pub/contents/secret/x" }).ok, true, "reads are not limited by protected paths");
  assert.equal(checkCall(p, "create_or_update_file", { owner: "me", repo: "pub", path: "docs/../docs/a.md", branch: "main" }).ok, true);
  assert.equal(checkCall(normalizeProfile({ tier: "full" }), "update_ref", { owner: "me", repo: "pub", ref: "main", sha: "a".repeat(40) }).ok, true);
});
