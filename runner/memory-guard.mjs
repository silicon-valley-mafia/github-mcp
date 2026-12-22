import { retryHeaders, retrySeconds, retryText, retryMeta } from '../worker/src/retry.js';
// custom GitHub MCP - memory watchdog (TODO-6 #79 parts 2 + 6).
// Big files are held in memory by some tools (concat_parts, copy_path across repos, grep_repo archives: up to
// 100-300 MB each). Several at once could push Node to its heap limit or the VM out of RAM, and then the runner dies
// mid-call. Two owner-adjustable lines (repo variables -> runner.yml; rules in worker/src/runner-settings.js, also on
// the admin page "Runner settings"):
//   MEM_REFUSE_PCT  (default 85)  new tool calls are refused (retryable, nothing done) while memory use is above this
//   MEM_RESTART_PCT (default 92)  above this and with NO call in flight, the server exits with code 75 and
//                                 runner/supervise.mjs starts a fresh one at once (same tunnel, same registration).
// Memory use = the higher of: JS heap used / heap limit, and process RSS / machine RAM (file buffers live outside
// the JS heap, so the heap alone is not enough). server_info is always answered so the state can be inspected.
import os from "node:os";
import v8 from "node:v8";
import { parseRunnerSetting } from "../worker/src/runner-settings.js";

export const RESTART_EXIT_CODE = 75;
const MB = 1048576;

export function memConfig(env = process.env) {
  const warnings = [];
  const get = (n) => { const p = parseRunnerSetting(n, env[n]); if (p.error) warnings.push(p.error); return p.value; };
  const cfg = { refusePct: get("MEM_REFUSE_PCT"), restartPct: get("MEM_RESTART_PCT") };
  Object.defineProperty(cfg, "warnings", { value: warnings, enumerable: false });
  return cfg;
}

export function readMemory() {
  const h = v8.getHeapStatistics();
  const rss = process.memoryUsage.rss ? process.memoryUsage.rss() : process.memoryUsage().rss;
  return { heapUsed: h.used_heap_size, heapLimit: h.heap_size_limit, rss, total: os.totalmem() };
}

export function memoryPct(m) {
  const a = m.heapLimit > 0 ? m.heapUsed / m.heapLimit : 0;
  const b = m.total > 0 ? m.rss / m.total : 0;
  return Math.round(Math.max(a, b) * 1000) / 10;
}

// read: () => {heapUsed, heapLimit, rss, total}; gc: optional global.gc; onRestart: called once when a restart is due.
export function makeMemoryGuard({ env = process.env, read = readMemory, gc = globalThis.gc, onRestart = () => process.exit(RESTART_EXIT_CODE), now = Date.now } = {}) {
  let inFlight = 0, lastGc = 0, restarting = false;
  const stats = { refused: 0, last_refusal: null, peak_pct: 0, gc_runs: 0 };
  const measure = () => { const p = memoryPct(read()); if (p > stats.peak_pct) stats.peak_pct = p; return p; };
  // One forced GC at most every 5 s, only when it could change the decision.
  const measureAfterGc = () => {
    let p = measure();
    const cfg = memConfig(env);
    if (p >= Math.min(cfg.refusePct, cfg.restartPct) && typeof gc === "function" && now() - lastGc > 5000) {
      lastGc = now(); stats.gc_runs++;
      try { gc(); } catch {}
      p = measure();
    }
    return p;
  };
  const guard = {
    stats() {
      const m = read(), cfg = memConfig(env);
      return {
        pct: memoryPct(m), heap_used_mb: Math.round(m.heapUsed / MB), heap_limit_mb: Math.round(m.heapLimit / MB),
        rss_mb: Math.round(m.rss / MB), machine_mb: Math.round(m.total / MB), in_flight: inFlight,
        refuse_pct: cfg.refusePct === Infinity ? "off" : cfg.refusePct, restart_pct: cfg.restartPct === Infinity ? "off" : cfg.restartPct,
        restarts: Number(env.RUNNER_RESTARTS) || 0, ...stats, config_warnings: cfg.warnings,
      };
    },
    // Called before a tool runs. Returns null (go ahead) or the refusal text.
    admit(toolName) {
      if (toolName === "server_info") return null;
      if (restarting) return "RUNNER_RESTARTING (retryable): the runner server is restarting to free memory. Nothing was read or changed. Wait about 5 seconds and repeat the same call.";
      const cfg = memConfig(env);
      if (cfg.refusePct === Infinity) return null;
      const p = measureAfterGc();
      if (p < cfg.refusePct) return null;
      stats.refused++; stats.last_refusal = new Date(now()).toISOString();
      return `RUNNER_LOW_MEMORY (retryable): the runner is using ${p}% of its memory (limit MEM_REFUSE_PCT = ${cfg.refusePct}%), so this call was refused before it started. Nothing was read or changed. Wait a little (running calls finish and free memory) and repeat the same call; for very large files prefer git sessions or smaller pieces.`;
    },
    retry() { return retrySeconds(restarting ? 5000 : Math.max(lastGc + 5000 - now(), inFlight * 1000)); },
    enter() { inFlight++; },
    leave() { inFlight = Math.max(0, inFlight - 1); guard.tick(); },
    // Periodic check (and after every call): restart when above MEM_RESTART_PCT with nothing running.
    tick() {
      if (restarting) return false;
      const cfg = memConfig(env);
      if (cfg.restartPct === Infinity) return false;
      if (measure() < cfg.restartPct) return false;
      if (inFlight > 0) { restarting = false; return false; }
      if (measureAfterGc() < cfg.restartPct) return false;
      restarting = true;
      try { onRestart(); } catch {}
      return true;
    },
    get restarting() { return restarting; },
  };
  return guard;
}

// Wraps the runner http handler: POST /mcp tools/call passes admit() first; refused calls get a normal tool error.
export function withMemoryGuard(httpHandler, guard) {
  return async (req, res) => {
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (url !== "/mcp" || req.method !== "POST") return httpHandler(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    let msg = null;
    try { msg = JSON.parse(body.toString("utf8")); } catch {}
    const replay = { url: req.url, method: req.method, headers: req.headers, async *[Symbol.asyncIterator]() { if (body.length) yield body; } };
    if (!msg || msg.method !== "tools/call" || msg.id === undefined || msg.id === null) return httpHandler(replay, res);
    const why = guard.admit(msg.params && msg.params.name);
    if (why) {
      const seconds = guard.retry?.() ?? 5;
      res.writeHead(200, { ...retryHeaders(seconds), "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, ...retryMeta(seconds), content: [{ type: "text", text: retryText(why, seconds) }] } }));
      return;
    }
    guard.enter();
    try { return await httpHandler(replay, res); } finally { guard.leave(); }
  };
}
