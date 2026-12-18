#!/usr/bin/env node
// custom GitHub MCP - LOCAL mode (TODO-6 #82 step 2): the same tools as the hosted runner, on your own computer, over
// stdin / stdout. For MCP clients that start a local server (Claude Desktop, VS Code, Cursor, Windsurf, Zed, Cline,
// Gemini CLI, LM Studio ...). Windows, macOS and Linux; Node 20+; git and gh on PATH only for the git_* / gh_run tools.
//
//   MCP_GH_PAT=<token> node runner/local.mjs        (or GITHUB_PERSONAL_ACCESS_TOKEN / GITHUB_TOKEN / GH_TOKEN)
//
// Optional variables (all have safe defaults; see docs/LOCAL.md):
//   ALLOWED_OWNERS   owners the custom tools may touch (default: the token's own account)
//   REMOTE_MCP_URL   "off" = no official GitHub tools; default = GitHub's hosted MCP server with your token
//   GMS_URL          use a github-mcp-server you run yourself (http mode) for the official tools instead
//   AUDIT_SINK       off (default unless AUDIT_LOG_REPO is set) | file | repo;  AUDIT_FILE_DIR = where file logs go
//   MCP_SCRATCH_DIR, UPLOAD_DIR, MCP_DATA_DIR   where scratch / uploads / data live (runner/paths.mjs)
//   RUN_COMMAND=on + RUN_COMMAND_ALLOW=npm,node,...   the run_command tool (#85; off by default)
//
// stdout carries ONLY MCP messages, so every log line (ours and the shared modules') goes to stderr.
for (const k of ["log", "info", "debug"]) console[k] = (...a) => console.error(...a);
process.env.MCP_MODE = "local";

const arg = process.argv[2];
if (arg === "--help" || arg === "-h") {
  console.error("custom GitHub MCP, local stdio mode. Set MCP_GH_PAT (or GITHUB_TOKEN / GH_TOKEN) and start it from your MCP client.\n" +
    "Settings: ALLOWED_OWNERS, REMOTE_MCP_URL=off, GMS_URL, AUDIT_SINK=off|file|repo, AUDIT_FILE_DIR, MCP_SCRATCH_DIR, UPLOAD_DIR, MCP_DATA_DIR.\n" +
    "Docs: docs/LOCAL.md");
  process.exit(0);
}

const crypto = await import("node:crypto");
const readline = await import("node:readline");
const { tokenFromEnv, makeLineHandler, localOfficial, flushStream } = await import("./local-core.mjs");
const { buildHandler, runnerKeyMatches, SERVER_VERSION, shutdownMs } = await import("./server.mjs");
const { makeGh, makeRemote, commitChanges } = await import("./aggregator.mjs");
const { setBigBlobPusher, makeGitBlobPusher } = await import("./big-blobs.mjs");
const { makeAuditLog, withAudit, makeAuditAppend, auditSettings } = await import("./audit.mjs");
const { auditSink, makeFileAppend } = await import("./audit-sink.mjs");
const { makeQueue, withQueue, queueConfig } = await import("./queue.mjs");
const { makeIdempotencyStore, withIdempotency } = await import("./idempotency.mjs");
const { sweepUploads } = await import("./upload-store.mjs");
const { uploadDir, scratchRoot } = await import("./paths.mjs");
const { makeTokenPool } = await import("./token-pool.mjs");
const { makeRunCommand } = await import("./run-command.mjs");
const { httpConfig, makeHttpFront } = await import("./local-http.mjs");
const http = await import("node:http");

const env = process.env;
const log = (m) => console.error(`[custom-github-mcp local] ${m}`);
// Self-hosted HTTP mode (MCP_HTTP_PORT): checked first, so a bad setup never starts half-open.
const httpCfg = httpConfig(env);
if (httpCfg.error) { log(`HTTP mode not started: ${httpCfg.error}`); process.exit(1); }
if (httpCfg.enabled) env.MCP_TRANSPORT = "http";
const { token, from } = tokenFromEnv(env);
if (!token) {
  log("no GitHub token: set MCP_GH_PAT (or GITHUB_PERSONAL_ACCESS_TOKEN / GITHUB_TOKEN / GH_TOKEN) in the client's env settings.");
  process.exit(1);
}

// #131 extra tokens: EXTRA_GH_PATS only (no Worker here, so every one is allowed).
const { makeExtraTokens } = await import("./extra-tokens.mjs");
const extras = String(env.EXTRA_GH_PATS || "").trim() ? makeExtraTokens({ primary: token, envText: env.EXTRA_GH_PATS, env, log, local: true }) : null;
const pool = makeTokenPool({ primary: token, reservePat: env.RESERVE_PAT || "", appId: env.GH_APP_ID || "",
  appKey: env.GH_APP_PRIVATE_KEY || "", appInstallationId: env.GH_APP_INSTALLATION_ID || "", log, extras });
