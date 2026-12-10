// runner/aggregator.mjs makeGh: reads (GET/HEAD) are retried on GitHub 502/503/504 and dropped connections
// (live 2026-12-10: grep_repo failed twice with "503 No server is currently available"); writes never are.
import test from "node:test";
import assert from "node:assert/strict";
import { makeGh, ghRetryStats, ghReadRetries, transientWaitMs } from "../aggregator.mjs";
import { makeLabeler } from "../ifc.mjs";

function reply(status, body = "{}", headers = {}) {
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
}
function rig(script) {
  const calls = [], waits = [];
  const fetchImpl = async (url, init) => {
    calls.push([init.method, url]);
    const s = script[Math.min(calls.length - 1, script.length - 1)];
    if (s instanceof Error) throw s;
    return s;
  };
  const gh = makeGh("tok", fetchImpl, { sleep: async (ms) => { waits.push(ms); }, retries: 2 });
  return { gh, calls, waits };
}
const reset = () => Object.assign(ghRetryStats, { retried: 0, recovered: 0, gave_up: 0, last: null });

test("GET: 503 then 200 -> answer, one retry, recovered", async () => {
  reset();
  const r = rig([reply(503, '{"message":"No server is currently available"}'), reply(200, '{"a":1}')]);
  const out = await r.gh("GET", "/repos/o/r");
  assert.deepEqual(out, { status: 200, data: { a: 1 } });
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.waits, [500]);
  assert.equal(ghRetryStats.retried, 1);
  assert.equal(ghRetryStats.recovered, 1);
  assert.equal(ghRetryStats.gave_up, 0);
  assert.equal(ghRetryStats.last.why, "HTTP 503");
  assert.equal(ghRetryStats.last.path, "/repos/o/r");
});

test("GET raw (archive): 502, 504, 200 -> bytes after two retries", async () => {
  reset();
  const r = rig([reply(502), reply(504), reply(200, "TGZ")]);
  const buf = await r.gh("GET", "/repos/o/r/tarball/main", undefined, { raw: true });
  assert.equal(buf.toString(), "TGZ");
  assert.deepEqual(r.waits, [500, 1500]);
  assert.equal(ghRetryStats.recovered, 1);
});

test("GET: still 503 after all retries -> the same GitHub error as before, gave_up counted", async () => {
  reset();
  const r = rig([reply(503, '{"message":"down"}')]);
  await assert.rejects(r.gh("GET", "/repos/o/r"), (e) => e.status === 503 && /GitHub API 503: down/.test(e.message));
  assert.equal(r.calls.length, 3);
  assert.equal(ghRetryStats.gave_up, 1);
  // live 2026-12-10: the message now says it was retried and the trouble is GitHub's
  const r2 = rig([reply(503, '{"message":"no healthy upstream"}')]);
  await assert.rejects(r2.gh("GET", "/repos/o/r"), (e) => e.message === "GitHub API 503: no healthy upstream (tried 3 times; GitHub's servers are having trouble - try again in a minute)");
  const r3 = rig([reply(502, "bad")]);
  await assert.rejects(r3.gh("GET", "/x", undefined, { raw: true }), /^Error: GitHub API 502: bad \(tried 3 times;/);
  const r4 = rig([reply(404, '{"message":"Not Found"}')]);
  await assert.rejects(r4.gh("GET", "/x"), (e) => e.message === "GitHub API 404: Not Found", "other statuses unchanged");
});

test("GET: dropped connection then 200 -> answer; network error every time -> thrown after 3 tries", async () => {
  reset();
  const ok = rig([new TypeError("fetch failed"), reply(200, '{"b":2}')]);
  assert.deepEqual((await ok.gh("GET", "/x")).data, { b: 2 });
  assert.match(ghRetryStats.last.why, /^network: fetch failed/);
  const bad = rig([new TypeError("fetch failed")]);
  await assert.rejects(bad.gh("GET", "/x"), /fetch failed/);
  assert.equal(bad.calls.length, 3);
});

test("writes (POST/PUT/PATCH/DELETE) are never retried", async () => {
  for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
    reset();
    const r = rig([reply(503, '{"message":"down"}'), reply(200)]);
    await assert.rejects(r.gh(m, "/repos/o/r/git/refs", { a: 1 }), /^Error: GitHub API 503: down \(a 5xx answer to a write: GitHub may still have done it - check before repeating\)$/);
    assert.equal(r.calls.length, 1, m);
    assert.equal(ghRetryStats.retried, 0, m);
    const n = rig([new TypeError("fetch failed"), reply(200)]);
    await assert.rejects(n.gh(m, "/repos/o/r/git/refs", { a: 1 }), /fetch failed/);
    assert.equal(n.calls.length, 1, m);
  }
});

test("not retried: other errors (404, 500, 429) and a 503 the caller allows", async () => {
  for (const s of [404, 500, 429]) {
    const r = rig([reply(s), reply(200)]);
    await assert.rejects(r.gh("GET", "/x"), (e) => e.status === s);
    assert.equal(r.calls.length, 1, String(s));
  }
  const a = rig([reply(503), reply(200)]);
  assert.equal((await a.gh("GET", "/x", undefined, { allow: [503] })).status, 503);
  assert.equal(a.calls.length, 1);
});

test("Retry-After honoured, capped at 5 s; GH_READ_RETRIES setting", async () => {
  assert.equal(transientWaitMs(0, "2"), 2000);
  assert.equal(transientWaitMs(0, "120"), 5000);
  assert.equal(transientWaitMs(0, null), 500);
  assert.equal(transientWaitMs(1, ""), 1500);
  assert.equal(transientWaitMs(1, "junk"), 1500);
  const r = rig([reply(503, "{}", { "retry-after": "1" }), reply(200)]);
  await r.gh("GET", "/x");
  assert.deepEqual(r.waits, [1000]);
  assert.equal(ghReadRetries({}), 2);
  assert.equal(ghReadRetries({ GH_READ_RETRIES: "0" }), 0);
  assert.equal(ghReadRetries({ GH_READ_RETRIES: "4" }), 4);
  assert.equal(ghReadRetries({ GH_READ_RETRIES: "99" }), 2);
  assert.equal(ghReadRetries({ GH_READ_RETRIES: "x" }), 2);
  const none = makeGh("t", async () => reply(503), { sleep: async () => {}, retries: 0 });
  await assert.rejects(none("GET", "/x"), /503/);
});

test("ifc: a failed visibility lookup keeps the repository and the reason", async () => {
  const gh = async () => { const e = new Error("GitHub API 503: No server is currently available"); e.status = 503; throw e; };
  const l = makeLabeler({ gh, env: {}, now: () => 0 });
  assert.equal(await l.labelFor("list_files", { owner: "o", repo: "r" }, {}), null);
  const s = l.stats();
  assert.equal(s.lookup_failures, 1);
  assert.equal(s.last_failure.repo, "o/r");
  assert.match(s.last_failure.why, /503/);
  assert.equal(s.last_failure.at, "1970-01-01T00:00:00.000Z");
});
