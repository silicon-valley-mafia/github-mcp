# Log writes: routing, recovery and request budget

Baseline: 9cca0c4095285c3d6b28a7ff0de8aabfb0c691f5. Rates are per active runner unless noted. Empty audit intervals make no commits. Rates below are defaults, not traffic forecasts. A write means one successful publication. Counts exclude discovery, authentication, retries, branch lag, large-blob carrier pushes and reads for reporting. KV puts are not GitHub API calls.

## Inventory

| Producer | Destination | Baseline writes/hour | GitHub requests per publication | Grouped behavior |
|---|---|---:|---:|---|
| `audit.mjs`, `server.mjs` | `AUDIT_LOG_REPO`, `github-mcp-audit/YYYY-MM/YYYY-MM-DD.jsonl` by default | 120 occupied 30 s windows, per day touched | 8 alone, 11 with usage | 60 occupied 60 s windows by default; several days can share a tree. Size, explicit settings and urgent events override. |
| `usage-rollup.mjs` including rate samples and internal API counts | same repo, `github-mcp-usage/YYYY-MM/YYYY-MM-DD.json`, or `.rebuild.json` on an incomplete rollup | 0 independent, 120 updates with busy audit | 3 incremental; not a separate commit | 0 independent, 60 updates in the same example. No extra sampling calls. |
| `live-log.mjs` heartbeat | audit area `heartbeat` and runner console | 12 notes plus startup; 4 in quota saver | 0 incremental in occupied windows; 11 if alone with usage | One note per minute at most, same 5 min sampling cadence, no separate writer. |
| `live-log.mjs` hosted tail | `LOG_KEEP_REPO`, `runner-logs/YYYY-MM/live/run-ID.txt` | 2 plus final stop | 7 | 7 changed; 0 write-path calls on a warm timestamp-only repeat. Default tail 256 KiB. |
| `log-keeper.mjs` finished jobs | logs role, `runner-logs/YYYY-MM/run-ID-job-ID.txt` plus monthly `INDEX.md` | first sweep after 3 min, then 2 sweeps/hour, 0–6 new jobs/sweep | 9/job | One index update per month per group. N small jobs in one month cost N+8; 6 cost 14. Separately: 1 run list/sweep, up to 5 job lists by default, directory listings per destination/month, 1 download/new job. |
| `local.mjs`, `audit-sink.mjs`, `pc-audit-gate.mjs`, `pc-console.mjs`, `journal-github.mjs` | owner-selected repo/file, `runner-logs/YYYY-MM/live/run-local-*.txt`, PC receipt paths | legacy audit 0–120 normal windows, local tail off by default or 2/hour plus stop; PC journal depends on admitted records | file 0; legacy repo 8/11, tail 7 plus privacy/head/ownership checks; PC journal variable tree walks, receipt and checkpoint blobs | Separate PC authentication, acknowledgement, branch ownership and disk-journal protocols remain independent. No hosted credentials or new local sink activation. |
| `housekeeping-backup.mjs`, `housekeeping-archive.mjs` | backup role (`HOUSEKEEPING_BACKUP_REPO` or logs fallback), `actions-runs/OWNER/REPO/STAMP-pN.jsonl`, `actions-logs/OWNER/REPO/MONTH/part-NNNN.{zip,jsonl}` | 0 ordinary hours; weekly Sunday 02:30 UTC when configured, or manual | 7 per metadata part; 9 per archive pair plus 2 read-backs on REST path | Already grouped by part. Do not defer or bypass verification before deletion. |
| Worker `index.js` tool audit | forwarded header or runner `/audit` POST, not KV | load dependent | 0 direct GitHub writes | Ordinary refusals: 20 records or 250 ms with guard. Critical/control codes bypass that wait. No change to tool wire fields. |
| `admin.js`, `admin-events-routes.js`, `admin-events-io.js` | KV `admin`, DO outbox, configured event repo `events/YYYY/Www.jsonl` | 1 KV put per classic admin save, 0 extra for receipts; at most 6 scheduled flushes/hour, 4 weeks/flush, plus manual | 1 GET + 1 Contents PUT/changed week; 3 conflict retries, 20-call flush budget | Immediate control-state receipts stay with the save. Weekly archive remains asynchronous, claimed and guarded; no dependence on a running VM. `events_cfg` is 1 KV put per settings save. |
| `cf-quota.js`, `cron-state.js` | current private logs repo `usage/cloudflare/YYYY-MM-DD.json`, DO diagnostics | up to 2 samples/hour (:05, :35) if enabled | 4 GitHub calls for pointer, repository, current document, PUT; optional 1 previous-day read | Keep independent Worker sampling and unchanged-result gates. Cloudflare queries are not GitHub calls. |
| `extra-tokens.js`, `connect.js` | `extra_tokens_status`, `connect_app_status` in KV | normally 0 identical, up to 60 changes/hour each with healthy 60 s gate | 0; 1 KV put per accepted change | Keep freshness and guard-outage fallback. |
| `admin.js`, `backups.js`, `index.js`, `branch-lock.js` | KV `profiles_snapshot`, `admin_cleanup`, backup state, runner/tool registration and `branch_lock_open` | event-driven, 0 idle writes without pending work; pending cron retry up to 12/hour per 5 min timer | 0 per KV put; 1 workflow dispatch per snapshot attempt | These are control/recovery markers rather than append logs. No new KV writes. |
| `pc-inbox-archive.js`, `pc-audit-inbox.js` | configured archive `pc-inbox/YYYY/MM/DD/STREAM-FIRST-LAST-pNN.jsonl` and manifest | off by default; alarm/manual, soft threshold 750 records or 6291456 bytes | GET/PUT/GET for each new part and manifest, 6 or 9 plus authorization, 40 request cap | Already sealed batches with independent verified acknowledgements. |
| `runner/e2e.sh` and `.github/workflows/e2e*.yml` | `e2e-test:e2e/result.json`, job summaries, platform artifacts | once per executed suite, 0 idle; daily 02:15 UTC gate plus manual | Git push, 0 REST commits for the report; local summaries 0 | CI owns report lifetime, not the runner. Test fixture tool writes are not logging. |

