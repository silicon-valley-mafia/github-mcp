import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { BACKSTOP_TITLE, weeklyCompletion, housekeepingWindow } from '../worker/src/housekeeping-week.js';

export async function alreadyCompleted(get, now = new Date()) {
  const window = housekeepingWindow(now);
  const edited = Date.parse((await get('/variables/HOUSEKEEPING_SCHEDULE')).updated_at);
  if (!Number.isFinite(edited)) throw Error('Invalid schedule timestamp');
  const start = Math.max(window.start, edited);
  const created = encodeURIComponent('>=' + new Date(start).toISOString());
  for (let page = 1; page <= 10; page++) {
    const { workflow_runs: runs } = await get(`/workflows/housekeeping.yml/runs?event=workflow_dispatch&status=success&created=${created}&per_page=100&page=${page}`);
    if (!Array.isArray(runs)) throw Error('Invalid housekeeping run listing');
    for (const run of runs) {
      if (run.event !== 'workflow_dispatch' || run.display_title !== BACKSTOP_TITLE ||
          run.status !== 'completed' || run.conclusion !== 'success' || !(Date.parse(run.created_at) >= start && Date.parse(run.created_at) < window.end)) continue;
      const { jobs } = await get(`/runs/${run.id}/attempts/${run.run_attempt}/jobs`);
      if (!Array.isArray(jobs)) throw Error('Invalid housekeeping jobs');
      if (weeklyCompletion(jobs)) return true;
    }
    if (runs.length < 100) return false;
  }
  throw Error('Incomplete housekeeping run listing');
}

// A missed duplicate is safe: the normal cleanup still verifies archives.
// Never log response bodies, variable values or raw transport errors.
export async function preflight(get, now = new Date(), warn = console.warn) {
  try { return await alreadyCompleted(get, now); }
  catch (error) {
    const reason = /^Housekeeping preflight: GitHub answered [0-9]{3}$/.test(error?.message)
      ? error.message : 'Housekeeping preflight failed: unavailable or incomplete evidence';
    warn('::warning::' + reason + '; continuing scheduled cleanup');
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const skip = await preflight(async path => {
    const token = path === '/variables/HOUSEKEEPING_SCHEDULE' ? process.env.SCHEDULE_READER : process.env.GITHUB_TOKEN;
    const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions${path}`, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error(`Housekeeping preflight: GitHub answered ${response.status}`);
    return response.json();
  });
  if (skip) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'Scheduled housekeeping: already completed this week\n');
    appendFileSync(process.env.GITHUB_OUTPUT, 'skip=true\n');
  }
}
