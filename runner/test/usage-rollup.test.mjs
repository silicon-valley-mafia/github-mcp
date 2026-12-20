// #160 part 2: daily usage rollups.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addEvent, emptyRollup, mergeRollups, rollupOf, rollupUpdater, inspectRollup, parseRollup, stringifyRollup, sourceKey, usageSettings, MS_BUCKETS, SLOWEST_MAX } from "../usage-rollup.mjs";
import { makeAuditLog, makeAuditAppend } from "../audit.mjs";
import { makeFileAppend } from "../audit-sink.mjs";
import { rollupFromJsonl, rebuildDay, rebuildRepo } from "../../scripts/usage-rollup.mjs";

const D = "2026-12-08";
const ev = (o) => ({ at: `${D}T13:05:00.000Z`, conn: "c1", tool: "read_file_any_size", effect: "read", decision: "allow", code: "ok", repo: "o/r", outcome: "ok", ms: 120, ...o });

test("sourceKey: src names, extra token, none, unknown (lines before #160 part 1)", () => {
  assert.equal(sourceKey({ src: "primary=2,app=1", gh: 3 }), "app+primary");
  assert.equal(sourceKey({ token: "friend", gh: 1 }), "extra:friend");
  assert.equal(sourceKey({ tool: "x", gh: 0 }), "none");
  assert.equal(sourceKey({ tool: "x" }), "unknown");
  assert.equal(sourceKey({ tool: "x", decision: "allow" }), "unknown", "old allowed line without gh");
  assert.equal(sourceKey({ tool: "x", decision: "deny" }), "none", "B3: refused calls never reach GitHub");
});

test("addEvent: counts per hour x tool x conn x source; errors, refusals, writes, gh, ms buckets, repos, sources", () => {
  const r = emptyRollup(D);
  addEvent(r, ev({ src: "app=2", gh: 2 }));
  addEvent(r, ev({ src: "app=1,primary=1", gh: 2, outcome: "error", ms: 6000 }));
  addEvent(r, ev({ tool: "commit_files", effect: "write", src: "primary=3", gh: 3, ms: 3000 }));
  addEvent(r, ev({ tool: "commit_files", effect: "write", decision: "deny", code: "blocked", outcome: undefined, ms: undefined }));
  addEvent(r, { at: `${D}T13:06:00.000Z`, tool: "(internal)", decision: "note", area: "audit", src: "app=4", gh: 4 });
  const h = r.hours["13"];
  assert.deepEqual(h["read_file_any_size|c1|app"].calls, 1);
  const mixed = h["read_file_any_size|c1|app+primary"];
  assert.equal(mixed.errors, 1);
  assert.equal(mixed.msb[MS_BUCKETS.indexOf(10000)], 1); // 6000 ms -> the <=10000 bucket
  assert.equal(h["commit_files|c1|primary"].writes, 1);
  // gaAA01 usage review B3 (2026-12-15): a refused call never asked GitHub -> "none", not "unknown"
  assert.equal(h["commit_files|c1|none"].refused, 1);
  assert.equal(h["commit_files|c1|none"].writes, 0, "a refused write is not a write");
  assert.equal(h["(internal:audit)|-|app"].gh, 4);
  assert.deepEqual(r.sources, { app: 7, primary: 4 });
  assert.deepEqual(r.repos["o/r"], { calls: 4, writes: 1 });
  assert.equal(r.events, 5);
  assert.equal(r.slowest[0].ms, 6000);
  assert.ok(!r.slowest.some((s) => s.tool === "(internal)"));
});

test("nothing from arguments, paths or tokens reaches the rollup", () => {
  const r = rollupOf(D, [ev({ path: "secret/plan.md", branch: "feat/x", token: "friend-pat-name" })]);
  const text = stringifyRollup(r);
  for (const s of ["secret/plan.md", "feat/x"]) assert.ok(!text.includes(s), s);
});

test("incremental (flush by flush) equals one-shot; slowest keeps the top 20; stable text", () => {
  const events = Array.from({ length: 60 }, (_, i) => ev({ at: `${D}T${String(10 + (i % 5)).padStart(2, "0")}:00:${String(i % 60).padStart(2, "0")}.000Z`, ms: i * 37, tool: i % 3 ? "grep_repo" : "github_api", gh: i % 4 }));
  const one = rollupOf(D, events);
  let text = null;
  for (let i = 0; i < events.length; i += 7) text = rollupUpdater(D, events.slice(i, i + 7))(text);
  assert.equal(text, stringifyRollup(one));
  assert.equal(one.slowest.length, SLOWEST_MAX);
  assert.equal(one.slowest[0].ms, 59 * 37);
  assert.equal(stringifyRollup(mergeRollups(emptyRollup(D), one)), stringifyRollup(one));
});

