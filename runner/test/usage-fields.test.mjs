import test from "node:test";
import assert from "node:assert/strict";
import { runWithContext, runInternal, noteRequest, callRequests, requestSummary, takeInternalRequests } from "../call-context.mjs";
import { makeTokenPool } from "../token-pool.mjs";
import { makeAuditLog, cleanEvent } from "../audit.mjs";

// #160 part 1 (usage page): GitHub requests per call by token source + internal usage lines in the audit log.

const J = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test("inside a call: requests count per source; summary is sorted name=count + total", () => {
  takeInternalRequests();
  runWithContext({ requests: {} }, () => {
    noteRequest("primary"); noteRequest("app"); noteRequest("primary"); noteRequest("");
    assert.deepEqual(callRequests(), { primary: 2, app: 1 });
    assert.deepEqual(requestSummary(callRequests()), { src: "app=1,primary=2", gh: 3 });
  });
  assert.deepEqual(takeInternalRequests(), [], "nothing leaked into the internal tally");
  assert.deepEqual(requestSummary({}), { src: "", gh: 0 });
});

test("internal work: inherited areas count for the call; a clean area (audit) and no context go to the tally", async () => {
  takeInternalRequests();
  await runWithContext({ requests: {} }, async () => {
    await runInternal("guards", async () => { noteRequest("primary"); }); // acts for the call
    await runInternal("audit", async () => { noteRequest("app"); noteRequest("app"); }, { inherit: false });
    assert.deepEqual(callRequests(), { primary: 1 });
  });
  noteRequest("primary"); // no context at all
  const t = takeInternalRequests();
  assert.deepEqual(t.sort((a, b) => a.area.localeCompare(b.area)), [{ area: "audit", requests: { app: 2 } }, { area: "other", requests: { primary: 1 } }]);
  assert.deepEqual(takeInternalRequests(), [], "take clears the tally");
});

test("token pool: every GitHub request through pool.fetch is counted for the call under the source that sent it", async () => {
  takeInternalRequests();
  const fetchImpl = async (url) => {
    const u = String(url).replace("https://api.github.com", "");
    if (u === "/user") return J(200, { login: "alice" });
    return J(200, { ok: true }, { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" });
  };
  const pool = makeTokenPool({ primary: "P", fetchImpl, env: {} });
  await pool.init();
  takeInternalRequests(); // whatever init did is not part of this test
  await runWithContext({ requests: {} }, async () => {
    await pool.fetch("https://api.github.com/repos/alice/x");
    await pool.fetch("https://api.github.com/repos/alice/x/contents/a");
    assert.deepEqual(callRequests(), { primary: 2 });
  });
});

test("audit events keep src / gh / area; gh must be a number >= 0 (0 kept since PR #410)", () => {
  const e = cleanEvent({ tool: "t", decision: "allow", src: "app=1,primary=2", gh: 3, area: "audit", secret: "x" });
  assert.equal(e.src, "app=1,primary=2");
  assert.equal(e.gh, 3);
  assert.equal(e.area, "audit");
  assert.equal(e.secret, undefined);
  assert.equal(cleanEvent({ tool: "t", decision: "allow", gh: 0 }).gh, 0, "0 = no GitHub request (rolls up as none)");
  assert.equal(cleanEvent({ tool: "t", decision: "allow", gh: "x" }).gh, undefined);
});

test("audit flush: internal usage lines only ride along with real events (an idle server writes nothing)", async () => {
  takeInternalRequests();
  const writes = [];
  const log = makeAuditLog({ repoSpec: "me/logs", branch: "main", appendText: async (a) => { writes.push(a); }, now: () => new Date("2026-12-08T12:00:00Z") });
  noteRequest("app"); // e.g. the previous flush's own GitHub calls
  await log.flush();
  assert.equal(writes.length, 0, "nothing buffered: no write, the tally waits");
  log.add([{ at: "2026-12-08T12:00:00Z", tool: "read_file_any_size", decision: "allow", src: "primary=1", gh: 1 }]);
  await log.flush();
  assert.equal(writes.length, 1);
  const lines = writes[0].text.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { at: "2026-12-08T12:00:00Z", tool: "read_file_any_size", decision: "allow", src: "primary=1", gh: 1 });
  assert.deepEqual(lines[1], { at: "2026-12-08T12:00:00.000Z", tool: "(internal)", decision: "note", src: "app=1", area: "other", gh: 1 });
  assert.deepEqual(takeInternalRequests(), [], "the tally was taken");
});