await Promise.race([pool.init().catch(() => {}), new Promise((r) => setTimeout(r, 10000))]);
setInterval(() => { pool.refresh().catch(() => {}); }, 60000).unref();
const tokenNow = (tool) => pool.current(tool);
const gh = makeGh(token, (url, init) => pool.fetch(url, init));

// Platform P3: opt-in console tail (LOCAL_LOG_TAIL=on + LOG_KEEP_REPO). Off = nothing below is created: no console
// hook, no timer, no request. On: the newest console lines (this process only, in memory) go to
// LOG_KEEP_REPO : runner-logs/<yyyy-mm>/live/run-<boot id>.txt every LIVE_LOG_EVERY_MIN minutes and when the server
// stops, cleaned line by line (secrets, addresses, home folder). Only into a PRIVATE repository, only into its own file.
let liveLog = null, stopTail = null;
{
  const { localTailConfig, makeLiveLog, makeLineRing, captureConsole, makeTailSanitizer } = await import("./live-log.mjs");
  const tailCfg = localTailConfig(env);
  // Unset and the OFF values (off, 0, false, no) print nothing; only a switch-on that cannot work says why.
  if (tailCfg.warn) log(`local log tail: off (${tailCfg.why})`);
  if (tailCfg.enabled) {
    // Every line is cleaned (secrets, addresses, home folder) BEFORE it is cut or kept, and again when it is written.
    const secrets = () => [...pool.secrets(), token, env.AUDIT_LOG_TOKEN, ...(httpCfg.enabled ? httpCfg.keys : [])].filter((x) => typeof x === "string" && x.length >= 4);
    const sanitize = makeTailSanitizer({ env, secrets });
    const ring = makeLineRing(tailCfg.max_bytes);
    const restoreConsole = captureConsole(console, (line) => ring.add(sanitize(line)));
    // Clean stop: no more timed uploads, the console is given back, a running upload is waited for, then whatever
    // is newer than it is uploaded - all inside the shutdown time limit.
    stopTail = () => { liveLog.stop(); restoreConsole(); return liveLog.drain("stop", { deadlineMs: shutdownMs(env) }); };
    // requirePrivate: nothing is uploaded unless the log repository answers private. claim: the file is this
    // process's own - created, never taken over, never overwritten once someone else changed it.
    liveLog = makeLiveLog({ gh, config: tailCfg, log, read: () => ring.text(), version: () => ring.seq(), redact: sanitize, requirePrivate: true, claim: true,
      commit: ({ owner, repo, branch, message, files, expectedHead }) => commitChanges(gh, { owner, repo, branch, message, expectedHead, build: async () => files, skipUnchanged: true }) });
    liveLog.start();
    log(`local log tail: on (${tailCfg.run_id}; every ${tailCfg.every_min || "off"} min and on stop)`);
  }
}

// The custom tools refuse every repository while ALLOWED_OWNERS is empty. Default: the token's own account.
if (!String(env.ALLOWED_OWNERS || "").trim()) {
  try {
    const me = await Promise.race([gh("GET", "/user"), new Promise((_, j) => setTimeout(() => j(new Error("timeout")), 10000))]);
    if (me && me.data && me.data.login) env.ALLOWED_OWNERS = me.data.login;
  } catch (e) {
    log(`could not read the token's account (${String(e.message || e).slice(0, 120)}); set ALLOWED_OWNERS, or the custom tools refuse every repository`);
  }
}
// #131: owners an extra token reaches are allowed too.
if (extras) {
  const baseOwners = String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean);
  const syncOwners = () => { env.ALLOWED_OWNERS = [...new Set([...baseOwners, ...pool.extraOwners()].map((x) => x.toLowerCase()))].join(","); };
  syncOwners();
  setInterval(syncOwners, 60000).unref();
}

setBigBlobPusher(makeGitBlobPusher({ token: tokenNow }));
const remote = env.REMOTE_MCP_URL === "off" ? null : makeRemote({ token: tokenNow });
const useGms = !!String(env.GMS_URL || "").trim();

// Audit: same sinks as the runner; with no Worker in front, this process writes one event per tools/call itself.
const sink = auditSink();
if (sink.warning) log(`audit log: ${sink.warning}`);
const auditGh = env.AUDIT_LOG_TOKEN ? makeGh(env.AUDIT_LOG_TOKEN) : gh;
const audit = sink.mode === "file" ? makeAuditLog({ local: true, appendText: makeFileAppend(sink.dir) }) : makeAuditLog({
  repoSpec: sink.mode === "repo" ? env.AUDIT_LOG_REPO : "", appendText: makeAuditAppend(auditGh, commitChanges),
  getDefaultBranch: async (o, r) => (await auditGh("GET", `/repos/${o}/${r}`)).data.default_branch,
});
const queue = makeQueue(queueConfig());
const idem = makeIdempotencyStore();

