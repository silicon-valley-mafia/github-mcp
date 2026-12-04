// MCP resources (#83 P2): repository files as resources, `github://{owner}/{repo}/{path}?ref=&offset=&length=`.
// The Worker turns resources/read into a read_file_any_size tool call BEFORE the permission check, so profiles, rate
// limits, audit, timeouts and the runner path apply exactly as for the tool; only the reply is reshaped into
// { contents: [...] }. Copilot Studio never enumerates resources: it reads the ones tools hand out as resource_link
// (pre-registration not needed), so resources/list stays empty and a template documents the URI shape.

export const RESOURCE_TOOL = "read_file_any_size";
export const MAX_RESOURCE_BYTES = 200000; // read_file_any_size's max_inline_bytes ceiling
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const NOT_FOUND = -32002; // MCP: resource not found

export const RESOURCE_TEMPLATES = [{
  uriTemplate: "github://{owner}/{repo}/{+path}",
  name: "github_file",
  title: "File in a GitHub repository",
  description: "A file at the default branch. Add ?ref=<branch|tag|sha>. Files over 200000 bytes: add &offset=<byte>&length=<n> " +
    "(each read returns at most 200000 bytes). Same permissions as read_file_any_size.",
}];

const bad = (message) => ({ error: { code: -32602, message: `resources/read: ${message}` } });

// uri -> { uri, params: tools/call params } or { error }
export function resourceCall(params) {
  const uri = params && typeof params.uri === "string" ? params.uri : "";
  if (!uri) return bad("uri is required (github://owner/repo/path)");
  if (uri.length > 4000) return bad("uri is longer than 4000 characters");
  const m = /^github:\/\/([^/?#]+)\/([^/?#]+)\/([^?#]+)(?:\?([^#]*))?$/.exec(uri);
  if (!m) return bad(`unsupported uri "${uri.slice(0, 120)}" - use github://owner/repo/path?ref=...`);
  let owner, repo, segs;
  try {
    owner = decodeURIComponent(m[1]); repo = decodeURIComponent(m[2]);
    segs = m[3].split("/").map((s) => decodeURIComponent(s));
  } catch { return bad("uri has a bad %-escape"); }
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) return bad("owner / repo may only contain letters, digits, . _ -");
  if (segs.some((s) => s === "" || s === "." || s === ".." || /[\u0000-\u001f]/.test(s))) return bad("path must not contain empty, . or .. segments");
  const args = { owner, repo, path: segs.join("/"), max_inline_bytes: MAX_RESOURCE_BYTES };
  const q = new URLSearchParams(m[4] || "");
  for (const k of q.keys()) if (!["ref", "offset", "length"].includes(k)) return bad(`unknown query parameter "${k}" (allowed: ref, offset, length)`);
  if (q.has("ref")) { const ref = q.get("ref"); if (!ref || ref.length > 250) return bad("ref must be 1-250 characters"); args.ref = ref; }
  for (const k of ["offset", "length"]) {
    if (!q.has(k)) continue;
    const v = q.get(k);
    if (!/^\d{1,12}$/.test(v)) return bad(`${k} must be a whole number`);
    args[k] = Number(v);
  }
  if (args.length !== undefined && (args.length < 1 || args.length > MAX_RESOURCE_BYTES)) return bad(`length must be 1-${MAX_RESOURCE_BYTES}`);
  return { uri, params: { name: RESOURCE_TOOL, arguments: args } };
}

// read_file_any_size result -> { result: { contents } } or { error }
export function resourceResult(uri, toolResult) {
  const first = toolResult && Array.isArray(toolResult.content) ? toolResult.content.find((c) => c && c.type === "text") : null;
  const text = first ? String(first.text) : "";
  if (!toolResult || toolResult.isError) {
    const notFound = /\b404\b|not found|no such|does not exist/i.test(text);
    return { error: { code: notFound ? NOT_FOUND : -32603, message: text.slice(0, 2000) || "resources/read failed", ...(notFound ? { data: { uri } } : {}) } };
  }
  let o;
  try { o = JSON.parse(text); } catch { return { error: { code: -32603, message: "resources/read: unexpected reply from read_file_any_size" } }; }
  const mimeType = o.mime || (o.content_base64 !== undefined ? "application/octet-stream" : "text/plain");
  if (typeof o.text === "string") return { result: { contents: [{ uri, mimeType, text: o.text }], ...meta(o) } };
  if (typeof o.content_base64 === "string") return { result: { contents: [{ uri, mimeType, blob: o.content_base64 }], ...meta(o) } };
  const size = Number.isFinite(o.size) ? o.size : null;
  return { error: { code: -32603, message: `resources/read: ${o.content_note || "no content returned"}` +
    (size !== null ? ` (file is ${size} bytes; read it in parts: add &offset=<byte>&length=${MAX_RESOURCE_BYTES} to the uri)` : "") } };
}

// Slice facts travel in _meta so a client can continue a big file (next_offset) and verify it (sha256 of the file).
function meta(o) {
  const m = {};
  for (const k of ["size", "sha256", "git_blob_sha", "next_offset"]) if (o[k] !== undefined && o[k] !== null) m[k] = o[k];
  return Object.keys(m).length ? { _meta: { "custom-github-mcp/file": m } } : {};
}
