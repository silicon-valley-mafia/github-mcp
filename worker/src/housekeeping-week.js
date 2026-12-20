const DAY = 86400e3;
export const BACKSTOP_TITLE = 'Weekly housekeeping backstop';
export const validReason = /^(log_download|metadata|recheck|artifact_list|artifact_delete|run_delete|log_delete):(http_[45]\d\d|invalid_zip|empty_unconfirmed|transport|timeout|changed|oversize|invalid|incomplete)$/;

// The UTC Monday date uniquely identifies an ISO week across year boundaries.
export function weekStartUTC(now) {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return midnight - ((now.getUTCDay() + 6) % 7) * DAY;
}

// Only the successful attempt's steps are visible to both the Worker and the scheduled preflight.
export function weeklyCompletion(jobs) {
  const prefix = 'Weekly live partial with reasons ';
  for (const job of jobs) {
    if (job.conclusion !== 'success') continue;
    for (const step of job.steps || []) {
      if (step.conclusion !== 'success') continue;
      if (step.name === 'Weekly live complete') return { partial: false };
      if (step.name === prefix.trim()) return { partial: true }; // pre-count workflow
      if (!step.name?.startsWith(prefix)) continue;
      let counts;
      try { counts = JSON.parse(step.name.slice(prefix.length)); } catch { continue; }
      if (counts && Object.keys(counts).length && Object.entries(counts).every(([code, n]) =>
        validReason.test(code) && Number.isSafeInteger(n) && n > 0)) return { partial: true, reason_counts: counts };
    }
  }
  return null;
}
