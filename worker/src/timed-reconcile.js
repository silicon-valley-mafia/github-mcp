// Shared by the shadow store and admin, including for legacy notes without a success timestamp.
export function reconcileOutcome(s) {
  if (s.failed === true) return "failed";
  if (s.partial === true || s.seed_refused !== 0 || s.unsynchronized > 0 || s.stale_grant > 0 || s.skipped > 0
    || ![s.deleted, s.seeded, s.skipped].every(Number.isSafeInteger)
    || (s.gate !== undefined && !["applied", "adopted", "noted", "in_sync", "duplicate", "replay"].includes(s.gate))) return "partial";
  return "success";
}
