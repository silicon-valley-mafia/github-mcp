// runner/issue-tools.mjs (#83 items 19, 21, 23): milestones, read_issue_comments, create_repository_from_template.
import test from "node:test";
import assert from "node:assert/strict";
import { ISSUE_TOOLS, makeIssueTools, slimMilestone } from "../issue-tools.mjs";
import { baseEffect, effectOf, reposOf, toolVisible } from "../../worker/src/profiles.js";

process.env.ALLOWED_OWNERS = "zq-owner-7731";
const O = "zq-owner-7731", R = "r";
const err = (status, msg = "boom") => { const e = new Error(`GitHub API ${status}: ${msg}`); e.status = status; return e; };

function rig(handler) {
  const calls = [];
  const gh = async (method, url, body) => { calls.push({ method, url, body }); return handler(method, url, body); };
  const t = makeIssueTools({ gh });
  return { ...t.tools, stats: t.stats, calls };
}

const ms = (n, extra = {}) => ({ number: n, title: `M${n}`, state: "open", description: null, due_on: null, open_issues: 1, closed_issues: 3,
  created_at: "c", updated_at: "u", closed_at: null, html_url: `https://x/m/${n}`, creator: { login: "x" }, labels_url: "zzz", ...extra });
const cm = (id, login, created, body = "hi", extra = {}) => ({ id, user: { login }, author_association: "OWNER", created_at: created,
  updated_at: created, body, html_url: `https://x/c/${id}`, reactions: { total_count: id % 3 }, node_id: "N", ...extra });

test("schemas: three tools, owner checks, effects per action", () => {
  assert.deepEqual(ISSUE_TOOLS.map((t) => t.name), ["milestones", "read_issue_comments", "create_repository_from_template"]);
  for (const t of ISSUE_TOOLS) assert.equal(t.inputSchema.additionalProperties, false);
  assert.equal(baseEffect("read_issue_comments"), "read");
  assert.equal(baseEffect("create_repository_from_template"), "write");
  assert.equal(effectOf("milestones", { action: "list" }), "read");
  assert.equal(effectOf("milestones", { action: "create" }), "write");
  assert.equal(effectOf("milestones", { action: "close" }), "write");
  assert.equal(effectOf("milestones", { action: "delete" }), "destructive");
  // arg-dependent: a read-only connection sees it and may list, but not create
  assert.equal(toolVisible({ tier: "read-only", enabled: true, allow_tools: [], deny_tools: [] }, "milestones"), true);
  assert.deepEqual(reposOf("create_repository_from_template", { template_owner: "tpl", template_repo: "t", name: "new" }), ["tpl/t", "tpl/new"]);
  assert.deepEqual(reposOf("create_repository_from_template", { template_owner: "tpl", template_repo: "t", owner: O, name: "new" }), ["tpl/t", `${O}/new`]);
});

test("milestones: a missing milestone (or repository) is named, not a bare 404 (live 2026-12-10)", async () => {
  const t = rig((m, u) => { if (m === "GET") return { status: 200, data: {} }; throw err(404, "Not Found"); });
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "update", number: 99999, title: "x" }),
    /^Error: milestone #99999 not found in zq-owner-7731\/r \(see the numbers with action: list, state: all\); nothing changed$/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "delete", number: 99999 }), /milestone #99999 not found/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "close", number: 99999 }), /milestone #99999 not found/);
  const gone = rig((m) => { if (m === "GET") return { status: 404, data: {} }; throw err(404, "Not Found"); });
  await assert.rejects(gone.milestones({ owner: O, repo: R, action: "update", number: 1, title: "x" }), /^Error: repository zq-owner-7731\/r not found/);
  const boom = rig(() => { throw err(500); });
  await assert.rejects(boom.milestones({ owner: O, repo: R, action: "update", number: 1, title: "x" }), /^Error: GitHub API 500: boom$/, "other errors unchanged");
});

test("milestones list: compact items, query, percent", async () => {
  const t = rig(() => ({ data: [ms(1), ms(2, { open_issues: 0, closed_issues: 0, due_on: "2026-12-31T08:00:00Z" })] }));
  const r = await t.milestones({ owner: O, repo: R, action: "list", state: "all", sort: "completeness", direction: "desc" });
  assert.equal(t.calls[0].url, `/repos/${O}/${R}/milestones?state=all&sort=completeness&direction=desc&per_page=100`);
  assert.equal(r.count, 2);
  assert.equal(r.milestones[0].percent_done, 75);
  assert.equal(r.milestones[1].percent_done, 0);
  assert.equal(r.milestones[1].due_on, "2026-12-31T08:00:00Z");
  assert.equal(r.milestones[0].description, "");
  assert.equal("creator" in r.milestones[0] || "labels_url" in r.milestones[0], false);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "list", title: "x" }), /not used by action list/);
  await assert.rejects(t.milestones({ owner: "octocat", repo: R, action: "list" }), /not allowed/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "purge" }), /action must be one of/);
});

