// custom GitHub MCP - runner settings that live as repo variables (single source of truth for their rules).
// Used by BOTH sides: the runner reads the values from its environment at start (runner.yml passes the repo variables),
// the Worker's admin page validates and writes the same repo variables. Keep this file dependency-free (plain JS):
// the runner imports it straight from the checkout (../worker/src/runner-settings.js).
//
// Each rule: default, lo..hi (inclusive, whole numbers), and `off` = the value used when the variable is
// "off" / "unlimited" / "none" (no limit). An invalid value falls back to the default AND is reported
// (runner: server_info -> uploads.config_warnings; admin page: refused before anything is written).
export const RUNNER_SETTINGS = {
  UPLOAD_IDLE_MS: {
    def: 3600000, lo: 60000, hi: 7 * 24 * 3600000, off: Infinity, unit: "ms",
    help: "Delete an upload not written or read for this long (60000 = 1 min .. 604800000 = 7 days; off = never; the runner itself lives at most 345 min).",
  },
  UPLOAD_MAX_OPEN: {
    def: 50, lo: 1, hi: 1000000, off: Infinity, unit: "uploads",
    help: "Most uploads kept at once on one runner (1 .. 1000000; off = no count limit).",
  },
  UPLOAD_MAX_TOTAL_MB: {
    def: 2000, lo: 50, hi: 10000000, off: Infinity, unit: "MB",
    help: "Most MB of all uploads together (50 .. 10000000; off = no total limit, only the free-disk floor applies).",
  },
  UPLOAD_MIN_FREE_MB: {
    def: 256, lo: 0, hi: 1000000, off: 0, unit: "MB",
    help: "Refuse a piece that would leave less free runner disk than this (0 .. 1000000; off or 0 = no floor - the disk can fill up).",
  },
  MEM_REFUSE_PCT: {
    def: 85, lo: 30, hi: 99, off: Infinity, unit: "%",
    help: "Refuse new tool calls (retryable, nothing done) while the runner uses more than this % of its memory (30 .. 99; off = never refuse).",
  },
  MAX_MINUTES: {
    def: 345, lo: 20, hi: 345, off: 345, unit: "minutes",
    help: "Longest a runner serves before it stops (20 .. 345; GitHub ends a job at 6 hours). Lower only to test the hand-over.",
  },
  HANDOVER_MINUTES: {
    def: 15, lo: 3, hi: 120, off: 0, unit: "minutes",
    help: "This many minutes before MAX_MINUTES a busy runner starts its successor and hands over (3 .. 120; off = just stop at MAX_MINUTES).",
  },
  TOKEN_RESERVE_SWITCH_AT: {
    def: 100, lo: 0, hi: 4999, off: -1, unit: "calls left",
    help: "Use the reserve token (GitHub App, or a PAT of another account) when the main token has this many calls left this hour, or is rate limited (0 .. 4999; off = never use a reserve).",
  },
  MCP_MAX_BODY_MB: {
    def: 2, lo: 1, hi: 100, off: Infinity, unit: "MB", scope: "worker",
    help: "Largest MCP call the Worker accepts (1 .. 100; off = only Cloudflare's own 100 MB cap). Bigger calls are refused with a clear message (send big content with upload_chunk pieces). Worker setting: applies within ~30 s, no runner restart. On the free plan (10 ms CPU per request) keep it at 2-4: a 4 MB call already costs ~10 ms.",
  },
  RUNNER_STUCK_MIN: {
    def: 10, lo: 2, hi: 60, off: Infinity, unit: "minutes", scope: "worker",
    help: "#194: when no runner answers, a runner run still \"in progress\" for longer than this (or one that already registered) is treated as dead: the Worker force-cancels it and starts the new runner on the free slot, instead of queuing behind it (2 .. 60; off = no run check: start a runner as before). Worker setting: applies within ~30 s.",
  },
  MEM_RESTART_PCT: {
    def: 92, lo: 30, hi: 99, off: Infinity, unit: "%",
    help: "Above this % of memory and with no call running, restart the runner server at once to free memory; tunnel and uploads stay (30 .. 99; off = never).",
  },
  // Logs (owner 2026-12-15: how often / how big the server writes its logs). Same ranges as the runner's own parsers
  // (audit.mjs, live-log.mjs, log-keeper.mjs, storage-watch.mjs); a test keeps them in step. No `off` = "off" refused.
  AUDIT_FLUSH_MS: {
    def: 30000, lo: 5000, hi: 3600000, unit: "ms", group: "logs",
    help: "Logs: explicit audit interval (5000 ms .. 3600000 ms). With no override the hosted GitHub journal flushes every 60 s or 256 KiB; critical events flush immediately. Legacy and file default: 30 s.",
  },
  AUDIT_FLUSH_AT: {
    def: 0, lo: 10, hi: 5000, off: 0, unit: "events", group: "logs",
    help: "Logs: also write as soon as this many audit lines are waiting, before the timer (10 .. 5000; off = only the timer). Caps how big one audit commit gets.",
  },
  AUDIT_MAX_BUFFER: {
    def: 5000, lo: 100, hi: 100000, unit: "events", group: "logs",
    help: "Logs: 100 .. 100000 lines. Hosted GitHub journal: trigger an early flush instead of dropping entries. Legacy memory sinks drop the oldest lines and write a buffer_overflow note.",
  },
  HEARTBEAT_MIN: {
    def: 5, lo: 1, hi: 60, off: 0, unit: "minutes", group: "logs",
    help: "Logs: a heartbeat note in the audit log every this many minutes (1 .. 60; off = none).",
  },
  LIVE_LOG_EVERY_MIN: {
    def: 30, lo: 5, hi: 720, off: 0, unit: "minutes", group: "logs",
    help: "Logs: copy the tail of the runner's own log to LOG_KEEP_REPO runner-logs/<yyyy-mm>/live/ every this many minutes, and when it stops (5 .. 720; off = only when it stops). Needs LOG_KEEP_REPO.",
  },
  LIVE_LOG_MAX_KB: {
    def: 256, lo: 16, hi: 2048, unit: "KB", group: "logs",
    help: "Logs: size of that live log tail (16 .. 2048 KB).",
  },
  LOG_KEEP_EVERY_MIN: {
    def: 30, lo: 5, hi: 720, unit: "minutes", group: "logs",
    help: "Logs: look for finished runner job logs to copy to LOG_KEEP_REPO every this many minutes (5 .. 720). Needs LOG_KEEP_REPO.",
  },
  LOG_KEEP_RECENT: {
    def: 5, lo: 1, hi: 30, unit: "runs", group: "logs",
    help: "Logs: how many of the latest finished runner runs each look checks (1 .. 30).",
  },
  LOG_KEEP_MAX_PER_SWEEP: {
    def: 6, lo: 1, hi: 50, unit: "logs", group: "logs",
    help: "Logs: most job logs copied per look (1 .. 50).",
  },
  STORAGE_EVERY_MIN: {
    def: 360, lo: 30, hi: 1440, unit: "minutes", group: "logs",
    help: "Logs: check the size of the log repos every this many minutes (30 .. 1440).",
  },
  STORAGE_WARN_MB: {
    def: 800, lo: 10, hi: 5000, unit: "MB", group: "logs",
    help: "Logs: warn on the admin page when a log repo is bigger than this (10 .. 5000; never above STORAGE_FULL_MB).",
  },
  STORAGE_FULL_MB: {
    def: 1000, lo: 50, hi: 5000, unit: "MB", group: "logs",
    help: "Logs: a log repo this big counts as full (time to roll over to a new one; 50 .. 5000).",
  },
  HEALTH_CHECK_DAYS: {
    def: 7, lo: 1, hi: 30, off: 0, unit: "days", scope: "workflow",
    help: "Scheduled health check (e2e.yml): every this many days the full end-to-end test runs against the live server; a failure e-mails you like any failed run (1 .. 30; off = no scheduled run, the Run button still works). Read by the workflow at each run: no restart needed.",
  },
  QUEUE_SHARE_MAX: {
    def: 50, lo: 1, hi: 100, unit: '%', scope: 'worker',
    help: 'With QUEUE on, the maximum percentage of waiting places one connection can use (rounded up). Changes affect new admissions only.',
  },
};
export const RUNNER_SETTING_NAMES = Object.keys(RUNNER_SETTINGS);
// Rows with scope "worker" are read by the Worker (KV settings, applied at once), not by the runner at its start.
export const WORKER_SCOPED_SETTINGS = RUNNER_SETTING_NAMES.filter((n) => RUNNER_SETTINGS[n].scope === "worker");
// Rows with scope "workflow" are read by a scheduled workflow at each run (not by the runner, not by the Worker).
export const WORKFLOW_SCOPED_SETTINGS = RUNNER_SETTING_NAMES.filter((n) => RUNNER_SETTINGS[n].scope === "workflow");
// Timed access 3d (review item 1): rows that exist ONLY while the lifecycle mirror is on (TIMED_SHADOW_MIRROR = "on").
// They are deliberately NOT part of RUNNER_SETTINGS: with the mirror off the settings API (list, errors, saves) is the
// one from before 3d. Callers that serve the mirror pass this table (or settingsTable(true)) explicitly.
export const TIMED_MIRROR_SETTINGS = {
  TIMED_SHADOW_RECONCILE_BATCH: {
    def: 50, lo: 1, hi: 1000, unit: "rows", scope: "worker",
    help: "Timed access (shadow only, while TIMED_SHADOW_MIRROR is on): connections re-read from the permissions into the shadow copy per 5-minute cron run (1 .. 1000). Every connection is re-read at least every ceil(connections / this) x 5 min.",
  },
};
export const TIMED_MIRROR_SETTING_NAMES = Object.keys(TIMED_MIRROR_SETTINGS);
const WITH_MIRROR = { ...RUNNER_SETTINGS, ...TIMED_MIRROR_SETTINGS };
export const settingsTable = (mirror) => (mirror === true ? WITH_MIRROR : RUNNER_SETTINGS);
const OFF_WORDS = /^(off|unlimited|none)$/i;

