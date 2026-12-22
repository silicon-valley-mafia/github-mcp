// TODO #126: merges and ref moves must not bring workflow changes onto a branch for a connection whose workflow
// writes are off (TODO #122 left them "not covered").
import test from "node:test";
import assert from "node:assert/strict";
import { runWithContext } from "../call-context.mjs";
import { workflowsSig, checkMergeWorkflows, checkPullMergeWorkflows, checkRefWorkflows, checkApiWorkflows } from "../workflow-guard.mjs";
import { makeOfficialWriteGuard } from "../aggregator.mjs";
import { makeGithubApi } from "../github-api.mjs";
import { parseApiCall } from "../../worker/src/profiles.js";

const h = (c) => c.repeat(40);
// Fake repository: commit -> workflows tree sha ("" = no .github/workflows); names (branches) -> commit;
// merge bases per "base...head"; PR 1 / 2.
function repo({ commits, names = {}, bases = {}, fail = null, gitHub = ".github", wfName = "workflows" } = {}) {
  const calls = [];
  const resolve = (r) => names[r] || r;
  const gh = async (method, url, body, opts = {}) => {
    calls.push(`${method} ${url}`);
    if (fail && fail.test(url)) { const e = new Error("GitHub API 500: boom"); e.status = 500; throw e; }
    const not = () => { if (opts.allow && opts.allow.includes(404)) return { status: 404, data: { message: "Not Found" } }; const e = new Error("404"); e.status = 404; throw e; };
    let m;
    if (url === "/repos/me/r") return { status: 200, data: { default_branch: "main" } };
    if ((m = /\/git\/trees\/g-(.+)$/.exec(url))) return { status: 200, data: { tree: [{ path: wfName, type: "tree", sha: m[1] }, { path: "dependabot.yml", type: "blob", sha: "x" }] } };
    if ((m = /\/git\/trees\/(.+)$/.exec(url))) {
      const c = resolve(decodeURIComponent(m[1]));
      if (!(c in commits)) return not();
      const wf = commits[c];
      return { status: 200, data: { tree: [{ path: "README.md", type: "blob", sha: "r" }, ...(wf ? [{ path: gitHub, type: "tree", sha: `g-${wf}` }] : [])] } };
    }
    if ((m = /\/compare\/(.+)\.\.\.(.+)\?per_page=1$/.exec(url))) {
      const k = `${resolve(decodeURIComponent(m[1]))}...${resolve(decodeURIComponent(m[2]))}`;
      return k in bases ? { status: 200, data: { merge_base_commit: { sha: bases[k] } } } : not();
    }
    if ((m = /\/pulls\/(\d+)$/.exec(url))) {
      const prs = { 1: { base: { ref: "main" }, head: { sha: h("f") } }, 2: { base: { ref: "main" }, head: { sha: h("e") } } };
      return prs[m[1]] ? { status: 200, data: prs[m[1]] } : not();
    }
    if ((m = /\/git\/ref\/(.+)$/.exec(url))) {
      const n = decodeURIComponent(m[1]).replace(/^heads\//, "");
      return names[n] ? { status: 200, data: { object: { sha: names[n] } } } : not();
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  gh.calls = calls;
  return gh;
}
// main = a (workflows W1). feat = f changes workflows (W2) on top of its merge base 0 (W1).
// e: no workflow change vs its merge base 9 (W0 -> W0) even though main changed them since (W1).
// b: same workflows as main; c: workflow content found nowhere else (W9).
const base = () => ({
  commits: { [h("a")]: "W1", [h("0")]: "W1", [h("f")]: "W2", [h("e")]: "W0", [h("9")]: "W0", [h("b")]: "W1", [h("c")]: "W9" },
  names: { main: h("a"), feat: h("f") },
  bases: { [`${h("a")}...${h("f")}`]: h("0"), [`${h("a")}...${h("e")}`]: h("9"), [`${h("a")}...${h("c")}`]: h("a"), [`${h("a")}...${h("b")}`]: h("b") },
});

test("workflowsSig: tree sha of .github/workflows, '' without one; case-insensitive; branch names per segment", async () => {
  const gh = repo(base());
  assert.equal(await workflowsSig(gh, "me", "r", "main"), ".github/workflows:W1");
  assert.equal(await workflowsSig(gh, "me", "r", "feat"), ".github/workflows:W2");
  const none = repo({ commits: { [h("a")]: "" } });
  assert.equal(await workflowsSig(none, "me", "r", h("a")), "");
  const upper = repo({ commits: { [h("a")]: "W1" }, gitHub: ".GITHUB", wfName: "Workflows" });
  assert.equal(await workflowsSig(upper, "me", "r", h("a")), ".GITHUB/Workflows:W1");
  const g2 = repo({ commits: { [h("a")]: "W1" }, names: { "feat/x": h("a") } });
  await workflowsSig(g2, "me", "r", "feat/x");
  assert.ok(g2.calls.includes("GET /repos/me/r/git/trees/feat/x"), "no %2F");
});

test("merging a PR that changes workflows is refused unless the connection may; other PRs pass", async () => {
  const gh = repo(base());
  const bad = await checkPullMergeWorkflows(gh, "me", "r", 1, { checked: 0, refused: 0, last: null });
  assert.match(bad, /merging pull request #1 would change files under \.github\/workflows\/ .*off limits.*Nothing was changed/);
  assert.equal(await runWithContext({ workflows: true }, () => checkPullMergeWorkflows(gh, "me", "r", 1)), null);
  assert.equal(await checkPullMergeWorkflows(gh, "me", "r", 2), null, "main changed workflows after the branch point, the PR did not");
  assert.equal(await checkPullMergeWorkflows(gh, "me", "r", 99), 'pull request not found');
  const stats = { checked: 0, refused: 0, last: null };
  await checkMergeWorkflows(gh, "me", "r", "main", "feat", "x", stats);
  assert.equal(stats.refused, 1);
});

test("a failing check refuses (permission check fails closed)", async () => {
  const gh = repo({ ...base(), fail: /compare/ });
  assert.match(await checkPullMergeWorkflows(gh, "me", "r", 1), /could not check .*500.*try again/);
});

test("official merge_pull_request goes through the guard", async () => {
  const g = makeOfficialWriteGuard(repo(base()), { checked: 0, refused: 0, last: null });
  assert.match(await g("merge_pull_request", { owner: "me", repo: "r", pullNumber: 1 }), /pull request #1/);
  assert.equal(await g("merge_pull_request", { owner: "me", repo: "r", pullNumber: 2 }), null);
});

test('S4 unrelated branch compares workflow tree against default',async()=>{
  const gh=repo({...base(),bases:{}});
  const check=c=>checkRefWorkflows(gh,'me','r','heads/orphan',h(c),null);
  assert.equal(await check('b'),null);
  assert.ok(!gh.calls.some(p=>p.includes('/compare/')));
  assert.match(await check('c'),/would change .*not on main/);
});

test("ref moves: allowed for content already in the repo, refused for new workflow content", async () => {
  const gh = repo(base());
  assert.equal(await checkRefWorkflows(gh, "me", "r", "heads/x", h("b"), null), null, "same workflows as main");
  assert.equal(await checkRefWorkflows(gh, "me", "r", "heads/x", h("e"), null), null, "old main state (merge base)");
  assert.equal(await checkRefWorkflows(gh, "me", "r", "heads/feat", h("e"), h("9")), null, "same as the ref's old commit");
  assert.match(await checkRefWorkflows(gh, "me", "r", "heads/x", h("c"), null), /moving refs\/heads\/x to cccccccccccc would change .*not on main/);
  assert.match(await checkRefWorkflows(gh, "me", "r", "tags/v1", h("c"), h("a")), /not on refs\/tags\/v1 or main/);
  assert.equal(await runWithContext({ workflows: true }, () => checkRefWorkflows(gh, "me", "r", "heads/x", h("c"), null)), null);
});

test("github_api: PR merge, merges, git/refs create + update are checked; other writes untouched", async () => {
  const gh = repo(base());
  const chk = (method, path, body) => checkApiWorkflows(gh, parseApiCall({ method, path, body }), body);
  assert.match(await chk("PUT", "/repos/me/r/pulls/1/merge", {}), /pull request #1/);
  assert.equal(await chk("PUT", "/repos/me/r/pulls/2/merge", {}), null);
  assert.match(await chk("POST", "/repos/me/r/merges", { base: "main", head: "feat" }), /merging feat into main/);
  assert.equal(await chk("POST", "/repos/me/r/merges", { base: "main", head: h("e") }), null, "only main changed them since the branch point");
  assert.match(await chk("POST", "/repos/me/r/git/refs", { ref: "refs/heads/n", sha: h("c") }), /refs\/heads\/n/);
  assert.equal(await chk("POST", "/repos/me/r/git/refs", { ref: "refs/heads/n", sha: h("b") }), null);
  assert.match(await chk("PATCH", "/repos/me/r/git/refs/heads/feat", { sha: h("c"), force: true }), /refs\/heads\/feat/);
  assert.equal(await chk("PATCH", "/repos/me/r/git/refs/heads/feat", { sha: h("f") }), null, "unchanged");
  assert.equal(await chk("POST", "/repos/me/r/releases", { tag_name: "v1" }), null);
  assert.equal(await chk("GET", "/repos/me/r/pulls/1/merge"), null, "reads never");
  const api = makeGithubApi({ gh, env: { ALLOWED_OWNERS: "me" } });
  await assert.rejects(api.tools.github_api({ method: "PUT", path: "/repos/me/r/pulls/1/merge", body: {} }), /^Error: github_api: merging pull request #1 would change/);
});

test("update_ref refuses creating or moving a ref onto new workflow content (nothing changed)", async () => {
  process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "me";
  const { makeExtraTools } = await import("../extra-tools.mjs");
  const gh = repo(base());
  const t = makeExtraTools({ gh });
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "x", sha: h("c"), create_if_missing: true }), /refs\/heads\/x to cccccccccccc would change/);
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "feat", sha: h("c"), force: true }), /refs\/heads\/feat to cccccccccccc would change/);
  assert.equal(gh.calls.filter((c) => c.startsWith("POST")).length, 0, "no write reached GitHub");
});

test("official enable_pull_request_auto_merge (pull_number) goes through the guard like merge_pull_request", async () => {
  const g = makeOfficialWriteGuard(repo(base()), { checked: 0, refused: 0, last: null });
  assert.match(await g("enable_pull_request_auto_merge", { owner: "me", repo: "r", pull_number: 1 }), /pull request #1 would change/);
  assert.equal(await g("enable_pull_request_auto_merge", { owner: "me", repo: "r", pull_number: 2 }), null);
  assert.equal(await runWithContext({ workflows: true }, () => g("enable_pull_request_auto_merge", { owner: "me", repo: "r", pull_number: 1 })), null);
});
