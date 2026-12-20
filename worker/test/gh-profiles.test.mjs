import test from "node:test";
import assert from "node:assert/strict";
import { checkCall, effectOf, normalizeProfile, toolVisible, parseGhCall, reposOf } from "../src/profiles.js";

const P = (o) => normalizeProfile(o);
const call = (args) => ({ owner: "me", repo: "sandbox", args });

test("gh_run effect comes from the command", () => {
  assert.equal(effectOf("gh_run", call(["release", "list"])), "read");
  assert.equal(effectOf("gh_run", call(["release", "create", "v1"])), "write");
  assert.equal(effectOf("gh_run", call(["release", "delete", "v1", "-y"])), "destructive");
  assert.equal(effectOf("gh_run", call(["secret", "delete", "X"])), "destructive");
  assert.equal(effectOf("gh_run", call(["pr", "merge", "3"])), "destructive");
  assert.equal(effectOf("gh_run", call(["repo", "sync", "--force"])), "destructive");
  assert.equal(effectOf("gh_run", call(["api", "/user"])), "write"); // unparsable = treated as a write
});

test("tiers: listed for read-only, judged per call", () => {
  const ro = P({ tier: "read-only" }), rw = P({ tier: "read-write" }), full = P({ tier: "full" });
  assert.equal(toolVisible(ro, "gh_run"), true);
  assert.equal(checkCall(ro, "gh_run", call(["release", "list"])).ok, true);
  assert.equal(checkCall(ro, "gh_run", call(["secret", "set", "X"])).code, "tier_too_low");
  assert.equal(checkCall(rw, "gh_run", call(["secret", "set", "X"])).ok, true);
  assert.equal(checkCall(rw, "gh_run", call(["secret", "delete", "X"])).code, "tier_too_low");
  assert.equal(checkCall(full, "gh_run", call(["secret", "delete", "X"])).ok, true);
});

test("bad arguments refused before the runner", () => {
  const full = P({ tier: "full" });
  const r = checkCall(full, "gh_run", call(["release", "list", "--repo", "x/y"]));
  assert.equal(r.code, "bad_arguments");
  assert.match(r.reason, /gh_run: .*--repo/);
  assert.equal(checkCall(full, "gh_run", { args: ["release", "list"] }).code, "bad_arguments");
});

test("repo list and write branches", () => {
  const lim = P({ tier: "full", repos: ["me/sandbox"] });
  assert.equal(checkCall(lim, "gh_run", call(["release", "list"])).ok, true);
  assert.equal(checkCall(lim, "gh_run", { owner: "me", repo: "other", args: ["release", "list"] }).code, "repo_not_allowed");
  assert.deepEqual(reposOf("gh_run", call(["release", "list"])), ["me/sandbox"]);
  const br = P({ tier: "full", write_branches: ["feat/*"] });
  assert.equal(checkCall(br, "gh_run", call(["release", "list"])).ok, true);
  assert.equal(checkCall(br, "gh_run", call(["release", "create", "v1"])).code, "branch_not_allowed");
});

test("parseGhCall basics", () => {
  assert.match(parseGhCall(call(["release"])).error, /not allowed/);
  assert.match(parseGhCall({ owner: "me", repo: "..", args: ["release", "list"] }).error, /owner and repo/);
  assert.match(parseGhCall(call(["secret", "list", "-v"])).error, /repository-level/);
  assert.equal(parseGhCall(call(["workflow", "run", "ci.yml", "-f", "name=x"])).effect, "write");
  assert.equal(parseGhCall(call(["run", "view", "123", "--log"])).effect, "read");
});

test('gh_run rejects file input references and restricts explicit sync sources',()=>{
  const profile=P({tier:'full',repos:['me/sandbox']});
  for(const args of [['workflow','run','ci.yml','--field','k=value'],['workflow','run','ci.yml','-F','k=@fixture'],
    ['issue','comment','1','--body-file','@fixture'],['pr','review','1','--body-file=fixture'],['release','edit','v1','-F','fixture'],
    ['repo','sync','--source=other/repo'],['repo','sync','-s','other/repo'],['repo','view','other'],['repo','sync','-R=other/repo']])
    assert.equal(checkCall(profile,'gh_run',call(args)).code,'bad_arguments',args.join(' '));
  assert.equal(parseGhCall(call(['repo','sync','--branch','feature/demo','--source=me/sandbox'])).effect,'write');
  assert.equal(parseGhCall(call(['repo','sync','--branch=feature/demo','--force'])).effect,'destructive');
});

test('gh_run separates literal mentions from jq and template expressions',()=>{
  const p=P({tier:'full'});
  for(const argv of [['issue','comment','1','--body','@deepesh please look'],['issue','create','--title','a=@b'],['release','edit','v1','--notes=@team']])
    assert.equal(checkCall(p,'gh_run',call(argv)).ok,true);
  for(const tail of [['--jq','env'],['--jq=$ENV'],['-q','env'],['--template={{env}}'],['-t','$ENV']])
    assert.equal(checkCall(P({tier:'read-only'}),'gh_run',call(['pr','list',...tail])).code,'bad_arguments');
});
