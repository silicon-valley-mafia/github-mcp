// Scheduled health check gate (e2e.yml): should today's scheduled run go ahead?
// HEALTH_CHECK_DAYS (repo variable, set on the admin page > Runner settings): every N days (default 7), off = never.
// Manual / dispatched runs always go ahead. Pure decide() is tested in runner/test/health-check-gate.test.mjs.
import { parseRunnerSetting } from "../worker/src/runner-settings.js";

/** -> { run: boolean, reason: string, warning?: string } */
export function decide(event, raw, nowMs = Date.now()) {
  if (event !== "schedule") return { run: true, reason: `${event || "manual"} run: always runs` };
  const p = parseRunnerSetting("HEALTH_CHECK_DAYS", raw);
  const warn = p.error ? { warning: p.error } : {};
  if (!p.value) return { run: false, reason: "HEALTH_CHECK_DAYS is off: no scheduled run", ...warn };
  const day = Math.floor(nowMs / 86400000);
  const left = day % p.value;
  return left === 0
    ? { run: true, reason: `every ${p.value} day(s): today is a check day`, ...warn }
    : { run: false, reason: `every ${p.value} day(s): next check in ${p.value - left} day(s)`, ...warn };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const d = decide(process.env.EVENT, process.env.HEALTH_CHECK_DAYS);
  if (d.warning) console.log(`::warning::${d.warning}`);
  console.log(d.reason);
  if (process.env.GITHUB_OUTPUT) (await import("node:fs")).appendFileSync(process.env.GITHUB_OUTPUT, `run=${d.run}\n`);
  else console.log(`run=${d.run}`);
}
