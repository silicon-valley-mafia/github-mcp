# Platform incidents

## Cloudflare quota reached

- **Symptoms:** Worker requests fail at Cloudflare's edge, admin saves fail, or calls lose storage-backed authorization or admission services.
- **Check:** Compare account-wide Analytics with **Admin → Usage → Cloudflare daily quota**. Free limits per UTC day are 100,000 Worker requests, 100,000 KV reads, 1,000 each for KV writes/deletes/lists, 100,000 DO requests, 5,000,000 DO SQLite rows read and 100,000 written. The reset is 00:00 UTC. A missing sample is not zero. Rule out a per-request CPU limit and GitHub limits separately.
- **Fix:** Pause high-volume clients and optional scheduled tests at the source. If admin remains reachable, use [quota saver](../HOSTING.md#cloudflare-free-daily-quotas-and-background-inventory) to reduce background load; it cannot restore spent quota. Wait for reset or increase capacity. If KV writes are blocked, do not rely on saving Stop; if AuthGuard alone is unavailable, check the unconfirmed save warning. For active damage use [incident containment](../INCIDENT.md).
- **Verify:** Confirm the exhausted operation works again with one safe check. Verify admin state, a harmless authorized read, and a refusal from a disabled test connection before restoring traffic.

## Actions outage

- **Symptoms:** Runner dispatch fails, jobs stay queued, or Actions reports disabled workflows, billing limits, or an outage.
- **Check:** Check GitHub Status, the repository's Actions tab, available minutes, permissions and deployment environment approvals. Check `/health` for registration.
- **Fix:** Keep a healthy registered runner in place; do not cancel it just to test recovery. Runner-dependent calls fail or remain in startup if it goes away. Worker-served health and metadata can still work when their bindings are healthy. Restore Actions or use an independently configured local service; do not redirect sensitive traffic to an unverified endpoint.
- **Verify:** Wake once, wait for a new registered run, then make a harmless read. Verify any interrupted write at its destination before repeating.
