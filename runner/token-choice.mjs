import { retryHeaders, retrySeconds, retryText, retryMeta } from '../worker/src/retry.js';
// custom GitHub MCP - per-call token choice (TODO #152).
// Every tool that talks to GitHub accepts an optional `token` argument:
//   auto    (default) the server picks: the main token (MCP_GH_PAT) until it runs low, then the reserve (#103).
//   user    act as the owner with the main token: commits / PRs / comments show the owner's name; counts against the
//           owner's 5,000 calls/hour, which is shared with every app the owner has authorized (PATs, OAuth apps, ...).
//           No fallback: when that token has no calls left the call is refused with the reset time.
//   reserve act as the reserve (the GitHub App installation, e.g. "<app>[bot]", or RESERVE_PAT): its own hourly pool.
//           Refused for calls that only work as a signed-in user (get_me, notifications, gists, POST /user/repos ...)
//           and when no reserve is set up or TOKEN_RESERVE_SWITCH_AT=off.
// With an explicit choice the extra per-repository tokens (#131) are not used: the caller asked for one identity.
// The owner can pin a connection (Worker header x-mcp-token-pin: user | reserve | auto). A pinned connection may still
// pass the pinned value or "auto" (= the pin); any other value is refused.
// The argument is removed here, before idempotency hashing of the inner call, strict-argument checks and the tools;
// the choice travels in the call context (x-mcp-token-choice), read by runner/token-pool.mjs.
import { isUserScoped } from "./token-pool.mjs";
import { TOKEN_CHOICE_HEADER, TOKEN_PIN_HEADER, TOKEN_ACCESS_HEADER, parseTokenAccess } from "./call-context.mjs";

export const TOKEN_ARG = "token";
export const CHOICES = ["auto", "user", "reserve"];
export const TOKEN_SCHEMA = { type: "string", enum: CHOICES,
  description: "Identity, not permission: auto follows routing (default); user uses the main authenticated account; reserve uses its separate App/token pool. Explicit choices do not silently fall back." };
// Tools that never call GitHub with the server's token: no `token` argument.
export const NO_TOKEN_TOOLS = new Set(["server_info", "upload_chunk", "delete_upload", "run_command", "wake_runner"]);

export function addTokenToSchemas(tools) {
  return (tools || []).map((t) => {
    if (!t || NO_TOKEN_TOOLS.has(t.name) || !t.inputSchema || t.inputSchema.type !== "object") return t;
    const props = t.inputSchema.properties || {};
    if (props[TOKEN_ARG]) return t;
    return { ...t, inputSchema: { ...t.inputSchema, properties: { ...props, [TOKEN_ARG]: TOKEN_SCHEMA } } };
  });
}

// -> { choice } or { error }. given = the argument (undefined = not passed); pin = the Worker's pin header value.
export function resolveChoice(given, pin) {
  const p = CHOICES.includes(String(pin || "").trim().toLowerCase()) ? String(pin).trim().toLowerCase() : "auto";
  if (given === undefined || given === null) return { choice: p };
  const g = String(given).trim().toLowerCase();
  if (!CHOICES.includes(g)) return { error: `token must be one of ${CHOICES.join(", ")} (got "${String(given).slice(0, 40)}")` };
  if (p !== "auto" && g !== "auto" && g !== p) return { error: `this connection is pinned to token "${p}" by the owner (admin page); "${g}" is not allowed` };
  return { choice: g === "auto" ? p : g };
}

