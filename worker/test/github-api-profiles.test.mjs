import test from "node:test";
import assert from "node:assert/strict";
import {
  parseApiCall, graphqlIsWrite, apiRuleMatches, effectOf, annotationsFor, normalizeProfile, toolVisible, checkCall, reposOf,
} from "../src/profiles.js";

test("github_api: effect comes from method / GraphQL operation", () => {
  assert.equal(effectOf("github_api", { path: "/repos/me/r/releases" }), "read");
  assert.equal(effectOf("github_api", { method: "head", path: "/repos/me/r" }), "read");
  assert.equal(effectOf("github_api", { method: "POST", path: "/repos/me/r/releases" }), "write");
  assert.equal(effectOf("github_api", { method: "PATCH", path: "/repos/me/r" }), "write");
  assert.equal(effectOf("github_api", { method: "PUT", path: "/repos/me/r/collaborators/x" }), "write");
  assert.equal(effectOf("github_api", { method: "DELETE", path: "/repos/me/r/hooks/1" }), "destructive");
  assert.equal(effectOf("github_api", { method: "POST", path: "/repos/me/r/transfer" }), "destructive");
  assert.equal(effectOf("github_api", { graphql: "query { viewer { login } }" }), "read");
  assert.equal(effectOf("github_api", { graphql: "{ viewer { login } }" }), "read");
  assert.equal(effectOf("github_api", { graphql: "mutation M { addStar(input:{starrableId:\"x\"}) { clientMutationId } }" }), "write");
  // bad / missing arguments are treated as writes (safe default; also what idempotency sees for the schema)
  assert.equal(effectOf("github_api", {}), "write");
  assert.equal(effectOf("github_api", { method: "TRACE", path: "/x" }), "write");
});

test("graphqlIsWrite ignores the word mutation inside strings and comments", () => {
  assert.equal(graphqlIsWrite('query { search(query:"mutation", type:ISSUE, first:1) { issueCount } }'), false);
  assert.equal(graphqlIsWrite("# mutation here\nquery { viewer { login } }"), false);
  assert.equal(graphqlIsWrite('query { a(x:"""mutation""") { b } }'), false);
  assert.equal(graphqlIsWrite("query A { x }\nmutation B { y }"), true);
  assert.equal(graphqlIsWrite("subscription { x }"), true);
  assert.equal(graphqlIsWrite("query { mutationCount }"), false);
});

test("parseApiCall: paths are validated and scoped", () => {
  const ok = parseApiCall({ path: "/repos/Me/R/releases?per_page=5" });
  assert.deepEqual([ok.scope, ok.owner, ok.repo, ok.path], ["repo", "Me", "R", "/repos/Me/R/releases"]);
  assert.equal(parseApiCall({ path: "/orgs/acme/repos" }).scope, "org");
  assert.equal(parseApiCall({ path: "/users/x" }).scope, "user");
  assert.equal(parseApiCall({ path: "/rate_limit" }).scope, "global");
  for (const path of ["repos/me/r", "https://evil.example/x", "/repos/me/r/../../x", "/repos/me/%2e%2e/x", "/repos/me/r/%2Fx",
    "/a//b", "/a b", "/a\\b", "/repos/me", "/x\u0000", 5, undefined]) {
    assert.ok(parseApiCall({ path }).error, String(path));
  }
  assert.ok(parseApiCall({ method: "GET", graphql: "{a}" }).error, "graphql + GET");
  assert.ok(parseApiCall({ graphql: "{a}", path: "/x" }).error, "graphql + path");
  assert.ok(parseApiCall({ graphql: "  " }).error);
  assert.equal(parseApiCall({ path: "/repos/me/r/" }).error, undefined, "trailing slash ok");
  for (const p of ["/graphql", "/graphql/", "/GraphQL?x=1"]) {
    assert.match(parseApiCall({ method: "POST", path: p }).error || "", /give graphql/, p);
  }
  assert.equal(parseApiCall({ path: "/graphql-x" }).error, undefined, "only the exact /graphql path");
});

