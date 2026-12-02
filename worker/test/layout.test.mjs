import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings, roleFor, layoutOf, LAYER_B_TOOLS } from "../src/index.js";
import { _resetRate } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RK = "runner-key-xxxxxxxxxxxxxxxx";
const URL_A = "https://quiet-marble-otter.trycloudflare.com";
const URL_B = "https://brave-amber-heron.trycloudflare.com";
const TOOLS = [{ name: "list_files" }, { name: "github_api" }, { name: "git_run" }, { name: "gh_run" }];

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(extra = {}, state = {}) {
  _resetMemory(); _resetRate(); _resetSettings();
  return {
    MCP_KEY: KEY, RUNNER_KEY: RK, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", AUDIT: "off", PROFILES: "off",
    WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1",
    STATE: kv({ tools: { hash: "h", tools: TOOLS, at: 1 }, runner: { url: URL_A, run_id: "1", at: Date.now() }, ...state }),
    ...extra,
  };
}
let calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), body: init.body });
  if (String(url).includes("api.github.com")) return new Response(null, { status: 204 });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: String(url).startsWith(URL_B) ? "B" : "A" }] } }), { headers: { "content-type": "application/json" } });
};
const ctx = { waitUntil() {} };
async function call(env, name, args = {}) {
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env, ctx);
  return (await r.json()).result;
}
const post = (env, path, body) => worker.fetch(new Request(`https://x.workers.dev${path}`, {
  method: "POST", headers: { "content-type": "application/json", "x-runner-key": RK }, body: JSON.stringify(body) }), env, ctx);
const dispatches = () => calls.filter((c) => c.url.includes("/dispatches")).map((c) => JSON.parse(c.body).inputs);

test("single (default): every tool goes to the one runner", async () => {
  const env = setup({}, { runner_b: { url: URL_B, run_id: "2", at: Date.now() } });
  for (const n of ["list_files", "github_api", "git_run", "gh_run"]) assert.equal((await call(env, n)).content[0].text, "A", n);
});

test("split: layer-B tools go to runner B, the rest to A", async () => {
  const env = setup({ RUNNER_LAYOUT: "split" }, { runner_b: { url: URL_B, run_id: "2", at: Date.now() } });
  assert.equal((await call(env, "list_files")).content[0].text, "A");
  for (const n of LAYER_B_TOOLS) assert.equal((await call(env, n)).content[0].text, "B", n);
  // github_call is unwrapped first, so its INNER tool decides the runner
  assert.equal((await call(env, "github_call", { name: "gh_run", arguments: {} })).content[0].text, "B");
  assert.equal((await call(env, "github_call", { name: "list_files", arguments: {} })).content[0].text, "A");
});

test("split: B asleep -> only B is woken (role b), A keeps serving", async () => {
  const env = setup({ RUNNER_LAYOUT: "split" });
  calls = [];
  const r = await call(env, "git_run", { session_id: "x", args: ["status"] });
  assert.match(r.content[0].text, /^RUNNER_STARTING/);
  assert.deepEqual(dispatches(), [{ reason: "wake", role: "b" }]);
  assert.equal((await call(env, "list_files")).content[0].text, "A");
  assert.equal(dispatches().length, 1, "A was up: no second dispatch");
});

test("A asleep -> wake without role (unchanged dispatch body)", async () => {
  const env = setup({ RUNNER_LAYOUT: "split" });
  env.STATE.m.delete("runner");
  calls = [];
  await call(env, "list_files");
  assert.deepEqual(dispatches(), [{ reason: "wake" }]);
});

test("register / unregister per role; B never replaces A or the tool cache", async () => {
  const env = setup({ RUNNER_LAYOUT: "split" });
  const reg = await (await post(env, "/runner/register", { url: URL_B, run_id: "9", role: "b", tools: [{ name: "only_b" }] })).json();
  assert.equal(reg.role, "b");
  assert.equal(reg.tools_saved, false);
  assert.equal(JSON.parse(env.STATE.m.get("runner")).url, URL_A);
  assert.equal(JSON.parse(env.STATE.m.get("runner_b")).url, URL_B);
  assert.equal(JSON.parse(env.STATE.m.get("tools")).tools.length, TOOLS.length);
  assert.equal((await call(env, "gh_run")).content[0].text, "B");
  // a sign-off naming B's run only removes B
  await post(env, "/runner/unregister", { run_id: "9", role: "b" });
  assert.equal(env.STATE.m.has("runner_b"), false);
  assert.equal(env.STATE.m.has("runner"), true);
  // and an A sign-off with B's run id changes nothing
  const u = await (await post(env, "/runner/unregister", { run_id: "9" })).json();
  assert.equal(u.unregistered, false);
  assert.equal(env.STATE.m.has("runner"), true);
});

test("B fills the tool cache only when nothing is cached", async () => {
  const env = setup({ RUNNER_LAYOUT: "split" });
  env.STATE.m.delete("tools");
  const reg = await (await post(env, "/runner/register", { url: URL_B, run_id: "9", role: "b", tools: [{ name: "x" }] })).json();
  assert.equal(reg.tools_saved, true);
});

test("failed start of B releases only B's wake mark", async () => {
  const env = setup({ RUNNER_LAYOUT: "split" });
  env.STATE.m.delete("runner");
  calls = [];
  await call(env, "gh_run"); // wakes B
  await call(env, "list_files"); // wakes A
  assert.equal(dispatches().length, 2);
  const started = Date.now() + 1000;
  await post(env, "/runner/unregister", { failed_start: true, started_at: started, role: "b" });
  assert.equal(env.STATE.m.has("waking_b"), false);
  assert.equal(env.STATE.m.has("waking"), true);
  await call(env, "gh_run");
  assert.deepEqual(dispatches().map((d) => d.role || "a"), ["b", "a", "b"], "B can be woken again at once; A is not re-dispatched");
});

test("health shows both runners and the layout; RUNNER_LAYOUT is a runtime setting", async () => {
  const env = setup({}, { runner_b: { url: URL_B, run_id: "2", at: Date.now() } });
  let h = await (await worker.fetch(new Request("https://x.workers.dev/health"), env, ctx)).json();
  assert.equal(h.runner_b, "up");
  assert.equal(h.layout, undefined, "anonymous: no layout");
  h = await (await worker.fetch(new Request("https://x.workers.dev/health", { headers: { "x-runner-key": RK } }), env, ctx)).json();
  assert.equal(h.layout, "single");
  assert.equal((await post(env, "/admin/control", { action: "settings", values: { RUNNER_LAYOUT: "both" } })).status, 400);
  assert.equal((await post(env, "/admin/control", { action: "settings", values: { RUNNER_LAYOUT: "split" } })).status, 200);
  assert.equal((await call(env, "gh_run")).content[0].text, "B");
  h = await (await worker.fetch(new Request("https://x.workers.dev/health", { headers: { "x-runner-key": RK } }), env, ctx)).json();
  assert.equal(h.layout, "split");
});

test("pure helpers", () => {
  assert.equal(layoutOf({}), "single");
  assert.equal(layoutOf({ RUNNER_LAYOUT: "SPLIT" }), "split");
  assert.equal(layoutOf({ RUNNER_LAYOUT: "two" }), "single");
  assert.equal(roleFor({ RUNNER_LAYOUT: "split" }, "git_push"), "b");
  assert.equal(roleFor({ RUNNER_LAYOUT: "split" }, "git_branch_transfer"), "b");
  assert.equal(roleFor({ RUNNER_LAYOUT: "split" }, "commit_files"), "a");
  assert.equal(roleFor({}, "git_push"), "a");
});
