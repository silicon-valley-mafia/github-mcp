// custom GitHub MCP - audit log (TODO #76 Part B, owner ruling 2026-12-01).
// The Worker decides allow / deny for every tools/call and sends small audit events to the runner (header X-Audit on
// forwarded calls, or POST /audit for refused calls). The runner batches them and appends JSON lines to a PRIVATE repo
// whose name comes ONLY from the secret AUDIT_LOG_REPO (never written in this repo, never printed).
// Events hold who/what/where, never argument values: time, connection id, tool, effect, decision, code, repo,
// branch, first path, outcome, duration. Errors of kind "other" also keep a short cleaned message (msg, errMsgOf).

import { callRisk, extraTokensUsed, callRequests, requestSummary, takeInternalRequests } from "./call-context.mjs";
import { rollupUpdater, usageSettings } from "./usage-rollup.mjs";
import { PATTERNS as SECRET_SHAPES, statsError } from "./redact.mjs";
import { parseRunnerSetting } from "../worker/src/runner-settings.js";

const MAX_BUFFER = 5000; // default; AUDIT_MAX_BUFFER (admin page -> runner settings) changes it
// token (#131): the extra GitHub token(s) the call ran with (names, never values); absent = the main token / reserve.
// src / gh (#160): GitHub requests the call made, by token source ("primary=3,app=1") and in total. area (#160): the
// internal area of a "(internal)" line (audit, labels, guards, polling, other).
const FIELD = { at: 40, conn: 16, tool: 80, effect: 16, decision: 8, code: 40, repo: 140, branch: 120, path: 200, outcome: 8, lock: 8, token: 100, src: 200, area: 16, test: 1, err: 16, msg: 160, trace: 32, risk: 1 };

// Validates one event from the Worker and keeps only known, short fields.
export function cleanEvent(e) {
  if (!e || typeof e !== "object") return null;
  const out = {};
  for (const [k, max] of Object.entries(FIELD)) {
    if (e[k] === undefined || e[k] === null || e[k] === "") continue;
    out[k] = String(e[k]).slice(0, max);
  }
  if (Number.isFinite(Number(e.ms)) && e.ms !== null && e.ms !== undefined) out.ms = Math.max(0, Math.round(Number(e.ms)));
  if (e.gh !== null && e.gh !== undefined && e.gh !== "" && Number.isFinite(Number(e.gh)) && Number(e.gh) >= 0) out.gh = Math.round(Number(e.gh)); // 0 kept (PR #410): "no GitHub request", not "unknown"
  if (Number.isSafeInteger(e.in_flight) && e.in_flight >= 0) out.in_flight = e.in_flight;
  if (out.risk && !/^[1-5]$/.test(out.risk)) delete out.risk; // full_app risk level (usage batch 2)
  if (out.trace && !/^[0-9a-f]{32}$/.test(out.trace)) delete out.trace; // F6: a W3C trace id or nothing
  if (!out.tool || !out.decision) return null;
  // The local journal preserves offsets, precision and legacy unzoned bytes.
  // Validate the entire input, not a possibly truncated FIELD prefix.
  if (typeof e.at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)?$/.test(e.at) ||
      !Number.isFinite(Date.parse(e.at))) out.at = new Date().toISOString();
  return out;
}

// X-Audit header = base64url(JSON array of events). Anything malformed is dropped (never breaks a tool call).
export function decodeAuditHeader(v) {
  if (!v || typeof v !== "string" || v.length > 16384) return [];
  try {
    const arr = JSON.parse(Buffer.from(v, "base64url").toString("utf8"));
    return Array.isArray(arr) ? arr.slice(0, 200).map(cleanEvent).filter(Boolean) : [];
  } catch { return []; }
}

// "ok" | "error" from a JSON-RPC reply body (string). Unknown -> undefined.
export function cleanupAudit(body) {
  try {
    const result=JSON.parse(body)?.result;
    if(!result || result.isError)return null;
    const d=JSON.parse(result.content?.[0]?.text);
    const failed=Array.isArray(d.errored)?new Set(d.errored).size:0;
    const errors=Array.isArray(d.errors)?d.errors.length:0;
    if(!failed && !errors && !d.destination_changed && !d.stopped)return null;
    return {outcome:'partial',msg:`failed_runs=${failed} errors=${errors} destination_changed=${!!d.destination_changed} stopped=${!!d.stopped}`};
  } catch {return null;}
}

