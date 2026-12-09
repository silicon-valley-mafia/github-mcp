import test from "node:test";
import assert from "node:assert/strict";

process.env.ALLOWED_OWNERS = "me";
const { makeExtraTools } = await import("../extra-tools.mjs");

// Live 2026-12-09 (bug hunt): update_ref / delete_branch on a misspelt repository blamed the branch, and
// sub_issues / issue_dependencies on a missing issue answered the bare "GitHub API 404: Not Found".
const notFound = () => Object.assign(new Error("GitHub API 404: Not Found"), { status: 404 });
function fakeGh({ repos = ["me/r"], issues = [1, 2], features = true } = {}) {
  const calls = [];
  const gh = async (method, url, body, opts = {}) => {
    calls.push(`${method} ${url}`);
    const allow = (code) => opts.allow && opts.allow.includes(code);
    const m = /^\/repos\/(me\/[^/]+)(\/.*)?$/.exec(url.split("?")[0]);
    const repo = m && m[1]; const rest = (m && m[2]) || "";
    if (!repos.includes(repo)) { if (allow(404)) return { status: 404, data: {} }; throw notFound(); }
    if (rest === "") return { status: 200, data: { node_id: "R1", default_branch: "main" } };
    if (rest.startsWith("/git/ref/")) { if (allow(404)) return { status: 404, data: {} }; throw notFound(); }
    const im = /^\/issues\/(\d+)(\/.*)?$/.exec(rest);
    if (im) {
      const n = Number(im[1]);
      if (!issues.includes(n)) { if (allow(404)) return { status: 404, data: {} }; throw notFound(); }
      if (!im[2]) return { status: 200, data: { id: 1000 + n, number: n } };
      if (!features) throw notFound();
      return { status: 200, data: [] };
    }
    throw new Error("unexpected " + method + " " + url);
  };
  return { gh, calls };
}

test("update_ref / delete_branch name a missing repository; a missing branch in a real repo is unchanged", async () => {
  const t = makeExtraTools({ gh: fakeGh().gh });
  const sha = "a".repeat(40);
  await assert.rejects(t.update_ref({ owner: "me", repo: "gone", ref: "heads/x", sha }),
    /^Error: repository me\/gone not found \(or the token cannot see it\); nothing changed$/);
  await assert.rejects(t.delete_branch({ owner: "me", repo: "gone", branch: "x" }),
    /^Error: repository me\/gone not found \(or the token cannot see it\); nothing deleted$/);
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "heads/x", sha }), /refs\/heads\/x does not exist \(pass create_if_missing/);
  assert.deepEqual(await t.delete_branch({ owner: "me", repo: "r", branch: "x" }), { deleted: false, branch: "x", reason: "branch not found" });
});

test("sub_issues / issue_dependencies: missing issue, missing repository, feature not there", async () => {
  let t = makeExtraTools({ gh: fakeGh().gh });
  await assert.rejects(t.sub_issues({ owner: "me", repo: "r", issue_number: 999, action: "list" }), /^Error: issue #999 not found in me\/r$/);
  await assert.rejects(t.issue_dependencies({ owner: "me", repo: "r", issue_number: 999, action: "list_blocked_by" }), /^Error: issue #999 not found in me\/r$/);
  await assert.rejects(t.sub_issues({ owner: "me", repo: "gone", issue_number: 1, action: "list" }), /^Error: repository me\/gone not found/);
  // the OTHER issue (blocking / sub) missing is named too
  await assert.rejects(t.issue_dependencies({ owner: "me", repo: "r", issue_number: 1, action: "add_blocked_by", blocking_issue_number: 77 }),
    /^Error: issue #77 not found in me\/r; nothing changed$/);
  await assert.rejects(t.sub_issues({ owner: "me", repo: "r", issue_number: 1, action: "add", sub_issue_number: 78 }),
    /^Error: issue #78 not found in me\/r; nothing changed$/);
  // existing issue, but the endpoint 404s (feature not available)
  t = makeExtraTools({ gh: fakeGh({ features: false }).gh });
  await assert.rejects(t.sub_issues({ owner: "me", repo: "r", issue_number: 1, action: "list" }), /GitHub has no sub-issues for issue #1 in me\/r/);
  // and the normal path still works
  t = makeExtraTools({ gh: fakeGh().gh });
  assert.deepEqual(await t.sub_issues({ owner: "me", repo: "r", issue_number: 1, action: "list" }), { parent: 1, sub_issues: [] });
  assert.deepEqual(await t.issue_dependencies({ owner: "me", repo: "r", issue_number: 1, action: "list_blocking" }), { issue: 1, blocking: [] });
});
