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
// off; QUEUE=on includes it anyway. Scope: one runner. Across runners (hand-over overlap, split layout) the Worker
// takes the same turn first (worker/src/branch-lock.js, Durable Object per branch), so the two never race.
import { makeTurns } from './fair-queue.mjs';
import { createHmac, randomBytes } from 'node:crypto';
import { runnerMcpMaxBytes } from './aggregator.mjs';
import { retryHeaders, retrySeconds, retryText, retryMeta } from '../worker/src/retry.js';
import { lockKeyFor } from "../worker/src/branch-lock.js";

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
    shareMax: num(env.QUEUE_SHARE_MAX, 50, 1, 100),
    maxWaitMs: num(env.QUEUE_MAX_WAIT_MS, 60000, 100, 105000),
  };
}

// Lock key for a tools/call (writes lock their branch, reads nothing). Defined in worker/src/branch-lock.js so the
// Worker's cross-runner lock (#77) and this one always agree on the key.
export { lockKeyFor };

export class QueueError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function makeQueue(cfg = queueConfig(), now = () => Date.now()) {
  const mode = cfg.mode || (cfg.enabled ? "queue" : "off");
  const limit = mode === "branch_lock" ? Infinity : cfg.concurrency; // branch lock: no overall limit
  let running = 0;
  const locked = new Set();
  const waiting = []; // { key, start, resolve, reject, timer }
  const turns = makeTurns(waiting);
  let meanMs = 1000;
  const retry = () => retrySeconds(meanMs * Math.ceil((waiting.length + 1) / (mode === 'queue' ? limit : 1)));
  const stats = { started: 0, finished: 0, failed: 0, refused_full: 0, timed_out: 0, dropped_gone: 0, max_waiting: 0, max_wait_ms: 0 };

  const runnable = (key) => running < limit && (key === null || !locked.has(key));
  // The slot (and the lock) is taken at hand-off time, so a burst of releases can never overshoot the limit.
  const reserve = (key) => { running++; if (key !== null) locked.add(key); };

  function pump() {
    while (waiting.length && running < limit) {
      const i = mode === 'queue' ? turns.next(runnable) : waiting.findIndex(w => runnable(w.key));
      if (i < 0) break;
      const [w] = waiting.splice(i, 1);
      turns.remove(w.id, true);
      clearTimeout(w.timer);
      reserve(w.key);
      w.resolve();
    }
  }

  const goneError = () => new QueueError("CLIENT_GONE", "the caller disconnected while the call was waiting; it was dropped before it started.");

  // Returns once a slot (and the key's lock) is reserved for the caller. `signal` (optional AbortSignal): when it
  // fires while the call is still WAITING, the call leaves the queue and never runs (CLIENT_GONE). A call that has
  // already started is never interrupted (it may be changing something).
  async function acquire(key, signal, id, share) {
    if (signal && signal.aborted) { stats.dropped_gone++; throw goneError(); }
    if (runnable(key) && !waiting.some((w) => w.key === key && key !== null)) { reserve(key); return; }
    if (waiting.length >= cfg.maxPending) {
      stats.refused_full++;
      throw new QueueError("QUEUE_FULL", "queue full.");
    }
    const cap = Math.ceil(cfg.maxPending * share / 100);
    if (mode === 'queue' && turns.count(id) >= cap) {
      stats.refused_full++;
      throw new QueueError('QUEUE_FULL', 'queue full.');
    }
    await new Promise((resolve, reject) => {
      const w = { id, key, start: now(), resolve, reject, timer: null };
      const leave = (err, counter) => {
        const i = waiting.indexOf(w);
        if (i < 0) return; // already handed a slot (or already left)
        waiting.splice(i, 1);
        turns.remove(id, false);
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
      turns.add(id);
      waiting.push(w);
      stats.max_waiting = Math.max(stats.max_waiting, waiting.length);
    });
  }

  return {
    config: cfg,
    mode,
    stats: () => ({ enabled: cfg.enabled, mode, running, waiting: waiting.length, locked: locked.size, ...stats }),
    // Runs fn when allowed. Errors from fn pass through unchanged; the slot and the lock are always released.
    retry,
    async run(key, fn, signal, id = '', share = cfg.shareMax ?? 50) {
      if (mode === "off") return fn();
      if (mode === "branch_lock" && key === null) return fn(); // nothing to lock: not counted, never waits
      const t0 = now();
      await acquire(key, signal, id, share);
      const started = now();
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
        meanMs = 0.8 * meanMs + 0.2 * Math.max(1, now() - started);
        running--;
        if (key !== null) locked.delete(key);
        pump();
      }
    },
  };
}

// Wraps the runner's http handler. Mode off -> untouched. Queue / branch lock -> POST /mcp tools/call waits for its turn;
// a refusal is answered as a normal tool error (retryable) without calling the tool.
const salt = randomBytes(32);
const transports = new WeakMap();
function caller(req) {
  const id = req.headers?.['x-mcp-conn'];
  if (id) return String(id);
  // Local and hosted fronts normally supply the authenticated connection.
  // For older adapters, never retain a credential or use the shared runner key.
  const principal = req.auth?.principal || req.headers?.authorization;
  if (principal) return 'principal:' + createHmac('sha256',salt).update(String(principal)).digest('hex');
  // Last resort: isolate anonymous transports by object identity, not a global bucket.
  const transport = req.socket || req;
  if (!transports.has(transport)) transports.set(transport,Symbol());
  return transports.get(transport);
}
export function withQueue(httpHandler, queue) {
  const mode = queue.mode || (queue.config.enabled ? "queue" : "off");
  if (mode === "off") return httpHandler;
  const maxBytes = runnerMcpMaxBytes();
  return async (req, res) => {
    const queueDeadline=Date.now()+110000;
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (url !== "/mcp" || req.method !== "POST") return httpHandler(req, res);
    const tooLarge = () => {
      res.writeHead(413, {'content-type':'application/json','cache-control':'no-store','connection':'close'});
      res.end(JSON.stringify({error:'MCP request too large'}));
      req.resume?.();
    };
    if (Number(req.headers?.['content-length']) > maxBytes) return tooLarge();
    const chunks = [];
    let bytes = 0;
    for await (const c of req.iterator?.({destroyOnReturn:false}) ?? req) {
      bytes += Buffer.byteLength(c);
      if (bytes > maxBytes) return tooLarge();
      chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    }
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
    Object.assign(replay,{queueDeadline,queueSignal:gone.signal});
    const onClose = () => { if (!res.writableFinished) gone.abort(); };
    const ev = typeof res.on === "function" && typeof res.off === "function";
    if (ev) res.on("close", onClose);
    try {
      const id = mode === 'queue' ? caller(req) : '';
      const pct = Number(req.headers?.['x-mcp-queue-share']);
      const share = Number.isInteger(pct) && pct >= 1 && pct <= 100 ? pct : undefined;
      return await queue.run(lockKeyFor(msg, mode === "branch_lock"), () => httpHandler(replay, res), gone.signal, id, share);
    } catch (e) {
      if (!(e instanceof QueueError)) throw e;
      if (e.code === "CLIENT_GONE") return; // nobody is listening any more
      if (res.writableEnded || res.destroyed) return;
      const seconds = queue.retry();
      res.writeHead(200, { ...retryHeaders(seconds), "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, ...retryMeta(seconds), content: [{ type: "text",
        text: retryText(`${e.code} (retryable): ${e.message} Nothing was read or changed. Wait a few seconds and repeat the same call.`, seconds) }] } }));
    } finally {
      if (ev) res.off("close", onClose);
    }
  };
}