// Problems known before anything is sent. pool may be null (no pool = only one token: "user" is fine).
export function choiceProblem(choice, tool, args, pool) {
  const path = tool === "github_api" && args && typeof args.path === "string" ? args.path : null;
  if (choice === "auto") {
    // #165 (live 2026-12-08): with the owner's token blocked (secondary limit) a user-scoped call fell through to the
    // App and GitHub answered a misleading 403 "Resource not accessible by integration". Say what really happened.
    if (!pool || !pool.choiceStatus || !(isUserScoped({ tool }) || (path && isUserScoped({ url: path })))) return null;
    const s = pool.choiceStatus("user");
    if (s.ok) return null;
    const until = (String(s.reason || "").match(/until (.+?)(?: \(|\.\s|\.?$)/) || [])[1] || "its reset";
    return `RATE_LIMITED: ${tool}${path ? ` ${path}` : ""} only works as the signed-in owner (the owner's own token), and that token has no calls left until ${until}. The reserve GitHub App cannot make this call (GitHub would answer a misleading 403 "Resource not accessible by integration"). Try again after that time.`;
  }
  if (choice === "reserve") {
    if (isUserScoped({ tool }) || (path && isUserScoped({ url: path })))
      return `TOKEN_CHOICE_REFUSED: ${tool}${path ? ` ${path}` : ""} only works as the signed-in user; the reserve cannot do it. Use token "user" or "auto".`;
    if (!pool || !pool.choiceStatus) return `TOKEN_CHOICE_REFUSED: no reserve token is set up on this server (server_info.tokens). Use token "user" or "auto".`;
    const s = pool.choiceStatus("reserve");
    if (!s.ok) return s.reason;
    return null;
  }
  if (choice === "user" && pool && pool.choiceStatus) {
    const s = pool.choiceStatus("user");
    if (!s.ok) return s.reason;
  }
  return null;
}

function capture(res) {
  const parts = [];
  let status = 200;
  let headers = { "content-type": "application/json", "cache-control": "no-store" };
  const fake = {
    writeHead(s, h) { status = s; if (h) headers = h; return fake; },
    setHeader() {}, write(c) { if (c) parts.push(Buffer.from(c)); return true; },
    end(c) { if (c && typeof c !== "function") parts.push(Buffer.from(c)); },
  };
  return { fake, result: () => ({ status, headers, body: Buffer.concat(parts).toString("utf8") }) };
}

export function withTokenChoice(httpHandler, pool = null, stats = { user: 0, reserve: 0, refused: 0 }) {
  const wrapped = async (req, res) => {
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (url !== "/mcp" || req.method !== "POST") return httpHandler(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const headers = { ...(req.headers || {}) };
    const pin = headers[TOKEN_PIN_HEADER];
    delete headers[TOKEN_CHOICE_HEADER]; // only this wrapper sets it
    const replay = (buf, extra = {}) => ({ url: req.url, method: req.method, headers: { ...headers, ...extra, "content-length": String(buf.length) },
      async *[Symbol.asyncIterator]() { if (buf.length) yield buf; } });
    let msg = null;
    try { msg = JSON.parse(raw.toString("utf8")); } catch {}
    if (msg && msg.method === "tools/list") {
      const cap = capture(res);
      await httpHandler(replay(raw), cap.fake);
      const out = cap.result();
      try {
        const m = JSON.parse(out.body);
        if (m.result && Array.isArray(m.result.tools)) { m.result.tools = addTokenToSchemas(m.result.tools); out.body = JSON.stringify(m); }
      } catch {}
      res.writeHead(out.status, out.headers);
      res.end(out.body);
      return;
    }
    const p = msg && msg.method === "tools/call" && msg.params && typeof msg.params === "object" ? msg.params : null;
    const args = p && p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments) ? p.arguments : null;
    const given = args && Object.prototype.hasOwnProperty.call(args, TOKEN_ARG) ? args[TOKEN_ARG] : undefined;
    if (!p) return httpHandler(replay(raw), res);
    const tool = String(p.name || "");
    const toolErr = (text, seconds) => {
      stats.refused++;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...retryHeaders(seconds) });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result: { isError: true, ...retryMeta(seconds), content: [{ type: 'text', text: retryText(text, seconds) }] } }));
    };
    const r = resolveChoice(given, pin);
    if (r.error) return toolErr(`${tool}: ${r.error}. Nothing was read or changed.`);
    // #155: the owner may limit which of the server's tokens this connection uses (admin page -> GitHub tokens).
    const acc = parseTokenAccess(headers[TOKEN_ACCESS_HEADER]);
    if (!NO_TOKEN_TOOLS.has(tool)) {
      const where = "(admin page -> Connections -> GitHub tokens it may use)";
      if (r.choice === "user" && !acc.main) return toolErr(`TOKEN_NOT_ALLOWED: this connection may not use the owner's own token ${where}. Use token "auto". Nothing was read or changed.`);
      if (r.choice === "reserve" && !acc.reserve) return toolErr(`TOKEN_NOT_ALLOWED: this connection may not use the reserve GitHub App ${where}. Use token "auto". Nothing was read or changed.`);
      if (!acc.main && isUserScoped({ tool })) return toolErr(`TOKEN_NOT_ALLOWED: ${tool} only works as the owner, and this connection may not use the owner's own token ${where}. Nothing was read or changed.`);
    }
    if (!NO_TOKEN_TOOLS.has(tool)) {
      const prob = choiceProblem(r.choice, tool, args || {}, pool);
      if (prob) {
        const reset = Date.parse(/until (\d{4}-[\dT:.-]+Z)/.exec(prob)?.[1]);
        const seconds = prob.startsWith('RATE_LIMITED:') ? retrySeconds(Number.isFinite(reset) ? reset - Date.now() : 3600000) : undefined;
        return toolErr(`${prob} Nothing was read or changed.`, seconds);
      }
      if (r.choice !== "auto") stats[r.choice]++;
    }
    let body = raw;
    if (given !== undefined) {
      const { [TOKEN_ARG]: _t, ...rest } = args;
      body = Buffer.from(JSON.stringify({ ...msg, params: { ...p, arguments: rest } }));
    }
    return httpHandler(replay(body, r.choice !== "auto" ? { [TOKEN_CHOICE_HEADER]: r.choice } : {}), res);
  };
  wrapped.stats = () => ({ ...stats });
  return wrapped;
}
