import test from "node:test";
import assert from "node:assert/strict";
import { PR_TOOLS, PR_LIMITS, makePrTools, summarise, latestReviews } from "../pr-tools.mjs";
import { baseEffect } from "../../worker/src/profiles.js";

process.env.ALLOWED_OWNERS = "zq-owner-7731";
const O = "zq-owner-7731", R = "r";
const pr = (n, extra = {}) => ({
  number: n, title: `PR ${n}`, state: "open", draft: false, merged: false, mergeable: true, mergeable_state: "clean",
  user: { login: "alice" }, head: { ref: `feat/${n}`, sha: String(n % 10).repeat(40), repo: { full_name: `${O}/${R}` } },
  base: { ref: "main" }, labels: [{ name: "bug" }], additions: 5, deletions: 2, changed_files: 2, commits: 1,
  comments: 0, review_comments: 0, created_at: "c", updated_at: "u", html_url: `https://x/${n}`, body: "hello world",
  requested_reviewers: [{ login: "bob" }], requested_teams: [{ slug: "core" }], ...extra,
});

function rig({ prs = {}, files = {}, reviews = {}, runs = [], statuses = [], deny = [], fail = {}, repoMissing = false } = {}) {
  const calls = [];
  let inFlight = 0, maxInFlight = 0;
  const gh = async (method, url) => {
    calls.push(url);
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    for (const [k, v] of Object.entries(fail)) if (url.includes(k)) { const e = new Error(`GitHub API ${v}: boom`); e.status = v; throw e; }
    if (url.includes("/check-runs") && deny.includes("runs")) { const e = new Error("GitHub API 403"); e.status = 403; throw e; }
    if (url.includes("/status?") && deny.includes("statuses")) { const e = new Error("GitHub API 403"); e.status = 403; throw e; }
    let m;
    if ((m = url.match(/\/pulls\/(\d+)\/files/))) return { data: files[m[1]] || [] };
    if ((m = url.match(/\/pulls\/(\d+)\/reviews/))) return { data: reviews[m[1]] || [] };
    if ((m = url.match(/\/pulls\/(\d+)$/))) { if (!prs[m[1]]) { const e = new Error("GitHub API 404: Not Found"); e.status = 404; throw e; } return { data: prs[m[1]] }; }
    if (url.includes("/check-runs")) return { data: { check_runs: runs } };
    if (url.includes("/status?")) return { data: { statuses } };
    if (/^\/repos\/[^/]+\/[^/]+$/.test(url)) { if (repoMissing) { const e = new Error("GitHub API 404: Not Found"); e.status = 404; throw e; } return { data: { full_name: url.slice(7) } }; }
    throw new Error("unexpected " + url);
  };
  const t = makePrTools({ gh });
  return { call: t.tools.read_pull_requests, stats: t.stats, calls, max: () => maxInFlight };
}

test("schema: read-only, owner+repo+numbers required, no extra args", () => {
  const s = PR_TOOLS[0];
  assert.equal(s.name, "read_pull_requests");
  assert.deepEqual(s.inputSchema.required, ["owner", "repo", "numbers"]);
  assert.equal(s.inputSchema.additionalProperties, false);
  assert.equal(baseEffect("read_pull_requests"), "read");
});

test("numbers: the refusal names the bad or repeated values; no GitHub call (live 2026-12-10)", async () => {
  const r = rig();
  await assert.rejects(r.call({ owner: O, repo: R, numbers: [3, -1, "x"] }), /^Error: numbers must be whole numbers of 1 or more \(not -1, "x"\)$/);
  await assert.rejects(r.call({ owner: O, repo: R, numbers: [7, 7, 8, 8, 9] }), /^Error: numbers contains a repeat: 7, 8 - give each pull request once$/);
  assert.deepEqual(r.calls, []);
});

test("reads several PRs in the asked order with the main facts only", async () => {
  const r = rig({ prs: { 3: pr(3), 1: pr(1, { merged: true, state: "closed", merged_by: { login: "carol" }, merged_at: "m" }) } });
  const out = await r.call({ owner: O, repo: R, numbers: [3, 1] });
  assert.equal(out.requested, 2); assert.equal(out.read, 2); assert.equal(out.failed, 0);
  assert.deepEqual(out.pull_requests.map((p) => p.number), [3, 1]);
  const p = out.pull_requests[1];
  assert.equal(p.merged, true); assert.equal(p.merged_by, "carol"); assert.equal(p.state, "closed");
  assert.deepEqual(p.labels, ["bug"]); assert.equal(p.head.ref, "feat/1"); assert.equal(p.base.ref, "main"); assert.equal(p.author, "alice");
  assert.equal(p.body, "hello world");
  assert.equal(p.files, undefined); assert.equal(p.reviews, undefined); assert.equal(p.checks, undefined);
  assert.equal(r.calls.length, 2); // no extra calls without include
});

