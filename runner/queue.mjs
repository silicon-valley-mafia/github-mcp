// custom GitHub MCP - call queue (TODO #77; owner rulings 2026-12-01: one queue for all tools, built and fully working,
// OFF by default; the actual limit numbers are open for discussion = TODO #84).
// Lives in the runner because every tool call passes through it (one runner at a time), so it is truly global.
//   QUEUE=on            turn it on (default off: calls pass straight through, nothing changes)
//   QUEUE_CONCURRENCY   calls running at once (default 4)
//   QUEUE_MAX_PENDING   calls allowed to wait (default 100); more -> QUEUE_FULL at once
//   QUEUE_MAX_WAIT_MS   longest wait before giving up (default 60000, below the Worker's 110 s forward limit)
// Writes to the same owner/repo/branch run one at a time (in arrival order); reads and writes elsewhere overlap.
// A refused call never reached GitHub: the error says "Nothing was read or changed" and is safe to repeat.
//
// BRANCH_LOCK (#83 item 7, owner ruling 2026-12-04: ON by default) - with QUEUE off, still let only ONE write at a time
// touch a given owner/repo/branch (others wait their turn, up to QUEUE_MAX_WAIT_MS), so parallel agents writing to
// the same branch do not race each other into "branch moved" retries. No limit on anything else: reads, writes to
// other branches and writes that name no branch (issues, uploads, gists...) never wait. BRANCH_LOCK=off turns it
// off; QUEUE=on includes it anyway. Scope: one runner (split layout / a hand-over overlap = two independent locks).
import { effectOf } from "../worker/src/profiles.js";

export function queueConfig(env = process.env) {
  // Unset workflow variables arrive as "" (and Number("") is 0): empty / blank means "use the default".
  const num = (v, d, lo, hi) => {
    if (v === undefined || v === null || String(v).trim() === "") return d;
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? Math.floor(n) : d;
  };
  const enabled = String(env.QUEUE || "off").toLowerCase() === "on";
  const branchLock = String(env.BRANCH_LOCK ?? "").trim().toLowerCase() !== "off"; // unset / "" / on = on
  return {
    enabled,
    branchLock,
    mode: enabled ? "queue" : branchLock ? "branch_lock" : "off",
    concurrency: num(env.QUEUE_CONCURRENCY, 4, 1, 64),
    maxPending: num(env.QUEUE_MAX_PENDING, 100, 0, 10000),
    maxWaitMs: num(env.QUEUE_MAX_WAIT_MS, 60000, 100, 105000),
  };
}