// -> { value, source: "default" | "set" | "off", error? }. Empty / unset = default (no error).
// table: the rows to check against (default: the runner settings; 3d passes settingsTable(true) while the mirror is on).
export function parseRunnerSetting(name, raw, table = RUNNER_SETTINGS) {
  const r = Object.hasOwn(table, name) ? table[name] : null;
  if (!r) return { value: undefined, source: "default", error: `${name}: not a runner setting` };
  const s = raw === undefined || raw === null ? "" : String(raw).trim();
  if (s === "") return { value: r.def, source: "default" };
  if (OFF_WORDS.test(s)) {
    if (r.off === undefined) return { value: r.def, source: "default", error: `${name}: "off" is not allowed here; give a number ${r.lo}..${r.hi} (default ${r.def} used)` };
    return { value: r.off, source: "off" };
  }
  if (!/^\d+$/.test(s)) return { value: r.def, source: "default", error: `${name}: "${s.slice(0, 40)}" is not a whole number or "off" (default ${r.def} used)` };
  const x = Number(s);
  if (x < r.lo || x > r.hi) return { value: r.def, source: "default", error: `${name}: ${s} is outside ${r.lo}..${r.hi} (default ${r.def} used)` };
  return { value: x, source: "set" };
}

// Canonical text to store in the repo variable: "" (= default, variable deleted), "off", or the number.
export function canonicalRunnerSetting(name, raw, table = RUNNER_SETTINGS) {
  const p = parseRunnerSetting(name, raw, table);
  if (p.error) return { error: p.error };
  const s = raw === undefined || raw === null ? "" : String(raw).trim();
  return { value: s === "" ? "" : p.source === "off" ? "off" : String(p.value) };
}