## Hosted journal

`grouped-logs.mjs` uses the existing internal audit/log clients (reserve selection and dedicated audit token override unchanged). A transaction never crosses roles, identities, repositories or branches. The live storage resolver chooses fresh targets; a resolved record carries its repository, ID when available and branch through retries. The keeper still checks historical repositories. The index and rollup are rebuilt from the commit attempt's head. `commitChanges` keeps the existing pacing, conflict retries and non-forced ref publication. For normal small files count 5 fixed calls (ref and commit reads, tree and commit creation, ref update), one parent listing per directory, one blob per file and any content reads.

A cleaned record is written and synced under the data directory `log-journal/<scope>` before its in-memory descriptor is queued. Use a private writable volume, one supervisor per scope. The scope includes run, attempt and destination configuration. Failed groups remain for the timer or same-scope restart. `log_id` is an additive field on hosted JSONL only; replay checks the current raw day before adding usage. An explicit `AUDIT_FLUSH_MS` overrides 60 s. 256 KiB is a trigger on serialized input, not a file limit; a record is indivisible. `AUDIT_FLUSH_AT` and `AUDIT_MAX_BUFFER` trigger early delivery. The keeper also flushes at sweep completion. Critical audit events start a flush without waiting for the timer. Existing network work and rate limits still apply.

Stop, handover through run.sh, SIGINT and SIGTERM use the existing shutdown deadline (20 s default); memory restart allows 5 s. Failed `/audit` journal admission returns 503. If storage fails after tool execution the tool is not replayed; inspect the runner error. A local journal cannot survive destruction of the VM/disk, or automatically migrate into a different run. Do not treat it as an external durable queue. Worker refusal buffering during runner outages remains best effort.

Owner `server_info.audit_log` retains original fields and adds `batches`, `files_per_batch` (mean), `journal_pending`, `skipped` and `api_calls_saved` (estimated avoided transaction calls, not billing telemetry). Run `node --test runner/test/grouped-logs.test.mjs` for a deterministic hour of small files: audit 1320 → 660, keeper 108 → 28, total 1428 → 688. This excludes live tails, discovery, retries and credentials. A quiet deployment or a full queue with many urgent writes has a different rate.

## Failed publication during handover or Stop

The outgoing runner first tries GitHub. `finishLogs` drains alongside the final tail and keeper sweep with delays of 100, 200, 400, 800 and then 1000 ms. After two failed attempts, an unavailable pinned group can move to a newly resolved private repository for that role. The runner reports a warning and requests an admin event. Other groups can proceed. Readers should order records by `at`, not physical line order: priority, retries and handover can reorder lines.

