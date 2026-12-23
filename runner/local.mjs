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
const { makeGh, makeRemote } = await import("./aggregator.mjs");
const { setBigBlobPusher, makeGitBlobPusher } = await import("./big-blobs.mjs");
const { makeAuditLog, withAudit, makeAuditAppend, auditSettings } = await import("./audit.mjs");
const { auditSink, makeFileAppend } = await import("./audit-sink.mjs");
const { makeSinkAuth, guardToolBlobPusher } = await import("./sink-auth.mjs");
const { makeRedactor, ownSecrets } = await import("./redact.mjs");
const { makeQueue, withQueue, queueConfig } = await import("./queue.mjs");
const { makeIdempotencyStore, withIdempotency } = await import("./idempotency.mjs");
const { sweepUploads } = await import("./upload-store.mjs");
const { uploadDir, scratchRoot } = await import("./paths.mjs");
const { makeTokenPool } = await import("./token-pool.mjs");
const { makeRunCommand } = await import("./run-command.mjs");
const { httpConfig, makeHttpFront } = await import("./local-http.mjs");
const http = await import("node:http");

const env = process.env;
let rules;
if (env.MCP_RULE_SOURCES === undefined && ['--sync','--approve-rules','--rules-follow'].includes(process.argv[2])) {
  console.error('rules: set MCP_RULE_SOURCES to use rules commands'); process.exit(1);
}
if (env.MCP_RULE_SOURCES !== undefined) {
  const { openRuleSources } = await import('./rule-sources.mjs');
  try {
    rules = await openRuleSources(env, { argv: process.argv.slice(2) });
    if (!rules) process.exit(0);
  } catch (e) { console.error(e.name === 'Error' && e.message.startsWith('rules') ? e.message : 'rules: invalid configuration or cache; refusing to start'); process.exit(1); }
} else if (env.MCP_RULES_FILE !== undefined) {
  const { loadLocalRules } = await import('./local-rules.mjs');
  try { rules = loadLocalRules(env); }
  catch (e) { console.error(e.message); process.exit(1); }
}
let pc = null;
if (env.MCP_PC_CONNECT === '1') {
  try { pc = (await import('./pc-transport.mjs')).pcTransport(env); }
  catch { console.error('PC_CONFIG'); process.exit(1); }
  // The bearer belongs to this transport only, never the tools or child processes.
  delete env.MCP_PC_TOKEN;
}
const durable = env.MCP_AUDIT_DURABLE === '1';
const durableTail = env.MCP_TAIL_DURABLE === '1';
let tailHooks = null;
if (durableTail) {
  tailHooks = await import('./pc-console.mjs');
  try { tailHooks.requireTailEngine(); }
  catch (e) { console.error(e.message); process.exit(1); }
}
let gate = null;
if (durable) {
  try { (await import('./pc-audit-gate.mjs')).requireAuditEngine(); }
  catch (e) { console.error(e.message); process.exit(1); }
}
let sinkSecrets = () => [env.AUDIT_LOG_TOKEN, env.LOG_KEEP_TOKEN].filter(Boolean);
const scrubSinkText = (text) => {
  const values = sinkSecrets();
  if (!values.length) return text;
  for (const secret of new Set([...ownSecrets({}, () => values), ...values])) text = text.split(secret).join("[redacted]");
  return text;
};
const log = (m) => console.error(`[custom-github-mcp local] ${scrubSinkText(m)}`);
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
// Same legacy routing and credentials; only the pacing queue is bypassed.
const sinkGh = makeGh(token, (url, init) => pool.fetch(url, init, {maintenance:true}));
const { localTailConfig } = await import("./live-log.mjs");
const sink = auditSink(), tailCfg = localTailConfig(env);
const auditClient = makeSinkAuth({ sink: "audit", repo: env.AUDIT_LOG_REPO, enabled: sink.mode === "repo", env, legacyGh: sinkGh, log });
const tailClient = makeSinkAuth({ sink: "tail", repo: env.LOG_KEEP_REPO, enabled: tailCfg.enabled, env, legacyGh: sinkGh, log });
sinkSecrets = () => [...auditClient.secrets(), ...tailClient.secrets()];
// Row 10: internal test switch, default off. Without it nothing here runs and journal-drain.mjs is not loaded.
if (!durable && !durableTail) {
if (env.MCP_JOURNAL_DRAIN_TEST === "1") (await import("./journal-drain.mjs")).startTestDrain({ env, log });
}
const secrets = () => [...pool.secrets(), token, ...sinkSecrets(), ...(httpCfg.enabled ? httpCfg.keys : [])].filter(x => typeof x === "string" && x.length >= 4);

