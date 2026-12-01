// TODO-6: when the admin page's auto-off timer runs out, the passcode file in the private repo must be deleted too.
// The Worker starts "admin page - DISABLE" (which deletes it): at once when the expiry is noticed, and from the cron.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { adminCleanupTick } from "../src/admin.js";

function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const RUNNER_KEY = "runner-key-ffffffffffff";
const env = () => ({ RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", STATE: kv() });
let dispatched = [];
function mockFetch(status = 204) {
  dispatched = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/dispatches")) dispatched.push({ url: String(url), body: init && init.body });
    return new Response(null, { status });
  };
}
const expired = (e) => e.STATE.m.set("admin", JSON.stringify({ enabled: true, pass_hash: "a".repeat(64), salt: "b".repeat(32), expires_at: new Date(Date.now() - 1000).toISOString(), sessions: [] }));
const ctx = () => { const p = []; return { p, waitUntil(x) { p.push(x); } }; };

test("expiry noticed on a request: page 404 at once AND admin-disable.yml dispatched", async () => {
  const e = env(); mockFetch(); expired(e);
  const r = await worker.fetch(new Request("https://w.workers.dev/admin"), e, ctx());
  assert.equal(r.status, 404);
  assert.equal(e.STATE.m.has("admin"), false);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].url, /\/repos\/o\/github-mcp\/actions\/workflows\/admin-disable\.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(dispatched[0].body), { ref: "main" });
  assert.equal(e.STATE.m.has("admin_cleanup"), false, "mark cleared after a successful dispatch");
});

test("cron: expired page that nobody opened is turned off and cleaned up", async () => {
  const e = env(); mockFetch(); expired(e);
  const c = ctx();
  await worker.scheduled({ cron: "*/5 * * * *" }, e, c);
  await Promise.all(c.p);
  assert.equal(e.STATE.m.has("admin"), false);
  assert.equal(dispatched.length, 1);
});

test("cron: nothing to do -> no dispatch (page on without timer, page off)", async () => {
  const e = env(); mockFetch();
  assert.equal(await adminCleanupTick(e), "none");
  e.STATE.m.set("admin", JSON.stringify({ enabled: true, expires_at: null }));
  assert.equal(await adminCleanupTick(e), "none");
  e.STATE.m.set("admin", JSON.stringify({ enabled: true, expires_at: new Date(Date.now() + 60000).toISOString() }));
  assert.equal(await adminCleanupTick(e), "none");
  assert.equal(dispatched.length, 0);
  assert.equal(e.STATE.m.has("admin"), true);
});

test("GitHub refuses the dispatch: mark kept and retried by the next tick", async () => {
  const e = env(); mockFetch(500); expired(e);
  assert.match(await adminCleanupTick(e), /500/);
  assert.equal(JSON.parse(e.STATE.m.get("admin_cleanup")).tries, 1);
  mockFetch(204);
  assert.equal(await adminCleanupTick(e), "dispatched");
  assert.equal(e.STATE.m.has("admin_cleanup"), false);
});

test("ENABLE clears a pending clean-up (it must not delete the NEW passcode); DISABLE clears it too", async () => {
  const e = env(); mockFetch(500); expired(e);
  await adminCleanupTick(e);
  assert.equal(e.STATE.m.has("admin_cleanup"), true);
  const control = (body) => worker.fetch(new Request("https://w.workers.dev/admin/control", {
    method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify(body),
  }), e, ctx());
  assert.equal((await control({ action: "enable", pass_hash: "c".repeat(64), salt: "d".repeat(32) })).status, 200);
  assert.equal(e.STATE.m.has("admin_cleanup"), false);
  mockFetch(204);
  assert.equal(await adminCleanupTick(e), "none", "the fresh page is left alone");
  e.STATE.m.set("admin_cleanup", JSON.stringify({ tries: 3 }));
  assert.equal((await control({ action: "disable" })).status, 200);
  assert.equal(e.STATE.m.has("admin_cleanup"), false);
});
