// Every way to merge gets the same level and the same workflow check (2026-12-11): github_api PUT .../pulls/N/merge
// is destructive like merge_pull_request / gh pr merge; the coming official enable_pull_request_auto_merge is
// destructive and workflow-checked; gh_run pr merge / repo sync run the workflow check.
import test from "node:test";
import assert from "node:assert/strict";
import { runWithContext } from "../call-context.mjs";
import { checkGhWorkflows } from "../workflow-guard.mjs";
import { makeGhCli } from "../gh-cli.mjs";
import { baseEffect, effectOf, parseGhCall } from "../../worker/src/profiles.js";

const h = (c) => c.repeat(40);
// me/r is a fork of up/r. PR 1 changes workflows (head f: W2 vs merge base 0: W1); PR 2 does not.
// Branch main: me/r -> W1, up/r -> W1 (same); branch dev: me/r -> W1, up/r -> W5 (upstream changed workflows).
function fake({ fork = true } = {}) {
  const calls = [];
  const commits = { [h("a")]: "W1", [h("0")]: "W1", [h("f")]: "W2", [h("e")]: "W1", [h("u")]: "W5" };
  const names = { "me/r": { main: h("a"), dev: h("a") }, "up/r": { main: h("a"), dev: h("u") } };
  const gh = async (method, url, body, opts = {}) => {
    calls.push(`${method} ${url}`);
    const not = () => ({ status: 404, data: {} });
    let m;
    if (url === "/repos/me/r") return { status: 200, data: { default_branch: "main", ...(fork ? { parent: { full_name: "up/r" } } : {}) } };
    if ((m = /\/git\/trees\/g-(.+)$/.exec(url))) return { status: 200, data: { tree: [{ path: "workflows", type: "tree", sha: m[1] }] } };
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/git\/trees\/(.+)$/.exec(url))) {
      const c = (names[m[1]] || {})[decodeURIComponent(m[2])] || decodeURIComponent(m[2]);
      if (!(c in commits)) return not();
      return { status: 200, data: { tree: [{ path: ".github", type: "tree", sha: `g-${commits[c]}` }] } };
    }
    if ((m = /\/compare\/(.+)\.\.\.(.+)\?per_page=1$/.exec(url))) return { status: 200, data: { merge_base_commit: { sha: m[2] === h("f") ? h("0") : h("e") } } };
    if ((m = /\/pulls\/(\d+)$/.exec(url))) {
      const prs = { 1: { base: { ref: "main" }, head: { sha: h("f") } }, 2: { base: { ref: "main" }, head: { sha: h("e") } } };
      return prs[m[1]] ? { status: 200, data: prs[m[1]] } : not();
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  gh.calls = calls;
  return gh;
}
const st = () => ({ checked: 0, refused: 0, last: null });
const gcall = (args) => { const c = parseGhCall({ owner: "me", repo: "r", args }); assert.ok(!c.error, c.error); return c; };

test("levels: auto-merge and raw-API PR merges are destructive like merge_pull_request", () => {
  assert.equal(baseEffect("enable_pull_request_auto_merge"), "destructive");
  assert.equal(effectOf("github_api", { method: "PUT", path: "/repos/me/r/pulls/7/merge" }), "destructive");
  assert.equal(effectOf("github_api", { method: "PUT", path: "/repos/me/r/pulls/7/merge?x=1" }), "destructive");
  assert.equal(effectOf("github_api", { method: "PUT", path: "/repos/me/r/pulls/7/requested_reviewers" }), "write");
  assert.equal(effectOf("github_api", { method: "GET", path: "/repos/me/r/pulls/7/merge" }), "read", "is-merged check stays a read");
  assert.equal(effectOf("github_api", { method: "POST", path: "/repos/me/r/pulls" }), "write");
  assert.equal(effectOf("gh_run", { owner: "me", repo: "r", args: ["pr", "merge", "7", "--auto"] }), "destructive");
});