test("parseRollup: only missing days initialize; reject corrupt or unavailable history", () => {
  assert.deepEqual(inspectRollup(null, D), { status: "missing" });
  assert.deepEqual(inspectRollup(undefined, D), { status: "unavailable" });
  assert.deepEqual(inspectRollup(stringifyRollup(emptyRollup(D)), D), { status: "valid", rollup: emptyRollup(D) });
  const update = rollupUpdater(D, [ev({})]);
  for (const text of ["", Buffer.alloc(0), "nope", ...[{ day: "2026-12-07" }, { v: 99 }, { events: 5 }, { hours: { 13: { bad: {} } } }, { sources: [] }].map(p => JSON.stringify({ ...emptyRollup(D), ...p }))]) {
    assert.deepEqual(inspectRollup(text, D), { status: "invalid" });
    assert.throws(() => update(text), /invalid/);
  }
  assert.throws(() => update(undefined), /unavailable/);
  assert.equal(rollupOf(D, [ev({ at: "2026-12-07T23:59:00.000Z" })]).events, 0);
});

test("backfill script agrees with the live path and skips bad lines", () => {
  const events = [ev({}), ev({ tool: "commit_files", effect: "write", ms: 900 })];
  const raw = events.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n";
  const { rollup, bad } = rollupFromJsonl(raw, D);
  assert.equal(bad, 1);
  assert.equal(stringifyRollup(rollup), rollupUpdater(D, events)(null));
});

test("rebuild refuses incomplete history and removes the marker even for identical counts", async () => {
  const raw = JSON.stringify(ev({})) + "\n";
  const current = rebuildDay(raw, D, "broken");
  assert.throws(() => rebuildDay(raw + "{", D, current, true), /Incomplete/);
  assert.throws(() => rebuildDay(raw, D, rebuildDay(raw + raw, D)), /Fewer/);
  const writes = [];
  const env = { PTR_AUDIT_LOG_REPO: "o/r", BRANCH_IN: "logs", DRY_RUN: "true" };
  const request = async (url, { method, body }) => {
    if (url.includes("/contents/")) {
      assert.ok(url.endsWith("?ref=pinned"));
      return new Response(url.includes(".jsonl?") ? raw : url.includes(".rebuild.json?") ? "{}" : current);
    }
    if (method !== "GET") writes.push(JSON.parse(body));
    return Response.json({ object: { sha: "pinned" }, tree: { sha: "base" }, sha: "next" });
  };
  await rebuildRepo(D, env, request);
  assert.deepEqual(writes, []);
  await rebuildRepo(D, { ...env, DRY_RUN: "false" }, request);
  assert.equal(writes[0].tree[0].content, current);
  assert.equal(writes[0].tree[1].path, `github-mcp-usage/2026-12/${D}.rebuild.json`);
  assert.equal(writes[0].tree[1].sha, null);
  assert.deepEqual(writes[1].parents, ["pinned"]);
  assert.deepEqual(writes[2], { sha: "next", force: false });
});

test("audit flush: the rollup goes in the SAME append call, under USAGE_DIR/<yyyy-mm>/<day>.json; off = not sent", async () => {
  const calls = [];
  const appendText = async (a) => { calls.push(a); };
  const log = makeAuditLog({ repoSpec: "o/logs", appendText, branch: "main", dir: "github-mcp-audit", usage: { on: true, dir: "github-mcp-usage" } });
  log.add([ev({}), ev({ tool: "grep_repo" })]);
  await log.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, `github-mcp-audit/2026-12/${D}.jsonl`);
  assert.equal(calls[0].also.length, 1);
  assert.equal(calls[0].also[0].path, `github-mcp-usage/2026-12/${D}.json`);
  assert.ok(JSON.parse(calls[0].also[0].update(null)).events >= 2);
  const calls2 = [];
  const off = makeAuditLog({ repoSpec: "o/logs", appendText: async (a) => { calls2.push(a); }, branch: "main", usage: { on: false, dir: "x" } });
  off.add([ev({})]);
  await off.flush();
  assert.equal(calls2[0].also, undefined);
});

