import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { cleanEvent, decodeAuditHeader, outcomeOf, makeAuditLog, withAudit, makeAuditAppend } from "../audit.mjs";

test("makeAuditAppend: any owner (no ALLOWED_OWNERS check); appends to an existing or new file at the head commit", async () => {
  const seen = [];
  const files = { "logs/a.jsonl": Buffer.from("old") };
  const gh = async (method, url) => {
    seen.push(url);
    const p = decodeURIComponent(url.split("/contents/")[1].split("?")[0]);
    if (files[p]) return files[p];
    const e = new Error("404"); e.status = 404; throw e;
  };
  const commit = async (g, o) => ({ files: await o.build("HEADSHA"), owner: o.owner });
  const app = makeAuditAppend(gh, commit);
  const r1 = await app({ owner: "someone-else", repo: "logs", branch: "main", path: "logs/a.jsonl", message: "m", text: "x\n" });
  assert.equal(r1.owner, "someone-else");
  assert.equal(r1.files[0].bytes.toString(), "old\nx\n");
  const r2 = await app({ owner: "someone-else", repo: "logs", branch: "main", path: "logs/new.jsonl", message: "m", text: "y\n" });
  assert.equal(r2.files[0].bytes.toString(), "y\n");
  assert.ok(seen[0].includes("ref=HEADSHA"));
});

const enc = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");

test("cleanEvent keeps only known short fields; needs tool + decision", () => {
  const e = cleanEvent({ tool: "get_me", decision: "allow", text: "secret", path: "p".repeat(500), ms: 12.6, conn: "abc" });
  assert.equal(e.text, undefined);
  assert.equal(e.path.length, 200);
  assert.equal(e.ms, 13);
  assert.ok(Date.parse(e.at));
  assert.equal(cleanEvent({ tool: "x" }), null);
  assert.equal(cleanEvent({ tool: "t", decision: "allow", lock: "open" }).lock, "open", "Worker branch lock passed open (#128)");
  assert.equal(cleanEvent({ tool: "t", decision: "allow", lock: "x".repeat(50) }).lock.length, 8);
  assert.equal(cleanEvent("nope"), null);
});

test("decodeAuditHeader tolerates garbage", () => {
  assert.deepEqual(decodeAuditHeader("%%%"), []);
  assert.deepEqual(decodeAuditHeader(enc({ not: "array" })), []);
  assert.equal(decodeAuditHeader(enc([{ tool: "a", decision: "allow" }, { bad: 1 }])).length, 1);
});

test("outcomeOf", () => {
  assert.equal(outcomeOf('{"result":{"isError":true}}'), "error");
  assert.equal(outcomeOf('{"result":{"content":[]}}'), "ok");
  assert.equal(outcomeOf('{"error":{"code":1}}'), "error");
  assert.equal(outcomeOf("not json"), undefined);
});

test("disabled without a valid repo spec: nothing buffered", async () => {
  const a = makeAuditLog({ repoSpec: "", appendText: async () => {} });
  assert.equal(a.enabled, false);
  assert.equal(a.add([{ tool: "x", decision: "allow" }]), 0);
  assert.equal(makeAuditLog({ repoSpec: "not a repo", appendText: async () => {} }).enabled, false);
});

test("flush appends JSON lines per day to <dir>/<YYYY-MM>/<day>.jsonl on the default branch", async () => {
  const writes = [];
  const a = makeAuditLog({ repoSpec: "me/private-logs", appendText: async (x) => { writes.push(x); return {}; }, getDefaultBranch: async () => "trunk", dir: "aud" });
  a.add([{ at: "2026-12-01T01:00:00Z", tool: "a", decision: "allow" }, { at: "2026-12-02T01:00:00Z", tool: "b", decision: "deny" }, { at: "2026-12-01T02:00:00Z", tool: "c", decision: "allow" }]);
  const r = await a.flush();
  assert.equal(r.written, 3);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].path, "aud/2026-12/2026-12-01.jsonl");
  assert.equal(writes[0].branch, "trunk");
  assert.equal(writes[0].owner, "me");
  assert.equal(writes[0].text.trim().split("\n").length, 2);
  assert.equal(a.size(), 0);
});

