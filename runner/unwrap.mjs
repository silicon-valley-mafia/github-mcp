// #79 part 4: unwrap github / github_call calls on the runner.
// The Worker used to unwrap the prefix tool and RE-ENCODE the whole call before forwarding it - for a big call that
// doubled its CPU (free plan: 10 ms per request). Now, for a runner that registers caps ["unwrap"], it forwards the
// caller's bytes unchanged with the header x-mcp-unwrap: 1 (after doing its own permission / audit checks on the inner
// call), and this wrapper turns them into the inner tools/call with the SAME functions the Worker uses. It sits in
// front of the memory guard, idempotency and queue wrappers so they all see the inner tool and its arguments.
import { unwrapPrefix, unwrapCall, GITHUB_TOOL, GITHUB_CALL_TOOL } from "../worker/src/listing.js";

export const UNWRAP_HEADER = "x-mcp-unwrap";

// -> { msg } (unchanged when it isn't a github / github_call call) or { error }
export function unwrapMessage(msg) {
  if (!msg || msg.method !== "tools/call" || !msg.params || typeof msg.params !== "object") return { msg };
  const n = msg.params.name;
  if (n !== GITHUB_TOOL.name && n !== GITHUB_CALL_TOOL.name) return { msg };
  const u = n === GITHUB_TOOL.name ? unwrapPrefix(msg.params) : unwrapCall(msg.params);
  if (u.error) return { error: `${n}: ${u.error}. Nothing was read or changed.` };
  return { msg: { ...msg, params: u.params } };
}

export function withUnwrap(httpHandler) {
  return async (req, res) => {
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (!req.headers || !req.headers[UNWRAP_HEADER] || url !== "/mcp" || req.method !== "POST") return httpHandler(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const headers = { ...req.headers };
    delete headers[UNWRAP_HEADER];
    const replay = (buf) => ({ url: req.url, method: req.method, headers: { ...headers, "content-length": String(buf.length) },
      async *[Symbol.asyncIterator]() { if (buf.length) yield buf; } });
    let msg = null;
    try { msg = JSON.parse(raw.toString("utf8")); } catch { return httpHandler(replay(raw), res); } // parse error reported downstream
    const r = unwrapMessage(msg);
    if (r.error) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: { isError: true, content: [{ type: "text", text: r.error }] } }));
      return;
    }
    return httpHandler(replay(r.msg === msg ? raw : Buffer.from(JSON.stringify(r.msg))), res);
  };
}
