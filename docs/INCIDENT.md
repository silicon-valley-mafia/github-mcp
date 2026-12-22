# Incident: first 5 minutes

**Contain active damage before diagnosing it.** These steps are for the hosted Worker and Actions runner; for a local deployment, stop the service and revoke the affected credential at its issuer.

## Minute 0–1: identify the deployment

Open `https://<worker-host>/health` without a key and check the repository's **Actions** tab for the current **ops: runner (started by the Worker)** run. Health shows registration and startup state, not proof that the runner can execute a call. Record UTC time, run ID and the affected connection ID if known. Never paste credentials into an incident record.

## Minute 1–2: contain

- **Admin available:** disable the affected connection if known. Otherwise use **Emergency stop** in classic or **Home → Stop** in `/admin/next`. Include **App commands** and **Lock workflows and guarded code** when needed; the default stops agents only. Check each requested restriction separately because the App switch is a separate write. See [Stop and Resume](ADMIN.md#emergency-stop).
- **Admin returns 404:** there is no built-in unauthenticated or settings-only Stop. Run **admin: turn admin page ON**, get the new passcode from `admin/PASSCODE.md` in the private config repo, and sign in to Stop. If you already have deployment access and know the compromised static key, remove just that key from `MCP_KEY` in the live Worker and update the GitHub secret so a later deploy cannot restore it. Verify the old key is rejected after deployment; this does not revoke OAuth grants or stop work already sent. If OAuth is involved and the Worker is reachable, use the admin Stop or disable OAuth through Worker settings. If neither control plane is reachable, revoke the affected GitHub credentials at their issuer. Revoking only `MCP_GH_PAT` does not stop other configured identities and can break wake and recovery.
- **In-flight runner work must be interrupted:** cancel the affected run in Actions **after blocking new calls**. Cancellation attempts unregister and bounded shutdown; it is not Stop and callers can wake a replacement. Uncommitted uploads and local git/CLI sessions do not survive; final audit messages may not flush. A GitHub write already sent can still land. Verify the destination before retrying any unknown-outcome write; do not change its key or identity to force a retry.
- **Secret exposed:** [revoke and rotate it](runbooks/credentials.md#secret-leaked-or-rotated). Stop is not revocation.

**Stop timing:** An agent Stop takes effect immediately in the saving Worker isolate and within 5 seconds in other isolates when AuthGuard confirms the save; if the save is unconfirmed an old proof can survive for up to 120 seconds, KV fallback depends on propagation, and calls already dispatched are not cancelled.

## Minute 2–4: choose a runbook

| Symptom | Next step |
|---|---|
| `RUNNER_STARTING` persists or registration is silent | [Runner stuck](runbooks/runner.md#runner-stuck) |
| Cloudflare error or KV/DO operations fail | [Cloudflare quota reached](runbooks/platform.md#cloudflare-quota-reached) |
| Profile save returns 503 | [Policy store](ADMIN.md#policy-store); reread before repeating |
| Audit or log writes fail | [Log repository full](runbooks/storage.md#log-repository-full) |
| Expiry reminder or GitHub authentication failure | [Token expired](runbooks/credentials.md#token-expired) |
| Unexpected agent activity | [Trace agent misuse](runbooks/access.md#tracing-agent-misuse) |

## Minute 4–5: verify and hold

Confirm the affected connection cannot run a harmless authorized read; check the Stop marker, App switch and code lock in admin when available. Record the outcome and check **Events** and the relevant GitHub destination. Do not assume a lost reply means nothing changed. Leave restrictions in place until the cause is understood; use selective Resume in `/admin/next` if only some connections should return. Do not edit storage pointers by hand, delete the previous log repository, clear policy markers or switch policy writers during triage.