test("failed flush keeps events, hides the repo name in the error, and retries", async () => {
  let fail = true;
  const writes = [];
  const a = makeAuditLog({ repoSpec: "me/private-logs", branch: "main", appendText: async (x) => { if (fail) throw new Error("boom on me/private-logs"); writes.push(x); } });
  a.add([{ tool: "a", decision: "allow" }]);
  await a.flush();
  assert.equal(a.size(), 1);
  assert.equal(a.stats().failures, 1);
  assert.ok(!a.stats().last_error.includes("private-logs"));
  fail = false;
  await a.flush();
  assert.equal(a.size(), 0);
  assert.equal(writes.length, 1);
});

test("flushes never overlap", async () => {
  let active = 0, maxActive = 0;
  const a = makeAuditLog({ repoSpec: "me/l", branch: "main", appendText: async () => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 5)); active--; } });
  a.add([{ tool: "a", decision: "allow" }]);
  const p1 = a.flush();
  a.add([{ tool: "b", decision: "allow" }]);
  const p2 = a.flush();
  await Promise.all([p1, p2]);
  assert.equal(maxActive, 1);
  assert.equal(a.stats().written, 2);
});

function fakeReq(url, headers = {}, body = "") {
  const r = new EventEmitter();
  r.url = url; r.method = "POST"; r.headers = headers;
  r[Symbol.asyncIterator] = async function* () { if (body) yield Buffer.from(body); };
  return r;
}
function fakeRes() {
  const res = { status: 0, body: "", writeHead(s) { res.status = s; }, write(c) { res.body += c; return true; }, end(c) { if (c) res.body += c; res.done = true; } };
  return res;
}

test("withAudit: X-Audit events get outcome + duration; /audit needs the key", async () => {
  const added = [];
  const audit = { enabled: true, add: (evs) => { added.push(...evs); return added.length; } };
  const keyOk = (req) => req.headers["x-runner-key"] === "k";
  const inner = async (req, res) => { res.writeHead(200); res.end('{"jsonrpc":"2.0","id":1,"result":{"isError":true}}'); };
  const h = withAudit(inner, audit, keyOk);
  await h(fakeReq("/mcp", { "x-runner-key": "k", "x-audit": enc([{ tool: "t", decision: "allow" }, { tool: "d", decision: "deny" }]) }), fakeRes());
  assert.equal(added.length, 2);
  assert.equal(added[0].outcome, "error");
  assert.ok(added[0].ms >= 0);
  assert.equal(added[1].outcome, undefined);
  // without the key: header ignored
  await h(fakeReq("/mcp", { "x-audit": enc([{ tool: "t", decision: "allow" }]) }), fakeRes());
  assert.equal(added.length, 2);
  const bad = fakeRes();
  await h(fakeReq("/audit", {}, '{"events":[{"tool":"x","decision":"deny"}]}'), bad);
  assert.equal(bad.status, 401);
  const ok = fakeRes();
  await h(fakeReq("/audit", { "x-runner-key": "k" }, '{"events":[{"tool":"x","decision":"deny"}]}'), ok);
  assert.equal(ok.status, 200);
  assert.equal(added.length, 3);
});

test("errMsgOf: only kind other, quotes / secrets / long ids removed, tags dropped, max 120 chars; wrapper logs it", async () => {
  const { errMsgOf, MSG_MAX } = await import("../audit.mjs");
  const reply = (t) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: t }] } });
  assert.equal(errMsgOf(reply("GitHub API 404: not found"), "not_found"), undefined);
  const tok = "ghp_" + "A".repeat(36);
  const m = errMsgOf(reply(`boom: token ${tok} and file "secret line of code" and 'x y' sha ${"f".repeat(40)} <Error><Code>X</Code></Error>`), "other");
  assert.ok(!m.includes(tok) && !m.includes("secret line") && !m.includes("f".repeat(40)) && !m.includes("<"), m);
  assert.match(m, /^boom: token \[secret\] and file … and … sha \[id\]/);
  const long = errMsgOf(reply("word ".repeat(100)), "other");
  assert.equal(long.length, MSG_MAX);
  assert.equal(errMsgOf("not json", "other"), undefined);
  // refusals keep their reason too (which command / option was refused), quoted values still blanked
  assert.equal(errMsgOf(reply("git_run: git push is not allowed here (allowed: add, commit; pushing is git_push)"), "refused"),
    "git_run: git push is not allowed here (allowed: add, commit; pushing is git_push)");
  assert.equal(errMsgOf(reply('git_run: "/etc/passwd" points outside the work tree'), "refused"), "git_run: \u2026 points outside the work tree");
  // bad_args keeps its reason (2026-12-12): which argument was wrong / what the tool takes
  assert.equal(errMsgOf(reply("lines start at 9 but the file has 3 line(s)"), "bad_args"), "lines start at 9 but the file has 3 line(s)");
  assert.equal(errMsgOf(reply("actions_list failed: unknown argument(s) per_page; actions_list takes method, owner, perPage, repo."), "bad_args"),
    "actions_list failed: unknown argument(s) per_page; actions_list takes method, owner, perPage, repo.");
  assert.equal(errMsgOf(reply("unknown argument(s) x; " + "takes ".repeat(40)), "bad_args").length, MSG_MAX, "long bad_args text is cut");
  assert.equal(errMsgOf(reply('bad path "secret/file name.txt" given'), "bad_args"), "bad path \u2026 given", "quoted values still blanked");
  // kinds that can quote file content stay without msg
  assert.equal(errMsgOf(reply('old text not found; closest line 12: "const key = 1"'), "no_match"), undefined, "no_match stays without msg");
  assert.equal(errMsgOf(reply("found 2 time(s)"), "ambiguous"), undefined);
  assert.equal(errMsgOf(reply("GitHub API 404: not found"), "not_found"), undefined);
  const ev = cleanEvent({ tool: "t", decision: "allow", msg: "z".repeat(500) });
  assert.equal(ev.msg.length, 160);
});

