# Runner incidents

## Runner stuck

**Symptoms:** `RUNNER_STARTING` persists, a registered run does not answer, or two runs overlap.

**Check → fix:**

1. Open `/health` and Actions. If sleeping or starting normally, wake once and respect the retry hint.
2. If startup keeps failing, read the newest job's failed step. Check Actions availability, `MCP_GH_PAT` Actions write access, `GH_REPO`, and whether both sides use the same `RUNNER_KEY`.
3. If registered but silent, try **Hand over runner now**. Let the replacement register and the old runner drain. Two runs during handover are expected; don't cancel by age alone.
4. If handover is refused, follow the [next runbook](#handover-refused). Cancel a confirmed stuck run only as a last resort; read the [cancellation effects](../INCIDENT.md#minute-12-contain), then `wake_runner` once when replacement is safe.

**Verify:** Inspect registration and run ID, then make a harmless read. Check the destination before retrying an interrupted write.

## Handover refused

- **Symptoms:** No live runner, a 403/404 from GitHub, or a 10-minute handover throttle.
- **Check:** Read the refusal and inspect Actions for an already-started successor and the registered slot. For 403/404 check `GH_REPO` and the dispatch token's access.
- **Fix:** If throttled, wait for the time in the reply. If no runner is up, use normal wake rather than handover. If dispatch failed, correct the credential or use the manual action shown by admin after checking slot and run identity.
- **Verify:** Verify the replacement serves a harmless call and the old run drains. Do not assume a dispatched job has taken over.
