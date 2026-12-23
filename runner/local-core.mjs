// custom GitHub MCP - local mode building blocks (TODO-6 #82 step 2). No network here, so everything is unit-tested
// (runner/test/local.test.mjs). runner/local.mjs wires them to stdin / stdout.
//
// Local mode runs the SAME tool code as the GitHub Actions runner, on the user's own computer, for MCP clients that
// start a server as a child process and talk JSON-RPC over stdin / stdout (Claude Desktop, VS Code, Cursor, Gemini CLI,
// Zed, Cline, LM Studio ...). No Worker, no tunnel, no client key: the GitHub token's own rights are the limit.
//
// Every message goes through the runner's normal HTTP chain (audit -> idempotency -> queue -> tool) in-process, with a
// fake request / response, so local and hosted behave alike (same errors, same idempotency_key handling).

import {retryMeta,retrySeconds,retryText} from '../worker/src/retry.js';
// First set variable wins. MCP_GH_PAT is ours; the others are the names other GitHub MCP setups already use.
export const TOKEN_VARS = ["MCP_GH_PAT", "GITHUB_PERSONAL_ACCESS_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"];
// Resolves once everything written to the stream so far has been handed to the OS
// (or after ms, or at once if the stream is gone). process.exit() right after a write
// loses the tail on macOS, where stdout into a pipe is asynchronous.
export function flushStream(stream, ms = 5000) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableEnded) return resolve("gone");
    const t = setTimeout(() => resolve("timeout"), ms); // kept ref'd: the time limit must always fire
    try { stream.write("", () => { clearTimeout(t); resolve("flushed"); }); }
    catch { clearTimeout(t); resolve("gone"); }
  });
}

export function tokenFromEnv(env = process.env) {
  for (const k of TOKEN_VARS) {
    const v = String(env[k] || "").trim();
    if (v) return { token: v, from: k };
  }
  return { token: "", from: null };
}

// One audit event per local tools/call: the same short fields the Worker sends (never argument values beyond
// owner/repo, branch and path). conn = "local". withAudit adds outcome + ms after the call.
export function auditEventFor(msg, now = new Date(), conn = "local") {
  if (!msg || msg.method !== "tools/call" || !msg.params || typeof msg.params !== "object") return null;
  const name = String(msg.params.name || "");
  if (!name) return null;
  const a = msg.params.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
  const s = (v) => (typeof v === "string" && v ? v : undefined);
  const ev = { at: now.toISOString(), conn, tool: name, decision: "allow" };
  if (s(a.owner) && s(a.repo)) ev.repo = `${a.owner}/${a.repo}`;
  if (s(a.branch) || s(a.ref)) ev.branch = s(a.branch) || s(a.ref);
  if (s(a.path)) ev.path = a.path;
  // F6: W3C trace id from params._meta.traceparent (same rule as the Worker's traceIdOf).
  const tp = msg.params._meta && typeof msg.params._meta.traceparent === "string" && msg.params._meta.traceparent.length <= 200
    ? /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(msg.params._meta.traceparent.trim().toLowerCase()) : null;
  if (tp && tp[1] !== "ff" && !/^0+$/.test(tp[2]) && !/^0+$/.test(tp[3])) ev.trace = tp[2];
  // run_command (#85): which program in which folder - the program NAME only, never its arguments or input.
  if (name === "run_command") ev.path = `${s(a.cwd) || "."} $ ${String(a.command || "").split(/[\\/]/).pop()}`;
  return ev;
}

// In-process request / response pair for the runner's (req, res) handlers.
export function fakeExchange(body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  const req = {
    url: "/mcp", method: "POST",
    headers: { "content-type": "application/json", "content-length": String(buf.length), ...headers },
    async *[Symbol.asyncIterator]() { if (buf.length) yield buf; },
  };
  const parts = [];
  let status = 200, ended = false, done;
  const finished = new Promise((r) => { done = r; });
  const res = {
    writeHead(s) { status = s; return res; },
    setHeader() {},
    write(c) { if (c && typeof c !== "function") parts.push(Buffer.from(c)); return true; },
    end(c) { if (c && typeof c !== "function") parts.push(Buffer.from(c)); if (!ended) { ended = true; done(); } },
  };
  return { req, res, ended: () => ended, result: async () => { await finished; return { status, body: Buffer.concat(parts).toString("utf8") }; } };
}

