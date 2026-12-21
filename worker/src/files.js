import { profileAllowsRepo } from './profiles.js';
import {signingRoot} from './signing-key.js';
// F3: MCP files extension (io.modelcontextprotocol/files, DRAFT 2026-11 for protocol 2026-07-28; experimental, expect
// breaking changes - FILES=off switches it off). Bytes go between the client and the server without the model.
// Uploads (write_binary, upload_release_asset): for a modern client that declares the extension, tools/list adds a
// `file` argument marked x-mcp-file. The Worker turns it into the tool's own arguments before the runner sees it:
//   - inline (data, up to maxInlineBytes): content_base64 = data, digest -> expected_sha256;
//   - out of band (no data, client declared upload): answer resultType "upload_required" with a path target
//     /files/u/<signed token> under the MCP address (credentials "include": the client's own key); the client PUTs the
//     bytes there (Worker -> runner PUT /files/<id>, exactly the declared size, one write only) and repeats the call with
//     requestState; the Worker checks it (HMAC: principal, tool + arguments, expiry), consumes it once (Durable Object),
//     and runs the tool with upload_id = that id (digest -> expected_sha256: the tool refuses other bytes).
// Downloads (read_file_any_size): for a client that declared download, the result's _meta lists a download target
// /files/d/<signed token>: the Worker streams the exact git blob from the runner (GET /files/blob/...).
// Spec: github.com/modelcontextprotocol/experimental-ext-file-uploads specification/draft/file-uploads.md
export const FILES_EXT = "io.modelcontextprotocol/files";
export const FILE_TOOLS = new Set(["write_binary", "upload_release_asset"]);
export const MAX_FILE = 100_000_000; // Cloudflare caps a request body at 100 MB (Free/Pro plans)
export const UPLOAD_TTL_MS = 30 * 60 * 1000;
export const DOWNLOAD_TTL_MS = 15 * 60 * 1000;
const SOURCES = ["content_base64", "url", "upload_id", "from_path"];
const enc = new TextEncoder();

export const filesOn = (env) => String((env && env.FILES) ?? "").trim().toLowerCase() !== "off";
export const maxInlineBytes = (maxBody) => Math.max(0, Math.min(1048576, Math.floor((Number(maxBody) || 2097152) * 0.7)));
// upload needs the Durable Object store (single use of each requestState) - the same binding as tasks.
export function serverSettings(env, maxBody) {
  return { ...(env && env.TASK_STORE ? { upload: {} } : {}), maxInlineBytes: maxInlineBytes(maxBody) };
}
export function clientFiles(caps) {
  const x = caps && typeof caps === "object" && !Array.isArray(caps) ? caps.extensions : null;
  const f = x && typeof x === "object" && !Array.isArray(x) ? x[FILES_EXT] : null;
  if (!f || typeof f !== "object" || Array.isArray(f)) return { declared: false, upload: false, download: false };
  if (f.revision !== undefined && f.revision !== null) return { declared: false, upload: false, download: false }; // unknown revision
  const has = (k) => !!f[k] && typeof f[k] === "object" && !Array.isArray(f[k]);
  return { declared: true, upload: has("upload"), download: has("download") };
}

export const FILE_PROP = {
  type: "object",
  "x-mcp-file": { maxSize: MAX_FILE },
  description: "The file, filled in by the client (files extension): give this OR content_base64 / url / upload_id. Small files go inline in data; bigger ones are uploaded out of band.",
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 }, name: { type: "string" }, mimeType: { type: "string" },
    size: { type: "integer", minimum: 0 },
    digest: { type: "object", properties: { algorithm: { const: "sha-256" }, value: { type: "string" } }, required: ["algorithm", "value"] },
    data: { type: "string" },
  },
  required: ["id", "mimeType", "size"],
};
export function withFileArgs(tools, caps, env) {
  if (!filesOn(env) || !clientFiles(caps).declared) return tools;
  return tools.map((t) => (FILE_TOOLS.has(t.name) && t.inputSchema && t.inputSchema.properties
    ? { ...t, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, file: FILE_PROP } } } : t));
}

