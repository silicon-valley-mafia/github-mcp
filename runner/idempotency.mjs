import { retryHeaders, retrySeconds, retryText } from '../worker/src/retry.js';
import { AsyncLocalStorage } from 'node:async_hooks';
// custom GitHub MCP - idempotency keys for write tools (write-safety work after TODO #77).
// Problem: the Worker gives up after ~110 s, but the write may still finish; an agent that repeats the call then makes
// a duplicate commit / issue / comment. Fix: every write tool accepts an optional `idempotency_key`. The first call
// runs and its successful reply is remembered; a repeat with the same key and the SAME arguments gets that reply back
// (marked _meta.idempotent_replay) without running again; the same key with DIFFERENT arguments is refused.
// A repeat that arrives while the first is still running waits for it. Failed calls are not remembered, so a retry
// really runs. Memory only: kept while this runner is up, IDEMPOTENCY_TTL_MS (default 24 h), at most
// IDEMPOTENCY_MAX entries (default 2000, oldest dropped first).
import crypto from "node:crypto";
import { effectOf } from "../worker/src/profiles.js";

export const ARG = "idempotency_key";
const KEY_RE = /^[\x21-\x7e]{1,200}$/; // printable ASCII, no spaces

export const ARG_SCHEMA = {
  type: "string",
  description:
    "Optional. Any unique string (e.g. a UUID) for this exact write. If you repeat the call with the same key and the " +
    "same arguments, the process-local reply cache defaults to 24 hours and 2,000 entries. Hosted Worker receipts protect retries across handover for 15 minutes. Verify uncertain writes.",
};

// Canonical JSON (sorted keys) so the same arguments always hash the same.
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
export const argsHash = (tool, args) => crypto.createHash("sha256").update(`${tool}\n${canon(args)}`).digest("hex");

export function isWriteTool(name, args = {}) {
  try { return effectOf(name, args) !== "read"; } catch { return true; }
}

// Adds the optional idempotency_key property to every write tool's input schema (reads are unchanged).
export function addKeyToSchemas(tools) {
  return (tools || []).map((t) => {
    if (!t || !isWriteTool(t.name, t.name === 'download_folder' ? { save_to: {} } : {}) || !t.inputSchema || t.inputSchema.type !== "object") return t;
    const props = t.inputSchema.properties || {};
    if (props[ARG]) return t;
    return { ...t, inputSchema: { ...t.inputSchema, properties: { ...props, [ARG]: ARG_SCHEMA } } };
  });
}

export function idempotencyConfig(env = process.env) {
  const n = (v, d, lo, hi) => {
    if (v === undefined || v === null || String(v).trim() === "") return d;
    const x = Number(v);
    return Number.isFinite(x) && x >= lo && x <= hi ? Math.floor(x) : d;
  };
  return { ttlMs: n(env.IDEMPOTENCY_TTL_MS, 86400000, 1000, 7 * 86400000), max: n(env.IDEMPOTENCY_MAX, 2000, 1, 100000) };
}

export function makeIdempotencyStore(cfg = idempotencyConfig(), now = () => Date.now()) {
  const done = new Map();     // key -> { hash, body, at }   (insertion order = age)
  const running = new Map();  // key -> { hash, promise, at }
  let meanMs = 5000, samples = 0; // initial estimate until a keyed call finishes
  const MAX_RUNNING = 500;
  const stats = { stored: 0, replayed: 0, conflicts: 0, joined: 0 };
  const sweep = () => {
    const t = now();
    for (const [k, v] of done) { if (t - v.at > cfg.ttlMs) done.delete(k); else break; }
    while (done.size > cfg.max) done.delete(done.keys().next().value);
  };
  return {
    stats: () => ({ entries: done.size, running: running.size, ...stats, ttl_ms: cfg.ttlMs, max: cfg.max }),
    // -> { kind: "replay", body } | { kind: "conflict" } | { kind: "wait", promise } | { kind: "run", finish(body, ok) }
    begin(key, hash, lookupOnly=false) {
      sweep();
      const d = done.get(key);
      if (d) {
        if (d.hash !== hash) { stats.conflicts++; return { kind: "conflict" }; }
        if (d.unknown) return { kind: "unknown" };
        if (d.download) return {kind:'poll',download:d.download};
        stats.replayed++;
        return { kind: "replay", body: d.body };
      }
      const r = running.get(key);
      if (r) {
        if (r.hash !== hash) { stats.conflicts++; return { kind: "conflict" }; }
        stats.joined++;
        return { kind: "wait", promise: r.promise };
      }
      if (lookupOnly) return {kind:'miss'};
      if (running.size >= MAX_RUNNING) {
        const age = Math.max(0, now() - running.values().next().value.at);
        return { kind: 'busy', seconds: retrySeconds(meanMs - age) };
      }
      let resolve;
      const promise = new Promise((res) => { resolve = res; });
      const at = now();
      running.set(key, { hash, promise, at });
      return {
        kind: "run",
        finish(body, ok, unknown = false, download = null) {
          // Running mean, then smooth at 1/32 so old timings age out.
          samples = Math.min(32, samples + 1);
          meanMs += (Math.max(0, now() - at) - meanMs) / samples;
          running.delete(key);
          if (download) { done.set(key,{hash,download,at:now()}); sweep(); }
          else if (ok) { done.set(key, { hash, body, at: now() }); stats.stored++; sweep(); }
          else if (unknown) { done.set(key, { hash, body: "", unknown: true, at: now() }); stats.unknown = (stats.unknown || 0) + 1; sweep(); }
          resolve({ body, ok, unknown });
        },
      };
    },
  };
}