test("repo append: audit lines + rollup in one commit; a retry re-reads the rollup (no double count, no lost update); broken update keeps the lines", async () => {
  const store = { "u/2026-12/d.json": stringifyRollup(emptyRollup(D)) };
  const gh = async (m, url) => {
    if (url.includes("/contents/a")) { const e = new Error("nf"); e.status = 404; throw e; }
    if (url.includes("/contents/u")) return Buffer.from(store["u/2026-12/d.json"]);
    throw new Error("unexpected " + url);
  };
  let attempts = 0;
  const commitChanges = async (g, { build }) => {
    let files;
    // attempt 1 clashes: another flush commits its rollup first; attempt 2 must build on top of that
    attempts++; files = await build("HEAD");
    store["u/2026-12/d.json"] = rollupUpdater(D, [ev({ tool: "other_writer" })])(store["u/2026-12/d.json"]);
    attempts++; files = await build("HEAD2");
    for (const f of files) if (f.path.startsWith("u/")) store[f.path] = f.bytes.toString("utf8");
    return files;
  };
  const append = makeAuditAppend(gh, commitChanges);
  const add = rollupUpdater(D, [ev({})]);
  const files = await append({ owner: "o", repo: "r", branch: "main", path: "a/x.jsonl", message: "m", text: "{}\n", also: [{ path: "u/2026-12/d.json", update: (t) => add(t) }] });
  assert.equal(attempts, 2);
  assert.deepEqual(files.map((f) => f.path), ["a/x.jsonl", "u/2026-12/d.json"]);
  assert.equal(JSON.parse(store["u/2026-12/d.json"]).events, 2, "ours once + the other writer kept (re-read on retry)");
  const files2 = await append({ owner: "o", repo: "r", branch: "main", path: "a/x.jsonl", message: "m", text: "{}\n", also: [{ path: "u/2026-12/d.json", update: () => { throw new Error("boom"); } }] });
  assert.deepEqual(files2.map((f) => f.path), ["a/x.jsonl"]);
});

test("repo flush preserves unreadable rollups and commits a repair marker alongside the audit append", async () => {
  for (const [input, status] of [[Buffer.alloc(0), "invalid"], [Buffer.from([255]), "invalid"], [Buffer.from("{"), "invalid"], [503, "unavailable"], [404, "missing"]]) {
    const gh = async (_, url) => {
      if (url.includes(".jsonl?")) return Buffer.from("old\n");
      if (typeof input === "number") throw Object.assign(Error("private details"), { status: input });
      return input;
    };
    const append = makeAuditAppend(gh, async (_, { build }) => build("head"));
    const files = await append({ owner: "o", repo: "r", path: "a.jsonl", text: "new\n",
      also: [{ path: `u/2026-12/${D}.json`, update: rollupUpdater(D, [ev({})]) }] });
    assert.deepEqual(files.map(f => f.path), ["a.jsonl", `u/2026-12/${D}.rebuild.json`]);
    assert.equal(files[0].bytes.toString(), "old\nnew\n");
    assert.deepEqual(JSON.parse(files[1].bytes), { day: D, status });
  }
});

test("file sink: appends the lines and rewrites the rollup file next to them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-"));
  const append = makeFileAppend(dir);
  const upd = rollupUpdater(D, [ev({})]);
  await append({ path: "github-mcp-audit/2026-12/d.jsonl", text: "{}\n", also: [{ path: "github-mcp-usage/2026-12/d.json", update: upd }] });
  await append({ path: "github-mcp-audit/2026-12/d.jsonl", text: "{}\n", also: [{ path: "github-mcp-usage/2026-12/d.json", update: upd }] });
  assert.equal(fs.readFileSync(path.join(dir, "github-mcp-audit/2026-12/d.jsonl"), "utf8"), "{}\n{}\n");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "github-mcp-usage/2026-12/d.json"), "utf8")).events, 2);
  await assert.doesNotReject(append({ path: "a.jsonl", text: "x\n", also: [{ path: "../escape.json", update: () => "{}" }] }));
  assert.ok(!fs.existsSync(path.join(dir, "..", "escape.json")));
});

test("usageSettings: on by default, USAGE_ROLLUP=off, safe USAGE_DIR only", () => {
  assert.deepEqual(usageSettings({}), { on: true, dir: "github-mcp-usage" });
  assert.equal(usageSettings({ USAGE_ROLLUP: "OFF" }).on, false);
  assert.equal(usageSettings({ USAGE_DIR: "stats/usage" }).dir, "stats/usage");
  assert.equal(usageSettings({ USAGE_DIR: "../x" }).dir, "github-mcp-usage");
});