test("milestones create / update / close / reopen / delete send the right requests", async () => {
  const t = rig((m, url, body) => (m === "DELETE" ? { data: null } : { data: ms(7, body || {}) }));
  const c = await t.milestones({ owner: O, repo: R, action: "create", title: "v1", description: "d", due_on: "2026-12-31" });
  assert.deepEqual(t.calls[0], { method: "POST", url: `/repos/${O}/${R}/milestones`, body: { title: "v1", description: "d", due_on: "2026-12-31T12:00:00.000Z" } });
  assert.equal(c.milestone.number, 7);
  await t.milestones({ owner: O, repo: R, action: "update", number: 7, due_on: "2027-01-05T18:30:00+05:30" });
  assert.equal(t.calls.at(-1).body.due_on, "2027-01-05T13:00:00.000Z", "an explicit time is kept (as UTC)");
  t.calls.pop();
  await t.milestones({ owner: O, repo: R, action: "update", number: 7, due_on: null, title: "v1.1" });
  assert.deepEqual(t.calls[1], { method: "PATCH", url: `/repos/${O}/${R}/milestones/7`, body: { title: "v1.1", due_on: null } });
  await t.milestones({ owner: O, repo: R, action: "close", number: 7 });
  assert.deepEqual(t.calls[2].body, { state: "closed" });
  await t.milestones({ owner: O, repo: R, action: "reopen", number: 7 });
  assert.deepEqual(t.calls[3].body, { state: "open" });
  const d = await t.milestones({ owner: O, repo: R, action: "delete", number: 7 });
  assert.deepEqual([t.calls[4].method, t.calls[4].url, d.deleted], ["DELETE", `/repos/${O}/${R}/milestones/7`, true]);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "create" }), /needs a title/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "create", title: "x", due_on: "31/12/2026" }), /date like/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "update", number: 7 }), /at least one/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "close", number: 7, title: "x" }), /takes only number/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "close" }), /whole number/);
  await assert.rejects(t.milestones({ owner: O, repo: R, action: "update", number: 7, sort: "due_on", title: "x" }), /only for action list/);
  assert.equal(t.calls.length, 5, "refused calls never reached GitHub");
});

test("read_issue_comments: pages, filters, sort, limit, trimming", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => cm(i + 1, i % 2 ? "alice" : "github-actions[bot]", `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}Z`, i === 5 ? "Fixed in PR" : "x".repeat(30)));
  const page2 = [cm(101, "Bob", "2026-12-02T00:00:00Z", "LGTM, fixed"), cm(102, "alice", "2026-12-03T00:00:00Z", "later")];
  const t = rig((m, url) => ({ data: /page=1(&|$)/.test(url) ? page1 : /page=2(&|$)/.test(url) ? page2 : [] }));
  const r = await t.read_issue_comments({ owner: O, repo: R, number: 9, exclude_authors: ["@github-actions[bot]"], contains: "FIXED", sort: "newest", body_chars: 5 });
  assert.equal(t.calls.length, 2, "stops when a page is short");
  assert.equal(r.scanned, 102);
  assert.deepEqual(r.comments.map((c) => c.id), [101, 6], "alice's 'Fixed in PR' (Nov) after Bob's (Dec), newest first");
  assert.equal(r.comments[0].body, "LGTM,");
  assert.equal(r.comments[0].body_truncated, 6);
  assert.equal(r.comments[0].author, "Bob");
  const r2 = await t.read_issue_comments({ owner: O, repo: R, number: 9, authors: ["ALICE"], limit: 3, until: "2026-12-03", body_chars: 0 });
  assert.equal(r2.matched, 50, "alice's 50 on page 1; #102 at exactly 2026-12-03T00:00Z is NOT before until");
  assert.equal(r2.returned, 3);
  assert.equal(r2.more_matched, true);
  assert.ok(r2.comments.every((c) => c.author === "alice" && !("body" in c)));
  assert.ok(r2.comments[0].created_at <= r2.comments[1].created_at, "oldest first");
  const r4 = await t.read_issue_comments({ owner: O, repo: R, number: 9, exclude_authors: ["github-actions[bot]"], limit: 200 });
  assert.equal(r4.matched, 52, "50 bot comments left out of 102");
  assert.ok(r4.comments.every((c) => c.author !== "github-actions[bot]"));
  const r3 = await t.read_issue_comments({ owner: O, repo: R, number: 9, since: "2026-12-01T00:00:00Z" });
  assert.match(t.calls.at(-2).url, /since=2026-12-01T00%3A00%3A00.000Z/);
  assert.equal(r3.scan_stopped, undefined);
  await assert.rejects(t.read_issue_comments({ owner: O, repo: R, number: 0 }), /whole number/);
  await assert.rejects(t.read_issue_comments({ owner: O, repo: R, number: 1, authors: "alice" }), /list of names/);
  await assert.rejects(t.read_issue_comments({ owner: O, repo: R, number: 1, since: "yesterday" }), /date like/);
  assert.deepEqual(t.stats().comment_calls, 4);
});

