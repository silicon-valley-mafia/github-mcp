// custom GitHub MCP - call queue (TODO #77; owner rulings 2026-12-01: one queue for all tools, built and fully working,
// OFF by default; the actual limit numbers are open for discussion = TODO #84).
// Lives in the runner because every tool call passes through it (one runner at a time), so it is truly global.
//   QUEUE=on            turn it on (default off: calls pass straight through, nothing changes)
//   QUEUE_CONCURRENCY   calls running at once (default 4)
//   QUEUE_MAX_PENDING   calls allowed to wait (default 100); more -> QUEUE_FULL at once
//   QUEUE_MAX_WAIT_MS   longest wait before giving up (default 60000, below the Worker's 110 s forward limit)
// Writes to the same owner/repo/branch run one at a time (in arrival order); reads and writes elsewhere overlap.
// A refused call never reached GitHub: the error says "Nothing was read or changed" and is safe to repeat.
import { effectOf } from "../worker/src/profiles.js";

export function queueConfig(env = process.env) {
  // Unset workflow variables arrive as "" (and Number("") is 0): empty / blank means "use the default".
  const num = (v, d, lo, hi) => {
    if (v === undefined || v === null || String(v).trim() === "") return d;
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? Math.floor(n) : d;
  };
  return {
    enabled: String(env.QUEUE || "off").toLowerCase() === "on",
    concurrency: num(env.QUEUE_CONCURRENCY, 4, 1, 64),
    maxPending: num(env.QUEUE_MAX_PENDING, 100, 0, 10000),
    maxWaitMs: num(env.QUEUE_MAX_WAIT_MS, 60000, 100, 105000),
  };
}

// Lock key for a tools/call: writes lock their branch (or the whole repo when no branch is given); reads lock nothing.
export function lockKeyFor(msg) {
  if (!msg || msg.method !== "tools/call" || !msg.params) return null;
  const name = String(msg.params.name || "");
  const a = msg.params.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
  let effect;
  try { effect = effectOf(name, a); } catch { effect = "write"; }
  if (effect === "read") return null;
  if (!a.owner || !a.repo) return `tool:${name}`; // writes without a repo (gists, notifications...) serialise per tool
  const branch = String(a.branch || a.ref || a.head || "*").replace(/^(refs\/)?heads\//, "");
  return `${String(a.owner).toLowerCase()}/${String(a.repo).toLowerCase()}#${branch}`;
}

export class QueueError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function makeQueue(cfg = queueConfig(), now = () => Date.now()) {
  let running = 0;
  const locked = new Set();
  const waiting = []; // { key, start, resolve, reject, timer }
  const stats = { started: 0, finished: 0, failed: 0, refused_full: 0, timed_out: 0, max_waiting: 0, max_wait_ms: 0 };

  const runnable = (key) => running < cfg.concurrency && (key === null || !locked.has(key));
  // The slot (and the lock) is taken at hand-off time, so a burst of releases can never overshoot the limit.
  const reserve = (key) => { running++; if (key !== null) locked.add(key); };

  function pump() {
    for (let i = 0; i < waiting.length && running < cfg.concurrency; i++) {
      const w = waiting[i];
      if (!runnable(w.key)) continue;
      // Same-key arrival order: an earlier waiter for this key always goes first (it is earlier in the array).
      waiting.splice(i, 1); i--;
      clearTimeout(w.timer);
      reserve(w.key);
      w.resolve();
    }
  }

  // Returns once a slot (and the key's lock) is reserved for the caller.
  async function acquire(key) {
    if (runnable(key) && !waiting.some((w) => w.key === key && key !== null)) { reserve(key); return; }
    if (waiting.length >= cfg.maxPending) {
      stats.refused_full++;
      throw new QueueError("QUEUE_FULL", `${waiting.length} calls are already waiting (QUEUE_MAX_PENDING ${cfg.maxPending}).`);
    }
    await new Promise((resolve, reject) => {
      const w = { key, start: now(), resolve, reject, timer: null };
      w.timer = setTimeout(() => {
        const i = waiting.indexOf(w);
        if (i >= 0) waiting.splice(i, 1);
        stats.timed_out++;
        reject(new QueueError("QUEUE_TIMEOUT", `waited ${cfg.maxWaitMs} ms without a free slot${key ? ` (writes to ${key} are busy)` : ""}.`));
        pump();
      }, cfg.maxWaitMs);
      waiting.push(w);
      stats.max_waiting = Math.max(stats.max_waiting, waiting.length);
    });
  }

  return {
    config: cfg,
    stats: () => ({ enabled: cfg.enabled, running, waiting: waiting.length, locked: locked.size, ...stats }),
    // Runs fn when allowed. Errors from fn pass through unchanged; the slot and the lock are always released.
    async run(key, fn) {
      if (!cfg.enabled) return fn();
      const t0 = now();
      await acquire(key);
      stats.max_wait_ms = Math.max(stats.max_wait_ms, now() - t0);
      stats.started++;
      try {
        const r = await fn();
        stats.finished++;
        return r;
      } catch (e) {
        stats.failed++;
        throw e;
      } finally {
        running--;
        if (key !== null) locked.delete(key);
        pump();
      }
    },
  };
}

// Wraps the runner's http handler. Queue off -> untouched. Queue on -> POST /mcp tools/call waits for its turn;
// a refusal is answered as a normal tool error (retryable) without calling the tool.
export function withQueue(httpHandler, queue) {
  if (!queue.config.enabled) return httpHandler;
  return async (req, res) => {
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (url !== "/mcp" || req.method !== "POST") return httpHandler(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    let msg = null;
    try { msg = JSON.parse(body.toString("utf8")); } catch {}
    const replay = {
      url: req.url, method: req.method, headers: req.headers,
      async *[Symbol.asyncIterator]() { if (body.length) yield body; },
    };
    if (!msg || msg.method !== "tools/call" || msg.id === undefined || msg.id === null) return httpHandler(replay, res);
    try {
      return await queue.run(lockKeyFor(msg), () => httpHandler(replay, res));
    } catch (e) {
      if (!(e instanceof QueueError)) throw e;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text",
        text: `${e.code} (retryable): ${e.message} Nothing was read or changed. Wait a few seconds and repeat the same call.` }] } }));
    }
  };
}