test("usage batch 2: example error messages per tool (max 5 distinct), merged across flushes and days, tests left out", async () => {
  const { summarise, MSG_PER_TOOL } = await import("../usage-rollup.mjs");
  const day = "2026-12-14";
  const ev = (i, msg, extra = {}) => ({ at: `${day}T10:0${i % 10}:00Z`, tool: "git_run", conn: "c1", decision: "allow", outcome: "error", err: "refused", msg, repo: "o/r", ms: 5, gh: 0, ...extra });
  const a = rollupOf(day, [ev(1, "git push is not allowed here"), ev(2, "git push is not allowed here", { repo: "o/r2" })]);
  assert.equal(a.msgs.git_run["git push is not allowed here"].n, 2);
  assert.equal(a.msgs.git_run["git push is not allowed here"].repo, "o/r2", "last repo kept");
  const many = rollupOf(day, Array.from({ length: 8 }, (_, i) => ev(i, "m" + i)));
  assert.equal(Object.keys(many.msgs.git_run).length, MSG_PER_TOOL, "capped per tool");
  const t = rollupOf(day, [ev(1, "secret test msg", { test: "1" }), { ...ev(2, "internal"), tool: "(internal)" }]);
  assert.equal(t.msgs, undefined, "test + internal calls keep no messages");
  const ok = rollupOf(day, [{ at: `${day}T10:00:00Z`, tool: "x", conn: "c", decision: "allow", outcome: "ok" }]);
  assert.equal(ok.msgs, undefined, "no map without errors (older files stay byte-identical)");
  const m = mergeRollups(a, a);
  assert.equal(m.msgs.git_run["git push is not allowed here"].n, 4);
  // round trip through the stored text + summarise over two days
  const back = parseRollup(stringifyRollup(m), day);
  const b2 = rollupOf("2026-12-15", [{ ...ev(1, "git push is not allowed here"), at: "2026-12-15T09:00:00Z" }, { ...ev(2, "unknown argument(s) per_page"), at: "2026-12-15T09:01:00Z", err: "bad_args", tool: "github_api" }]);
  const s = summarise([{ day, rollup: back }, { day: "2026-12-15", rollup: b2 }]);
  assert.equal(s.error_examples[0].msg, "git push is not allowed here");
  assert.equal(s.error_examples[0].n, 5);
  assert.equal(s.error_examples[0].last, "2026-12-15T09:00:00Z");
  assert.equal(s.error_examples[1].kind, "bad_args");
  assert.equal(summarise([{ day, rollup: ok }]).error_examples, undefined);
});

test("PR #411 r1: a newer message without repo clears the repo; sort is stable on ties", async () => {
  const { summarise } = await import("../usage-rollup.mjs");
  const day = "2026-12-14";
  const e = (at, repo) => ({ at, tool: "t", conn: "c", decision: "allow", outcome: "error", err: "other", msg: "boom", ...(repo ? { repo } : {}) });
  const r = rollupOf(day, [e(`${day}T10:00:00Z`, "o/r"), e(`${day}T11:00:00Z`)]);
  assert.equal(r.msgs.t.boom.repo, undefined);
  const s = summarise([{ day, rollup: r }]);
  assert.equal(s.error_examples[0].repo, null);
  const two = rollupOf(day, [{ ...e(`${day}T10:00:00Z`), msg: "b" }, { ...e(`${day}T10:00:00Z`), msg: "a" }]);
  assert.deepEqual(summarise([{ day, rollup: two }]).error_examples.map((x) => x.msg), ["a", "b"]);
});