test("gh pr merge: a PR that changes workflows is refused (also --auto, options before the number); others pass", async () => {
  const gh = fake();
  assert.match(await checkGhWorkflows(gh, gcall(["pr", "merge", "1", "--squash"]), ["pr", "merge", "1", "--squash"], st()), /pull request #1 would change files under \.github\/workflows\//);
  const auto = ["pr", "merge", "--auto", "--subject", "99", "1"];
  assert.match(await checkGhWorkflows(gh, gcall(auto), auto, st()), /pull request #1 /, "the --subject value is not the number");
  assert.equal(await checkGhWorkflows(gh, gcall(["pr", "merge", "2"]), ["pr", "merge", "2"], st()), null);
  assert.equal(await runWithContext({ workflows: true }, () => checkGhWorkflows(gh, gcall(["pr", "merge", "1"]), ["pr", "merge", "1"], st())), null);
});

test("gh pr merge without a number is refused when workflows are off (can't be checked), allowed when on", async () => {
  const s = st();
  const args = ["pr", "merge", "feat", "--squash"];
  assert.match(await checkGhWorkflows(fake(), gcall(args), args, s), /give the pull request NUMBER.*Nothing was changed/);
  assert.equal(s.refused, 1);
  assert.equal(await runWithContext({ workflows: true }, () => checkGhWorkflows(fake(), gcall(args), args, st())), null);
});

test("gh repo sync: refused when the parent's branch has other workflow files; same files or not a fork pass", async () => {
  const dev = ["repo", "sync", "--branch", "dev"];
  assert.match(await checkGhWorkflows(fake(), gcall(dev), dev, st()), /gh repo sync of me\/r would change files .*up\/r dev/);
  const main = ["repo", "sync"];
  assert.equal(await checkGhWorkflows(fake(), gcall(main), main, st()), null);
  assert.equal(await checkGhWorkflows(fake({ fork: false }), gcall(main), main, st()), null);
  const src = ["repo", "sync", "--source=up/r", "-b", "dev"];
  // S2-02 now rejects this at admission; also retain the lower-level guard test.
  assert.match(parseGhCall({owner:'me',repo:'r',args:src}).error,/may only name/);
  assert.match(await checkGhWorkflows(fake({ fork: false }), gcall(main), src, st()), /up\/r dev/);
});

test("other gh commands are not checked (no GitHub calls)", async () => {
  const gh = fake();
  for (const args of [["pr", "comment", "1", "--body", "hi"], ["release", "list"], ["issue", "close", "3"]]) {
    assert.equal(await checkGhWorkflows(gh, gcall(args), args, st()), null);
  }
  assert.deepEqual(gh.calls, []);
});

test("gh_run calls the guard before running gh and refuses with its text; reads skip it", async () => {
  let ran = 0, guarded = 0;
  const env = { ALLOWED_OWNERS: "me", RUNNER_TEMP: process.env.TMPDIR || "/tmp" };
  const exec = async () => { ran++; return { code: 0, stdout: "ok", stderr: "" }; };
  const cli = makeGhCli({ token: "t0k3n", env, exec, guard: async (call) => { guarded++; return call.sub === "merge" ? "merging pull request #1 would change files under .github/workflows/ (x). Nothing was changed" : null; } });
  await assert.rejects(cli.tools.gh_run({ owner: "me", repo: "r", args: ["pr", "merge", "1"] }), /^Error: gh_run: merging pull request #1 would change/);
  assert.equal(ran, 0, "gh never ran");
  await cli.tools.gh_run({ owner: "me", repo: "r", args: ["pr", "view", "1"] });
  assert.equal(guarded, 1, "reads are not guarded");
  await cli.tools.gh_run({ owner: "me", repo: "r", args: ["pr", "comment", "1", "--body", "x"] });
  assert.equal(ran, 2);
  assert.equal(cli.stats().refused, 1);
});
