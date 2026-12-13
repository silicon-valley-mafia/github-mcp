// MCP protocol eras (TODO: dual-era support, MCP spec 2026-07-28).
// - Legacy (2025-11-25 and earlier): initialize handshake, answered as before - nothing changes for those clients
//   (Copilot Studio, ChatGPT, Claude today).
// - Modern (2026-07-28): no handshake; every request carries _meta io.modelcontextprotocol/protocolVersion and
//   clientCapabilities, mirrored in the MCP-Protocol-Version / Mcp-Method / Mcp-Name headers; server/discover is
//   mandatory; every result carries resultType; list results carry ttlMs / cacheScope.
// A request is served as modern when it is server/discover, carries the modern _meta version, or its
// MCP-Protocol-Version header names a version that is not a legacy one. An initialize request is always legacy.
// Spec: modelcontextprotocol.io/specification/2026-07-28 (basic/versioning, basic/transports/streamable-http,
// server/discover). Pure functions only, so they are unit-tested without a Worker.

export const MODERN_PROTOCOLS = ["2026-07-28"];
export const META_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER = "io.modelcontextprotocol/serverInfo";
export const ERR = { HEADER_MISMATCH: -32020, UNSUPPORTED_VERSION: -32022, INVALID_PARAMS: -32602, METHOD_NOT_FOUND: -32601 };
// Methods this server answers in the modern era (ping, logging/setLevel, initialize are not modern methods).
// Owner rule 2026-12-14 (Deepesh): "be prepared for all versions - older or newer, whatever version is thrown at us it
// should work". No request is refused or downgraded only because of its protocol version string:
// - a header version is "modern" only when it is a date >= the first modern version (an unknown OLDER version, or a
//   non-date string, is served as legacy - it used to be treated as modern and refused for missing _meta);
// - a modern request with any version is served (newer ones as the newest we know);
// - initialize echoes the version the client asked for (see answerVersion), discover lists the caller's version too.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isModernVersion(v) {
  return typeof v === "string" && DATE_RE.test(v) && v >= MODERN_PROTOCOLS[0];
}
const VERSION_RE = /^[\x21-\x7e]{1,64}$/;
// initialize: the client's version if it is a sane string (known or not), else the newest legacy one.
export function answerVersion(asked, legacyVersions) {
  return typeof asked === "string" && VERSION_RE.test(asked) ? asked : legacyVersions[0];
}
// The version sent on to the runner: one it knows (it speaks the legacy protocol; any newer client is a superset).
export function runnerVersion(v, legacyVersions) {
  return typeof v === "string" && legacyVersions.includes(v) ? v : legacyVersions.includes("2025-06-18") ? "2025-06-18" : legacyVersions[0];
}

export const MODERN_METHODS = new Set(["server/discover", "tools/list", "tools/call", "prompts/list", "prompts/get", "resources/list", "resources/templates/list", "resources/read", "completion/complete",
  "tasks/get", "tasks/update", "tasks/cancel", "skills/list", "skills/get"]); // tools + prompts + resources + completions (discover says so) + Tasks extension (src/tasks.js) + Skills extension (src/skills.js)
const NAMED = new Set(["tools/call", "resources/read", "prompts/get", "tasks/get", "tasks/update", "tasks/cancel"]);

const metaOf = (msg) => {
  const p = msg && msg.params;
  return p && typeof p === "object" && p._meta && typeof p._meta === "object" && !Array.isArray(p._meta) ? p._meta : null;
};

export function eraOf(msg, headerVersion, legacyVersions) {
  const method = msg && msg.method;
  if (method === "initialize") return "legacy";
  if (method === "server/discover") return "modern";
  const meta = metaOf(msg);
  if (meta && meta[META_VERSION] !== undefined) return "modern";
  if (headerVersion && !legacyVersions.includes(headerVersion) && isModernVersion(headerVersion)) return "modern";
  return "legacy";
}

// Mcp-Name / Mcp-Param-* values outside the header-safe set travel as =?base64?<value>?= (case-sensitive markers).
export function decodeHeaderValue(v) {
  if (typeof v !== "string") return v;
  const m = /^=\?base64\?([A-Za-z0-9+/=_-]*)\?=$/.exec(v);
  if (!m) return v;
  try {
    const b = atob(m[1].replace(/-/g, "+").replace(/_/g, "/"));
    return decodeURIComponent(escape(b));
  } catch { return null; }
}

const fail = (status, code, message, data) => ({ status, code, message, data });

