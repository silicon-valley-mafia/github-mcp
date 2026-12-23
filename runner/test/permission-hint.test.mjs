import test from "node:test";
import assert from "node:assert/strict";
import { permissionHint, ghError, makeGh } from "../aggregator.mjs";
import {runWithContext,contextFromHeaders} from '../call-context.mjs';

const H = (o) => new Headers(o);

test("permissionHint: fine-grained sets (; = OR, , = AND), classic scopes with what the token has", () => {
  assert.equal(permissionHint(403, H({ "x-accepted-github-permissions": "contents=write" })),
    " (this needs the permission contents=write - GitHub App / fine-grained token setting)");
  assert.equal(permissionHint(403, H({ "x-accepted-github-permissions": "repository_projects=write; organization_projects=admin" })),
    " (this needs the permission repository_projects=write OR organization_projects=admin - GitHub App / fine-grained token setting)");
  assert.equal(permissionHint(403, H({ "x-accepted-github-permissions": "contents=read,metadata=read" })),
    " (this needs the permission contents=read + metadata=read - GitHub App / fine-grained token setting)");
  const owner=fn=>runWithContext(contextFromHeaders({'x-mcp-conn':'test','x-mcp-info-owner':'1'}),fn);
  assert.equal(owner(()=>permissionHint(403, H({ "x-accepted-oauth-scopes": "repo, delete_repo", "x-oauth-scopes": "repo" }))),
    " (this needs the classic token scope repo or delete_repo; the token has: repo)");
  assert.equal(owner(()=>permissionHint(403, H({ "x-accepted-oauth-scopes": "delete_repo", "x-oauth-scopes": "" }))),
    " (this needs the classic token scope delete_repo; the token has: no scopes)");
});

test('6i: only authenticated owner context learns held classic scopes',()=>{
  const headers=H({'x-accepted-oauth-scopes':'repo','x-oauth-scopes':'admin:org, workflow'});
  const hint=()=>ghError(403,{message:'Forbidden'},headers).message;
  for(const h of [{},{'x-mcp-conn':'read'},{'x-mcp-info-owner':'1'}]){
    const text=runWithContext(contextFromHeaders(h),hint);
    assert.match(text,/needs the classic token scope repo/);
    assert.doesNotMatch(text,/token has|admin:org|workflow/);
  }
  assert.match(runWithContext({infoOwner:true},hint),/token has: admin:org, workflow/);
});

test("permissionHint: nothing on 404 / 422 / rate limits / odd or missing headers", () => {
  const h = H({ "x-accepted-github-permissions": "contents=read" });
  assert.equal(permissionHint(404, h), "", "GitHub sends the header on every reply; a missing file is not a permission problem");
  assert.equal(permissionHint(422, h), "");
  assert.equal(permissionHint(403, h, "API rate limit exceeded for user"), "");
  assert.equal(permissionHint(403, h, "You have exceeded a secondary rate limit"), "");
  assert.equal(permissionHint(403, H({ "x-accepted-github-permissions": "<script>" })), "");
  assert.equal(permissionHint(403, H({ "x-accepted-github-permissions": "" })), "");
  assert.equal(permissionHint(403, H({})), "");
  assert.equal(permissionHint(403, undefined), "");
  assert.equal(permissionHint(403, {}), "", "no get() -> nothing");
});

test("ghError appends the hint; without headers the message is unchanged", () => {
  const e = ghError(403, { message: "Resource not accessible by personal access token" }, H({ "x-accepted-github-permissions": "administration=write" }));
  assert.equal(e.message, "GitHub API 403: Resource not accessible by personal access token (this needs the permission administration=write - GitHub App / fine-grained token setting)");
  assert.equal(e.status, 403);
  assert.equal(ghError(403, { message: "Forbidden" }).message, "GitHub API 403: Forbidden");
});

test("makeGh: a real 403 reply's header reaches the thrown error (JSON and raw mode); a 404 does not get it", async () => {
  const reply = (status, body) => async () => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", "x-accepted-github-permissions": "secrets=read" },
  });
  const gh403 = makeGh("t", reply(403, { message: "Resource not accessible by integration" }), { sleep: async () => {}, retries: 0 });
  await assert.rejects(gh403("GET", "/repos/o/r/actions/secrets"), /^Error: GitHub API 403: Resource not accessible by integration \(this needs the permission secrets=read - GitHub App \/ fine-grained token setting\)$/);
  await assert.rejects(gh403("GET", "/repos/o/r/actions/secrets", undefined, { raw: true }), /this needs the permission secrets=read/);
  const gh404 = makeGh("t", reply(404, { message: "Not Found" }), { sleep: async () => {}, retries: 0 });
  await assert.rejects(gh404("GET", "/repos/o/r/contents/x"), (e) => e.message === "GitHub API 404: Not Found");
});
