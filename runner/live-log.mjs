// #194 (c)+(d): evidence that survives a runner whose VM dies.
// Live 2026-12-11 21:44 UTC (run 48853465512): the runner's VM was lost; GitHub kept the job "in progress" for 24 min
// and the run log came back EMPTY, so nothing said how long the runner had lived or how much memory it used.
//   (c) heartbeat - every HEARTBEAT_MIN minutes (default 5; 0 / off = none) one "(internal)" note in the audit log
//       (area "heartbeat") + one line in agg.log: uptime, memory %, RSS, heap, calls in flight, free disk, load.
//       The last heartbeat in the audit = when the runner was last alive, give or take one period + one flush.
//   (d) live log - every LIVE_LOG_EVERY_MIN minutes (default 30; off = none) and when the server stops, the tail
//       (LIVE_LOG_MAX_KB, default 256 KB) of the files in RUNNER_LOG_FILES (run.sh's own lines + agg.log) is written,
//       with the server's secrets scrubbed, to LOG_KEEP_REPO : runner-logs/<yyyy-mm>/live/run-<run_id>.txt (one file
//       per run, replaced each time). Off unless LOG_KEEP_REPO is set (like the log keeper). Internal area "logs".
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { readMemory, memoryPct } from "./memory-guard.mjs";
import { runtimeId } from "./runtime-id.mjs";
import { ownSecrets, PATTERNS, statsError, statsFailure } from "./redact.mjs";

const MB = 1048576;
const REPO_RE = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;
const minutes = (v, d, lo, hi) => {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "") return d;
  if (s === "off" || s === "0") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d;
};

export function heartbeatConfig(env = process.env) {
  return { every_min: minutes(env.HEARTBEAT_MIN, 5, 1, 60) };
}

export function liveLogConfig(env = process.env) {
  const m = REPO_RE.exec(String(env.LOG_KEEP_REPO || "").trim());
  const files = String(env.RUNNER_LOG_FILES || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 5);
  const kb = minutes(env.LIVE_LOG_MAX_KB, 256, 16, 2048) || 256;
  const cfg = { enabled: false, dest: m ? { owner: m[1], repo: m[2] } : null, files, every_min: minutes(env.LIVE_LOG_EVERY_MIN, 30, 5, 720),
    max_bytes: kb * 1024, run_id: String(env.GITHUB_RUN_ID || "").trim(), folder: "runner-logs" };
  if (!m) cfg.why = String(env.LOG_KEEP_REPO || "").trim() ? "LOG_KEEP_REPO is not owner/repo" : "LOG_KEEP_REPO not set";
  else if (!files.length) cfg.why = "RUNNER_LOG_FILES not set";
  else if (!/^[0-9]{1,20}$/.test(cfg.run_id)) cfg.why = "GITHUB_RUN_ID not set (not running in GitHub Actions)";
  else cfg.enabled = true;
  return cfg;
}

// Platform P3: the same live log for runner/local.mjs on a PC or in a container - OPT-IN (LOCAL_LOG_TAIL=on; anything
// else = off, and then nothing here is used). There are no log files and no run id there, so the tail is the
// process's own console lines (kept in memory by local.mjs, named LOCAL_TAIL_NAME) and the run key is the boot id of
// runner/runtime-id.mjs: runner-logs/<yyyy-mm>/live/run-local-<12 hex>.txt. A numeric Actions run id never starts
// with "local-", so such a file can never be a runner's run-<run_id>.txt. liveLogConfig above is unchanged.
export const LOCAL_TAIL_NAME = "local-console.log";
export const LOCAL_TAIL_ON = ["on", "1", "true", "yes"];
export const LOCAL_TAIL_OFF = ["", "off", "0", "false", "no"];
export function localTailConfig(env = process.env, runtime = runtimeId) {
  const base = liveLogConfig(env);
  const cfg = { enabled: false, local: true, dest: base.dest, files: [LOCAL_TAIL_NAME], every_min: base.every_min, max_bytes: base.max_bytes, run_id: "", folder: base.folder };
  // warn: only for an attempt to switch it on that cannot work. Unset and the recognised OFF values are silent.
  const v = String(env.LOCAL_LOG_TAIL ?? "").trim().toLowerCase();
  if (LOCAL_TAIL_OFF.includes(v)) { cfg.why = "LOCAL_LOG_TAIL is not on"; return cfg; }
  if (!LOCAL_TAIL_ON.includes(v)) { cfg.why = "LOCAL_LOG_TAIL is not a recognised value (use on or off)"; cfg.warn = true; return cfg; }
  if (!base.dest) { cfg.why = base.why; cfg.warn = true; return cfg; }
  const rt = runtime(env);
  // local.mjs started inside an Actions job (CI): still its own name, never the job's run-<run_id>.txt
  cfg.run_id = rt.kind === "local" ? rt.id : `local-gha${rt.id}`;
  if (!/^local-[0-9a-z]{1,40}$/.test(cfg.run_id)) { cfg.why = "no usable boot id"; cfg.warn = true; return cfg; }
  cfg.enabled = true;
  return cfg;
}