test("github_api is visible to every tier, annotated as not read-only", () => {
  for (const tier of ["read-only", "read-write", "full"]) assert.equal(toolVisible(normalizeProfile({ tier }), "github_api"), true, tier);
  assert.equal(toolVisible(normalizeProfile({ tier: "full", deny_tools: ["github_api"] }), "github_api"), false);
  assert.equal(annotationsFor("github_api").readOnlyHint, false);
});

test("checkCall: tier decides per call", () => {
  const ro = normalizeProfile({ tier: "read-only" });
  assert.equal(checkCall(ro, "github_api", { path: "/repos/me/r/releases" }).ok, true);
  assert.equal(checkCall(ro, "github_api", { graphql: "{ viewer { login } }" }).ok, true);
  assert.equal(checkCall(ro, "github_api", { method: "POST", path: "/repos/me/r/releases" }).code, "tier_too_low");
  assert.equal(checkCall(ro, "github_api", { graphql: "mutation { x }" }).code, "tier_too_low");
  const rw = normalizeProfile({ tier: "read-write" });
  assert.equal(checkCall(rw, "github_api", { method: "POST", path: "/repos/me/r/releases" }).ok, true);
  assert.equal(checkCall(rw, "github_api", { method: "DELETE", path: "/repos/me/r/releases/1" }).code, "tier_too_low");
  assert.equal(checkCall(normalizeProfile({ tier: "full" }), "github_api", { method: "DELETE", path: "/repos/me/r/releases/1" }).ok, true);
  assert.equal(checkCall(rw, "github_api", { path: "/repos/me/../x" }).code, "bad_arguments");
});

test("checkCall: API rules, repo lists and write branches", () => {
  const rules = normalizeProfile({ tier: "full", api_rules: ["GET *", "POST /repos/me/*/releases*", "GRAPHQL query"] });
  assert.equal(checkCall(rules, "github_api", { path: "/anything" }).ok, true);
  assert.equal(checkCall(rules, "github_api", { method: "POST", path: "/repos/me/x/releases" }).ok, true);
  assert.equal(checkCall(rules, "github_api", { method: "POST", path: "/repos/me/x/hooks" }).code, "api_not_allowed");
  assert.equal(checkCall(rules, "github_api", { graphql: "{a}" }).ok, true);
  assert.equal(checkCall(rules, "github_api", { graphql: "mutation{a}" }).code, "api_not_allowed");

  const repos = normalizeProfile({ tier: "full", repos: ["me/a"] });
  assert.equal(checkCall(repos, "github_api", { path: "/repos/me/a/releases" }).ok, true);
  assert.equal(checkCall(repos, "github_api", { path: "/repos/me/b/releases" }).code, "repo_not_allowed");
  assert.equal(checkCall(repos, "github_api", { graphql: "{a}" }).code, "repo_not_allowed");
  assert.equal(checkCall(repos, "github_api", { method: "POST", path: "/gists" }).code, "repo_not_allowed");
  assert.equal(checkCall(repos, "github_api", { path: "/rate_limit" }).ok, true);
  assert.equal(checkCall(repos, "github_api", { path: "/orgs/me/repos" }).code, "repo_not_allowed");
  assert.deepEqual(reposOf("github_api", { path: "/repos/me/a/x" }), ["me/a"]);

  const br = normalizeProfile({ tier: "full", write_branches: ["dev"] });
  assert.equal(checkCall(br, "github_api", { path: "/repos/me/a/branches" }).ok, true);
  assert.equal(checkCall(br, "github_api", { method: "POST", path: "/repos/me/a/merges" }).code, "branch_not_allowed");
});

test("apiRuleMatches: method and path globs", () => {
  assert.equal(apiRuleMatches(["* /repos/me/*"], { method: "DELETE", path: "/repos/me/x" }), true);
  assert.equal(apiRuleMatches(["GET /repos/*"], { method: "POST", path: "/repos/me/x" }), false);
  assert.equal(apiRuleMatches(["garbage"], { method: "GET", path: "/x" }), false);
});