test("a missing PR is an item with error; the others still come back", async () => {
  const r = rig({ prs: { 1: pr(1) }, fail: {} });
  const out = await r.call({ owner: O, repo: R, numbers: [1, 99] });
  assert.equal(out.read, 1); assert.equal(out.failed, 1);
  assert.match(out.pull_requests[1].error, /#99 not found/);
  assert.equal(out.pull_requests[1].number, 99);
  assert.deepEqual(r.stats(), { calls: 1, prs: 1, errors: 1 });
});

test("a repository that is missing (or hidden from the token) is an error, not N missing PRs", async () => {
  const gone = rig({ repoMissing: true });
  await assert.rejects(gone.call({ owner: O, repo: R, numbers: [1, 2] }), /repository zq-owner-7731\/r not found, or this token cannot see it/);
  assert.equal(gone.calls.filter((u) => u === `/repos/${O}/${R}`).length, 1, "one repository look-up");
  // the repository exists, the PRs do not: per-item errors as before, no throw
  const here = rig();
  const out = await here.call({ owner: O, repo: R, numbers: [7, 8] });
  assert.deepEqual([out.read, out.failed], [0, 2]);
  assert.match(out.pull_requests[0].error, /pull request #7 not found/);
  assert.equal(Object.getOwnPropertySymbols(out.pull_requests[0]).length, 0, "the internal mark is not in the reply");
  // one PR found: no repository look-up at all
  const some = rig({ prs: { 1: pr(1) } });
  await some.call({ owner: O, repo: R, numbers: [1, 2] });
  assert.equal(some.calls.filter((u) => u === `/repos/${O}/${R}`).length, 0);
});

test("other errors keep GitHub's message, cut to 200 chars", async () => {
  const r = rig({ prs: { 1: pr(1) }, fail: { "/pulls/1": 500 } });
  const out = await r.call({ owner: O, repo: R, numbers: [1] });
  assert.match(out.pull_requests[0].error, /500/);
});

test("body_chars trims and reports how much was cut; 0 drops the body", async () => {
  const r = rig({ prs: { 1: pr(1, { body: "x".repeat(50) }) } });
  let p = (await r.call({ owner: O, repo: R, numbers: [1], body_chars: 10 })).pull_requests[0];
  assert.equal(p.body.length, 10); assert.equal(p.body_truncated, 40);
  p = (await r.call({ owner: O, repo: R, numbers: [1], body_chars: 0 })).pull_requests[0];
  assert.equal(p.body, undefined);
  p = (await r.call({ owner: O, repo: R, numbers: [1] })).pull_requests[0];
  assert.equal(p.body.length, 50); assert.equal(p.body_truncated, undefined);
});

test("include files: paths + counts, renames keep the old path, truncation reported", async () => {
  const files = { 1: [{ filename: "a.js", status: "modified", additions: 1, deletions: 0 }, { filename: "b.js", previous_filename: "old.js", status: "renamed", additions: 0, deletions: 0 }] };
  const r = rig({ prs: { 1: pr(1, { changed_files: 150 }) }, files });
  const p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["files"] })).pull_requests[0];
  assert.deepEqual(p.files[0], { path: "a.js", status: "modified", additions: 1, deletions: 0 });
  assert.equal(p.files[1].previous_path, "old.js");
  assert.equal(p.files_truncated, 148);
});

test("include reviews: latest per reviewer, COMMENTED doesn't hide an approval, pending dropped", () => {
  const rv = latestReviews([
    { user: { login: "bob" }, state: "CHANGES_REQUESTED", submitted_at: "1" },
    { user: { login: "bob" }, state: "APPROVED", submitted_at: "2" },
    { user: { login: "bob" }, state: "COMMENTED", submitted_at: "3" },
    { user: { login: "eve" }, state: "COMMENTED", submitted_at: "4" },
    { user: { login: "zed" }, state: "PENDING" },
  ]);
  assert.deepEqual(rv, [{ user: "bob", state: "APPROVED", submitted_at: "2" }, { user: "eve", state: "COMMENTED", submitted_at: "4" }]);
});

test("include reviews: requested reviewers + teams listed", async () => {
  const r = rig({ prs: { 1: pr(1) }, reviews: { 1: [{ user: { login: "bob" }, state: "APPROVED" }] } });
  const p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["reviews"] })).pull_requests[0];
  assert.deepEqual(p.requested_reviewers, ["bob", "team:core"]);
  assert.equal(p.reviews[0].state, "APPROVED");
});