// ---- signing (HMAC-SHA256, key derived from the Worker signing root with a purpose label) ----
const b64u = (bytes) => { let s = ""; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = (s) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error("bad base64url");
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
};
export function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  const s = JSON.stringify(v);
  return s === undefined ? "null" : s;
}
const key = (secret, label) => crypto.subtle.importKey("raw", enc.encode(`files-${label}-v1:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
export async function seal(secret, label, obj) {
  const p = b64u(enc.encode(JSON.stringify(obj)));
  return `${p}.${b64u(await crypto.subtle.sign("HMAC", await key(secret, label), enc.encode(p)))}`;
}
export async function unseal(secret, label, token, now = Date.now()) {
  if (typeof token !== "string" || token.length > 3000) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await key(secret, label), unb64u(parts[1]), enc.encode(parts[0])))) return null;
    const o = JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
    if (!o || typeof o.e !== "number" || now > o.e) return null;
    return o;
  } catch { return null; }
}
const digestOf = async (name, args) => b64u(await crypto.subtle.digest("SHA-256", enc.encode(stable({ name, arguments: args || {} }))));
const hexOfB64u = (v) => { try { const b = unb64u(v); return b.length === 32 ? [...b].map((x) => x.toString(16).padStart(2, "0")).join("") : null; } catch { return null; } };
const b64uOfHex = (h) => (/^[0-9a-f]{64}$/i.test(h || "") ? b64u(Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16))) : null);

// Decoded size of standard base64 without decoding it (Worker CPU).
export function base64Size(s) {
  if (typeof s !== "string" || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return -1;
  return (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
}

function checkFile(f) {
  if (!f || typeof f !== "object" || Array.isArray(f)) return "file must be an object { id, mimeType, size, ... }";
  if (typeof f.id !== "string" || !f.id || f.id.length > 128) return "file.id must be a string of 1-128 characters";
  if (typeof f.mimeType !== "string" || !f.mimeType) return "file.mimeType is required";
  if (!Number.isInteger(f.size) || f.size < 0) return "file.size must be a whole number >= 0";
  if (f.size > MAX_FILE) return `file is ${f.size} bytes, over the 100,000,000-byte limit (x-mcp-file maxSize)`;
  if ("data" in f && typeof f.data !== "string") return "file.data must be a base64 string (never null)";
  if (f.digest !== undefined && (!f.digest || f.digest.algorithm !== "sha-256" || !hexOfB64u(f.digest.value))) return "file.digest must be { algorithm: \"sha-256\", value: <base64url SHA-256> }";
  return null;
}

// The tool's own arguments for a file (Worker-side only; the runner never sees `file`).
function toToolArgs(name, args, extra) {
  const { file, ...rest } = args;
  const out = { ...rest, ...extra };
  if (file.digest) out.expected_sha256 = hexOfB64u(file.digest.value);
  if (name === "upload_release_asset") {
    if (out.content_type === undefined) out.content_type = file.mimeType;
    if (out.name === undefined && typeof file.name === "string") {
      const base = file.name.split(/[\\/]/).pop();
      if (base && base !== "." && base !== "..") out.name = base;
    }
  }
  return out;
}

// Returns one of: { pass: true } (no file argument) | { args } (run with these) | { upload } (UploadRequiredResult) |
// { toolError } (isError, tool not run) | { rpcError } (JSON-RPC error).
export async function fileGate({ env, name, args, outer, caps, principal, maxBody, runnerFiles = true, confirmed = false, now = Date.now(), consume }) {
  if (!filesOn(env) || !FILE_TOOLS.has(name) || !args || args.file === undefined) return { pass: true };
  const f = args.file;
  const bad = checkFile(f);
  if (bad) return { toolError: `${name}: ${bad}. Nothing was changed.` };
  const others = SOURCES.filter((k) => args[k] !== undefined && args[k] !== null && args[k] !== "");
  if (others.length) return { toolError: `${name}: give file OR ${others.join(" / ")}, not both. Nothing was changed.` };
  if (f.size === 0) return { toolError: `${name}: the file is empty (size 0); this tool does not store empty files. Nothing was changed.` };
  // After a person confirmed this call (F2, confirm.js) the requestState on it was the confirmation's, not ours.
  const state = confirmed ? undefined : outer && outer.requestState;
  if ("data" in f) {
    if (state !== undefined) return { rpcError: { code: -32602, message: "Invalid params: requestState was sent, but this file carries inline data. Start a new call." } };
    const n = base64Size(f.data);
    if (n < 0) return { toolError: `${name}: file.data is not valid base64. Nothing was changed.` };
    if (n !== f.size) return { toolError: `${name}: file.data holds ${n} bytes but file.size says ${f.size}. Nothing was changed.` };
    if (n > maxInlineBytes(maxBody)) return { toolError: `${name}: inline file data is ${n} bytes, over maxInlineBytes ${maxInlineBytes(maxBody)}; send it out of band. Nothing was changed.` };
    return { args: toToolArgs(name, args, { content_base64: f.data }) };
  }
  const secret = env && signingRoot(env);
  const d = await digestOf(name, args);
  if (state !== undefined) {
    const s = secret ? await unseal(secret, "state", state, now) : null;
    if (!s || s.p !== String(principal) || s.d !== d) {
      return { rpcError: { code: -32602, message: "Invalid params: requestState failed verification (changed, expired, used already, another connection, or other arguments). Nothing was changed; start a new call." } };
    }
    // Single use: a tool that commits must not run twice for one upload (spec: Repeated Retries).
    if (consume && !(await consume(s.k))) {
      return { rpcError: { code: -32602, message: "Invalid params: requestState was used already. Nothing was changed by this call; start a new call." } };
    }
    return { args: toToolArgs(name, args, { upload_id: s.k }) };
  }
  const cf = clientFiles(caps);
  const can = !!(env && env.TASK_STORE && secret && runnerFiles);
  if (!cf.upload || !can) {
    if (can) {
      return { rpcError: { code: -32021, message: "Missing required client capability", data: { requiredCapabilities: { extensions: { [FILES_EXT]: { upload: {} } } } } } };
    }
    return { toolError: `${name}: this file has no data and out-of-band upload is not available here; send it inline (up to ${maxInlineBytes(maxBody)} bytes) or use upload_chunk + upload_id. Nothing was changed.` };
  }
  const k = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const exp = now + UPLOAD_TTL_MS;
  const put = await seal(secret, "put", { k, s: f.size, p: String(principal), e: exp });
  // c: a person already confirmed this call (F2); the retry with this state skips the confirmation form.
  const requestState = await seal(secret, "state", { k, p: String(principal), d, e: exp, ...(confirmed ? { c: 1 } : {}) });
  return {
    upload: {
      resultType: "upload_required",
      uploads: [{ fileId: f.id, path: `/files/u/${put}`, method: "PUT", headers: { "Content-Type": f.mimeType }, credentials: "include", expiresAt: new Date(exp).toISOString() }],
      requestState,
    },
  };
}

// True when outer.requestState is our own upload state for exactly this call and a person already confirmed it (F2):
// the confirmation gate then lets the retry through instead of failing on a state it did not issue.
export async function confirmedByFileState({ env, name, args, outer, principal, now = Date.now() }) {
  const st = outer && outer.requestState;
  if (!filesOn(env) || !FILE_TOOLS.has(name) || typeof st !== "string" || !(env && signingRoot(env))) return false;
  const s = await unseal(signingRoot(env), "state", st, now);
  return !!(s && s.c === 1 && s.p === String(principal) && s.d === (await digestOf(name, args)));
}

// PUT <MCP address>/files/u/<token>: the bytes, exactly the declared size, one write. Returns a Response.
export async function handleUpload(request, env, principal, token, sendToRunner, now = Date.now()) {
  const t = env && signingRoot(env) ? await unseal(signingRoot(env), "put", token, now) : null;
  if (!t || t.p !== String(principal)) return new Response(JSON.stringify({ error: "unknown or expired upload target", reason: 'invalid_or_expired' }), { status: 403, headers: { "content-type": "application/json" } });
  const len = request.headers.get("content-length");
  if (len === null || Number(len) !== t.s) return new Response(JSON.stringify({ error: `Content-Length must be exactly ${t.s}`, reason: 'bad_size' }), { status: 400, headers: { "content-type": "application/json" } });
  return sendToRunner(t.k, t.s, request.body);
}

// _meta download target for a read_file_any_size result (facts = the tool's JSON reply).
export async function downloadMeta(env, principal, owner, repo, facts, now = Date.now()) {
  if (!facts || !/^[0-9a-f]{40}$/.test(facts.git_blob_sha || "") || !Number.isInteger(facts.size) || facts.matches_github === false || !signingRoot(env)) return null;
  const name = String(facts.path || "file").split("/").pop() || "file";
  const exp = now + DOWNLOAD_TTL_MS;
  const tok = await seal(signingRoot(env), "get", { o: owner, r: repo, b: facts.git_blob_sha, s: facts.size, n: name, p: String(principal), e: exp });
  const dg = b64uOfHex(facts.sha256);
  return { downloads: [{ name, mimeType: facts.mime || "application/octet-stream", size: facts.size, ...(dg ? { digest: { algorithm: "sha-256", value: dg } } : {}),
    path: `/files/d/${tok}`, credentials: "include", expiresAt: new Date(exp).toISOString() }] };
}

// GET <MCP address>/files/d/<token>. fetchFromRunner(owner, repo, blobSha) -> Response.
export async function handleDownload(env, principal, token, fetchFromRunner, now = Date.now(), repos = []) {
  const t = env && signingRoot(env) ? await unseal(signingRoot(env), "get", token, now) : null;
  if (!t || t.p !== String(principal)) return new Response(JSON.stringify({ error: "unknown or expired download target" }), { status: 403, headers: { "content-type": "application/json" } });
  if (!profileAllowsRepo(repos, `${t.o}/${t.r}`)) return Response.json({ error: "repository no longer allowed" }, { status: 403 });
  const r = await fetchFromRunner(t.o, t.r, t.b);
  if (!r || !r.ok) return new Response(JSON.stringify({ error: `the file could not be read (${r ? r.status : "no runner"})` }), { status: 502, headers: { "content-type": "application/json" } });
  const fallback = t.n.replace(/[^\x20-\x7e]|["\\]/gu, '_');
  // Repair unpaired surrogates before URI encoding, including on older runtimes.
  const name = t.n.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return new Response(r.body, { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(t.s),
    "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
    "accept-ranges": "none", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