test("usage batch 2: one connection only + compare with the days before", async () => {
  const { summarise, makeUsageReader, withUsage } = await import("../usage-rollup.mjs");
  const mk = (day, conn, n, extra = {}) => Array.from({ length: n }, (_, i) => ({ at: `${day}T10:0${i % 10}:00Z`, tool: "get_me", conn, decision: "allow", outcome: "ok", ms: 5, gh: 1, src: "app=1", ...extra }));
  const d1 = rollupOf("2026-12-14", [...mk("2026-12-14", "aaa", 3), ...mk("2026-12-14", "bbb", 2), { at: "2026-12-14T10:00:00Z", tool: "(internal)", area: "audit", decision: "note", gh: 4, src: "app=4" }]);
  const all = summarise([{ day: "2026-12-14", rollup: d1 }]);
  assert.equal(all.totals.calls, 5);
  assert.deepEqual(all.conn_ids, ["aaa", "bbb"]);
  assert.equal(all.filter, undefined);
  const one = summarise([{ day: "2026-12-14", rollup: d1 }], { conn: "aaa" });
  assert.equal(one.totals.calls, 3);
  assert.deepEqual(one.gh_by_source, { app: 3 }, "own requests only, no background");
  assert.deepEqual(one.conn_ids, ["aaa", "bbb"], "picker still lists everyone");
  assert.deepEqual(one.filter, { conn: "aaa" });
  // compare through the HTTP handler: 1 day vs the day before
  const files = { "2026-12-14": stringifyRollup(d1), "2026-12-15": stringifyRollup(rollupOf("2026-12-15", mk("2026-12-15", "aaa", 6))) };
  const reader = makeUsageReader({ readDay: async (d) => files[d] || null, now: () => Date.parse("2026-12-15T12:00:00Z") });
  const h = withUsage(() => {}, reader, () => true);
  const call = (url) => new Promise((resolve) => { const res = { writeHead(st) { this.st = st; }, end(b) { resolve({ st: this.st, body: JSON.parse(b) }); } }; h({ url, method: "GET" }, res); });
  const r = await call("/usage?days=1&compare=1");
  assert.equal(r.st, 200);
  assert.equal(r.body.totals.calls, 6);
  assert.deepEqual(r.body.previous.range, { from: "2026-12-14", to: "2026-12-14", days: 1 });
  assert.equal(r.body.previous.totals.calls, 5);
  const f = await call("/usage?days=1&compare=1&conn=bbb");
  assert.equal(f.body.totals.calls, 0);
  assert.equal(f.body.previous.totals.calls, 2, "filter applies to the period before too");
  const bad = await call("/usage?days=1&conn=" + encodeURIComponent("<x>"));
  assert.equal(bad.body.filter, undefined, "odd ids are ignored");
  const lr = makeUsageReader({ readDay: async (d) => files[d] || null, listDays: async () => ["2026-12-15"], now: () => Date.parse("2026-12-15T12:00:00Z") });
  const lh = withUsage(() => {}, lr, () => true);
  const first = await new Promise((resolve) => { const res = { writeHead(st) { this.st = st; }, end(b) { resolve(JSON.parse(b)); } }; lh({ url: "/usage?days=1&compare=1", method: "GET" }, res); });
  assert.equal(first.previous.days_with_data, 0, "before the first record: an empty comparison, not none");
  assert.equal(first.previous.totals.calls, 0);
  const no = await call("/usage?days=1");
  assert.equal(no.body.previous, undefined, "only on request");
});

test("usage batch 2: full_app risk per agent + writes per repository per day", async () => {
  const { summarise } = await import("../usage-rollup.mjs");
  const fe = (day, conn, risk, extra = {}) => ({ at: `${day}T09:00:00Z`, tool: "full_app", conn, decision: "allow", outcome: "ok", risk, ...extra });
  const w = (day, repo, n) => Array.from({ length: n }, () => ({ at: `${day}T09:00:00Z`, tool: "commit_files", conn: "aaa", effect: "write", decision: "allow", outcome: "ok", repo }));
  const a = rollupOf("2026-12-14", [fe("2026-12-14", "aaa", "1"), fe("2026-12-14", "aaa", "5"), fe("2026-12-14", "bbb", "3"), fe("2026-12-14", "aaa", "9"), fe("2026-12-14", "ccc", "4", { test: "1" }), ...w("2026-12-14", "o/r", 2)]);
  assert.deepEqual(a.fa, { "aaa|1": 1, "aaa|5": 1, "bbb|3": 1 }, "bad risk + test calls left out");
  assert.deepEqual(mergeRollups(a, a).fa["aaa|5"], 2);
  const b = rollupOf("2026-12-15", [fe("2026-12-15", "aaa", "5"), ...w("2026-12-15", "o/r", 5), ...w("2026-12-15", "o/x", 1)]);
  const s = summarise([{ day: "2026-12-14", rollup: a }, { day: "2026-12-15", rollup: b }]);
  assert.deepEqual(s.full_app.by_risk, { 1: 1, 3: 1, 5: 2 });
  assert.deepEqual(s.full_app.by_conn[0], { conn: "aaa", total: 3, 1: 1, 5: 2 });
  assert.deepEqual(s.repo_writes[0], { repo: "o/r", writes: 7, days: 2, busiest_day: "2026-12-15", busiest: 5 });
  assert.equal(summarise([{ day: "2026-12-14", rollup: a }], { conn: "bbb" }).full_app.by_conn.length, 1, "filter applies");
  const none = summarise([{ day: "2026-12-15", rollup: rollupOf("2026-12-15", [{ at: "2026-12-15T01:00:00Z", tool: "get_me", conn: "a", decision: "allow", outcome: "ok" }]) }]);
  assert.equal(none.full_app, undefined); assert.equal(none.repo_writes, undefined);
});
