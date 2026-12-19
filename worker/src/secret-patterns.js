// custom GitHub MCP - secret redaction in tool replies (research #83 item 34). Wraps the runner's HTTP handler, so it
// covers every reply: our tools, official tools, hosted-only tools and error texts. The audit log never holds argument
// values or replies (audit.mjs), so it needs nothing here.
//   1. ALWAYS: this server's own secrets (GitHub tokens of the pool, RUNNER_KEY, reserve / audit / config tokens,
//      Cloudflare token, GitHub App key) and their git basic-auth form are replaced by "[redacted: server secret]"
//      wherever they appear. A reply carrying one of them is a leak, whatever the tool.
//   2. Well-known secret SHAPES (GitHub tokens, AWS access key ids, PEM private keys, Slack / Google / OpenAI-style
//      keys), setting REDACT_PATTERNS (repo variable):
//        logs (default)  only in replies of the log tools (get_job_logs, wait_for_checks, gh_run): CI logs are where
//                        unregistered secrets usually leak (GitHub masks only the secrets it knows)
//        on              every reply EXCEPT exact-content tools (file / blob / folder reads, uploads): redacting inside
//                        a file read would make the model write the placeholder back into the file
//        off             only step 1
// Counts are in server_info.redaction. Bodies are scanned as JSON text: tokens and markers contain no quote or
// backslash, so replacing them keeps the JSON valid.

export const REDACT_MODES = ["logs", "on", "off"];
export const LOG_TOOLS = new Set(["get_job_logs", "wait_for_checks", "search_job_log", "gh_run"]);
export const EXACT_TOOLS = new Set(["read_file_any_size", "read_blob", "read_file_padded", "download_folder", "fetch_url", "get_file_contents",
  "upload_chunk", "write_binary", "commit_files", "concat_parts", "copy_path", "patch_text", "append_text", "git_session_write",
  // G2 audit 2026-12-10: these also return a file's / wiki page's exact text, which an agent may edit and write back.
  "fetch", "wiki"]);
// G2 audit 2026-12-10: redaction only ever rewrites REPLIES (withRedaction wraps res.end); request arguments - the
// content a tool writes - are handed on byte for byte, so a scrubbed value can't be persisted by the server itself.
const SECRET_ENV = ["MCP_GH_PAT", "RESERVE_PAT", "MCP_GH_PAT_B", "RUNNER_KEY", "AUDIT_LOG_TOKEN", "LOG_KEEP_TOKEN", "CONFIG_TOKEN",
  "CLOUDFLARE_API_TOKEN", "GH_APP_PRIVATE_KEY", "MCP_KEY", "GITHUB_TOKEN", "GH_TOKEN",
  // agent review 2026-12-13 (low list): the connect App key (#187) was missing
  "GH_CONNECT_APP_PRIVATE_KEY"];

// Shapes. Each regex must match only characters that need no JSON escaping, except the PEM block, whose escaped
// newlines (\n) sit wholly inside the match.
export const PATTERNS = [
  // #153: GitHub App installation tokens are now stateless, ghs_<APPID>_<JWT> (~520 characters, dots, dashes and
  // underscores; GitHub changelog 2026-04-24 / 2026-10-02). GitHub's recommended pattern is ghs_[A-Za-z0-9.\-_]{36,};
  // ghu_ (user-to-server) is announced to follow, so it is covered too. Listed first so the whole token is replaced.
  // The end is a look-ahead, not \b: a JWT signature may end in "-" or "_".
  ["github-token", /\b(?:ghs|ghu)_[A-Za-z0-9._-]{36,4096}(?![A-Za-z0-9._-])/g],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\b/g],
  ["github-token", /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g],
  ["aws-key-id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["private-key", /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{1,20000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,200}\b/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["openai-style-key", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,200}\b/g],
];

export function redactMode(env = process.env) {
  const v = String(env.REDACT_PATTERNS ?? "").trim().toLowerCase();
  return REDACT_MODES.includes(v) ? v : "logs";
}

// The server's own secrets: from the environment + extra(), each with its git basic-auth form. Short values are
// ignored (a 3-character "secret" would wreck every reply).
export function ownSecrets(env = process.env, extra = () => []) {
  const vals = new Set();
  for (const k of SECRET_ENV) { const v = String(env[k] ?? "").trim(); if (v.length >= 12) vals.add(v); }
  // #131 EXTRA_GH_PATS: "name=token[,prefer]" per line -> each token (also scrubbed while the token is disabled).
  for (const line of String(env.EXTRA_GH_PATS ?? "").split(/\r?\n/)) {
    const m = /^\s*[^=\s#]+\s*=\s*([^,\s]+)/.exec(line);
    if (m && m[1].length >= 12) vals.add(m[1]);
  }
  for (const v of (extra() || [])) if (typeof v === "string" && v.trim().length >= 12) vals.add(v.trim());
  const out = new Set();
  for (const v of vals) {
    out.add(v);
    out.add(Buffer.from(`x-access-token:${v}`).toString("base64"));
    // A multi-line secret (PEM key) appears in JSON with escaped newlines.
    if (/[\r\n]/.test(v)) out.add(JSON.stringify(v).slice(1, -1));
  }
  return [...out].sort((a, b) => b.length - a.length); // longest first: a token inside its basic form is replaced once
}

export function makeRedactor({ env = process.env, extraSecrets = () => [] } = {}) {
  const mode = redactMode(env);
  const st = { mode, replies_scanned: 0, own_secret_hits: 0, pattern_hits: 0, by_kind: {} };
  function redact(text, tool) {
    let s = String(text);
    st.replies_scanned++;
    for (const sec of ownSecrets(env, extraSecrets)) {
      if (!s.includes(sec)) continue;
      const parts = s.split(sec);
      st.own_secret_hits += parts.length - 1;
      s = parts.join("[redacted: server secret]");
    }
    const usePatterns = mode === "on" ? !EXACT_TOOLS.has(tool) : mode === "logs" ? LOG_TOOLS.has(tool) : false;
    if (usePatterns) {
      for (const [kind, re] of PATTERNS) {
        s = s.replace(re, () => { st.pattern_hits++; st.by_kind[kind] = (st.by_kind[kind] || 0) + 1; return `[redacted: ${kind}]`; });
      }
    }
    return s;
  }
  return { redact, stats: () => ({ ...st, by_kind: { ...st.by_kind } }) };
}

// Tool name of a JSON-RPC tools/call body (the github / github_call wrappers are already unwrapped by the runner).
export function toolOf(body) {
  try {
    const m = JSON.parse(body);
    if (m && m.method === "tools/call" && m.params) {
      if ((m.params.name === "github" || m.params.name === "github_call") && m.params.arguments) {
        const a = m.params.arguments;
        return a.tool || a.name || (a.api ? "github_api" : a.gh ? "gh_run" : m.params.name);
      }
      return m.params.name;
    }
  } catch {}
  return null;
}

// HTTP wrapper: reads the request (to learn the tool), hands an identical request on, redacts the reply body.
export function withRedaction(httpHandler, redactor) {
  return async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const tool = toolOf(raw.toString("utf8"));
    const replay = (async function* () { if (raw.length) yield raw; })();
    replay.headers = req.headers; replay.method = req.method; replay.url = req.url;
    const end = res.end.bind(res);
    res.end = (c, ...rest) => {
      if (c && typeof c !== "function") {
        const text = Buffer.isBuffer(c) ? c.toString("utf8") : String(c);
        return end(redactor.redact(text, tool), ...rest);
      }
      return end(c, ...rest);
    };
    return httpHandler(replay, res);
  };
}
