// custom GitHub MCP - self-hosted HTTP front for local mode (TODO-6 #82 "other platforms" / hosting adapters).
// `MCP_HTTP_PORT=8080 MCP_KEY=<key> node runner/local.mjs` serves the same tools as the stdio mode over MCP Streamable
// HTTP (JSON replies) at POST /mcp, for a VPS, a home server, a container or a PaaS - no Cloudflare Worker and no
// GitHub Actions runner. Put your own HTTPS in front (Caddy, nginx, Cloudflare Tunnel, Tailscale Funnel ...).
//
// Safety, enforced here:
//   * every /mcp call needs `Authorization: Bearer <key>`, key = one of the comma-separated keys in MCP_KEY (16+ chars,
//     compared in constant time). The server refuses to start in HTTP mode without a key.
//   * binds to 127.0.0.1 unless MCP_HTTP_HOST says otherwise (expose it through your HTTPS proxy, not directly).
//   * browser Origin check (DNS-rebinding guard, MCP rule): a request with an Origin header is refused unless the origin
//     is listed in MCP_ALLOWED_ORIGINS ("*" = off). Server-side clients send no Origin.
//   * body cap MCP_MAX_BODY_MB (default 8, 1..100, "off"); bigger calls get 413 before they are parsed.
// Each message goes through the same line handler as stdio mode (local-core.mjs makeLineHandler): same chain, same
// errors, same audit events (conn "http:<16-hex key id>").
import crypto from "node:crypto";
import { makeLineHandler } from "./local-core.mjs";
import {retryHeaders} from '../worker/src/retry.js';

export function httpConfig(env = process.env) {
  const portRaw = String(env.MCP_HTTP_PORT || "").trim();
  if (!portRaw) return { enabled: false };
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return { enabled: true, error: `MCP_HTTP_PORT must be 0..65535 (got "${portRaw}")` };
  const keys = String(env.MCP_KEY || "").split(/[\s,]+/).filter(Boolean);
  if (!keys.length) return { enabled: true, error: "MCP_HTTP_PORT is set but MCP_KEY is empty: HTTP mode never runs without a client key" };
  if (keys.some((k) => k.length < 16)) return { enabled: true, error: "every key in MCP_KEY must be at least 16 characters" };
  const mbRaw = String(env.MCP_MAX_BODY_MB || "").trim().toLowerCase();
  let maxBody = 8 * 1048576;
  if (mbRaw === "off") maxBody = Infinity;
  else if (mbRaw) { const n = Number(mbRaw); if (Number.isFinite(n) && n >= 1 && n <= 100) maxBody = n * 1048576; }
  const origins = String(env.MCP_ALLOWED_ORIGINS || "").split(/[\s,]+/).filter(Boolean).map((s) => s.replace(/\/+$/, "").toLowerCase());
  return { enabled: true, port, host: String(env.MCP_HTTP_HOST || "").trim() || "127.0.0.1", keys, maxBody, origins };
}

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
export const keyIdOf = (k) => sha(k).subarray(0, 8).toString("hex");
function keyMatch(given, keys) {
  if (!given) return null;
  const g = sha(given);
  let hit = null;
  for (const k of keys) if (crypto.timingSafeEqual(g, sha(k))) hit = k; // all keys checked (constant work)
  return hit;
}

function send(res, status, body, headers = {}) {
  const text = body === null ? "" : JSON.stringify(body);
  res.writeHead(status, { "cache-control": "no-store", ...(body === null ? {} : { "content-type": "application/json" }), ...headers });
  res.end(text);
}

// serve(req, res) = the runner chain (as in local.mjs); runnerKey = in-process key; audit = audit on/off.
export function makeHttpFront({ cfg, serve, runnerKey, audit = false, version = "", log = () => {} }) {
  const stats = { requests: 0, unauthorized: 0, refused_origin: 0, too_large: 0 };
  const handle = async function handle(req, res) {
    const path = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (path === "/health" && req.method === "GET") return send(res, 200, { ok: true, name: "custom-github-mcp", mode: "local-http", version });
    if (path !== "/mcp") return send(res, 404, { error: "not found" });
    stats.requests++;
    const origin = req.headers.origin;
    if (origin !== undefined && !cfg.origins.includes("*") && !cfg.origins.includes(String(origin).trim().replace(/\/+$/, "").toLowerCase())) {
      stats.refused_origin++;
      return send(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Forbidden: this Origin is not allowed (owner: add it to MCP_ALLOWED_ORIGINS)" } });
    }
    if (req.method !== "POST") return send(res, 405, { error: "Method Not Allowed: use POST" }, { allow: "POST" });
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || "").trim());
    const key = keyMatch(m && m[1], cfg.keys);
    if (!key) { stats.unauthorized++; return send(res, 401, { error: "unauthorized: send Authorization: Bearer <one of MCP_KEY>" }, { "www-authenticate": "Bearer" }); }

    // Internal headers belong to the authenticated transport and local policy only.
    for (const name of Object.keys(req.headers)) if (/^x-mcp-/i.test(name)) delete req.headers[name];
    const len = Number(req.headers["content-length"] || 0);
    if (len > cfg.maxBody) { stats.too_large++; req.resume(); return send(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: `REQUEST_TOO_LARGE: over MCP_MAX_BODY_MB (${cfg.maxBody / 1048576} MB). Send big files in pieces with upload_chunk.` } }); }
    const parts = [];
    let size = 0;
    try {
      for await (const c of req) {
        size += c.length;
        if (size > cfg.maxBody) { stats.too_large++; return send(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "REQUEST_TOO_LARGE" } }); }
        parts.push(c);
      }
    } catch { return; } // client went away
    let out;
    const handleLine = makeLineHandler({ serve, write: (o) => { out = o; }, runnerKey, audit, conn: `http:${keyIdOf(key)}` });
    try { await handleLine(Buffer.concat(parts).toString("utf8")); }
    catch (e) { log(`message failed: ${String(e.message || e).slice(0, 200)}`); return send(res, 500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "internal error" } }); }
    if (out === undefined) return send(res, 202, null); // notification / client reply
    const seconds=out.result?.isError && out.result._meta?.retry_after_s;
    return send(res, 200, out, retryHeaders(Number.isSafeInteger(seconds)&&seconds>0?seconds:undefined));
  };
  handle.stats = () => ({ enabled: true, host: cfg.host, port: cfg.port, keys: cfg.keys.length, max_body_mb: cfg.maxBody === Infinity ? "off" : cfg.maxBody / 1048576, origins_set: cfg.origins.length > 0, ...stats });
  return handle;
}
