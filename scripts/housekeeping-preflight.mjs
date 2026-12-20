import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { BACKSTOP_TITLE, weeklyCompletion, weekStartUTC } from '../worker/src/housekeeping-week.js';

export async function alreadyCompleted(get, now = new Date()) {
  const start = weekStartUTC(now);
  const created = encodeURIComponent('>=' + new Date(start).toISOString());
  for (let page = 1; page <= 10; page++) {
    const { workflow_runs: runs } = await get(`/workflows/housekeeping.yml/runs?event=workflow_dispatch&status=success&created=${created}&per_page=100&page=${page}`);
    if (!Array.isArray(runs)) throw Error('Invalid housekeeping run listing');
    for (const run of runs) {
      if (run.event !== 'workflow_dispatch' || run.display_title !== BACKSTOP_TITLE ||
          run.status !== 'completed' || run.conclusion !== 'success' || !(Date.parse(run.created_at) >= start)) continue;
      const { jobs } = await get(`/runs/${run.id}/attempts/${run.run_attempt}/jobs`);
      if (!Array.isArray(jobs)) throw Error('Invalid housekeeping jobs');
      if (weeklyCompletion(jobs)) return true;
    }
    if (runs.length < 100) return false;
  }
  throw Error('Incomplete housekeeping run listing');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const skip = await alreadyCompleted(async path => {
    const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions${path}`, {
      headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }, signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error(`Housekeeping preflight: GitHub answered ${response.status}`);
    return response.json();
  });
  if (skip) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'Scheduled housekeeping: already completed this week\n');
    appendFileSync(process.env.GITHUB_OUTPUT, 'skip=true\n');
  }
}
