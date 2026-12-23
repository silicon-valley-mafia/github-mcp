# Incident: first 5 minutes

**Contain active damage before diagnosing it.** These steps are for the hosted Worker and Actions runner; for a local deployment, stop the service and revoke the affected credential at its issuer.

## Minute 0–1: identify the deployment

Open `https://<worker-host>/health` without a key and check the repository's **Actions** tab for the current **ops: runner (started by the Worker)** run. Health shows registration and startup state, not proof that the runner can execute a call. Record UTC time, run ID and the affected connection ID if known. Never paste credentials into an incident record.

## Minute 1–2: contain

**If admin works**, disable the affected connection or use [Emergency stop](ADMIN.md#emergency-stop). **If it returns 404**, there is no unauthenticated Stop. Pick the narrowest effective path below. Times are planning estimates or code limits, not measured guarantees. Job limits exclude queueing and approvals.

| Path | Needs | Stops | Does NOT stop | Time to effect |
|---|---|---|---|---|
| Actions → **admin: turn admin page ON** → read `admin/PASSCODE.md` in the private config repo → sign in → **Emergency stop** (classic) or **Home → Stop → Stop now** (next) | Workflow dispatch, working Worker and KV, private repo access and the configured login factors. Profile enforcement must be on. | Enabled agent connections, including OAuth. Optional **Lock workflows and guarded code** uses the same profile write. | Turning admin on alone stops nothing. Default Stop leaves the App switch and code lock unchanged. | Plan for a few minutes to enable and sign in (estimate; ON job limit 10 minutes), then the Stop timing below. |
| Remove the exposed entry from the GitHub `MCP_KEY` secret and run **ops: test + deploy Worker** (`deploy.yml`). For direct deployment from `worker/`, use `npx --yes wrangler@4.169.1 secret put MCP_KEY` at the private prompt. | Deployment access and the complete revised key list. Replace a sole compromised key with a fresh private one. Update GitHub even if using Wrangler. | New requests using the removed static key. | Other keys, OAuth grants and dispatched calls. **Apply Worker settings** does not rotate this secret. | When the new Worker secret version is live, not when GitHub is edited. Workflow limits: 20 minutes for test and 15 for deploy. Verify rejection of the old key. |
| Set Actions variable `OAUTH=off`; run **ops: apply Worker settings** (`worker-settings.yml`). | `RUNNER_KEY` and `WORKER_URL`, or `RUNNER_KEY` plus `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for URL discovery. Requires writable settings storage. | New sign-ins and **already-issued OAuth bearers** as soon as the handling isolate sees off. The OAuth gate runs before grant-cache lookup. | Static keys, dispatched work or permanent grant revocation. A still-valid grant may work again after re-enabling. | Job limit 5 minutes. Not instant globally: settings cache 30 seconds; KV propagation or a failed refresh can delay it further. |
| **After blocking new calls**, Actions → affected runner → **Cancel workflow** | Permission to cancel the correct run; check both slots and roles. | That runner's work as its processes exit. | Other runners, a replacement wake, or writes GitHub already accepted. | Ordinary shutdown waits `AUDIT_SHUTDOWN_MS / 1000 + 5` seconds (20 + 5 = 25 seconds by default). **Actions cancellation overrides this**: unregister timeout 3 seconds, then server wait up to 4 seconds after signal handling starts. Neither bounds total Actions latency. |
| **App commands → Switch off now**, or include App commands in Stop | Admin session (enable first if off) and a successful separate KV write. | New agent `full_app` calls once the switch is visible. | Other tools, direct GitHub use, admin command execution or existing requests. | Read per call from KV; allow about 60 seconds for propagation (estimate, not the 5-second profile window). On a partial reply, verify both switches. |
| [Revoke exposed credentials at the issuer](runbooks/credentials.md#secret-leaked-or-rotated) if controls are unavailable | Access to the affected account or App. | Use of the revoked credential once the issuer enforces revocation. | Other identities. Revoking only `MCP_GH_PAT` may also break wake and recovery. | Issuer-dependent; verify denial rather than assuming a deadline. |

Cancellation loses uncommitted uploads and runner-local git/CLI sessions. Final audit messages may not flush. Verify the destination before retrying an unknown-outcome write; do not switch keys or identities to force a retry.

**If a policy write hangs:** Stop shares one 5-second policy-store deadline across all attempts, including retries after a revision conflict. It then uses emergency KV. KV operation and propagation time are separate. After the write, confirmation can add up to 250 ms to the response, not the effect. The store repairs a late overwrite from the confirmed stopped copy when the previous write settles. Verify the live Stop; if KV itself fails, use the independent containment options above. Turning admin off still works but does not stop agent calls.

An abandoned preparation expires after 60 seconds. A dated, unconfirmed intent expires after 10 minutes on recovery if KV is not stopped. Only after ruling out a running Stop, use **Policy store → Compare copies → Clear Stop intent** (classic) or **More → Server settings → Emergency stop scope → Clear Stop intent** (next). The action rechecks both versions and the intent; it never resumes agents.

**Stop timing:** An agent Stop takes effect immediately in the saving Worker isolate and within 5 seconds in other isolates when AuthGuard confirms the save; if the save is unconfirmed an old proof can survive for up to 120 seconds, KV fallback depends on propagation, and calls already dispatched are not cancelled.

## Minute 2–4: choose a runbook

| Symptom | Next step |
|---|---|
| Quota exhausted; Stop cannot be saved | [Contain outside KV](#minute-12-contain), then check [Cloudflare limits](runbooks/platform.md#cloudflare-quota-reached). |
| `RUNNER_STARTING` persists or registration is silent | [Runner stuck](runbooks/runner.md#runner-stuck) |
| Cloudflare error or KV/DO operations fail | [Cloudflare quota reached](runbooks/platform.md#cloudflare-quota-reached) |
| Profile save returns 503 | [Policy store](ADMIN.md#policy-store); reread before repeating |
| Audit or log writes fail | [Log repository full](runbooks/storage.md#log-repository-full) |
| Expiry reminder or GitHub authentication failure | [Token expired](runbooks/credentials.md#token-expired) |
| Unexpected agent activity | [Trace agent misuse](runbooks/access.md#tracing-agent-misuse) |

## Minute 4–5: verify and hold

Confirm the affected connection cannot run a harmless authorized read; check the Stop marker, App switch and code lock in admin when available. Record the outcome and check **Events** and the relevant GitHub destination. Do not assume a lost reply means nothing changed. Leave restrictions in place until the cause is understood; use selective Resume in `/admin/next` if only some connections should return. Do not edit storage pointers by hand, delete the previous log repository, clear policy markers or switch policy writers during triage.