test("failed command tools (gh_run / git_run / run_command): kind from stderr, msg = command + exit + stderr", async () => {
  const { errKindOf, errMsgOf, commandErrorText } = await import("../audit.mjs");
  const reply = (o) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: JSON.stringify(o, null, 1) }] } });
  const gh404 = reply({ exit_code: 1, failed: true, command: "gh pr view", effect: "read", repo: "o/r", stdout: "", stderr: "HTTP 404: Not Found (https://api.github.com/repos/o/r/pulls/9)\n" });
  assert.equal(errKindOf(gh404), "not_found", "was other: the JSON keys hid the stderr meaning");
  const odd = reply({ exit_code: 1, failed: true, command: "gh workflow run", stdout: "", stderr: "could not create workflow dispatch event: HTTP 422: Workflow does not have workflow_dispatch trigger" });
  assert.equal(errKindOf(odd), "other");
  assert.equal(errMsgOf(odd, "other"), "gh workflow exit 1: could not create workflow dispatch event: HTTP 422: Workflow does not have workflow_dispatch trigger");
  // only the first 2 words of a command are kept (a git commit message or file name never reaches the log)
  assert.equal(commandErrorText(JSON.stringify({ command: "git commit -m secret words", exit_code: 128, stderr: "fatal: boom" })), "git commit exit 128: fatal: boom");
  assert.equal(commandErrorText(JSON.stringify({ command: "npm test", exit_code: 2, stdout: "1 failing" })), "npm test exit 2: 1 failing", "stdout when stderr is empty");
  assert.equal(commandErrorText("{\"a\":1}"), null, "no exit_code: not a command result");
  assert.equal(commandErrorText("plain words"), null);
  const plain = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "GitHub API 404: not found" }] } });
  assert.equal(errKindOf(plain), "not_found", "other replies unchanged");
  assert.equal(errKindOf(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } })), undefined);
});

test("PR #410 review: an explicit gh: 0 survives cleanEvent and rolls up as \"none\", not \"unknown\"", async () => {
  const { sourceKey } = await import("../usage-rollup.mjs");
  const e = cleanEvent({ tool: "server_info", decision: "allow", outcome: "ok", gh: 0 });
  assert.equal(e.gh, 0, "zero kept");
  assert.equal(sourceKey(e), "none");
  assert.equal(cleanEvent({ tool: "t", decision: "allow", gh: 3 }).gh, 3);
  for (const bad of [-1, "x", null, ""]) assert.equal(cleanEvent({ tool: "t", decision: "allow", gh: bad }).gh, undefined, String(bad));
  const old = cleanEvent({ tool: "t", decision: "allow", outcome: "ok" });
  assert.equal(sourceKey(old), "unknown", "lines from before #160 stay unknown");
});

test("usage batch 2: audit keeps a full_app risk 1-5 only", () => {
  assert.equal(cleanEvent({ tool: "full_app", decision: "allow", risk: 4 }).risk, "4");
  assert.equal(cleanEvent({ tool: "full_app", decision: "allow", risk: "x" }).risk, undefined);
  assert.equal(cleanEvent({ tool: "full_app", decision: "allow", risk: 0 }).risk, undefined);
});