// The newest console lines, at most maxBytes of them (the oldest go first; one line longer than that is cut).
export function makeLineRing(maxBytes) {
  const lines = [];
  let bytes = 0, dropped = 0, total = 0;
  return {
    seq: () => total, // how many lines were ever added: tells a newer tail from one already uploaded
    add(line) {
      total++;
      let s = String(line);
      if (Buffer.byteLength(s) > maxBytes) s = s.slice(0, Math.max(1, Math.floor(maxBytes / 4))) + " (... cut)";
      lines.push(s); bytes += Buffer.byteLength(s) + 1;
      while (bytes > maxBytes && lines.length > 1) { bytes -= Buffer.byteLength(lines.shift()) + 1; dropped++; }
    },
    text: () => (dropped ? `(... ${dropped} earlier line(s))\n` : "") + lines.join("\n"),
    stats: () => ({ lines: lines.length, bytes, dropped }),
  };
}

// P3 review finding 1: what the local tail keeps is cleaned BEFORE it is cut or stored, and again when it is written:
//   - this server's own secrets (redact.mjs ownSecrets + secrets()), including every value seen EARLIER in this process
//     (a token that was rotated out is still removed);
//   - the well-known secret shapes (redact.mjs PATTERNS) - always, whatever REDACT_PATTERNS or a tool name says;
//   - web addresses other than github.com, tunnel / Worker host names, IPv4 addresses;
//   - the user's home folder (and /home/<name>, /Users/<name>, X:\Users\<name>).
const TUNNEL_HOST = /\b(?:[a-z0-9-]+\.)+(?:trycloudflare\.com|cfargotunnel\.com|workers\.dev|ngrok\.io|ngrok\.app|ngrok\.dev|ngrok-free\.app|ngrok-free\.dev)\b/gi;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const HOME_PATH = /(?:\b[A-Za-z]:\\Users\\|\/home\/|\/Users\/)[^\s\\/:"'<>|]+/g;
export function makeTailSanitizer({ env = process.env, secrets = () => [], home = os.homedir() } = {}) {
  const ever = new Set();
  return function sanitize(text) {
    let s = String(text);
    for (const v of ownSecrets(env, secrets)) ever.add(v);
    for (const sec of [...ever].sort((a, b) => b.length - a.length)) if (s.includes(sec)) s = s.split(sec).join("[redacted: server secret]");
    for (const [kind, re] of PATTERNS) s = s.replace(re, `[redacted: ${kind}]`);
    s = scrubAddresses(s).replace(TUNNEL_HOST, "<address>").replace(IPV4, "<address>");
    if (typeof home === "string" && home.length >= 4) s = s.split(home).join("<home>");
    return s.replace(HOME_PATH, "<home>");
  };
}
// Re-review #459 blocker 1: the local tail is an ALLOWLIST. It never holds console text. It holds diagnostic records
// only: "<UTC time> <level> <event> key=value ...", where the event is one of DIAG_EVENTS and every value is a number,
// or a word of that field's closed list (anything else becomes "other"), or matches that field's fixed pattern.
// Unknown events and unknown fields are dropped. So no path, address, name, message or secret can be written:
// there is no free text in a record at all.
export const DIAG_LEVELS = ["info", "warn", "error"];
export const DIAG_CODE = /^(?:http_[1-5][0-9]{2}|not_private|private_unknown|name_taken|not_ours|ref_conflict|error)$/;
export const DIAG_EVENTS = {
  ready: { transport: ["stdio", "http"], audit: ["off", "file", "repo"], official: ["off", "hosted", "gms"], owners: "number" },
  tail_on: { every_min: "number", max_kb: "number" },
  account_unreadable: {},
  message: { method: ["initialize", "ping", "tools/list", "tools/call", "resources/list", "prompts/list", "notification"], outcome: ["ok", "error"], ms: "number" },
  http_request: { status: "number", ms: "number" },
  tail_upload: { status: ["failed", "blocked"], reason: ["timer", "stop"], code: DIAG_CODE },
  stopping: { signal: ["eof", "sigterm", "sigint", "epipe"], pending: "number" },
  unrecorded: { count: "number" },
};
// One record line, or null when the event is not on the list.
export function diagLine(event, fields = {}, level = "info", now = new Date()) {
  const spec = Object.prototype.hasOwnProperty.call(DIAG_EVENTS, event) ? DIAG_EVENTS[event] : null;
  if (!spec) return null;
  const parts = [now.toISOString(), DIAG_LEVELS.includes(level) ? level : "info", event];
  for (const [k, rule] of Object.entries(spec)) {
    if (!fields || !Object.prototype.hasOwnProperty.call(fields, k)) continue;
    const v = fields[k];
    let out;
    if (rule === "number") { if (typeof v !== "number" || !Number.isFinite(v)) continue; out = String(Math.max(-1e12, Math.min(1e12, Math.round(v)))); }
    else if (Array.isArray(rule)) out = typeof v === "string" && rule.includes(v) ? v : "other";
    else out = typeof v === "string" && v.length <= 32 && rule.test(v) ? v : "other";
    parts.push(`${k}=${out}`);
  }
  return parts.join(" ");
}
// What a stored record line looks like (tests and readers): nothing else may be in the tail's body.
export const DIAG_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (?:info|warn|error) [a-z_]{1,24}(?: [a-z_]{1,16}=[a-z0-9_\/-]{1,32})*$/;
// A failure as a code of DIAG_CODE - never the error's text.
export function errorCode(e) {
  if (/not the expected|moved while writing/.test(String((e && e.message) || ""))) return "ref_conflict";
  const st = e && Number(e.status);
  return Number.isInteger(st) && st >= 100 && st <= 599 ? `http_${st}` : "error";
}

export const gitBlobSha = (bytes) => crypto.createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest("hex");

// Copies every target.error(...) line to add(), after printing it. Returns restore(): the original function is put
// back (only if nobody replaced the hook since) and nothing more is captured.
export function captureConsole(target, add, { now = () => new Date() } = {}) {
  const original = target.error;
  const hooked = (...a) => {
    original.apply(target, a);
    try { add(`${now().toISOString()} ${a.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 2, breakLength: 200 }))).join(" ")}`); } catch {}
  };
  target.error = hooked;
  return () => { if (target.error === hooked) target.error = original; };
}

// One short line (<= 160 chars: the audit's msg field).
export function heartbeatText({ uptimeS, mem, inFlight = 0, diskFreeMb = null, load = null }) {
  const parts = [`up=${Math.round(uptimeS / 60)}m`, `mem=${memoryPct(mem)}%`, `rss=${Math.round(mem.rss / MB)}MB`,
    `heap=${Math.round(mem.heapUsed / MB)}/${Math.round(mem.heapLimit / MB)}MB`, `ram=${Math.round(mem.total / MB)}MB`, `inflight=${inFlight}`];
  if (Number.isFinite(diskFreeMb)) parts.push(`disk_free=${(diskFreeMb / 1024).toFixed(1)}GB`);
  if (Number.isFinite(load)) parts.push(`load=${load.toFixed(2)}`);
  return parts.join(" ").slice(0, 160);
}

export function diskFreeMb(dir) {
  try { const s = fs.statfsSync(dir); return Math.round((Number(s.bavail) * Number(s.bsize)) / MB); } catch { return null; }
}

// audit: makeAuditLog result (add); memory: memory guard (stats().in_flight); log: console line.
export function makeHeartbeat({ saving = () => false, audit, memory = null, log = () => {}, config = heartbeatConfig(), readMem = readMemory,
  disk = () => diskFreeMb(os.tmpdir()), load = () => os.loadavg()[0], t0 = Date.now(), now = Date.now } = {}) {
  let timer = null, beats = 0, last = null;
  function beat() {
    let inFlight = 0;
    try { inFlight = memory ? memory.stats().in_flight : 0; } catch {}
    const msg = heartbeatText({ uptimeS: (now() - t0) / 1000, mem: readMem(), inFlight, diskFreeMb: disk(), load: load() });
    beats++; last = new Date(now()).toISOString();
    try { if (audit && audit.enabled) audit.add([{ at: last, tool: "(internal)", decision: "note", area: "heartbeat", msg }]); } catch {}
    try { log(`heartbeat ${last}: ${msg}`); } catch {}
    return msg;
  }
  return {
    beat,
    start() {
      if (!config.every_min || timer) return false;
      let ticks = 0;
      timer = setInterval(() => { if (!saving() || ++ticks % 3 === 0) beat(); }, config.every_min * 60000);
      if (timer.unref) timer.unref();
      return true;
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    stats: () => ({ every_min: config.every_min || "off", beats, last }),
  };
}

// The last max bytes of each file, oldest file first, under a header line each. Missing files are noted, not fatal.
export function liveText(files, maxBytes, { read = (f, n) => tailOf(f, n), now = () => new Date() } = {}) {
  const per = Math.max(1024, Math.floor(maxBytes / Math.max(1, files.length)));
  const out = [`# live runner log (#194), written ${now().toISOString()}; last ${Math.round(per / 1024)} KB of each file`];
  for (const f of files) {
    let t;
    try { t = read(f, per); } catch (e) { t = `(not readable: ${String((e && e.code) || e).slice(0, 60)})`; }
    out.push(`\n===== ${path.basename(f)} =====`, t);
  }
  return out.join("\n") + "\n";
}

export function tailOf(file, n) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, n);
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, size - len);
    let s = b.toString("utf8");
    if (size > len) { const i = s.indexOf("\n"); s = `(... ${size - len} earlier bytes)\n` + (i >= 0 ? s.slice(i + 1) : s); }
    return s;
  } finally { fs.closeSync(fd); }
}