// Reply body for a replay: same result, the caller's request id, marked as a replay.
function replayBody(body, id) {
  try {
    const m = JSON.parse(body);
    m.id = id;
    if (m.result && typeof m.result === "object") m.result._meta = { ...(m.result._meta || {}), idempotent_replay: true };
    return JSON.stringify(m);
  } catch { return body; }
}
// Failures where the write may still have happened (timeouts, dropped connections, GitHub 5xx).
const UNCLEAR_RE = /timeout|timed out|aborted|ECONNRESET|socket hang up|fetch failed|other side closed|GitHub API 5\d\d|HTTP 5\d\d|OUTCOME_UNKNOWN/i;
export function unclearReply(body) {
  try { const m = JSON.parse(body); const r = m && m.result; if (m && m.error) return UNCLEAR_RE.test(String(m.error.message || ""));
    if (r?.isError && r._meta?.outcome_unknown===true) return true;
    return !!(r && r.isError && UNCLEAR_RE.test((r.content || []).map((c) => c && c.text).join(" "))); } catch { return true; }
}
const okReply = (body) => { try { const m = JSON.parse(body); return !!(m && m.result && !m.result.isError); } catch { return false; } };

function capture(res) {
  let finishInContext = fn => fn();
  const parts = [];
  let status = 200;
  let ended = false;
  let headers = { "content-type": "application/json", "cache-control": "no-store" };
  const fake = {
    writeHead(s, h) { status = s; if (h) headers = h; return fake; },
    setHeader() {}, write(c) { if (c) parts.push(Buffer.from(c)); return true; },
    end(c) { finishInContext = AsyncLocalStorage.snapshot(); if (c && typeof c !== "function") parts.push(Buffer.from(c)); ended = true; },
    // low list: the queue's "caller hung up" check listens on the REAL response (a keyed call waiting for a slot is
    // dropped when the Worker gives up, like an unkeyed one)
    on(ev, f) { if (res && typeof res.on === "function") res.on(ev, f); return fake; },
    off(ev, f) { if (res && typeof res.off === "function") res.off(ev, f); return fake; },
    get writableFinished() { return ended; },
    get writableEnded() { return ended || !!(res && res.writableEnded); },
    get destroyed() { return !!(res && res.destroyed); },
  };
  return { fake, finish: fn => finishInContext(fn), result: () => ({ status, headers, body: Buffer.concat(parts).toString("utf8") }) };
}

function send(res, status, headers, body) { res.writeHead(status, headers); res.end(body); }

