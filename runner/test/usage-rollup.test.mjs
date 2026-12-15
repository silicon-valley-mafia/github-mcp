// #160 part 2: daily usage rollups.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addEvent, emptyRollup, mergeRollups, rollupOf, rollupUpdater, parseRollup, stringifyRollup, sourceKey, usageSettings, MS_BUCKETS, SLOWEST_MAX } from "../usage-rollup.mjs";
import { makeAuditLog, makeAuditAppend } from "../audit.mjs";
import { makeFileAppend } from "../audit-sink.mjs";
import { rollupFromJsonl } from "../../scripts/usage-rollup.mjs";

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
  let text = "";
  for (let i = 0; i < events.length; i += 7) text = rollupUpdater(D, events.slice(i, i + 7))(text);
  assert.equal(text, stringifyRollup(one));
  assert.equal(one.slowest.length, SLOWEST_MAX);
  assert.equal(one.slowest[0].ms, 59 * 37);
  assert.equal(stringifyRollup(mergeRollups(emptyRollup(D), one)), stringifyRollup(one));
});

test("parseRollup: wrong day / version / garbage start from empty; other days' events are ignored", () => {
  assert.equal(parseRollup("nope", D).events, 0);
  assert.equal(parseRollup(JSON.stringify({ ...emptyRollup("2026-12-07"), events: 5 }), D).events, 0);
  assert.equal(parseRollup(JSON.stringify({ ...emptyRollup(D), v: 99, events: 5 }), D).events, 0);
  assert.equal(rollupOf(D, [ev({ at: "2026-12-07T23:59:00.000Z" })]).events, 0);
});

test("backfill script agrees with the live path and skips bad lines", () => {
  const events = [ev({}), ev({ tool: "commit_files", effect: "write", ms: 900 })];
  const raw = events.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n";
  const { rollup, bad } = rollupFromJsonl(raw, D);
  assert.equal(bad, 1);
  assert.equal(stringifyRollup(rollup), rollupUpdater(D, events)(""));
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
  assert.ok(JSON.parse(calls[0].also[0].update("")).events >= 2);
  const calls2 = [];
  const off = makeAuditLog({ repoSpec: "o/logs", appendText: async (a) => { calls2.push(a); }, branch: "main", usage: { on: false, dir: "x" } });
  off.add([ev({})]);
  await off.flush();
  assert.equal(calls2[0].also, undefined);
});

test("repo append: audit lines + rollup in one commit; a retry re-reads the rollup (no double count, no lost update); broken update keeps the lines", async () => {
  const store = { "u/2026-12/d.json": "" };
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