// #85 run_command: off unless RUN_COMMAND=on + RUN_COMMAND_ALLOW (runner/run-command.mjs, docs/LOCAL.md).
const runCmd = makeRunCommand({ env });
if (String(env.RUN_COMMAND || "").trim()) log(`run_command: ${runCmd.enabled ? `on (allowed: ${[].concat(runCmd.stats().allow).join(", ")}; folder ${runCmd.stats().dir})` : runCmd.stats().reason}`);
// server_info.http: the HTTP front's settings + counters (an "extra" that adds no tool: enabled stays false).
let front = null;
const httpInfo = { tool: { name: "http" }, enabled: false, stats: () => (front ? front.stats() : { enabled: false, transport: "stdio" }) };
const runnerKey = crypto.randomBytes(24).toString("hex"); // in-process only; never leaves this process
const h = buildHandler({ runnerKey, token: tokenNow, gmsUrl: useGms ? env.GMS_URL : "local:none",
  remote: useGms ? remote : null, gh, audit, queue, idem, pool,
  callOfficial: useGms ? null : localOfficial({ remote, log }),
  // P3: server_info.local_log_tail only when the tail is on (an "extra" that adds no tool, like http)
  extras: liveLog ? [runCmd, httpInfo, { tool: { name: "local_log_tail" }, enabled: false, stats: () => liveLog.stats() }] : [runCmd, httpInfo] });
const keyOk = runnerKeyMatches(runnerKey);
// #152: per-call `token` choice; the call context carries it (and #122 / #131 defaults) to the token pool.
const { withCallContext } = await import("./call-context.mjs");
const { withTokenChoice } = await import("./token-choice.mjs");
const { tokenChoiceStats } = await import("./server.mjs");
const chain = withIdempotency(withTokenChoice(withQueue(withCallContext((req, res) => h.http(req, res)), queue), pool, tokenChoiceStats), idem);
const serve = withAudit(chain, audit, keyOk);

let closed = false;
process.stdout.on("error", () => { closed = true; finish(); }); // client went away (EPIPE)
const write = (obj) => { if (!closed) process.stdout.write(JSON.stringify(obj) + "\n"); };
const handleLine = makeLineHandler({ serve, write, runnerKey, audit: audit.enabled });

const UPLOADS = uploadDir();
setInterval(() => { try { sweepUploads(UPLOADS); } catch {} }, 300000).unref();
if (audit.enabled) setInterval(() => { audit.flush().catch(() => {}); }, auditSettings().flushMs).unref();

let finishing = null;
function finish() {
  if (finishing) return finishing;
  // P3: with the console tail on, its last upload runs beside the last audit flush, inside the same time limit.
  const lastWrites = () => (liveLog
    ? Promise.all([audit.enabled ? audit.flush().catch(() => {}) : null, stopTail().catch(() => {})])
    : audit.flush().catch(() => {}));
  finishing = (audit.enabled || liveLog
    ? Promise.race([lastWrites(), new Promise((r) => setTimeout(r, shutdownMs(env)))])
    : Promise.resolve())
    .then(() => (closed ? null : flushStream(process.stdout, shutdownMs(env))))
    .finally(() => process.exit(0));
  return finishing;
}
process.on("SIGTERM", finish);
process.on("SIGINT", finish);

if (httpCfg.enabled) {
  front = makeHttpFront({ cfg: httpCfg, serve, runnerKey, audit: audit.enabled, version: SERVER_VERSION, log });
  const srv = http.createServer((req, res) => { front(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} }); });
  srv.requestTimeout = 0; // long tool calls (big pushes) must not be cut by Node's 5-minute default
  srv.on("error", (e) => { // port in use / no permission: a clear reason, never a stack trace
    log(`HTTP mode could not listen on ${httpCfg.host}:${httpCfg.port}: ${e.code || ""} ${String(e.message || e).slice(0, 200)}`);
    process.exit(1);
  });
  srv.listen(httpCfg.port, httpCfg.host, () => {
    const a = srv.address();
    log(`${SERVER_VERSION} ready on http://${httpCfg.host}:${a.port}/mcp (HTTP mode, ${httpCfg.keys.length} key(s)). Token from ${from}; ` +
      `owners: ${env.ALLOWED_OWNERS || "(none)"}; audit: ${audit.enabled ? sink.mode : "off"}. Put HTTPS in front before exposing it.`);
  });
  const stop = () => { srv.close(); finish(); };
  process.removeListener("SIGTERM", finish);
  process.removeListener("SIGINT", finish);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} else {
const pending = new Set();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const p = handleLine(line).catch((e) => log(`message failed: ${String(e.message || e).slice(0, 200)}`));
  pending.add(p);
  p.finally(() => pending.delete(p));
});
rl.on("close", async () => { await Promise.allSettled([...pending]); finish(); });

log(`${SERVER_VERSION} ready on stdio. Token from ${from}; owners: ${env.ALLOWED_OWNERS || "(none)"}; official tools: ` +
  `${useGms ? "GMS_URL" : remote ? "GitHub hosted MCP" : "off"}; audit: ${audit.enabled ? sink.mode : "off"}; scratch: ${scratchRoot()}`);
}