// http wrapper: (1) tools/list replies get idempotency_key added to write tools, (2) tools/call with a key is
// de-duplicated; the key is removed before the tool sees the arguments. Calls without a key are untouched.
// A distinct endpoint fails closed even when a tunnel routes to an older
// runner. Normalize before auth, unwrap and machine policy; never run on miss.
export function replayRoute(req) {
  if (req.url==='/mcp-replay') {
    req.url='/mcp';
    req.headers['x-mcp-replay-only']='1';
  }
}
export function withIdempotency(next, store) {
  return async (req, res) => {
    const only=req.headers?.['x-mcp-replay-only']==='1';
    const miss=()=>send(res,409,{'x-mcp-cache-miss':'1'},'');
    const httpHandler=only ? miss : next;
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (url !== "/mcp" || req.method !== "POST") return httpHandler(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    let msg = null;
    try { msg = JSON.parse(raw.toString("utf8")); } catch {}
    const replay = (buf) => ({ url: req.url, method: req.method, headers: req.headers, async *[Symbol.asyncIterator]() { if (buf.length) yield buf; } });

    if (msg && msg.method === "tools/list") {
      const cap = capture(res);
      await httpHandler(replay(raw), cap.fake);
      const out = cap.result();
      try {
        const m = JSON.parse(out.body);
        if (m.result && Array.isArray(m.result.tools)) { m.result.tools = addKeyToSchemas(m.result.tools); out.body = JSON.stringify(m); }
      } catch {}
      return cap.finish(() => send(res, out.status, out.headers, out.body));
    }

    const attempt=req.headers?.['x-mcp-write-attempt'];
    const args = msg?.method==='tools/call' && (msg.params?.arguments ?? (attempt ? {} : null));
    if (!args || typeof args !== "object" || (args[ARG] === undefined && !attempt)) return httpHandler(replay(raw), res);
    // #83 item 30: a dry run writes nothing, so it must not take the key (the real call that follows may use it).
    // A folder read has no effect to remember. Never retain its ZIP slice
    // or reserve a key that may subsequently be used for save_to.
    // A profile may have narrowed since an earlier diagnostics call.
    if (msg.params.name === 'server_info' || (!attempt && args.dry_run === true) || (msg.params.name === 'download_folder' && !isWriteTool('download_folder', args))) {
      const { [ARG]: _k, ...plain } = args;
      return httpHandler(replay(Buffer.from(JSON.stringify({ ...msg, params: { ...msg.params, arguments: plain } }))), res);
    }

    const implicit=args[ARG]===undefined;
    const key = String(implicit ? attempt : args[ARG]);
    // low list: per connection (x-mcp-conn from the Worker), so two connections never share a key
    const scope = String(req.headers && req.headers["x-mcp-conn"] || "").slice(0, 100);
    const id = msg.id;
    const toolErr = (text, seconds) => send(res, 200, { ...retryHeaders(seconds), "content-type": "application/json", "cache-control": "no-store" },
      JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: retryText(text, seconds) }] } }));
    if (!KEY_RE.test(key)) return toolErr(`IDEMPOTENCY_KEY_INVALID: ${ARG} must be 1-200 printable characters without spaces. Nothing was read or changed.`);

    const { [ARG]: _drop, ...rest } = args;
    const name = String(msg.params.name || "");
    const b = store.begin(scope + (implicit?'\nrequest\n':'\n') + key, argsHash(name, rest),only);
    if (b.kind==='miss' || (only && b.kind==='unknown')) return miss();
    if (b.kind === "conflict") {
      return toolErr(`IDEMPOTENCY_CONFLICT: ${ARG} "${key}" was already used with different arguments or another tool. Use a new key for a different write. Nothing was read or changed.`);
    }
    if (b.kind === "busy") {
      res.setHeader?.('x-mcp-not-admitted','1');
      return toolErr(`IDEMPOTENCY_BUSY (retryable): too many keyed calls are running at once. Wait a few seconds and repeat the same call. Nothing was read or changed.`, b.seconds);
    }
    if (b.kind === "unknown") return toolErr(`IDEMPOTENCY_OUTCOME_UNKNOWN: the first call with ${ARG} "${key}" ended without a clear result, so the change MAY have been made. Check the current state; if it is not there, retry with a NEW key. This call did nothing.`);
    // A repeat may inspect the original job, never restart an unconfirmed save.
    if (b.kind === 'poll') {
      const {offset,length,max_inline_bytes,wait_s,owner,repo}=rest;
      const poll={download_id:b.download,offset,length,max_inline_bytes,wait_s,owner,repo};
      return next(replay(Buffer.from(JSON.stringify({...msg,params:{...msg.params,arguments:poll}}))),res);
    }
    if (b.kind === "replay") return send(res, 200, { "content-type": "application/json", "cache-control": "no-store" }, replayBody(b.body, id));
    if (b.kind === "wait") {
      const r = await b.promise;
      if (r.ok) return send(res, 200, { "content-type": "application/json", "cache-control": "no-store" }, replayBody(r.body, id));
      if (only) return miss();
      if (r.unknown) return toolErr(`IDEMPOTENCY_OUTCOME_UNKNOWN: the first call with ${ARG} "${key}" ended without a clear result, so the change MAY have been made. Check the current state; if it is not there, retry with a NEW key. This call did nothing.`);
      return toolErr(`IDEMPOTENCY_IN_FLIGHT_FAILED: the first call with ${ARG} "${key}" failed, so this repeat did nothing. Repeat the call to try again.`);
    }
    // run: forward without the key, remember a successful reply
    const body = Buffer.from(JSON.stringify({ ...msg, params: { ...msg.params, arguments: rest } }));
    const cap = capture(res);
    try {
      await httpHandler(replay(body), cap.fake);
    } catch (e) { b.finish("", false, true); throw e; }
    const out = cap.result();
    // dropped in the queue because the caller hung up: nothing ran, so the key stays free (not "outcome unknown")
    if (out.body === "" && (res.destroyed || res.writableEnded)) { b.finish("", false, false); return; }
    const ok = out.status === 200 && okReply(out.body);
    let download=null;
    if(ok && name==='fetch_url') {
      try {
        const job=JSON.parse(JSON.parse(out.body).result.content[0].text);
        if(job.status==='running' && typeof job.download_id==='string') download=job.download_id;
      } catch { /* ordinary reply */ }
    }
    b.finish(out.body, ok, !ok && unclearReply(out.body),download);
    return cap.finish(() => send(res, out.status, out.headers, out.body));
  };
}