// Platform P3: opt-in tail (LOCAL_LOG_TAIL=on + LOG_KEEP_REPO). Off = nothing below is created: no console hook, no
// timer, no request. On: this process's DIAGNOSTIC RECORDS (live-log.mjs DIAG_EVENTS: fixed event names, numbers and
// words of closed lists - never console text, which is only counted) go to
// LOG_KEEP_REPO : runner-logs/<yyyy-mm>/live/run-<boot id>.txt every LIVE_LOG_EVERY_MIN minutes and when the server
// stops. Only into a PRIVATE repository, only into its own file.
let liveLog = null, stopTail = null, diag = () => {};
{
  const { makeLiveLog, makeLineRing, captureConsole, makeTailSanitizer, diagLine } = await import("./live-log.mjs");
  // Unset and the OFF values (off, 0, false, no) print nothing; only a switch-on that cannot work says why.
  if (tailCfg.warn) log(`local log tail: off (${tailCfg.why})`);
  if (durableTail) {
    try {
      liveLog = await tailHooks.startLocalTail({ env, tailCfg, tailClient, secrets, log });
      diag = liveLog.diag;
      stopTail = liveLog.stop;
      if (!diag('tail_on', { max_kb: Math.round(tailCfg.max_bytes / 1024) })) throw Error('tail unavailable');
    } catch { log('MCP_TAIL_DURABLE: check storage, LOCAL_LOG_TAIL, private LOG_KEEP_REPO and MCP_TAIL_UPLOAD_AUTH'); process.exit(1); }
  } else if (tailCfg.enabled) {
    const ring = makeLineRing(tailCfg.max_bytes);
    let unrecorded = 0, open = true;
    // the only way into the tail: a record of the allowlist
    diag = (event, fields, level) => { if (!open) return; const l = diagLine(event, fields, level); if (l) ring.add(l); };
    // console lines are free text: they are counted, never kept
    const restoreConsole = captureConsole(console, () => { unrecorded++; });
    // belt and braces: what is written is cleaned once more (secrets, addresses, home folder)
    const sanitize = makeTailSanitizer({ env, secrets });
    // Clean stop: no more timed uploads, capture is detached, a running upload is waited for, then whatever is
    // newer than it is uploaded - all inside the shutdown time limit.
    // ms: what the caller has left of the one shutdown time limit (default: all of it).
    stopTail = (ms = shutdownMs(env)) => { liveLog.stop(); open = false; restoreConsole(); return liveLog.drain("stop", { deadlineMs: ms }); };
    // requirePrivate: nothing is uploaded unless the log repository answers private. claim: the file is this
    // process's own - created, never taken over, never overwritten once someone else changed it.
    liveLog = makeLiveLog({ gh: tailClient.gh, runUpload: tailClient.runUpload, config: tailCfg, log, redact: sanitize, requirePrivate: true, claim: true,
      read: () => ring.text() + (unrecorded ? `${ring.seq() ? "\n" : ""}${diagLine("unrecorded", { count: unrecorded })}` : ""),
      version: () => ring.seq() + unrecorded,
      onEvent: (e) => diag("tail_upload", e, "warn"),
      commit: ({ owner, repo, branch, message, files, expectedHead }) => tailClient.commit(tailClient.gh, { owner, repo, branch, message, expectedHead, build: async () => files, skipUnchanged: true }) });
    liveLog.start();
    diag("tail_on", { every_min: tailCfg.every_min, max_kb: Math.round(tailCfg.max_bytes / 1024) });
    log(`local log tail: on (${tailCfg.run_id}; every ${tailCfg.every_min || "off"} min and on stop)`);
  }
}

