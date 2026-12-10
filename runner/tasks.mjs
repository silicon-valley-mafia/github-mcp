// F1 (MCP Tasks, see worker/src/tasks.js): a forwarded call with header x-mcp-task: <taskId> is answered 202 at once
// and run in the background by sending the same request (minus that header) to this server itself, so it passes the
// whole normal pipeline (audit, key check, unwrap, memory guard - /status in_flight makes a hand-over wait -, queue,
// idempotency). The JSON-RPC reply is then POSTed to WORKER_URL/runner/task (runner key), retried a few times.
// Without WORKER_URL (local mode) or with a malformed id the call simply runs as usual.
export const TASK_HEADER = "x-mcp-task";
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", TASK_HEADER]);

// The JSON-RPC reply out of a JSON or SSE body (last message that carries result / error).
export function pickReply(text, contentType) {
  if (!/text\/event-stream/i.test(contentType || "")) { try { return JSON.parse(text); } catch { return null; } }
  let found = null;
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    try { const m = JSON.parse(data); if (m && ("result" in m || "error" in m)) found = m; } catch {}
  }
  return found;
}

export function withTasks(inner, { selfUrl, workerUrl, runnerKey, keyOk, fetchImpl = fetch, hooks = {}, log = () => {}, retryMs = [2000, 5000, 15000] }) {
  const stats = { started: 0, reported: 0, report_failed: 0, running: 0 };
  async function report(taskId, msg) {
    const body = JSON.stringify(msg && msg.error ? { taskId, error: msg.error } : { taskId, result: msg ? msg.result : {} });
    for (let i = 0; i <= retryMs.length; i++) {
      try {
        const r = await fetchImpl(`${String(workerUrl).replace(/\/+$/, "")}/runner/task`, {
          method: "POST", headers: { "content-type": "application/json", "x-runner-key": runnerKey }, body, signal: AbortSignal.timeout(20000),
        });
        if (r.ok || (r.status >= 400 && r.status < 500 && r.status !== 429)) { stats.reported++; return r.ok; }
      } catch {}
      if (i < retryMs.length) await new Promise((s) => setTimeout(s, retryMs[i]));
    }
    stats.report_failed++;
    log(`task ${taskId}: could not report the result to the Worker`);
    return false;
  }
  const handler = async (req, res) => {
    const id = req.headers[TASK_HEADER];
    if (id === undefined || req.method !== "POST" || !workerUrl || !keyOk(req) || !ID_RE.test(String(id))) return inner(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase())) headers[k] = v;
    stats.started++; stats.running++;
    if (hooks.enter) hooks.enter();
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true, taskId: id }));
    (async () => {
      let msg;
      try {
        const r = await fetchImpl(`${String(selfUrl).replace(/\/+$/, "")}${req.url || "/mcp"}`, { method: "POST", headers, body });
        const text = await r.text();
        msg = pickReply(text, r.headers.get("content-type"));
        if (!msg) msg = { error: { code: -32603, message: `the runner answered ${r.status} without a JSON-RPC reply` } };
      } catch (e) {
        msg = { error: { code: -32603, message: `the task could not run: ${(e && e.message) || e}` } };
      }
      await report(id, msg);
    })().finally(() => { stats.running--; if (hooks.leave) hooks.leave(); });
  };
  handler.stats = () => ({ ...stats });
  return handler;
}