// Lock key for a tools/call: writes lock their branch (or the whole repo when no branch is given); reads lock nothing.
// branchOnly (BRANCH_LOCK mode): only writes that NAME a branch lock it; everything else passes (null).
export function lockKeyFor(msg, branchOnly = false) {
  if (!msg || msg.method !== "tools/call" || !msg.params) return null;
  const name = String(msg.params.name || "");
  const a = msg.params.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
  let effect;
  try { effect = effectOf(name, a); } catch { effect = "write"; }
  if (effect === "read") return null;
  const named = a.branch || a.ref || a.head;
  if (branchOnly && (!a.owner || !a.repo || !named)) return null;
  if (!a.owner || !a.repo) return `tool:${name}`; // writes without a repo (gists, notifications...) serialise per tool
  const branch = String(named || "*").replace(/^(refs\/)?heads\//, "");
  return `${String(a.owner).toLowerCase()}/${String(a.repo).toLowerCase()}#${branch}`;
}

export class QueueError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function makeQueue(cfg = queueConfig(), now = () => Date.now()) {
  const mode = cfg.mode || (cfg.enabled ? "queue" : "off");
  const limit = mode === "branch_lock" ? Infinity : cfg.concurrency; // branch lock: no overall limit
  let running = 0;
  const locked = new Set();
  const waiting = []; // { key, start, resolve, reject, timer }
  const stats = { started: 0, finished: 0, failed: 0, refused_full: 0, timed_out: 0, dropped_gone: 0, max_waiting: 0, max_wait_ms: 0 };

  const runnable = (key) => running < limit && (key === null || !locked.has(key));
  // The slot (and the lock) is taken at hand-off time, so a burst of releases can never overshoot the limit.
  const reserve = (key) => { running++; if (key !== null) locked.add(key); };

  function pump() {
    for (let i = 0; i < waiting.length && running < limit; i++) {
      const w = waiting[i];
      if (!runnable(w.key)) continue;
      // Same-key arrival order: an earlier waiter for this key always goes first (it is earlier in the array).
      waiting.splice(i, 1); i--;
      clearTimeout(w.timer);
      reserve(w.key);
      w.resolve();
    }
  }

  const goneError = () => new QueueError("CLIENT_GONE", "the caller disconnected while the call was waiting; it was dropped before it started.");

  // Returns once a slot (and the key's lock) is reserved for the caller. `signal` (optional AbortSignal): when it
  // fires while the call is still WAITING, the call leaves the queue and never runs (CLIENT_GONE). A call that has
  // already started is never interrupted (it may be changing something).
  async function acquire(key, signal) {
    if (signal && signal.aborted) { stats.dropped_gone++; throw goneError(); }
    if (runnable(key) && !waiting.some((w) => w.key === key && key !== null)) { reserve(key); return; }
    if (waiting.length >= cfg.maxPending) {
      stats.refused_full++;
      throw new QueueError("QUEUE_FULL", `${waiting.length} calls are already waiting (QUEUE_MAX_PENDING ${cfg.maxPending}).`);
    }
    await new Promise((resolve, reject) => {
      const w = { key, start: now(), resolve, reject, timer: null };
      const leave = (err, counter) => {
        const i = waiting.indexOf(w);
        if (i < 0) return; // already handed a slot (or already left)
        waiting.splice(i, 1);
        clearTimeout(w.timer);
        stats[counter]++;
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err);
        pump(); // a write that left may have been holding up later calls for its key
      };
      const onAbort = () => leave(goneError(), "dropped_gone");
      w.resolve = () => { if (signal) signal.removeEventListener("abort", onAbort); resolve(); };
      w.timer = setTimeout(() => leave(new QueueError("QUEUE_TIMEOUT", `waited ${cfg.maxWaitMs} ms without a free slot${key ? ` (writes to ${key} are busy)` : ""}.`), "timed_out"), cfg.maxWaitMs);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      waiting.push(w);
      stats.max_waiting = Math.max(stats.max_waiting, waiting.length);
    });
  }

  return {
    config: cfg,
    mode,
    stats: () => ({ enabled: cfg.enabled, mode, running, waiting: waiting.length, locked: locked.size, ...stats }),
    // Runs fn when allowed. Errors from fn pass through unchanged; the slot and the lock are always released.
    async run(key, fn, signal) {
      if (mode === "off") return fn();
      if (mode === "branch_lock" && key === null) return fn(); // nothing to lock: not counted, never waits
      const t0 = now();
      await acquire(key, signal);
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

// Wraps the runner's http handler. Mode off -> untouched. Queue / branch lock -> POST /mcp tools/call waits for its turn;
// a refusal is answered as a normal tool error (retryable) without calling the tool.
export function withQueue(httpHandler, queue) {
  const mode = queue.mode || (queue.config.enabled ? "queue" : "off");
  if (mode === "off") return httpHandler;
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
    // The Worker (or a client) hanging up while the call still waits for a slot: drop it, never run it later. Without
    // this a write could still be made minutes after its caller had given up and been told TIMEOUT / OUTCOME_UNKNOWN.
    const gone = new AbortController();
    const onClose = () => { if (!res.writableFinished) gone.abort(); };
    const ev = typeof res.on === "function" && typeof res.off === "function";
    if (ev) res.on("close", onClose);
    try {
      return await queue.run(lockKeyFor(msg, mode === "branch_lock"), () => httpHandler(replay, res), gone.signal);
    } catch (e) {
      if (!(e instanceof QueueError)) throw e;
      if (e.code === "CLIENT_GONE") return; // nobody is listening any more
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text",
        text: `${e.code} (retryable): ${e.message} Nothing was read or changed. Wait a few seconds and repeat the same call.` }] } }));
    } finally {
      if (ev) res.off("close", onClose);
    }
  };
}
