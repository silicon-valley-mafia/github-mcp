// F1: MCP Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28, SEP-2663) for long READ calls.
// A modern client that declares the extension in _meta clientCapabilities.extensions and calls one of TASK_TOOLS (a
// read: effectOf === "read") gets resultType "task" at once instead of waiting; the runner (caps "tasks") answers the
// forwarded call with 202, runs it in the background through its normal pipeline (audit, queue, memory guard - so a
// hand-over waits for it) and POSTs the JSON-RPC reply to /runner/task. The client polls tasks/get (Mcp-Name = taskId).
// State lives in a Durable Object per task (TaskStore: strongly consistent, so tasks/get resolves as soon as the
// CreateTaskResult is out, as the spec requires); an alarm deletes it after the TTL.
// Writes never become tasks: they keep the branch lock and the OUTCOME_UNKNOWN rules of the synchronous path.
// Off switch: Worker variable TASKS=off. Other clients (legacy, no extension) are unchanged.
import { effectOf } from "./profiles.js";

export const TASKS_EXT = "io.modelcontextprotocol/tasks";
export const TASK_HEADER = "x-mcp-task";
export const TASK_TTL_MS = 60 * 60 * 1000;
export const TASK_POLL_MS = 3000;
export const TASK_STALE_MS = 30 * 60 * 1000; // working this long without a report: the runner is gone
export const TASK_RESULT_MAX = 1_500_000;
export const TASK_TOOLS = new Set(["wait_for_checks", "download_folder", "search_job_log", "get_job_logs", "grep_repo", "fetch_url"]);
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const validTaskId = (id) => typeof id === "string" && ID_RE.test(id);

export function tasksOn(env) {
  return !!(env && env.TASK_STORE) && String(env.TASKS ?? "").trim().toLowerCase() !== "off";
}
export function wantsTasks(caps) {
  const x = caps && typeof caps === "object" && !Array.isArray(caps) ? caps.extensions : null;
  const t = x && typeof x === "object" && !Array.isArray(x) ? x[TASKS_EXT] : null;
  return !!(t && typeof t === "object" && !Array.isArray(t));
}
export function taskEligible(env, runner, name, args, caps) {
  if (!tasksOn(env) || !wantsTasks(caps) || !TASK_TOOLS.has(name)) return false;
  if (!runner || !Array.isArray(runner.caps) || !runner.caps.includes("tasks")) return false;
  try { return effectOf(name, args || {}) === "read"; } catch { return false; }
}

// What tasks/get shows (DetailedTask); principal and tool stay inside.
export function taskView(t, now = Date.now()) {
  let status = t.status, err = t.error;
  if (status === "working" && now - Date.parse(t.createdAt) > TASK_STALE_MS) {
    status = "failed";
    err = { code: -32603, message: "The runner never reported this task back (it was probably restarted). It was a read: repeat the call." };
  }
  const v = { taskId: t.taskId, status, createdAt: t.createdAt, lastUpdatedAt: t.lastUpdatedAt, ttlMs: t.ttlMs, pollIntervalMs: t.pollIntervalMs };
  if (t.statusMessage) v.statusMessage = status === t.status ? t.statusMessage : "No report from the runner.";
  if (status === "completed") v.result = t.result;
  if (status === "failed") v.error = err;
  return v;
}