test("include checks: one summary with failed names", async () => {
  const runs = [
    { name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" } },
    { name: "lint", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
    { name: "e2e", status: "completed", conclusion: "cancelled", app: { slug: "github-actions" } },
  ];
  const r = rig({ prs: { 1: pr(1) }, runs, statuses: [{ context: "ci/x", state: "pending" }] });
  const p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["checks"] })).pull_requests[0];
  assert.equal(p.checks.state, "failing");
  assert.deepEqual(p.checks.failed, ["test"], "a cancelled check is not a failure");
  assert.deepEqual(p.checks.cancelled, ["e2e"]);
  assert.equal(p.checks.counts.total, 4);
  assert.equal(p.checks.counts.cancelled, 1);
  assert.ok(r.calls.some((u) => u.includes(`/commits/${"1".repeat(40)}/check-runs`)));
});

test("include checks: a 403 on one kind is a warning; on both, checks_error", async () => {
  let r = rig({ prs: { 1: pr(1) }, deny: ["runs"], statuses: [{ context: "ci/x", state: "success" }] });
  let p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["checks"] })).pull_requests[0];
  assert.equal(p.checks.state, "success"); assert.match(p.checks.warnings[0], /Checks: read/);
  r = rig({ prs: { 1: pr(1) }, deny: ["runs", "statuses"] });
  p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["checks"] })).pull_requests[0];
  assert.equal(p.checks, undefined); assert.match(p.checks_error, /Checks: read.*Commit statuses: read/);
});

test("a failing extra part is reported on the item, the facts stay", async () => {
  const r = rig({ prs: { 1: pr(1) }, fail: { "/files": 502 } });
  const p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["files"] })).pull_requests[0];
  assert.equal(p.title, "PR 1"); assert.match(p.files_error, /502/);
});

test("validation: empty, too many, repeats, non-numbers, bad include, foreign owner", async () => {
  const r = rig();
  await assert.rejects(r.call({ owner: O, repo: R, numbers: [] }), /1-30/);
  await assert.rejects(r.call({ owner: O, repo: R }), /1-30/);
  await assert.rejects(r.call({ owner: O, repo: R, numbers: Array.from({ length: 31 }, (_, i) => i + 1) }), /at most 30/);
  await assert.rejects(r.call({ owner: O, repo: R, numbers: [1, 1] }), /repeat/);
  await assert.rejects(r.call({ owner: O, repo: R, numbers: [0] }), /whole numbers/);
  await assert.rejects(r.call({ owner: O, repo: R, numbers: [1.5] }), /whole numbers/);
  await assert.rejects(r.call({ owner: O, repo: R, numbers: [1], include: ["diff"] }), /include/);
  await assert.rejects(r.call({ owner: "someone-else", repo: R, numbers: [1] }));
  assert.equal(r.calls.length, 0);
  assert.equal(r.stats().calls, 0);
});

test("numeric strings are accepted (some clients send them)", async () => {
  const r = rig({ prs: { 7: pr(7) } });
  const out = await r.call({ owner: O, repo: R, numbers: ["7"] });
  assert.equal(out.pull_requests[0].number, 7);
});

test("at most 5 GitHub calls in flight; order kept with 30 PRs", async () => {
  const prs = {}; for (let i = 1; i <= 30; i++) prs[i] = pr(i);
  const r = rig({ prs });
  const nums = Array.from({ length: 30 }, (_, i) => 30 - i);
  const out = await r.call({ owner: O, repo: R, numbers: nums });
  assert.deepEqual(out.pull_requests.map((p) => p.number), nums);
  assert.ok(r.max() <= PR_LIMITS.concurrency, `max in flight ${r.max()}`);
  assert.ok(r.max() > 1, "runs in parallel");
});

test("summarise drops the big repository copies", () => {
  const s = summarise(pr(1, { head: { ref: "f", sha: "a".repeat(40), repo: { full_name: "x/y", owner: { big: 1 } } }, _links: {} }), 0);
  assert.equal(JSON.stringify(s).length < 900, true);
  assert.equal(s.head.repo, "x/y");
  assert.equal(s._links, undefined);
});

test("include checks: other errors become checks_error; other includes don't read checks", async () => {
  let r = rig({ prs: { 1: pr(1) }, fail: { "/check-runs": 500 } });
  let p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["checks"] })).pull_requests[0];
  assert.equal(p.checks, undefined); assert.match(p.checks_error, /500/);
  r = rig({ prs: { 1: pr(1) } });
  p = (await r.call({ owner: O, repo: R, numbers: [1], include: ["files", "reviews"] })).pull_requests[0];
  assert.equal(p.checks, undefined);
  assert.ok(!r.calls.some((u) => u.includes("/check-runs") || u.includes("/status?")));
});