Shutdown reserves up to 3500 ms of `AUDIT_SHUTDOWN_MS` (default 20000 ms) for an authenticated transfer. One KV put stores up to 980000 bytes of complete rows for 604800 seconds (7 days) under `log-rescue:DEPLOYMENT:UUID`, before publishing its index marker. Urgent rows take priority, newest first within each priority. Oversize rows do not prevent smaller rows fitting. Admin events report overflow with up to 1000 dropped IDs in groups of 24. Either slot checks at boot and after 90 and 300 seconds. AUTH_GUARD serializes 240-second claims and verifies the claimant before acknowledgement. Without it, KV listing and isolate-local leases provide only local exclusion. Missing values are skipped; orphan markers older than 120 seconds are cleared. Replay reports invalid or disabled rows, publishes valid rows with `log_id` reconciliation and acknowledges only after success. A hard kill, loss of Worker connectivity, expiry or overflow can still lose data.

Below 10% remaining on the writing identity, the normal interval stretches fourfold with a 60-second floor and 600-second ceiling, without shortening a longer selection. Automatic grouping protects the low-rate window, not urgent events. `server_info.audit_log.settings` shows `configured_seconds`, effective `LOG_FLUSH_SECONDS` and `rate_reset` (epoch ms or null). The runner logs activation and restoration. Both cards warn below 10 seconds, above 600 seconds and when batching is off. `run.sh` does not force AUDIT_FLUSH_MS; saved settings win.

## Admin controls (hosted runner)

Open **Log writes** in classic Settings or **More → Server settings** in `/admin/next`. Save writes one validated snapshot to Worker KV `log_writes_v1` and records an admin event. The existing authenticated token pull carries the settings on startup and subsequent refreshes, with one additional KV read per opted-in poll. No redeploy is needed. A failed pull keeps the previous settings. Worker KV propagation can defer a change to a later poll.

| Environment variable | Default | Allowed | Meaning |
|---|---|---|---|
| LOG_BATCH | on | on/off | Combine compatible journal records. Off publishes each write separately. |
| LOG_FLUSH_SECONDS | 60 | 1–3600 | Seconds between automatic drains. |
| LOG_BATCH_KB | 256 | 1–16384 | Size trigger in 1024-byte units. An indivisible record may exceed it. |
| LOG_BATCH_FILES | 100 | 2–200 | File ceiling including paired indexes and usage. |
| LOG_COALESCE_HEARTBEATS | on | on/off | Keep one heartbeat per minute. |
| LOG_SKIP_IDENTICAL | on | on/off | Avoid unchanged tail and tree publications. |
| LOG_GROUP_KEEPER | on | on/off | Group completed job logs with a shared index. |
| LOG_SHUTDOWN_RETRIES | 20 | 1–100 | Additional drain attempts after the initial flush. |
| LOG_SHUTDOWN_SECONDS | 20 | 1–60 | Retry window bounded by the outer shutdown deadline. |

These process environment values are startup fallbacks. A saved admin snapshot takes precedence, including over `AUDIT_FLUSH_MS`, which otherwise applies when `LOG_FLUSH_SECONDS` is unset. `server_info.audit_log.settings` shows active values. The shared disk journal and immediate critical, security and emergency flushes cannot be disabled by these controls. Existing PC and file sink policies are separate.

Refresh log numbers reads both registered hosted runners without waking them. **Flush now** requires a current admin session and logs the request before contacting the runners. An offline runner is not a confirmed flush. Pending records remain journaled for retry.

### Recovery diagnostics

If marker registration fails after the rescue KV put, the Worker retries the same marker once. A second failure returns HTTP 503 with the marker key. The outgoing runner retries registration only after 100, 250 and 500 ms within its remaining shutdown window. The payload is not written again, an existing claim is not reset, and the local journal stays intact. A persistent outage through the shutdown deadline is still a delivery risk.

Skipped records are reported with up to 24 validated log IDs (including the audit event offset where available). On startup, malformed journal JSON and mismatched record identifiers are renamed in place with a `.quarantine-UUID` suffix and excluded from replay. The runner reports the count and up to 24 record IDs without including payloads or disk paths. Inspect quarantined files privately; valid records continue draining.
