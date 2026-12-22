import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { _resetRate } from "../src/profiles.js";
import { TaskStore, taskView, wantsTasks, taskEligible, TASK_STALE_MS, TASKS_EXT } from "../src/tasks.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const KEY2 = "client-key-bbbbbbbbbbbbbbbb";
const RK = "runner-key-xxxxxxxxxxxx";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
const V = "2026-07-28";

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
// In-memory Durable Object namespace: one TaskStore per name, storage = Map.
function doNamespace() {
  const objs = new Map();
  return {
    objs,
    idFromName: (n) => n,
    get(id) {
      if (!objs.has(id)) {
        const data = new Map();
        const storage = { async get(k) { return data.get(k); }, async put(k, v) { data.set(k, structuredClone(v)); }, async delete(k) { data.delete(k); },
          async deleteAll() { data.clear(); }, async setAlarm() {}, data };
        objs.set(id, { obj: new TaskStore({ storage }), storage });
      }
      const o = objs.get(id);
      return { fetch: (url, init) => o.obj.fetch(new Request(url, init)) };
    },
  };
}
function setup(extra = {}, caps = ["unwrap", "tasks"]) {
  _resetMemory(); _resetRate();
  return {
    MCP_KEY: `${KEY},${KEY2}`, RUNNER_KEY: RK, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", PROFILES: "off", TASK_STORE: doNamespace(), ...extra,
    STATE: kv({ tools: { hash: "h", tools: [{ name: "wait_for_checks" }], at: 1 }, runner: { url: TUNNEL, run_id: "1", at: Date.now(), caps } }),
  };
}
let calls = [];
let runnerMode = "task"; // "task": 202 for x-mcp-task calls; "sync": always a normal reply
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {}, body: init.body });
  if (String(url).endsWith("/audit")) return new Response("{}", { status: 200 });
  if (runnerMode === "task" && init.headers && init.headers["x-mcp-task"]) return new Response(JSON.stringify({ accepted: true }), { status: 202, headers: { "content-type": "application/json" } });
  // agent review 2026-12-13: answer with the request's own id (the Worker now checks it on JSON replies too)
  let id = 1; try { id = JSON.parse(init.body).id ?? 1; } catch {}
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ran" }] } }), { headers: { "content-type": "application/json" } });
};
const waits = [];
const ctx = { waitUntil(p) { waits.push(p); } };
const runs = () => calls.filter((c) => c.url === `${TUNNEL}/mcp`);
const CAPS = { extensions: { [TASKS_EXT]: {} } };
async function modern(env, method, params, { key = KEY, caps = CAPS, name } = {}) {
  const p = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": caps } };
  const nm = name ?? (method === "tools/call" ? p.name : p.taskId);
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key, "mcp-protocol-version": V, "mcp-method": method, ...(nm ? { "mcp-name": nm } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: p }),
  }), env, ctx);
  await Promise.all(waits.splice(0));
  return { status: r.status, body: await r.json() };
}
async function runnerReport(env, body, key = RK) {
  const r = await worker.fetch(new Request("https://x.workers.dev/runner/task", {
    method: "POST", headers: { "content-type": "application/json", "x-runner-key": key }, body: JSON.stringify(body),
  }), env, ctx);
  return { status: r.status, body: await r.json() };
}
const WAIT = { name: "wait_for_checks", arguments: { owner: "o", repo: "r", pull_number: 1 } };

test("wantsTasks / taskEligible", () => {
  assert.equal(wantsTasks(CAPS), true);
  assert.equal(wantsTasks({ extensions: {} }), false);
  assert.equal(wantsTasks({ extensions: { [TASKS_EXT]: true } }), false);
  assert.equal(wantsTasks(null), false);
  const env = { TASK_STORE: {} }, runner = { caps: ["tasks"] };
  assert.equal(taskEligible(env, runner, "wait_for_checks", WAIT.arguments, CAPS), true);
  assert.equal(taskEligible(env, runner, "download_folder", { owner: "o", repo: "r", path: "", save_to: { owner: "o", repo: "r", branch: "b", path: "x.zip" } }, CAPS), false, "a write is never a task");
  assert.equal(taskEligible(env, runner, "commit_files", {}, CAPS), false);
  assert.equal(taskEligible(env, { caps: ["unwrap"] }, "wait_for_checks", {}, CAPS), false, "old runner");
  assert.equal(taskEligible({ ...env, TASKS: "off" }, runner, "wait_for_checks", {}, CAPS), false);
  assert.equal(taskEligible({}, runner, "wait_for_checks", {}, CAPS), false, "no Durable Object binding");
});

test("discover advertises the extension only when tasks are on", async () => {
  let r = await modern(setup({ FILES: "off", SKILLS: "off" }), "server/discover", {});
  assert.deepEqual(r.body.result.capabilities.extensions, { [TASKS_EXT]: {} });
  r = await modern(setup({ TASKS: "off", FILES: "off", SKILLS: "off" }), "server/discover", {});
  assert.equal(r.body.result.capabilities.extensions, undefined);
});