test("read_issue_comments stops after 30 pages and says so", async () => {
  const full = Array.from({ length: 100 }, (_, i) => cm(i + 1, "a", "2026-01-01T00:00:00Z"));
  const t = rig(() => ({ data: full }));
  const r = await t.read_issue_comments({ owner: O, repo: R, number: 1, limit: 1 });
  assert.equal(t.calls.length, 30);
  assert.equal(r.scanned, 3000);
  assert.match(r.scan_stopped, /first 3000 comments/);
});

test("create_repository_from_template: checks template flag and owner, sends defaults", async () => {
  const t = rig((m, url, body) => {
    if (m === "GET" && url === "/repos/tpl-org/starter") return { data: { full_name: "tpl-org/starter", is_template: true } };
    if (m === "GET" && url === "/repos/tpl-org/plain") return { data: { full_name: "tpl-org/plain", is_template: false } };
    if (m === "GET") throw err(404);
    if (url === "/repos/tpl-org/starter/generate" && body.name === "taken") throw err(422, "Name already exists on this account");
    return { data: { full_name: `${body.owner}/${body.name}`, html_url: "https://x/new", private: body.private, default_branch: "main" } };
  });
  const r = await t.create_repository_from_template({ template_owner: "tpl-org", template_repo: "starter", owner: O, name: "new-one", description: "d" });
  assert.deepEqual(t.calls[1].body, { owner: O, name: "new-one", private: true, include_all_branches: false, description: "d" });
  assert.deepEqual([r.created, r.full_name, r.private, r.template], [true, `${O}/new-one`, true, "tpl-org/starter"]);
  await t.create_repository_from_template({ template_owner: "tpl-org", template_repo: "starter", owner: O, name: "pub", private: false, include_all_branches: true });
  assert.deepEqual([t.calls.at(-1).body.private, t.calls.at(-1).body.include_all_branches], [false, true]);
  await assert.rejects(t.create_repository_from_template({ template_owner: "tpl-org", template_repo: "starter", name: "x" }), /not allowed/, "default owner = template owner, not allowed here");
  await assert.rejects(t.create_repository_from_template({ template_owner: "tpl-org", template_repo: "plain", owner: O, name: "x" }), /not marked as a template/);
  await assert.rejects(t.create_repository_from_template({ template_owner: "tpl-org", template_repo: "gone", owner: O, name: "x" }), /not found/);
  await assert.rejects(t.create_repository_from_template({ template_owner: "tpl-org", template_repo: "starter", owner: O, name: "taken" }), /may already exist/);
  await assert.rejects(t.create_repository_from_template({ template_owner: "tpl-org", template_repo: "starter", owner: O, name: "x", private: "yes" }), /true or false/);
  assert.equal(t.stats().repos_created, 2);
});

test("slimMilestone keeps only the facts", () => {
  assert.deepEqual(Object.keys(slimMilestone(ms(1))).sort(), ["closed_at", "closed_issues", "created_at", "description", "due_on", "number", "open_issues", "percent_done", "state", "title", "updated_at", "url"]);
});

test("read_issue_comments takes issue_number too (the official tools' name); both must agree", async () => {
  const t = rig((method, url) => ({ status: 200, data: /page=2|page=3/.test(url) ? [] : [cm(1, "a", "2026-01-01T00:00:00Z")] }));
  const r = await t.read_issue_comments({ owner: O, repo: R, issue_number: 7 });
  assert.equal(r.number, 7);
  assert.match(t.calls[0].url, /\/issues\/7\/comments/);
  await assert.rejects(t.read_issue_comments({ owner: O, repo: R, number: 7, issue_number: 8 }), /number and issue_number differ/);
  const same = await t.read_issue_comments({ owner: O, repo: R, number: 7, issue_number: 7 });
  assert.equal(same.number, 7);
  await assert.rejects(t.read_issue_comments({ owner: O, repo: R }), /number/);
  const s = ISSUE_TOOLS.find((x) => x.name === "read_issue_comments").inputSchema;
  assert.ok(s.properties.issue_number, "listed in the schema (strict-args would refuse it otherwise)");
});

// Research 2026-12-15 (MCP client limits): some clients (e.g. Gemini) refuse JSON-schema type arrays such as
// ["string", "null"]. Every property here has one plain type; clearing a milestone date still works with "" and null.
test("schemas use one plain type per property; due_on \"\" and null both clear the date", async () => {
  for (const tool of ISSUE_TOOLS) {
    for (const [k, p] of Object.entries(tool.inputSchema.properties || {})) {
      assert.equal(typeof p.type, "string", `${tool.name}.${k} must have one plain type`);
    }
  }
  const t = rig(() => ({ data: ms(7) }));
  await t.milestones({ owner: O, repo: R, action: "update", number: 7, due_on: "" });
  assert.deepEqual(t.calls.at(-1).body, { due_on: null });
  await t.milestones({ owner: O, repo: R, action: "update", number: 7, due_on: null });
  assert.deepEqual(t.calls.at(-1).body, { due_on: null });
});