// Tunnel / Worker addresses never leave the VM, even into a private repo (run.sh never prints them either).
export function scrubAddresses(s) {
  return String(s).replace(/https?:\/\/[^\s"'<>]+/g, (u) => (/^https:\/\/(github\.com|api\.github\.com)\//.test(u) ? u : "<address>"));
}

// gh(method, path) for the default branch; commit({ owner, repo, branch, message, files:[{path, bytes}] });
// redact(text) scrubs the server's own secrets.
// version() (optional): a number that changes whenever there is something newer to upload; drain() uses it.
// timers (optional): setInterval / clearInterval / setTimeout / clearTimeout, for tests.
// The local tail only (both off for the hosted runner, whose path through this function is unchanged):
//   requirePrivate  before EVERY upload the destination must answer private === true; if not, uploads stop for good
//                   with one line and nothing is uploaded (P3 review finding 1);
//   claim           the file is ours alone (finding 2): the first write is create-only - if the name exists, one new
//                   name with a fresh 12-hex suffix is tried; later writes need the file to still hold the blob we
//                   wrote, else uploads stop for good and the file is never overwritten. The check and the commit are
//                   tied to one branch head (expectedHead), so nobody can slip in between.
//   runUpload       lets the PC sink reuse this upload's privacy lookup for its commit only
export function makeLiveLog({ gh, commit, redact = (s) => s, config = liveLogConfig(), log = () => {}, now = () => new Date(), read, version = null, timers = globalThis,
  requirePrivate = false, claim = false, random = () => crypto.randomBytes(6).toString("hex"), onEvent = null,
  runUpload = fn => fn() } = {}) {
  const safe = requirePrivate || claim; // the local tail: failures are kept and printed as codes, never as error text
  const tell = (status, reason, code) => { try { if (onEvent) onEvent({ status, reason, code }); } catch {} };
  let timer = null, branch = null, busy = null, stopping = false, sent = null, blocked = null, ours = null;
  const st = { uploads: 0, failures: 0, last: null, last_error: null, path: null };
  const target = (suffix = "") => `${config.folder}/${now().toISOString().slice(0, 7)}/live/run-${config.run_id}${suffix}.txt`;
  function block(why, code, reason) {
    blocked = why;
    tell("blocked", reason, code);
    if (timer) timers.clearInterval(timer);
    timer = null;
    try { log(`local log tail: uploads stopped (${why})`); } catch {}
    return { ok: false, blocked: why };
  }
  async function upload(reason = "timer") {
    if (!config.enabled) return { skipped: config.why };
    if (blocked) return { skipped: blocked };
    if (busy) return busy;
    busy = runUpload(async () => {
      try {
        const d = config.dest;
        if (requirePrivate) {
          const info = (await gh("GET", `/repos/${d.owner}/${d.repo}`)).data || {};
          if (info.private !== true) return info.private === false ? block("the log repository is not private", "not_private", reason) : block("could not confirm that the log repository is private", "private_unknown", reason);
          branch = info.default_branch || "main";
        } else if (!branch && !commit.resolvesBranch) branch = ((await gh("GET", `/repos/${d.owner}/${d.repo}`)).data || {}).default_branch || "main";
        let head = null, p = null;
        for (let i = 0; claim; i++) {
          const repo = `/repos/${d.owner}/${d.repo}`;
          head = (await gh("GET", `${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`)).data.object.sha;
          const shaAt = async (q) => {
            try { return String((await gh("GET", `${repo}/contents/${q}?ref=${head}`)).data.sha || "unknown"); } catch (e) { if (e && e.status === 404) return null; throw e; }
          };
          if (ours) { // an update: the file must still be exactly what we wrote
            if ((await shaAt(st.path)) !== ours) return block("the tail file is no longer the one this server wrote; it is not overwritten", "not_ours", reason);
            p = st.path;
          } else { // the first write: create-only
            p = st.path || target();
            if ((await shaAt(p)) !== null) {
              p = target(`-${random()}`);
              if ((await shaAt(p)) !== null) return block("the tail file name is already taken, twice; nothing is overwritten", "name_taken", reason);
            }
          }
          const snapC = version ? version() : null;
          const bytesC = Buffer.from(scrubAddresses(redact(liveText(config.files, config.max_bytes, { ...(read ? { read } : {}), now }))), "utf8");
          try {
            await commit({ owner: d.owner, repo: d.repo, branch, message: `runner live log: run ${config.run_id} (${reason})`, files: [{ path: p, bytes: bytesC }], expectedHead: head });
          } catch (e) {
            // the branch moved between the check and the commit (another writer of the log repository): check again
            if (i < 4 && errorCode(e) === "ref_conflict") continue; // also a LATE conflict: the ref update itself lost (422 / 409)
            throw e;
          }
          st.path = p; ours = gitBlobSha(bytesC);
          st.uploads++; st.last = now().toISOString();
          if (version) sent = snapC;
          return { ok: true, path: p, bytes: bytesC.length };
        }
        const snap = version ? version() : null; // what this upload holds (taken with the text, nothing awaited between)
        const text = scrubAddresses(redact(liveText(config.files, config.max_bytes, { ...(read ? { read } : {}), now }))) ;
        p = st.path || (st.path = target());
        await commit({ owner: d.owner, repo: d.repo, branch, message: `runner live log: run ${config.run_id} (${reason})`,
          files: [{ path: p, bytes: Buffer.from(text, "utf8") }] });
        st.uploads++; st.last = now().toISOString();
        if (version) sent = snap;
        return { ok: true, path: p, bytes: Buffer.byteLength(text) };
      } catch (e) {
        st.failures++; st.last_error = safe ? errorCode(e) : statsFailure(e);
        try { log(`live log upload failed: ${st.last_error}`); } catch {}
        if (safe) tell("failed", reason, st.last_error);
        return { ok: false, error: safe ? st.last_error : statsError(e) };
      } finally { busy = null; }
    });
    return busy;
  }
  // Clean stop (P3 review finding 3): no more timed uploads; wait for an upload that is already running (it holds an
  // OLDER snapshot); then, if something newer exists (or that upload failed, or nothing was ever uploaded), upload
  // once more. All of it inside deadlineMs: after that the caller goes on (the process is about to exit).
  async function drain(reason = "stop", { deadlineMs = 8000 } = {}) {
    stopping = true;
    if (timer) timers.clearInterval(timer);
    timer = null;
    if (!config.enabled) return { skipped: config.why };
    let late = false, t = null;
    const work = (async () => {
      let waited = false, flushed = false, last = null;
      if (busy) { waited = true; last = await busy; }
      if (!late && (!version || sent !== version())) { last = await upload(reason); flushed = true; }
      return { ok: !last || last.ok !== false, waited, flushed, timed_out: false };
    })();
    const limit = new Promise((r) => { t = timers.setTimeout(() => { late = true; r({ ok: false, timed_out: true }); }, deadlineMs); });
    try { return await Promise.race([work, limit]); } finally { timers.clearTimeout(t); }
  }
  return {
    upload,
    drain,
    start() {
      if (stopping || !config.enabled || !config.every_min || timer) return false;
      timer = timers.setInterval(() => { upload("timer").catch(() => {}); }, config.every_min * 60000);
      if (timer && timer.unref) timer.unref();
      return true;
    },
    stop() { if (timer) timers.clearInterval(timer); timer = null; },
    stats: () => ({ enabled: config.enabled, ...(config.why ? { why: config.why } : {}), every_min: config.every_min || "off", ...st, ...(blocked ? { blocked } : {}) }),
  };
}