export function outcomeOf(body) {
  try {
    const m = JSON.parse(body);
    if (m && m.error) return "error";
    if (m && m.result) return m.result.isError ? "error" : "ok";
  } catch {}
  return undefined;
}

// #171: WHY a call failed, as one word from a fixed list - never the message itself (messages can quote file content,
// e.g. patch_text's "closest line"). Order matters: the first match wins.
export const ERR_KINDS = [
  ["refused", /refused|off limits|not allowed|outside ALLOWED_OWNERS|read-only connection|needs approval|emergency stop|is the default branch/i],
  ["stale_head", /stale plan|not the expected|do not hold the expected text|branch (\S+ )?moved|moved while writing|expected_head_sha|expected_blob_sha|differs? from the plan/i],
  ["ambiguous", /found \d+ time(s|\(s\))|matches \d+ time(s|\(s\))|must match exactly once|more than once/i],
  ["no_match", /closest line|did not match|no match|regex matched 0 time|anchor .*not found|target .*not found|not found in the file/i],
  ["rate_limit", /rate limit|\b429\b|secondary limit/i],
  // After rate_limit (secondary limits also come as 403). Official tools pass GitHub's own words on (2026-12-09 audit:
  // "403 Resource not accessible by integration", "Upgrade to GitHub Pro" were all "other").
  ["no_access", /\b403\b|resource not accessible|not accessible by|upgrade to github pro|must have admin|not supported for|are not supported|advanced security (is )?not enabled|does not have github advanced security/i],
  ["too_large", /too large|\b413\b|exceeds|over the limit|bytes, over \d|is over \d+ bytes|at most \d+ files/i],
  ["conflict", /\b409\b|conflict|already exists|not a fast[- ]forward|no new commits|already up.to.date|no commits between|is a folder on \S+; writing a file there/i],
  // #177 (2026-12-12): GitHub has not published it yet (a job / run still in progress) - retry later, not a fault.
  ["not_ready", /still in.progress|logs will be available when|publishes a job.s log only when/i],
  ["gone_session", /session .*(gone|expired|closed|earlier runner)|upload .*(gone|expired|not found)/i],
  ["not_found", /not found|\b404\b|does not exist|no such|could not resolve to an? |could not find a|no release with tag|has no log for it/i],
  // + 2026-12-09 bug hunt: unknown tool names, lines past the end of a file, an upload piece without upload_id were "other".
  // + 2026-12-10: "length -5: give 0 or more bytes", "unknown action", "create needs a title" were "other" too.
  // + 2026-12-10 (e2e audit): default-branch refusal, GHAS not enabled, "Could not resolve to an Organization",
  //   "Could not find a Copilot space", "no new commits", "not marked as a template" were "other".
  // + 2026-12-10 (ChatGPT patch_text / append_text): "found 2 time(s)", "these changes differ from the plan",
  //   "branch <name> moved while writing" were "other" (the patterns wanted "times", "differs", "branch moved").
  ["bad_args", /must be|is required|missing required|required parameter|unknown method|invalid method|invalid|unknown (field|argument)|bad (path|branch|repo|owner|id)|bad repository|is a file, not a folder|is a folder, not a file|give (exactly )?one|not a number|expected .* got|unknown tool|lines start at \d+ but|start a new upload with seq 0|give \d+ or more|unknown action|not marked as a template|is backwards|lines start at 1 \(got|given twice|is written as a file and is also the folder|contains a repeat|can't block itself|can't be its own sub-issue|nothing to do \(give|rejected the session or pagination parameters|\b(create|update|edit|delete|search|add|remove|get|list) needs an? \w|outside the file|start <= end|, not both|only with lines|are the same|not valid base64|cannot have content|text is empty|works only inside|works with REST paths only|bad topic|give owner and repo too/i],
  ["timeout", /timed? ?out|ETIMEDOUT|aborted|OUTCOME_UNKNOWN/i],
  ["upstream", /GitHub API 5\d\d|\b50[0234]\b|ECONNRESET|socket hang up|GitRPC::/i],
];
// The error text of a JSON-RPC reply (null = not an error). A failed command tool (gh_run, git_run, run_command) answers
// with a JSON object { command, exit_code, stderr, ... }: audit 2026-12-10 found 5 gh_run errors logged as kind "other"
// with msg "{ …: 1, …: true, … }" (every quoted value blanked) - nobody could tell why they failed. Such a result becomes
// "<first 2 words of the command> exit <code>: <stderr, else stdout>" before it is classified and cleaned.
export function commandErrorText(text) {
  const t = String(text || "").trim();
  if (!t.startsWith("{")) return null;
  let o;
  try { o = JSON.parse(t); } catch { return null; }
  if (!o || typeof o !== "object" || !Number.isInteger(o.exit_code)) return null;
  const cmd = String(o.command || "command").trim().split(/\s+/).slice(0, 2).join(" ");
  const out = String(o.stderr || "").trim() || String(o.stdout || "").trim();
  return `${cmd} exit ${o.exit_code}${out ? `: ${out.slice(0, 600)}` : ""}`;
}
function errTextOf(body) {
  let text;
  try {
    const m = JSON.parse(body);
    if (m && m.error) text = String(m.error.message || "");
    else if (m && m.result && m.result.isError) text = (m.result.content || []).map((c) => (c && c.type === "text" ? c.text : "")).join(" ");
    else return null;
  } catch { return null; }
  return commandErrorText(text) ?? text;
}
export function errKindOf(body) {
  let text = errTextOf(body);
  if (text === null) return undefined;
  text = text.slice(0, 4000);
  for (const [k, re] of ERR_KINDS) if (re.test(text)) return k;
  return "other";
}

// Owner ruling 2026-12-09 (Deepesh: yes): for kind "other" ONLY, keep a short, cleaned message so unexplained errors
// can be diagnosed. Written to the private audit log only - never sent anywhere else. Cleaning, in order:
//   - anything quoted ("...", '...', `...`) -> "…" (quotes can carry file content or argument values)
//   - secret shapes (redact.mjs PATTERNS) -> [secret]
//   - any run of 20+ token-like characters (keys, signatures, SHAs) -> [id]
//   - XML/HTML tags dropped, whitespace collapsed, cut to MSG_MAX characters.
export const MSG_MAX = 120;
// Kinds whose (redacted) text is kept as msg: "other" (unknown failures, #246) and "refused" (2026-12-10: 46 git_run
// refusals on 2026-12-09 said only err:refused, so nobody could tell WHICH command an agent kept trying; refusal texts
// are our own words, e.g. "git_run: git push is not allowed here (...)") and "bad_args" (2026-12-12: 8 of 18 real
// errors that day were bad_args with no msg, so the Usage page could not say WHICH argument agents keep getting wrong;
// these texts are our own words too, e.g. "unknown argument(s) per_page; actions_list takes ..."). Never no_match /
// ambiguous: those can quote file lines (patch_text's "closest line"). Same cleaning as above for every kind.
export const MSG_KINDS = new Set(["other", "refused", "bad_args"]);
export function errMsgOf(body, kind) {
  if (!MSG_KINDS.has(kind)) return undefined;
  let text = errTextOf(body);
  if (text === null) return undefined;
  text = text.slice(0, 4000)
    .replace(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\u201c[^\u201d\n]*\u201d/g, "\u2026");
  for (const [, re] of SECRET_SHAPES) text = text.replace(new RegExp(re.source, re.flags), "[secret]");
  text = text.replace(/[A-Za-z0-9+/=_.-]{20,}/g, (w) => (/^[a-z][a-z_.-]*$/.test(w) && !/^[0-9a-f]+$/.test(w) ? w : "[id]"))
    .replace(/<[^>]{0,200}>/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > MSG_MAX ? text.slice(0, MSG_MAX - 1) + "\u2026" : text;
}

// repoSpec = "owner/name" (from the secret). appendText = the append_text tool (server-side append with retries).
// Audit settings from the optional GitHub variables AUDIT_FLUSH_MS / AUDIT_LOG_DIR / AUDIT_LOG_BRANCH. Unset variables
// arrive as "". Anything invalid falls back to the default (never a tight flush loop, never a path outside the folder).
export const AUDIT_DEFAULTS = { flushMs: 30000, dir: "github-mcp-audit", branch: "", maxBuffer: MAX_BUFFER, flushAt: 0 };
export function auditSettings(env = process.env) {
  const maxBuffer = parseRunnerSetting("AUDIT_MAX_BUFFER", env.AUDIT_MAX_BUFFER).value;
  const flushAt = parseRunnerSetting("AUDIT_FLUSH_AT", env.AUDIT_FLUSH_AT).value;
  const n = Number(String(env.AUDIT_FLUSH_MS ?? "").trim() || NaN);
  const flushMs = Number.isFinite(n) && n >= 5000 && n <= 3600000 ? Math.round(n) : AUDIT_DEFAULTS.flushMs;
  const d = String(env.AUDIT_LOG_DIR ?? "").trim().replace(/^\/+|\/+$/g, "");
  const dirOk = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(d) && !d.split("/").some((x) => x === "." || x === "..");
  const b = String(env.AUDIT_LOG_BRANCH ?? "").trim();
  const branchOk = /^[A-Za-z0-9._\/-]{1,200}$/.test(b) && !b.includes("..") && !b.startsWith("/") && !b.endsWith("/") && !b.endsWith(".lock");
  return { flushMs, dir: dirOk ? d : AUDIT_DEFAULTS.dir, branch: branchOk ? b : AUDIT_DEFAULTS.branch, maxBuffer, flushAt };
}

// local = true: the file sink (audit-sink.mjs makeFileAppend); repoSpec / branch are not used.
// usage (#160 part 2): { on, dir } - the day's usage rollup is updated in the same write as the audit lines.
// rateSample (#160 part 2b, optional): () => [{source, remaining, limit}] - the token pool's last known counts, folded
// into the rollup at each flush (no GitHub request). A throwing sampler is ignored.
export function makeAuditLog({ repoSpec, appendText, local = false, branch = auditSettings().branch, dir = auditSettings().dir, usage = usageSettings(), getDefaultBranch, now = () => new Date(), rateSample = null, maxBuffer = auditSettings().maxBuffer, flushAt = auditSettings().flushAt }) {
  const m = local ? ["local", "local", "local"] : /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(String(repoSpec || "").trim());
  const enabled = !!m && typeof appendText === "function";
  const buf = [];
  const stats = { written: 0, dropped: 0, failures: 0, last_error: null, last_flush: null };
  let flushing = null;
  let resolvedBranch = local ? "local" : branch;

  function add(events) {
    if (!enabled) return 0;
    for (const e of events) {
      const c = cleanEvent(e);
      if (!c) continue;
      if (buf.length >= maxBuffer) { buf.shift(); stats.dropped++; }
      buf.push(c);
    }
    // AUDIT_FLUSH_AT: write early once this many lines wait (one write at a time; the timer still runs)
    if (flushAt && buf.length >= flushAt && !flushing) api.flush().catch(() => {});
    return buf.length;
  }

  async function doFlush() {
    if (!enabled || !buf.length) return { written: 0 };
    // #160: GitHub requests made outside tool calls since the last flush (incl. the previous flush itself), one line
    // per area. Only when there are call events to write: an idle server must not write a line about its own flush.
    const at = now().toISOString();
    for (const { area, requests } of takeInternalRequests()) {
      const { src, gh } = requestSummary(requests);
      if (gh) add([{ at, tool: "(internal)", decision: "note", area, src, gh }]);
    }
    if (!resolvedBranch) {
      try { resolvedBranch = (getDefaultBranch && (await getDefaultBranch(m[1], m[2]))) || "main"; } catch { resolvedBranch = "main"; }
    }
    const batch = buf.splice(0, buf.length);
    const byDay = new Map();
    for (const e of batch) {
      const day = e.at.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(e);
    }
    let written = 0;
    let rate = null;
    if (typeof rateSample === "function") { try { rate = { at, samples: rateSample() }; } catch { rate = null; } }
    for (const [day, evs] of byDay) {
      const lines = evs.map((e) => JSON.stringify(e)).join("\n") + "\n";
      const dropped = stats.dropped;
      const note = dropped ? `${JSON.stringify({ at: now().toISOString(), tool: "-", decision: "note", code: `buffer_overflow_dropped_${dropped}` })}\n` : "";
      try {
        await appendText({
          owner: m[1], repo: m[2], branch: resolvedBranch, path: `${dir}/${day.slice(0, 7)}/${day}.jsonl`,
          message: `audit: ${evs.length} event(s)`, text: note + lines,
          ...(usage && usage.on ? { also: [{ path: `${usage.dir}/${day.slice(0, 7)}/${day}.json`, update: rollupUpdater(day, evs, rate) }] } : {}),
        });
        if (dropped) stats.dropped -= dropped;
        written += evs.length;
      } catch (e) {
        stats.failures++;
        stats.last_error = statsError(local ? e : String(e?.message || e).split(m[0]).join("<audit repo>"), 200);
        const room = Math.max(0, maxBuffer - buf.length);
        stats.dropped += Math.max(0, evs.length - room);
        buf.unshift(...evs.slice(0, room)); // keep for the next try
      }
    }
    stats.written += written;
    stats.last_flush = now().toISOString();
    return { written };
  }

  const api = {
    enabled,
    add,
    size: () => buf.length,
    stats: () => ({ enabled, sink: enabled ? (local ? "file" : "repo") : "off", buffered: buf.length, ...stats }),
    // Serialised: one flush at a time (later callers wait for the running one, then flush what arrived since).
    async flush() {
      while (flushing) await flushing.catch(() => {});
      flushing = doFlush().finally(() => { flushing = null; });
      return flushing;
    },
  };
  return api;
}

// Server-side append for the audit log with its OWN GitHub client (optional secret AUDIT_LOG_TOKEN), so the log repo
// may belong to another account. Not limited by ALLOWED_OWNERS: the repo name comes only from the owner's secret.
// commitChanges = aggregator's atomic commit with retry (re-runs build on every attempt, so appends never clash).
// also = [{ path, update(oldText) -> newText }]: more files rewritten in the SAME commit (#160 usage rollup); a retry
// re-reads them, so an update is applied exactly once. A failing update never blocks the audit lines.
export function makeAuditAppend(gh, commitChanges) {
  return async ({ owner, repo, branch, path, message, text, also = [], project }) => {
    const enc = path.split("/").map(encodeURIComponent).join("/");
    return commitChanges(gh, {
      owner, repo, branch, message,
      build: async (head) => {
        let old = Buffer.alloc(0);
        try {
          old = await gh("GET", `/repos/${owner}/${repo}/contents/${enc}?ref=${head}`, undefined, { accept: "application/vnd.github.raw", raw: true });
        } catch (e) { if (e.status !== 404) throw e; }
        if(project)({text,also}=project(old));
        const sep = old.length && old[old.length - 1] !== 0x0a ? "\n" : "";
        const files = [{ path, bytes: Buffer.concat([old, Buffer.from(sep + String(text), "utf8")]) }];
        for (const x of also) {
          try {
            let prev = null;
            try {
              const bytes = await gh("GET", `/repos/${owner}/${repo}/contents/${x.path.split("/").map(encodeURIComponent).join("/")}?ref=${head}`, undefined, { accept: "application/vnd.github.raw", raw: true });
              prev = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            } catch (e) { if (e.status !== 404) throw e; }
            // An existing raw history cannot be reconstructed from this flush alone.
            if (prev === null && old.length) throw Object.assign(new Error("missing rollup"), { rollupStatus: "missing" });
            files.push({ path: x.path, bytes: Buffer.from(String(x.update(prev)), "utf8") });
          } catch (e) {
            // Durable even across runner restarts. Only an explicit full rebuild removes it.
            const day = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.json$/.exec(x.path)?.[1];
            if (day) {
              const status = e?.rollupStatus || (e?.code === "ERR_ENCODING_INVALID_ENCODED_DATA" ? "invalid" : "unavailable");
              files.push({ path: x.path.replace(/\.json$/, ".rebuild.json"), bytes: Buffer.from(JSON.stringify({ day, status }) + "\n") });
            }
          }
        }
        return files;
      },
    });
  };
}

// #172 (a): per-tool counts for this runner's lifetime (calls / errors / refused), test calls (#171) apart. Shown in
// GET /status and printed by run.sh when the runner stops, so each saved job log says which tools failed. Max 300 tools.
export function makeCallTally() {
  const tools = new Map();
  const test = { calls: 0, errors: 0 };
  return {
    add(e) {
      if (!e || !e.tool || e.tool === "(internal)") return;
      const refused = !["allow", "approve", "note"].includes(e.decision);
      const isErr = !refused && e.outcome === "error";
      if (e.test === "1") { test.calls++; if (isErr) test.errors++; return; }
      let t = tools.get(e.tool);
      if (!t) { if (tools.size >= 300) return; t = { calls: 0, errors: 0, refused: 0, kinds: {} }; tools.set(e.tool, t); }
      t.calls++; if (refused) t.refused++; else if (isErr) { t.errors++; const k = e.err || "unknown"; t.kinds[k] = (t.kinds[k] || 0) + 1; }
    },
    // { calls, errors, refused, tools: n, top_errors: [[tool, errors, refused, calls, "kind n, kind n"]...] (max 15),
    // test_calls }. The 5th element (#171) = why the errors happened (audit err kinds), most frequent first.
    summary() {
      let calls = 0, errors = 0, refused = 0;
      for (const t of tools.values()) { calls += t.calls; errors += t.errors; refused += t.refused; }
      const top = [...tools].filter(([, t]) => t.errors || t.refused).sort((a, b) => (b[1].errors + b[1].refused) - (a[1].errors + a[1].refused) || (a[0] < b[0] ? -1 : 1))
        .slice(0, 15).map(([name, t]) => [name, t.errors, t.refused, t.calls,
          Object.entries(t.kinds).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(", ")]);
      return { calls, errors, refused, tools: tools.size, top_errors: top, test_calls: { ...test } };
    },
  };
}

// Wraps the runner's http handler: reads X-Audit on authorised /mcp calls (adds the call's outcome and duration), and
// serves POST /audit (events for calls the Worker refused). keyOk(req) must check X-Runner-Key.
// tally (#172): counted even when the audit log itself is off.
export function withAudit(httpHandler, audit, keyOk, tally = null) {
  return async (req, res) => {
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (url === "/audit" && req.method === "POST") {
      if (!keyOk(req)) { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"unauthorized"}'); return; }
      const chunks = [];
      let size = 0;
      for await (const c of req) { size += c.length; if (size <= 1048576) chunks.push(c); }
      // Never acknowledge events we dropped: 413 makes the Worker keep them and send smaller batches.
      if (size > 1048576) { res.writeHead(413, { "content-type": "application/json" }); res.end('{"error":"too large"}'); return; }
      let events = [];
      try { const b = JSON.parse(Buffer.concat(chunks).toString("utf8")); events = Array.isArray(b.events) ? b.events : []; } catch {}
      if (tally) for (const e of events.slice(0, 200)) tally.add(cleanEvent(e));
      let n;
      try {n=audit.add(events.slice(0,200))}
      catch {res.writeHead(503,{'content-type':'application/json'});res.end('{"error":"audit journal unavailable"}');return}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, enabled: audit.enabled, buffered: n }));
      return;
    }
    const header = req.headers["x-audit"];
    if (!header || !(audit.enabled || tally) || url !== "/mcp" || !keyOk(req)) return httpHandler(req, res);
    const events = decodeAuditHeader(header);
    const t0 = Date.now();
    const parts = [];
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    res.write = (c, ...rest) => { if (c && typeof c !== "function") parts.push(Buffer.from(c)); return write(c, ...rest); };
    res.end = (c, ...rest) => {
      if (c && typeof c !== "function") parts.push(Buffer.from(c));
      const replyText = Buffer.concat(parts).toString("utf8");
      const outcome = outcomeOf(replyText);
      const err = outcome === "error" ? errKindOf(replyText) : undefined;
      const msg = err ? errMsgOf(replyText, err) : undefined;
      const used = extraTokensUsed(); // #131: res.end runs inside the call's own context (withCallContext)
      const { src, gh } = requestSummary(callRequests()); // #160
      const risk = callRisk(); // usage batch 2: full_app risk level of this call
      for (const e of events) if (e.decision === "allow" && !e.outcome) { if (outcome) e.outcome = outcome; if (err) e.err = err; if (msg) e.msg = msg; e.ms = Date.now() - t0; if (used.length) e.token = used.join(","); if (gh) { e.src = src; e.gh = gh; } else e.gh = 0; if (risk) e.risk = String(risk); }
      for(const event of events)if(event.tool==='actions_cleanup' && event.decision==='allow' && event.outcome==='ok') {
        const partial=cleanupAudit(replyText);
        if(partial)Object.assign(event,partial);
      }
      if (tally) for (const e of events) tally.add(e);
      if (audit.enabled) {
        try {audit.add(events)}
        catch {console.error('Audit journal unavailable; tool already dispatched, do not replay the tool')}
      }
      return end(c, ...rest);
    };
    return httpHandler(req, res);
  };
}