// One object per task. Routes: POST /create, GET /get, POST /finish, POST /cancel, POST /drop.
export class TaskStore {
  constructor(state) { this.state = state; }
  async fetch(request) {
    const u = new URL(request.url);
    const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
    const t = await this.state.storage.get("t");
    const now = new Date().toISOString();
    if (u.pathname === "/create") {
      if (t) return j({ error: "exists" }, 409);
      const b = await request.json();
      const task = { taskId: b.taskId, principal: b.principal, tool: b.tool, status: "working", statusMessage: `${b.tool} is running.`,
        createdAt: now, lastUpdatedAt: now, ttlMs: TASK_TTL_MS, pollIntervalMs: TASK_POLL_MS };
      await this.state.storage.put("t", task);
      try { await this.state.storage.setAlarm(Date.now() + TASK_TTL_MS); } catch {}
      return j(task);
    }
    if (!t) return j({ error: "unknown task" }, 404);
    if (u.pathname === "/get") return j(t);
    if (u.pathname === "/finish") {
      if (t.status !== "working") return j({ ok: true, ignored: t.status });
      const b = await request.json();
      const done = b && b.error ? { status: "failed", error: b.error, statusMessage: `${t.tool} failed.` }
        : { status: "completed", result: (b && b.result) || {}, statusMessage: `${t.tool} finished.` };
      await this.state.storage.put("t", { ...t, ...done, lastUpdatedAt: now });
      return j({ ok: true });
    }
    if (u.pathname === "/cancel") {
      if (t.status === "working") await this.state.storage.put("t", { ...t, status: "cancelled", statusMessage: "Cancelled by the client (a read: nothing to undo).", lastUpdatedAt: now });
      return j({ ok: true });
    }
    if (u.pathname === "/drop") { await this.state.storage.deleteAll(); return j({ ok: true }); }
    return j({ error: "not found" }, 404);
  }
  async alarm() { await this.state.storage.deleteAll(); }
}

const stub = (env, id) => env.TASK_STORE.get(env.TASK_STORE.idFromName(id));
export async function storeCall(env, id, op, body) {
  const r = await stub(env, id).fetch(`https://task-store/${op}`, body === undefined ? { method: op === "get" ? "GET" : "POST" }
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

export async function createTask(env, principal, tool) {
  const taskId = crypto.randomUUID();
  const r = await storeCall(env, taskId, "create", { taskId, principal: String(principal), tool });
  if (r.status !== 200) throw new Error(`task store: ${r.status}`);
  return r.body;
}

// CreateTaskResult (resultType "task") for tools/call.
export const createResult = (t) => ({ resultType: "task", ...taskView(t) });

// tasks/get | tasks/update | tasks/cancel. Returns { result } or { error: { code, message }, status }.
export async function taskMethod(env, method, params, principal) {
  if (!tasksOn(env)) return { error: { code: -32601, message: `Method not found: ${method} (tasks are off on this server)` }, status: 404 };
  const id = params && params.taskId;
  if (!validTaskId(id)) return { error: { code: -32602, message: "Invalid params: taskId must be a task id returned by this server." }, status: 400 };
  const r = await storeCall(env, id, "get");
  // A task of another connection is reported exactly like an unknown one (no probing of other people's ids).
  if (r.status !== 200 || r.body.principal !== String(principal)) {
    return { error: { code: -32602, message: `Invalid params: unknown task ${id} (expired after ${TASK_TTL_MS / 60000} minutes, or never created).` }, status: 400 };
  }
  if (method === "tasks/get") return { result: taskView(r.body) };
  if (method === "tasks/cancel") { await storeCall(env, id, "cancel", {}); return { result: {} }; }
  return { result: {} }; // tasks/update: our tasks never ask for input; responses are ignored (spec: unknown keys SHOULD be ignored)
}

// POST /runner/task from the runner: { taskId, result } or { taskId, error }.
export async function finishTask(env, body) {
  if (!tasksOn(env)) return { status: 404, body: { error: "tasks are off" } };
  if (!body || !validTaskId(body.taskId)) return { status: 400, body: { error: "taskId required" } };
  let msg = body.error ? { error: body.error } : { result: body.result };
  if (JSON.stringify(msg).length > TASK_RESULT_MAX) {
    msg = { result: { content: [{ type: "text", text: `RESULT_TOO_LARGE: the result was over ${TASK_RESULT_MAX} characters and was not kept. Repeat the call without tasks or ask for less (smaller range / fewer items).` }], isError: true } };
  }
  const r = await storeCall(env, body.taskId, "finish", msg);
  return { status: r.status, body: r.body };
}