test("task flow: CreateTaskResult at once -> working -> runner report -> completed with the tool result", async () => {
  calls = []; runnerMode = "task";
  const env = setup();
  const c = await modern(env, "tools/call", WAIT);
  const t = c.body.result;
  assert.equal(t.resultType, "task");
  assert.match(t.taskId, /^[0-9a-f-]{36}$/);
  assert.equal(t.status, "working");
  assert.equal(t.pollIntervalMs, 3000);
  assert.equal(runs().length, 1);
  assert.equal(runs()[0].headers["x-mcp-task"], t.taskId, "the runner is told the task id");
  assert.equal(Number(runs()[0].headers['x-mcp-deadline-ms']),Date.parse(t.createdAt)+TASK_STALE_MS);
  let g = await modern(env, "tasks/get", { taskId: t.taskId });
  assert.equal(g.body.result.resultType, "complete");
  assert.equal(g.body.result.status, "working");
  assert.equal(g.body.result.principal, undefined, "internal fields stay inside");
  assert.equal((await runnerReport(env, { taskId: t.taskId, result: { content: [{ type: "text", text: "checks green" }] } }, "wrong-key")).status, 401);
  assert.equal((await runnerReport(env, { taskId: t.taskId, result: { content: [{ type: "text", text: "checks green" }] } })).status, 200);
  g = await modern(env, "tasks/get", { taskId: t.taskId });
  assert.equal(g.body.result.status, "completed");
  assert.equal(g.body.result.result.content[0].text, "checks green");
  // a second report does not overwrite a finished task
  await runnerReport(env, { taskId: t.taskId, error: { code: -32603, message: "late" } });
  g = await modern(env, "tasks/get", { taskId: t.taskId });
  assert.equal(g.body.result.status, "completed");
});

test("runner error -> failed with the JSON-RPC error; cancel -> cancelled and a late report is ignored", async () => {
  calls = []; runnerMode = "task";
  const env = setup();
  const a = (await modern(env, "tools/call", WAIT)).body.result.taskId;
  await runnerReport(env, { taskId: a, error: { code: -32603, message: "boom" } });
  let g = await modern(env, "tasks/get", { taskId: a });
  assert.equal(g.body.result.status, "failed");
  assert.equal(g.body.result.error.message, "boom");
  const b = (await modern(env, "tools/call", WAIT)).body.result.taskId;
  const x = await modern(env, "tasks/cancel", { taskId: b });
  assert.deepEqual(Object.keys(x.body.result).sort(), ["_meta", "resultType"]);
  await runnerReport(env, { taskId: b, result: { content: [] } });
  g = await modern(env, "tasks/get", { taskId: b });
  assert.equal(g.body.result.status, "cancelled");
  const u = await modern(env, "tasks/update", { taskId: b, inputResponses: { k: {} } });
  assert.equal(u.body.result.resultType, "complete");
});

test("another connection cannot see a task; bad / unknown ids are -32602; Mcp-Name must be the task id", async () => {
  calls = []; runnerMode = "task";
  const env = setup();
  const id = (await modern(env, "tools/call", WAIT)).body.result.taskId;
  let r = await modern(env, "tasks/get", { taskId: id }, { key: KEY2 });
  assert.equal(r.body.error.code, -32602);
  r = await modern(env, "tasks/get", { taskId: "nope" });
  assert.equal(r.body.error.code, -32602);
  r = await modern(env, "tasks/get", { taskId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(r.body.error.code, -32602);
  r = await modern(env, "tasks/get", { taskId: id }, { name: "something-else" });
  assert.equal(r.body.error.code, -32020);
});

test("no task: client without the extension, old runner, tool not in the list, TASKS=off", async () => {
  runnerMode = "task";
  const cases = [
    ["no extension", () => setup(), { caps: {} }, WAIT],
    ["old runner", () => setup({}, ["unwrap"]), {}, WAIT],
    ["not a task tool", () => setup(), {}, { name: "list_commits", arguments: { owner: "o", repo: "r" } }],
    ["TASKS=off", () => setup({ TASKS: "off" }), {}, WAIT],
  ];
  for (const [label, mk, opts, params] of cases) {
    calls = [];
    const r = await modern(mk(), "tools/call", params, opts); // setup() resets the Worker's cached runner
    assert.equal(r.body.result.resultType, "complete", label);
    assert.equal(r.body.result.content[0].text, "ran");
    assert.equal(runs()[0].headers["x-mcp-task"], undefined);
  }
});

test("a runner that ignores x-mcp-task (answers in full) -> normal result, the task is dropped", async () => {
  calls = []; runnerMode = "sync";
  const env = setup();
  const r = await modern(env, "tools/call", WAIT);
  assert.equal(r.body.result.resultType, "complete");
  assert.equal(r.body.result.content[0].text, "ran");
  const id = runs()[0].headers["x-mcp-task"];
  assert.ok(id);
  assert.equal(env.TASK_STORE.objs.get(id).storage.data.size, 0, "task removed");
  runnerMode = "task";
});

test("taskView: a task nobody reported for TASK_STALE_MS is failed; too large result is replaced", async () => {
  const t = { taskId: "x", status: "working", createdAt: new Date(0).toISOString(), lastUpdatedAt: new Date(0).toISOString(), ttlMs: 1, pollIntervalMs: 1, statusMessage: "m" };
  const v = taskView(t, TASK_STALE_MS + 1);
  assert.equal(v.status, "failed");
  assert.match(v.error.message, /never reported/);
  assert.equal(taskView(t, 5).status, "working");
  calls = []; runnerMode = "task";
  const env = setup();
  const id = (await modern(env, "tools/call", WAIT)).body.result.taskId;
  await runnerReport(env, { taskId: id, result: { content: [{ type: "text", text: "x".repeat(1_600_000) }] } });
  const g = await modern(env, "tasks/get", { taskId: id });
  assert.match(g.body.result.result.content[0].text, /^RESULT_TOO_LARGE/);
});

test("legacy clients: tools/call unchanged", async () => {
  calls = []; runnerMode = "task";
  const env = setup();
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + KEY, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: WAIT }),
  }), env, ctx);
  const b = await r.json();
  assert.equal(b.result.content[0].text, "ran");
  assert.equal(runs()[0].headers["x-mcp-task"], undefined);
});