// Returns null when the modern request is well formed, else { status, code, message, data } for the error reply.
// Order: required _meta (-32602) -> header checks (-32020) -> version support (-32022).
export function checkModern(msg, headers, legacyVersions) {
  const meta = metaOf(msg);
  const v = meta && meta[META_VERSION];
  if (typeof v !== "string" || !v) {
    return fail(400, ERR.INVALID_PARAMS, `Invalid params: _meta["${META_VERSION}"] is required on every request (protocol 2026-07-28).`);
  }
  const caps = meta[META_CAPS];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    return fail(400, ERR.INVALID_PARAMS, `Invalid params: _meta["${META_CAPS}"] (an object, may be empty) is required on every request (protocol 2026-07-28).`);
  }
  const get = (n) => (headers && typeof headers.get === "function" ? headers.get(n) : null);
  const hv = get("mcp-protocol-version");
  if (!hv) return fail(400, ERR.HEADER_MISMATCH, "Header mismatch: required header MCP-Protocol-Version is missing.");
  if (hv !== v) return fail(400, ERR.HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header '${hv}' does not match body value '${v}'.`);
  const hm = get("mcp-method");
  if (!hm) return fail(400, ERR.HEADER_MISMATCH, "Header mismatch: required header Mcp-Method is missing.");
  if (hm !== msg.method) return fail(400, ERR.HEADER_MISMATCH, `Header mismatch: Mcp-Method header '${hm}' does not match body value '${msg.method}'.`);
  if (NAMED.has(msg.method)) {
    const p = msg.params || {};
    const want = msg.method === "resources/read" ? p.uri : msg.method.startsWith("tasks/") ? p.taskId : p.name;
    const raw = get("mcp-name");
    if (!raw) return fail(400, ERR.HEADER_MISMATCH, "Header mismatch: required header Mcp-Name is missing.");
    const hn = decodeHeaderValue(raw);
    if (hn === null) return fail(400, ERR.HEADER_MISMATCH, "Header mismatch: Mcp-Name header has a malformed base64 value.");
    if (hn !== want) return fail(400, ERR.HEADER_MISMATCH, `Header mismatch: Mcp-Name header '${String(hn).slice(0, 80)}' does not match body value '${String(want).slice(0, 80)}'.`);
  }
  // owner rule 2026-12-14: an unknown version (older or newer) is served, never refused with UNSUPPORTED_VERSION
  return null;
}

// Adds what every modern result carries. cache = { ttlMs, cacheScope } for cacheable results (lists, discover).
export function modernResult(result, serverInfo, cache) {
  const r = { ...(result || {}) };
  r.resultType = r.resultType || "complete";
  r._meta = { ...(r._meta && typeof r._meta === "object" ? r._meta : {}), [META_SERVER]: serverInfo };
  if (cache) { r.ttlMs = cache.ttlMs; r.cacheScope = cache.cacheScope; }
  return r;
}

// extraCaps: e.g. { extensions: { "io.modelcontextprotocol/tasks": {} } } when tasks are on.
export function discoverResult(serverInfo, instructions, extraCaps, requested) {
  const versions = [...MODERN_PROTOCOLS];
  if (typeof requested === "string" && VERSION_RE.test(requested) && !versions.includes(requested)) versions.push(requested); // owner rule 2026-12-14
  return modernResult({ supportedVersions: versions, capabilities: { tools: {}, prompts: {}, resources: {}, completions: {}, ...(extraCaps || {}) }, instructions }, serverInfo,
    { ttlMs: 300000, cacheScope: "public" });
}

// The runner answers as a legacy server, as a JSON object or an SSE stream. For a modern client the Worker returns
// one JSON object: the message with the request's id (progress notifications on the stream are dropped).
export function pickMessage(text, contentType, id) {
  // agent review 2026-12-13: the JSON path accepted any parseable value; it now checks the same envelope and request
  // id as the SSE path, so a reply meant for another request is never passed on as this one's.
  if (!/text\/event-stream/i.test(contentType || "")) {
    try {
      const m = JSON.parse(text);
      return m && typeof m === "object" && m.id === id && ("result" in m || "error" in m) ? m : null;
    } catch { return null; }
  }
  let found = null;
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    try {
      const m = JSON.parse(data);
      if (m && m.id === id && ("result" in m || "error" in m)) found = m;
    } catch {}
  }
  return found;
}

export function modernMessage(msg, serverInfo) {
  if (!msg || typeof msg !== "object") return msg;
  if (msg.result && typeof msg.result === "object") return { ...msg, result: modernResult(msg.result, serverInfo) };
  return msg;
}
