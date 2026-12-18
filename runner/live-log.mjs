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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { readMemory, memoryPct } from "./memory-guard.mjs";
import { runtimeId } from "./runtime-id.mjs";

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
export function makeHeartbeat({ audit, memory = null, log = () => {}, config = heartbeatConfig(), readMem = readMemory,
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
      timer = setInterval(beat, config.every_min * 60000);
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
export function makeLiveLog({ gh, commit, redact = (s) => s, config = liveLogConfig(), log = () => {}, now = () => new Date(), read, version = null, timers = globalThis } = {}) {
  let timer = null, branch = null, busy = null, stopping = false, sent = null;
  const st = { uploads: 0, failures: 0, last: null, last_error: null, path: null };
  const target = () => `${config.folder}/${now().toISOString().slice(0, 7)}/live/run-${config.run_id}.txt`;
  async function upload(reason = "timer") {
    if (!config.enabled) return { skipped: config.why };
    if (busy) return busy;
    busy = (async () => {
      try {
        const d = config.dest;
        if (!branch) branch = ((await gh("GET", `/repos/${d.owner}/${d.repo}`)).data || {}).default_branch || "main";
        const snap = version ? version() : null; // what this upload holds (taken with the text, nothing awaited between)
        const text = scrubAddresses(redact(liveText(config.files, config.max_bytes, { ...(read ? { read } : {}), now }))) ;
        const p = st.path || (st.path = target());
        await commit({ owner: d.owner, repo: d.repo, branch, message: `runner live log: run ${config.run_id} (${reason})`,
          files: [{ path: p, bytes: Buffer.from(text, "utf8") }] });
        st.uploads++; st.last = now().toISOString();
        if (version) sent = snap;
        return { ok: true, path: p, bytes: Buffer.byteLength(text) };
      } catch (e) {
        st.failures++; st.last_error = String((e && e.message) || e).slice(0, 160);
        try { log(`live log upload failed: ${st.last_error}`); } catch {}
        return { ok: false, error: st.last_error };
      } finally { busy = null; }
    })();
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
    stats: () => ({ enabled: config.enabled, ...(config.why ? { why: config.why } : {}), every_min: config.every_min || "off", ...st }),
  };
}