// The custom tools refuse every repository while ALLOWED_OWNERS is empty. Default: the token's own account.
if (!String(env.ALLOWED_OWNERS || "").trim()) {
  try {
    const me = await Promise.race([gh("GET", "/user"), new Promise((_, j) => setTimeout(() => j(new Error("timeout")), 10000))]);
    if (me && me.data && me.data.login) env.ALLOWED_OWNERS = me.data.login;
  } catch (e) {
    diag("account_unreadable", {}, "warn");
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

setBigBlobPusher(guardToolBlobPusher(makeGitBlobPusher({ token: tokenNow })));
const remote = env.REMOTE_MCP_URL === "off" ? null : makeRemote({ token: tokenNow, sourceName:pool.noteDispatch });
const useGms = !!String(env.GMS_URL || "").trim();

// Audit: same sinks as the runner; with no Worker in front, this process writes one event per tools/call itself.
if (sink.warning) log(`audit log: ${sink.warning}`);
const auditGh = auditClient.gh;
if (durable) {
  try {
    const { startLocalAudit } = await import('./pc-audit-gate.mjs');
    gate = await startLocalAudit({ env, sink, auditClient, secrets, log });
  } catch (e) {
    const { auditStartupMessage } = await import('./pc-audit-gate.mjs');
    log(auditStartupMessage(e)); process.exit(1);
  }
}
const auditBuffer = gate ? null : sink.mode === "file" ? makeAuditLog({ local: true, appendText: makeFileAppend(sink.dir) }) : makeAuditLog({
  repoSpec: sink.mode === "repo" ? env.AUDIT_LOG_REPO : "", appendText: makeAuditAppend(auditGh, auditClient.commit),
  getDefaultBranch: async (o, r) => (await auditGh("GET", `/repos/${o}/${r}`)).data.default_branch,
});
// Audit fields such as tool, path and branch may also contain a literal credential.
const audit = gate || { ...auditBuffer, flush: () => auditClient.runUpload(() => auditBuffer.flush()),
  // add() may trigger its own flush when the buffer threshold is reached.
  add: events => auditClient.runUpload(() => auditBuffer.add(events.map(e => Object.fromEntries(
    Object.entries(e || {}).map(([k,v]) => [k, typeof v === "string" ? scrubSinkText(v) : v]))))) };
const queue = makeQueue(queueConfig());
const idem = makeIdempotencyStore();

// #85 run_command: off unless RUN_COMMAND=on + RUN_COMMAND_ALLOW (runner/run-command.mjs, docs/LOCAL.md).
// Never forward the tail credential, even if named in RUN_COMMAND_ENV.
const runCmd = makeRunCommand({ env: { ...env, RUN_COMMAND_ENV: String(env.RUN_COMMAND_ENV || "").split(/[\s,]+/).filter(k => k.toUpperCase() !== "LOG_KEEP_TOKEN").join(",") }, secrets });
if (String(env.RUN_COMMAND || "").trim()) log(`run_command: ${runCmd.enabled ? `on (allowed: ${[].concat(runCmd.stats().allow).join(", ")}; folder ${runCmd.stats().dir})` : runCmd.stats().reason}`);
// server_info.http: the HTTP front's settings + counters (an "extra" that adds no tool: enabled stays false).
let front = null;
const httpInfo = { tool: { name: "http" }, enabled: false, stats: () => (front ? front.stats() : { enabled: false, transport: "stdio" }) };
const runnerKey = crypto.randomBytes(24).toString("hex"); // in-process only; never leaves this process
const h = buildHandler({ runnerKey, token: tokenNow, gmsUrl: useGms ? env.GMS_URL : "local:none",
  remote: useGms ? remote : null, gh, audit, queue, idem, pool,
  callOfficial: useGms ? null : localOfficial({ remote, log }),
  // P3: server_info.local_log_tail only when the tail is on (an "extra" that adds no tool, like http)
  redactor: makeRedactor({ env, extraSecrets: secrets }),
  extras: [runCmd, httpInfo, ...(rules?.stats ? [{ tool: { name: 'rules' }, enabled: false, stats: rules.stats }] : []), { tool: { name: "sinks" }, enabled: false, stats: () => ({ audit: auditClient.status(), tail: tailClient.status() }) },
    ...(gate ? [{ tool: { name: 'audit_durable' }, enabled: false, stats: gate.stats }] : []),
    ...(liveLog ? [{ tool: { name: "local_log_tail" }, enabled: false, stats: () => liveLog.stats() }] : [])] });
const keyOk = runnerKeyMatches(runnerKey);
// #152: per-call `token` choice; the call context carries it (and #122 / #131 defaults) to the token pool.
const { withCallContext } = await import("./call-context.mjs");
const { withTokenChoice } = await import("./token-choice.mjs");
const { tokenChoiceStats } = await import("./server.mjs");
const chain = withIdempotency(withTokenChoice(withQueue(withCallContext((req, res) => h.http(req, res)), queue), pool, tokenChoiceStats), idem);
const serve = gate ? (req, res, capture) => capture
  ? withAudit(chain, { enabled: true, add: events => capture(events[0]) }, keyOk)(req, res)
  : chain(req, res) : withAudit(chain, audit, keyOk);
// All transports, including durable tail and PC, share this private dispatch function.
if (rules) { rules.start(audit); serve.localRules = rules; }

let closed = false;
process.stdout.on("error", () => { closed = true; finish(); }); // client went away (EPIPE)
const write = (obj) => { if (!closed) process.stdout.write(JSON.stringify(obj) + "\n"); };
const handleLine = makeLineHandler({ serve, write, runnerKey, audit: gate || audit.enabled });

const UPLOADS = uploadDir();
setInterval(() => { try { sweepUploads(UPLOADS); } catch {} }, 300000).unref();
if (!gate && audit.enabled) setInterval(() => { audit.flush().catch(() => {}); }, auditSettings().flushMs).unref();

// Calls that were admitted and are still running (stdio lines, HTTP requests).
const pending = new Set();
const track = (p) => { pending.add(p); p.finally(() => pending.delete(p)); return p; };
let finishing = null;
// left (optional; only finishAfterPending passes it): a function giving the milliseconds that remain of the ONE shutdown
// time limit - left(true) for the last writes, left() for the stdout flush. Every other caller (a signal handler gets
// the signal name, the others nothing) keeps a full shutdownMs(env) for each step, exactly as before.
function finish(left) {
  rules?.close();
  if (finishing) return finishing;
  if (typeof left !== "function") left = null;
  // P3: with the console tail on, its last upload runs beside the last audit flush, inside the same time limit.
  const lastWrites = () => gate ? Promise.all([gate.flush().finally(() => gate.stop()).catch(() => {}),
    liveLog ? stopTail(left ? left(true) : undefined).catch(() => {}) : null]) : (liveLog
    ? Promise.all([audit.enabled ? audit.flush().catch(() => {}) : null, stopTail(left ? left(true) : undefined).catch(() => {})])
    : audit.flush().catch(() => {}));
  finishing = (audit.enabled || liveLog
    ? Promise.race([lastWrites(), new Promise((r) => setTimeout(r, left ? left(true) : shutdownMs(env)))])
    : Promise.resolve())
    .then(() => (closed ? null : flushStream(process.stdout, left ? left() : shutdownMs(env))))
    .finally(() => process.exit(pc ? process.exitCode || 0 : 0));
  return finishing;
}
// Tail on (re-review #459 blocker 3): an orderly signal first lets the admitted calls end and only then detaches
// capture and writes the last tail - so their records are in it. Tail off: as before.
// ONE time limit for all of it (final re-review): the deadline is set once, here. The calls may use up to half of it;
// the last writes (audit flush + last tail) get what is left then, less a small reserve; the stdout flush runs to the
// deadline. So a call that never ends cannot keep the tail from being written, and the whole stop takes at most one
// shutdownMs. Called once: a repeated signal (or a signal after the end of input) gets the same promise - no second
// wait, no second "stopping" record.
let stopping = null;
function finishAfterPending(signal) {
  if (stopping) return stopping;
  if (finishing) return finishing; // the last writes are already running
  const total = shutdownMs(env), deadline = Date.now() + total, reserve = Math.min(1000, Math.round(total / 10));
  const left = (forWrites) => Math.max(0, deadline - Date.now() - (forWrites ? reserve : 0));
  diag("stopping", { signal, pending: pending.size });
  stopping = (async () => {
    if (pending.size) {
      let t;
      await Promise.race([Promise.allSettled([...pending]), new Promise((r) => { t = setTimeout(r, Math.floor(total / 2)); })]);
      clearTimeout(t);
    }
    return finish(left);
  })();
  return stopping;
}
process.on("SIGTERM", finish);
process.on("SIGINT", finish);

if (pc) {
  const { connectPC, localCalls } = await import('./pc-connector.mjs');
  const execute = localCalls({ serve, runnerKey, audit: gate || audit.enabled, diag,
    connection_id: pc.connection_id, tailLine: tailHooks?.tailLine });
  const inbox = env.MCP_PC_INBOX === '1' ? gate : null;
  if (env.MCP_PC_INBOX === '1' && !inbox) log('MCP_PC_INBOX requires MCP_AUDIT_DURABLE=1; collection disabled');
  const connector = connectPC({ transport: pc, execute, log, inbox });
  let signal;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.removeListener(sig, finish);
    process.on(sig, () => { signal ??= sig.toLowerCase(); connector.stop().catch(() => {}); });
  }
  // TODO R03: bound PC shutdown and reconnect drain; reserve time for final audit and tail flushes.
  try { await connector.done; }
  catch (e) { log(e.code || 'PC_PROTOCOL'); process.exitCode = 1; }
  diag('stopping', { signal: signal || 'other', pending: 0 });
  await finish();
} else if (httpCfg.enabled) {
  front = makeHttpFront({ cfg: httpCfg, serve, runnerKey, audit: gate || audit.enabled, version: SERVER_VERSION, log });
  const srv = http.createServer((req, res) => {
    const t0 = Date.now();
    if (durableTail) return track(tailHooks.tailHttp({ front, req, res, diag, t0 }).catch(() => res.destroy()));
    track(front(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} }).then(() => diag("http_request", { status: res.statusCode, ms: Date.now() - t0 })));
  });
  srv.requestTimeout = 0; // long tool calls (big pushes) must not be cut by Node's 5-minute default
  srv.on("error", (e) => { // port in use / no permission: a clear reason, never a stack trace
    log(`HTTP mode could not listen on ${httpCfg.host}:${httpCfg.port}: ${e.code || ""} ${String(e.message || e).slice(0, 200)}`);
    process.exit(1);
  });
  srv.listen(httpCfg.port, httpCfg.host, () => {
    const a = srv.address();
    log(`${SERVER_VERSION} ready on http://${httpCfg.host}:${a.port}/mcp (HTTP mode, ${httpCfg.keys.length} key(s)). Token from ${from}; ` +
      `owners: ${env.ALLOWED_OWNERS || "(none)"}; audit: ${audit.enabled ? sink.mode : "off"}. Put HTTPS in front before exposing it.`);
    diag("ready", { transport: "http", audit: audit.enabled ? sink.mode : "off", official: useGms ? "gms" : remote ? "hosted" : "off", owners: String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean).length });
  });
  // no new connections; with the tail on, the requests already running may end first (bounded)
  const stop = (signal) => () => { srv.close(); if (liveLog || gate) finishAfterPending(signal); else finish(); };
  process.removeListener("SIGTERM", finish);
  process.removeListener("SIGINT", finish);
  process.on("SIGTERM", stop("sigterm"));
  process.on("SIGINT", stop("sigint"));
} else {
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
// the record of one handled message: its method (a word of a closed list), how long, how it ended - nothing else
const methodOf = (line) => { try { const m = JSON.parse(line); return typeof m.method === "string" ? (m.method.startsWith("notifications/") ? "notification" : m.method) : "other"; } catch { return "other"; } };
rl.on("line", (line) => {
  const t0 = Date.now();
  if (durableTail) return track(tailHooks.tailLine({ line, write, diag, method: methodOf(line), t0,
    handle: send => makeLineHandler({ serve, write: send, runnerKey, audit: gate || audit.enabled }) }));
  track(handleLine(line).then(
    () => { if (liveLog) diag("message", { method: methodOf(line), outcome: "ok", ms: Date.now() - t0 }); },
    (e) => { diag("message", { method: liveLog ? methodOf(line) : "other", outcome: "error", ms: Date.now() - t0 }, "error"); log(`message failed: ${String(e.message || e).slice(0, 200)}`); }));
});
let stopSignal = "eof", readerClosed = false;
rl.on("close", async () => {
  readerClosed = true;
  if ((liveLog || gate) && stopSignal !== "eof") return finishAfterPending(stopSignal); // a signal: bounded wait
  if (liveLog) diag("stopping", { signal: "eof", pending: pending.size });
  await Promise.allSettled([...pending]);
  // a signal came while this was waiting: its stop owns the time limit - the last writes run inside what is left of
  // it, never from here with a fresh one (the call may well have ended during the signal's wait)
  if (stopping) return stopping;
  finish();
});
if (liveLog || gate) { // tail on: SIGTERM / SIGINT stop reading, let the running calls end (bounded), then finish
  process.removeListener("SIGTERM", finish);
  process.removeListener("SIGINT", finish);
  for (const [sig, name] of [["SIGTERM", "sigterm"], ["SIGINT", "sigint"]]) process.on(sig, () => {
    // the input already ended (its wait for the running calls has no limit): rl.close() would do nothing now, so the
    // bounded stop starts here
    if (readerClosed) return void finishAfterPending(name);
    if (stopSignal === "eof") stopSignal = name;
    rl.close();
  });
}

diag("ready", { transport: "stdio", audit: audit.enabled ? sink.mode : "off", official: useGms ? "gms" : remote ? "hosted" : "off", owners: String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean).length });
log(`${SERVER_VERSION} ready on stdio. Token from ${from}; owners: ${env.ALLOWED_OWNERS || "(none)"}; official tools: ` +
  `${useGms ? "GMS_URL" : remote ? "GitHub hosted MCP" : "off"}; audit: ${audit.enabled ? sink.mode : "off"}; scratch: ${scratchRoot()}`);
}
