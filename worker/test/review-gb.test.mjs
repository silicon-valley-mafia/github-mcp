// Agent review 2026-12-13 (TODO 376), medium batch G-B: G7 (wake never replaces a healthy runner; /wake needs a live
// connection), G31 (file links follow the connection's current state). G30 is in admin-repos.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { wake, _resetMemory, connectionOff } from "../src/index.js";

const SRC = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
}
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
let calls = [];
function mock(runs, statusCode) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET" });
    if (u.includes("/runs?")) return Response.json({ workflow_runs: runs });
    if (u.endsWith("/force-cancel")) return new Response(null, { status: 202 });
    if (u.includes("/dispatches")) return new Response(null, { status: 204 });
    if (u.startsWith("https://runner.example/status")) return statusCode ? new Response("{}", { status: statusCode }) : Promise.reject(new Error("connect failed"));
    return new Response("unexpected", { status: 500 });
  };
}
const env = () => ({
  MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", RUNNER_KEY: "k",
  STATE: kv({ runner: { url: "https://runner.example", run_id: "111", at: Date.now() - 180000 }, last_reg: "111" }),
});
const live = [{ id: 111, status: "in_progress", display_title: "runner: wake role=a slot=default", run_started_at: ago(30), created_at: ago(30) }];

test("G7: a registered runner that answers is never force-cancelled; no new run is dispatched", async () => {
  _resetMemory();
  mock(live, 200);
  const e = env();
  assert.equal(await wake(e), "already-starting");
  assert.equal(calls.filter((c) => c.url.endsWith("/force-cancel")).length, 0, "healthy runner kept (old code: cancelled)");
  assert.equal(calls.filter((c) => c.url.includes("/dispatches")).length, 0);
  assert.match(JSON.parse(e.STATE.m.get("last_wake")).why, /registered runner answers/);
});

test("G7: a registered runner that does NOT answer is still replaced (stuck-run rescue unchanged)", async () => {
  _resetMemory();
  mock(live, null);
  assert.equal(await wake(env()), "started");
  assert.deepEqual(calls.filter((c) => c.url.endsWith("/force-cancel")).map((c) => c.url.match(/runs\/(\d+)\//)[1]), ["111"]);
});

test("G7 / G31: connectionOff = switched off or expired", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  assert.equal(connectionOff({ enabled: true, expires_at: null }, now), false);
  assert.equal(connectionOff({ enabled: false }, now), true);
  assert.equal(connectionOff({ enabled: true, expires_at: "2026-12-13T11:59:00Z" }, now), true);
  assert.equal(connectionOff({ enabled: true, expires_at: "2026-12-14T00:00:00Z" }, now), false);
  assert.equal(connectionOff(null, now), false, "profiles off: nothing to check");
});

test("G7 / G31: /wake, file links and tools/list are wired to the checks", () => {
  const w = SRC.slice(SRC.indexOf('if (path === "/wake"'), SRC.indexOf('if (path === "/wake"') + 1000); // 3f-2: the tap lines made the block longer
  assert.match(w, /connectionProfile\(env, wk\)/);
  assert.match(w, /connectionOff\(wc\.profile, wAt\)\) return json\(\{ error: "this connection is switched off or expired" \}, 403\)/);
  const f = SRC.slice(SRC.indexOf("async function handleFilesRoute"), SRC.indexOf("async function handleRegister"));
  const at = (s) => f.indexOf(s);
  assert.ok(at("connectionOff(fc.profile") > 0 && at("connectionOff(fc.profile") < at("handleDownload("), "checked before any download / upload");
  assert.match(SRC, /if \(!cached\) ctx\.waitUntil\(\(async \(\) => \{ if \(!\(await getRunner\(env\)\)\) await wake\(env\); \}\)\(\)/);
  assert.doesNotMatch(SRC, /if \(!cached\) ctx\.waitUntil\(wake\(env\)/);
});

// 3f-3 (gaOA01 review of #453, finding 1): ONE clock per classic decision. /wake and the file links read the time once
// and give that same value to connectionOff and to the tap, so the check equals main's single read even at the expiry
// instant (main: connectionOff read Date.now() itself, once). No other clock read lies between the capture and the check.
test("3f-3: /wake and file links decide with ONE clock read, shared by connectionOff and the tap", () => {
  const w = SRC.slice(SRC.indexOf('if (path === "/wake"'), SRC.indexOf('if (path === "/wake"') + 1000);
  const wc = w.slice(w.indexOf("const wAt = Date.now();"), w.indexOf("connectionOff(wc.profile, wAt)"));
  assert.ok(wc.length > 0, "/wake: wAt is read before the check");
  assert.equal((wc.match(/Date\.now\(\)/g) || []).length, 1, "/wake: no second clock read before the check");
  assert.match(w, /tapDecision\(ctx, env, wc, "wake", null, !wOff, "connection_off", wAt\)/);
  const f = SRC.slice(SRC.indexOf("async function handleFilesRoute"), SRC.indexOf("async function handleRegister"));
  assert.match(f, /const fAt = Date\.now\(\);[^\n]*\n\s*const fOff = !!\(fc && connectionOff\(fc\.profile, fAt\)\);/);
  assert.match(f, /tapDecision\(ctx, env, fc, "files", null, !fOff, "connection_off", fAt\)/);
  // rate refusals are stamped at the limiter, with the limiter's own clock
  assert.match(SRC, /const rateAt = Date\.now\(\);[^\n]*\n\s*if \(!rateOk\(conn\.id, conn\.profile\.calls_per_minute, rateAt\)\)/);
  assert.match(SRC, /tapDecision\(ctx, env, conn, "call", String\(name \|\| ""\), false, "rate_limited", rateAt\)/);
});