// Turns stdin lines into handler calls and handler replies into stdout messages.
// serve(req, res) = the runner chain; write(obj) prints one message; runnerKey = this process's random key;
// audit = true to attach an X-Audit event to every tools/call.
export function makeLineHandler({ serve, write, runnerKey, audit = false, now = () => new Date(), conn = "local" }) {
  async function one(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    // A reply from the client (we never send requests to it): nothing to do.
    if (!("method" in msg) && ("result" in msg || "error" in msg)) return null;
    const headers = { "x-runner-key": runnerKey };
    const ev = audit ? auditEventFor(msg, now(), conn) : null;
    // Decide each batch member before the idempotency cache, queue or runner.
    // conn comes from the authenticated front, never the request body.
    const policy = serve.localRules?.decide(conn, msg);
    if (policy?.code) {
      const rate = policy.code === 'rate_limited';
      if (ev) await serve.localRules.record({ ...ev, decision: rate ? 'rate' : 'deny', code: policy.code, outcome: 'error' });
      if (msg.id == null) return null;
      const text = `${rate ? 'RATE_LIMITED' : 'PERMISSION_DENIED'} (${policy.code}): ${policy.source ? 'refused by rules source: ' + policy.source : 'local rules file'}. Nothing was read or changed.`;
      const seconds=rate?retrySeconds(policy.retryMs??60000):undefined;
      return { jsonrpc: '2.0', id: msg.id, result: { isError: true, ...retryMeta(seconds,{retry_after_s:seconds}),
        content: [{ type: 'text', text:retryText(text,seconds) }] } };
    }
    if (policy?.headers) Object.assign(headers, policy.headers);
    // Even with rules and audit off, bind Git sessions to the authenticated
    // transport (HTTP key hash, PC connection or single stdio client).
    if(msg.method==='tools/call') {
      headers['x-mcp-conn'] ??= conn;
      // The PC relay carries no authenticated Worker tier.
      if(conn.startsWith('pc:')) {delete headers['x-mcp-info-owner'];delete headers['x-mcp-rate-scope'];}
      else if(!serve.localRules && msg.params?.name==='server_info') headers['x-mcp-info-owner']='1';
    }
    if (ev) headers["x-audit"] = Buffer.from(JSON.stringify([ev]), "utf8").toString("base64url");
    const x = fakeExchange(JSON.stringify(msg), headers);
    let r;
    if (ev && typeof audit.run === 'function') {
      // Both transports await this boundary, including every member of a batch.
      r = await audit.run(msg, ev, async (capture, initial) => {
        x.req.headers['x-audit'] = Buffer.from(JSON.stringify([initial])).toString('base64url');
        await serve(x.req, x.res, capture);
        return x.result();
      });
    } else {
      await serve(x.req, x.res);
      r = await x.result();
    }
    if (!r.body) return null; // notification (202, no body)
    try {
      const reply = JSON.parse(r.body);
      if (policy?.filter && reply?.result) reply.result.tools = policy.filter(reply.result.tools);
      return reply;
    } catch {
      return { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: `internal error (HTTP ${r.status})` } };
    }
  }
  return async function handleLine(line) {
    const t = String(line || "").trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (Array.isArray(msg)) { // batches (older protocol versions)
      if (!msg.length) { write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }); return; }
      const outs = (await Promise.all(msg.map((m) => one(m).catch((e) => ({ jsonrpc: "2.0", id: (m && m.id) ?? null,
        error: { code: -32603, message: String(e.message || e).slice(0, 300) } }))))).filter(Boolean);
      if (outs.length) write(outs);
      return;
    }
    let out;
    try { out = await one(msg); } catch (e) {
      out = msg && msg.id !== undefined && msg.id !== null
        ? { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(e.message || e).slice(0, 300) } } : null;
    }
    if (out) write(out);
  };
}

export const OFFICIAL_OFF_TEXT =
  "The official GitHub MCP tools are off in local mode: REMOTE_MCP_URL=off and no GMS_URL. Unset REMOTE_MCP_URL to use " +
  "GitHub's hosted MCP server with your token, or set GMS_URL to a github-mcp-server you run yourself (http mode).";

// Official tools in local mode when no github-mcp-server binary runs (no GMS_URL): GitHub's hosted MCP server
// (remote, same token), or none. A failed tools/list gives an empty list (and a log line) instead of hiding the
// custom tools; aggregator.mjs does not cache an empty list, so the next tools/list tries again.
export function localOfficial({ remote = null, log = () => {} } = {}) {
  if (!remote) {
    return async (_url, _token, body) => (body && body.method === "tools/list"
      ? { jsonrpc: "2.0", id: body.id, result: { tools: [] } }
      : { jsonrpc: "2.0", id: body && body.id, result: { isError: true, content: [{ type: "text", text: OFFICIAL_OFF_TEXT }] } });
  }
  return async (_url, _token, body) => {
    if (body && body.method === "tools/list") {
      try {
        const r = await remote.call(body);
        if (r && r.result && Array.isArray(r.result.tools)) return r;
        throw new Error((r && r.error && r.error.message) || "no tool list");
      } catch (e) {
        log(`official tools unavailable for now (${String(e.message || e).slice(0, 200)}); serving the custom tools only`);
        return { jsonrpc: "2.0", id: body.id, result: { tools: [] } };
      }
    }
    return remote.call(body);
  };
}
