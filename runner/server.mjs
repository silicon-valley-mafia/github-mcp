// custom GitHub MCP - runner entry point (started by run.sh). Serves everything aggregator.mjs serves (official tools,
// hosted-only tools, our binary / large-file tools) plus the extra tools in extra-tools.mjs. aggregator.mjs is only
// imported here, so its own start-up block does not run.
// Audit log (TODO #76 Part B): when the secret AUDIT_LOG_REPO is set, events sent by the Worker are batched and
// appended to that private repo every AUDIT_FLUSH_MS (default 30 s). Its name is never printed.
import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { CUSTOM_TOOLS, makeGh, makeRemote, makeTools, createHandler, commitChanges } from "./aggregator.mjs";
import { EXTRA_TOOLS, makeExtraTools } from "./extra-tools.mjs";
import { FILE_TOOLS, makeFileTools } from "./file-tools.mjs";
import { makeAuditLog, withAudit, makeAuditAppend } from "./audit.mjs";
import { makeQueue, withQueue, queueConfig } from "./queue.mjs";
import { makeIdempotencyStore, withIdempotency } from "./idempotency.mjs";

export const SERVER_VERSION = "0.8.0";
const STARTED_AT = new Date().toISOString();

// server_info: lets a client with several GitHub connections confirm that THIS server answered.
export const INFO_TOOL = {
  name: "server_info",
  description:
    "Identify this MCP server: returns server = \"custom-github-mcp\", runner version, the commit it runs, when it " +
    "started and its own tool names. Call it to confirm which GitHub connection answered when several expose the same " +
    "tool names. Costs no GitHub API call.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

// Adds the extra tool definitions to the list createHandler offers (once; existing names win).
export function addExtraTools() {
  for (const t of [...EXTRA_TOOLS, ...FILE_TOOLS, INFO_TOOL]) if (!CUSTOM_TOOLS.some((c) => c.name === t.name)) CUSTOM_TOOLS.push(t);
  return CUSTOM_TOOLS.map((t) => t.name);
}

// Adds git_blob_sha + bytes to an append_text result (one metadata read at the new commit), so every write tool reports
// the blob it wrote. Never turns a successful append into an error.
export function withBlobSha(gh, appendText) {
  return async (a) => {
    const r = await appendText(a);
    if (!r || r.git_blob_sha || !r.commit) return r;
    try {
      const p = String(a.path).split("/").map(encodeURIComponent).join("/");
      const m = await gh("GET", `/repos/${a.owner}/${a.repo}/contents/${p}?ref=${r.commit}`);
      if (m && m.data && m.data.sha) return { ...r, git_blob_sha: m.data.sha, bytes: m.data.size };
    } catch {}
    return r;
  };
}

export function runnerKeyMatches(runnerKey) {
  const want = crypto.createHash("sha256").update(String(runnerKey || "")).digest();
  return (req) => {
    const got = req.headers["x-runner-key"];
    if (typeof got !== "string" || !got || !runnerKey) return false;
    return crypto.timingSafeEqual(crypto.createHash("sha256").update(got).digest(), want);
  };
}

export function buildHandler({ runnerKey, token, gmsUrl, remote, gh = makeGh(token), audit = null, queue = null, idem = null }) {
  const names = addExtraTools();
  const tools = { ...makeTools({ gh }), ...makeExtraTools({ gh }), ...makeFileTools({ gh }) };
  if (tools.append_text) tools.append_text = withBlobSha(gh, tools.append_text);
  tools.server_info = async () => ({
    server: "custom-github-mcp", runner_version: SERVER_VERSION, commit: process.env.GITHUB_SHA || null,
    run_id: process.env.GITHUB_RUN_ID || null, started_at: STARTED_AT,
    allowed_owners: String(process.env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean),
    audit_log: audit ? (({ enabled, buffered, written, failures }) => ({ enabled, buffered, written, failures }))(audit.stats()) : { enabled: false },
    queue: queue ? { ...queue.config, ...queue.stats() } : { enabled: false },
    idempotency: idem ? idem.stats() : null,
    own_tools: names, note: "Official GitHub MCP tools are also served (writes run directly, no forms).",
  });
  return createHandler({ runnerKey, token, gmsUrl, tools, remote });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runnerKey = process.env.RUNNER_KEY;
  const token = process.env.MCP_GH_PAT;
  if (!runnerKey || runnerKey.length < 16 || !token) {
    console.error("RUNNER_KEY (>= 16 chars) and MCP_GH_PAT are required");
    process.exit(1);
  }
  const gh = makeGh(token);
  const remote = process.env.REMOTE_MCP_URL === "off" ? null : makeRemote({ token });
  // The log repo may belong to any account: optional secret AUDIT_LOG_TOKEN (a token of that account with Contents RW
  // on that repo only) is used for the log; without it the server token MCP_GH_PAT is used.
  const auditGh = process.env.AUDIT_LOG_TOKEN ? makeGh(process.env.AUDIT_LOG_TOKEN) : gh;
  const audit = makeAuditLog({
    repoSpec: process.env.AUDIT_LOG_REPO, appendText: makeAuditAppend(auditGh, commitChanges),
    getDefaultBranch: async (o, r) => (await auditGh("GET", `/repos/${o}/${r}`)).data.default_branch,
  });
  // TODO #77 queue: OFF unless QUEUE=on (then QUEUE_CONCURRENCY / QUEUE_MAX_PENDING / QUEUE_MAX_WAIT_MS apply).
  const queue = makeQueue(queueConfig());
  const idem = makeIdempotencyStore();
  const h = buildHandler({ runnerKey, token, gmsUrl: process.env.GMS_URL || "http://127.0.0.1:8082/", remote, gh, audit, queue, idem });
  // Order: audit -> key check -> idempotency -> queue -> tool. Audit outside so recorded durations include waiting;
  // idempotency before the queue so a repeat is answered at once without taking a slot. Unauthorised requests go
  // straight to h, which refuses them.
  const keyOk = runnerKeyMatches(runnerKey);
  const queued = withQueue((req, res) => h.http(req, res), queue);
  const deduped = withIdempotency(queued, idem);
  const gated = (req, res) => (keyOk(req) ? deduped(req, res) : h.http(req, res));
  const serve = withAudit(gated, audit, keyOk);
  const port = Number(process.env.PORT || 8090);
  http.createServer((req, res) => { serve(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} }); })
    .listen(port, "127.0.0.1", () => console.log(`custom GitHub MCP runner ${SERVER_VERSION} listening on 127.0.0.1:${port} (audit log ${audit.enabled ? "on" : "off"}, queue ${queue.config.enabled ? `on: ${queue.config.concurrency} at once, ${queue.config.maxPending} waiting, ${queue.config.maxWaitMs} ms` : "off"})`));
  if (audit.enabled) {
    setInterval(() => { audit.flush().catch(() => {}); }, Number(process.env.AUDIT_FLUSH_MS || 30000)).unref();
    const last = () => Promise.race([audit.flush().catch(() => {}), new Promise((r) => setTimeout(r, 8000))]).finally(() => process.exit(0));
    process.on("SIGTERM", last);
    process.on("SIGINT", last);
  }
}
