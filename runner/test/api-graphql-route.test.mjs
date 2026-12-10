// 2026-12-11: github_api GraphQL calls route by repo (explicit argument or variables owner + name), so a query about
// another account's repo (connect App / extra token) does not go out with the main token.
import test from "node:test";
import assert from "node:assert/strict";
import { makeGithubApi, graphqlRoute, joinRepoArgs, GITHUB_API_TOOL } from "../github-api.mjs";

const ENV = { ALLOWED_OWNERS: "me,friend" };
function fake() {
  const calls = [];
  const gh = async (method, url, body, opts) => { calls.push({ method, url, body, opts }); return { status: 200, data: { data: { ok: true } } }; };
  return { gh, calls };
}

test("schema has repo", () => {
  assert.equal(GITHUB_API_TOOL.inputSchema.properties.repo.type, "string");
});

test("graphqlRoute: explicit, from variables, none", () => {
  assert.equal(graphqlRoute({ repo: "friend/x" }, ENV), "friend/x");
  assert.equal(graphqlRoute({ variables: { owner: "friend", name: "x" } }, ENV), "friend/x");
  assert.equal(graphqlRoute({ variables: { owner: "Friend", repo: "x" } }, ENV), "Friend/x");
  assert.equal(graphqlRoute({ variables: { owner: "stranger", name: "x" } }, ENV), null);
  assert.equal(graphqlRoute({ variables: { owner: "friend" } }, ENV), null);
  assert.equal(graphqlRoute({ variables: { owner: "friend", name: "a/b" } }, ENV), null);
  assert.equal(graphqlRoute({}, ENV), null);
});

test("github_api graphql passes the route to gh; none when nothing names a repo", async () => {
  const { gh, calls } = fake();
  const api = makeGithubApi({ gh, env: ENV }).tools.github_api;
  await api({ graphql: "query { viewer { login } }" });
  assert.equal(calls[0].opts.repo, undefined);
  await api({ graphql: "query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ id } }", variables: { owner: "friend", name: "x" } });
  assert.equal(calls[1].opts.repo, "friend/x");
  await api({ graphql: "query { repository(owner:\"friend\",name:\"y\"){ id } }", repo: "friend/y" });
  assert.equal(calls[2].opts.repo, "friend/y");
});

test("repo argument refused: REST path, bad shape, owner not allowed - nothing sent", async () => {
  const { gh, calls } = fake();
  const api = makeGithubApi({ gh, env: ENV }).tools.github_api;
  await assert.rejects(api({ path: "/repos/me/r", repo: "me/r" }), /repo works with graphql only/);
  await assert.rejects(api({ graphql: "query { viewer { login } }", repo: "nope" }), /repo must be OWNER\/REPO/);
  await assert.rejects(api({ graphql: "query { viewer { login } }", repo: "stranger/x" }), /not allowed/);
  assert.equal(calls.length, 0);
});

// Live 2026-12-11: the Worker split repo "o/r" into owner + repo and github_api refused "unknown argument owner".
test("owner + repo (Worker split form) is joined back and routes; owner alone is refused", async () => {
  const { gh, calls } = fake();
  const api = makeGithubApi({ gh, env: ENV }).tools.github_api;
  await api({ graphql: "query { viewer { login } }", owner: "friend", repo: "x" });
  assert.equal(calls[0].opts.repo, "friend/x");
  await assert.rejects(api({ graphql: "query { viewer { login } }", owner: "stranger", repo: "x" }), /not allowed/);
  await assert.rejects(api({ graphql: "query { viewer { login } }", owner: "friend" }), /owner works only together with repo/);
  await assert.rejects(api({ path: "/repos/me/r", owner: "me", repo: "r" }), /repo works with graphql only/);
  assert.equal(calls.length, 1);
  assert.deepEqual(joinRepoArgs({ owner: "a", repo: "b", graphql: "q" }), { repo: "a/b", graphql: "q" });
  assert.deepEqual(joinRepoArgs({ owner: "a", repo: "a/b" }), { owner: "a", repo: "a/b" });
});
