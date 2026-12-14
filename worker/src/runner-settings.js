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
  HEALTH_CHECK_DAYS: {
    def: 7, lo: 1, hi: 30, off: 0, unit: "days", scope: "workflow",
    help: "Scheduled health check (e2e.yml): every this many days the full end-to-end test runs against the live server; a failure e-mails you like any failed run (1 .. 30; off = no scheduled run, the Run button still works). Read by the workflow at each run: no restart needed.",
  },
};
export const RUNNER_SETTING_NAMES = Object.keys(RUNNER_SETTINGS);
// Rows with scope "worker" are read by the Worker (KV settings, applied at once), not by the runner at its start.
export const WORKER_SCOPED_SETTINGS = RUNNER_SETTING_NAMES.filter((n) => RUNNER_SETTINGS[n].scope === "worker");
// Rows with scope "workflow" are read by a scheduled workflow at each run (not by the runner, not by the Worker).
export const WORKFLOW_SCOPED_SETTINGS = RUNNER_SETTING_NAMES.filter((n) => RUNNER_SETTINGS[n].scope === "workflow");
const OFF_WORDS = /^(off|unlimited|none)$/i;

// -> { value, source: "default" | "set" | "off", error? }. Empty / unset = default (no error).
export function parseRunnerSetting(name, raw) {
  const r = Object.hasOwn(RUNNER_SETTINGS, name) ? RUNNER_SETTINGS[name] : null;
  if (!r) return { value: undefined, source: "default", error: `${name}: not a runner setting` };
  const s = raw === undefined || raw === null ? "" : String(raw).trim();
  if (s === "") return { value: r.def, source: "default" };
  if (OFF_WORDS.test(s)) return { value: r.off, source: "off" };
  if (!/^\d+$/.test(s)) return { value: r.def, source: "default", error: `${name}: "${s.slice(0, 40)}" is not a whole number or "off" (default ${r.def} used)` };
  const x = Number(s);
  if (x < r.lo || x > r.hi) return { value: r.def, source: "default", error: `${name}: ${s} is outside ${r.lo}..${r.hi} (default ${r.def} used)` };
  return { value: x, source: "set" };
}

// Canonical text to store in the repo variable: "" (= default, variable deleted), "off", or the number.
export function canonicalRunnerSetting(name, raw) {
  const p = parseRunnerSetting(name, raw);
  if (p.error) return { error: p.error };
  const s = raw === undefined || raw === null ? "" : String(raw).trim();
  return { value: s === "" ? "" : p.source === "off" ? "off" : String(p.value) };
}
