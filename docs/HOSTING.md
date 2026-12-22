# Hosting it yourself (HTTP mode)

### Official backend health and shutdown

The Actions runner checks the official binary PID separately from Node. Every 20 seconds a local `tools/list` probe has a 5-second timeout. `/status` exposes `official_health` with `degraded`, `failures`, `probes` and `restart_requests`. A dead PID or 3 consecutive failed probes triggers independent binary recovery with the last working feature flags, up to 5 restarts per run. Recovery refreshes local discovery without re-registering, replaying calls, or polling the Worker. A confirmed registration recovery clears the dropped flag. Exhausting 5 restarts emits a GitHub Actions error annotation and a job summary before the failed exit. During incomplete discovery the startup script retries only the local list after 1, 2 and 4 seconds; if still degraded it omits the catalog from registration rather than replacing the last complete Worker snapshot.


Background URL jobs contribute to `in_flight` until cleanup. Handover uses the existing 30-second grace and 24 drain checks spaced 5 seconds apart. The final signal drain shares `AUDIT_SHUTDOWN_MS` (default 20,000 ms); cancellation can impose a shorter external deadline. Inspect the destination for any unresolved saves.
### Runner registration limits

`POST /runner/register` authenticates the runner key first. Quick Tunnel and VPC registrations require a JSON object measured on the incoming stream. The Worker environment variable `RUNNER_REGISTER_MAX_BYTES` defaults to 4,194,304 bytes (4 MiB). Set 1–16,777,216 bytes; invalid values use the default. Keep at least twice the measured schema payload available. `run_id` is required: send 1–20 decimal digits as a string; nonnegative safe JSON integers are also accepted. If supplied, `tools` must be an array of at most 512 objects with unique names matching `[A-Za-z0-9_.-]{1,128}`. Oversize bodies return HTTP 413; malformed registrations return HTTP 400 before route testing or state changes. For a Quick Tunnel only, `run.sh` can also send the literal `local` when outside Actions. VPC always requires a numeric ID. Registration is independent of `MCP_MAX_BODY_MB`.

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: running the server on your own machine or container over HTTP, without Cloudflare or GitHub
Actions.

Three ways to run this server:

| Way | Runs on | Reached by | Sign-in | Guide |
|---|---|---|---|---|
| **Hosted** | Cloudflare Worker + GitHub Actions runner (free tiers) | anything on the internet | API key, or OAuth for chat apps | [SETUP.md](SETUP.md), [AUTH.md](AUTH.md) |
| **Local (stdio)** | your computer, started by the client | that one client | none (your token) | [LOCAL.md](LOCAL.md) |
| **Self-hosted (HTTP)** | any machine with Node 20+: VPS, home server, container, PaaS | whoever can reach your HTTPS address | API key (`MCP_KEY`) | this page |

HTTP mode is local mode with a network door: the same tools and settings as [LOCAL.md](LOCAL.md), served at
`POST /mcp` (MCP Streamable HTTP, JSON replies) instead of stdin / stdout. No Cloudflare account, no Actions minutes,
no wake-up delay.

## Start it

```sh
export MCP_GH_PAT=github_pat_...                     # the GitHub token (its rights are the upper limit)
export MCP_KEY=$(openssl rand -hex 24)                # client key(s), comma separated, 16+ characters each
export MCP_HTTP_PORT=8080
node runner/local.mjs
# -> ready on http://127.0.0.1:8080/mcp (HTTP mode, 1 key(s)) ...
```

Windows PowerShell: `$env:MCP_HTTP_PORT="8080"` etc., then `node runner\local.mjs`.

Check: `curl http://127.0.0.1:8080/health` answers `{"ok":true,...,"mode":"local-http"}`. Then from a client call
`server_info`: `http.enabled` is `true`.

## Settings (in addition to LOCAL.md's)

| Variable | Default | What it does |
|---|---|---|
| `MCP_HTTP_PORT` | unset = stdio mode | Port for HTTP mode. `0` = any free port (printed at start). |
| `MCP_KEY` | **required** | Client keys, comma separated, each 16+ characters. Clients send `Authorization: Bearer <key>`. HTTP mode refuses to start without one. One key per client: audit lines show `conn: "http:<11-hex id>"` (the key id is the first 16 hex of the key's SHA-256; the audit log keeps 16 characters of `conn`, so `http:` + its first 11 hex), never the key. |
| `MCP_HTTP_HOST` | `127.0.0.1` | Address to listen on. Keep the default and let an HTTPS proxy on the same machine forward to it. `0.0.0.0` only inside a container or a private network. |
| `QUEUE_SHARE_MAX` | `50` | Worker setting under Admin → Runner settings. Integer 1–100% of pending places per connection, rounded up. Only applies with `QUEUE=on`. |
| `MCP_ALLOWED_ORIGINS` | none | Browser pages allowed to call `/mcp` (a request **with** an `Origin` header is refused otherwise; server-side clients send none). `*` = check off. |
| `MCP_MAX_BODY_MB` | `8` | Largest call accepted (1..100, or `off`). Bigger ones get HTTP 413 before they are read; send big files with `upload_chunk`. |
| `RUN_COMMAND_HTTP` | off | `run_command` ([LOCAL.md](LOCAL.md)) is also off in HTTP mode unless this is `on` **and** `RUN_COMMAND=on`: callers may be on other machines. |

Not here: OAuth sign-in and per-connection permissions (Worker features, [AUTH.md](AUTH.md)). Every key gets the same
tools; the GitHub token and `ALLOWED_OWNERS` are the limits. For a read-only server, give the token read-only rights.

## Put HTTPS in front

Chat apps and other machines need `https://`. Pick one:

- **Caddy** (gets a certificate by itself) - `Caddyfile`:
  ```
  mcp.example.com {
      reverse_proxy 127.0.0.1:8080
  }
  ```
- **nginx**: a normal TLS server block with `location /mcp { proxy_pass http://127.0.0.1:8080; proxy_read_timeout 300s; }`
  and `client_max_body_size` at least `MCP_MAX_BODY_MB`.
- **Cloudflare Tunnel** (no open port, no own domain needed for a quick test):
  `cloudflared tunnel --url http://127.0.0.1:8080` prints an `https://<name>.trycloudflare.com` address.
- **Tailscale**: `tailscale serve 8080` (your tailnet only) or `tailscale funnel 8080` (public).

Then the client address is `https://<your host>/mcp` with header `Authorization: Bearer <key>`.

## Keep it running

- **Linux (systemd)** - `/etc/systemd/system/github-mcp.service`:
  ```ini
  [Unit]
  Description=custom GitHub MCP (HTTP mode)
  After=network-online.target

  [Service]
  WorkingDirectory=/opt/github-mcp
  ExecStart=/usr/bin/node runner/local.mjs
  EnvironmentFile=/etc/github-mcp.env
  Restart=on-failure
  User=github-mcp

  [Install]
  WantedBy=multi-user.target
  ```
  `/etc/github-mcp.env` (mode 600) holds `MCP_GH_PAT=...`, `MCP_KEY=...`, `MCP_HTTP_PORT=8080`.
  `systemctl enable --now github-mcp`; logs: `journalctl -u github-mcp`.
- **Container**: the repository has a ready [`Dockerfile`](../Dockerfile) (node:22-slim + git, runs as the
  unprivileged `node` user, listens on 8080 inside, keeps data in the `/data` volume, has a healthcheck, no secrets
  baked in). Build and run:
  ```sh
  docker build -t github-mcp .
  docker run -d --name github-mcp --init --restart unless-stopped -p 127.0.0.1:8080:8080 \
    -e MCP_GH_PAT=... -e MCP_KEY=... -e ALLOWED_OWNERS=you -v github-mcp-data:/data github-mcp
  ```
  Publish the port only to the proxy (`127.0.0.1:8080`), or pass variables with `--env-file` (mode 600) so they stay
  out of your shell history. `gh` is not in the image (`gh_run` reports it missing); add it in your own layer if needed.
  The workflow "dev: test - container image" (`container.yml`) builds this image on every change and runs the smoke check below against it.
  If Docker Hub refuses the base image (429 rate limit), build from the mirror of the same official image:
  `docker build --build-arg BASE_IMAGE=public.ecr.aws/docker/library/node:22-slim -t github-mcp .` (CI does this
  automatically and also tests the mirror build on every run).
  **Red Hat / OpenShift:** [`Dockerfile.ubi9`](../Dockerfile.ubi9) builds the same server on UBI 9
  (`ubi9/nodejs-22-minimal` + git-core, uid 1001 / group 0, group-writable `/app` and `/data`):
  `docker build -f Dockerfile.ubi9 -t github-mcp:ubi9 .` (or `podman build`); run it like above. The same workflow tests
  both images.
- **PaaS** (Render, Railway, Fly.io ...): start command `node runner/local.mjs`, variables in the dashboard,
  `MCP_HTTP_HOST=0.0.0.0`, `MCP_HTTP_PORT` = the port the platform gives (often `$PORT`). The platform's HTTPS is
  the front. Uploads and git sessions live on its disk until a restart.
- **Windows**: Task Scheduler "At startup" running `node runner\local.mjs` with the variables set for that user, or
  a service wrapper such as NSSM.

Logs go to stderr. `AUDIT_SINK=file` keeps an audit trail on the machine ([LOCAL.md](LOCAL.md)).

## Check a deployment

`scripts/http-smoke.mjs` runs read-only checks against any running server (health, key refused / accepted,
`initialize`, `tools/list`, `server_info` in HTTP mode, no key echoed back):

```sh
SMOKE_KEY=<one of your MCP_KEY values> SMOKE_OWNER=<your owner name> node scripts/http-smoke.mjs https://mcp.example.com
```

It prints `PASS` / `FAIL` per check and exits 1 if anything failed. `SMOKE_OWNER` is optional: it checks that the
public `/health` page does not show that name.

## Security checklist

1. Long random key per client (`openssl rand -hex 24`); remove a key from `MCP_KEY` and restart to cut a client off.
2. Keep `MCP_HTTP_HOST=127.0.0.1` behind a proxy; never expose plain HTTP to the internet.
3. Give `MCP_GH_PAT` only the repositories and permissions the clients need; set `ALLOWED_OWNERS`.
4. Leave `RUN_COMMAND_HTTP` off unless every key holder may run programs on that machine.
5. Watch `server_info` -> `http`: counts of refused keys / origins / oversize calls since start.
6. With `deny_paths` or `write_branches` set, delegated Copilot writes are refused because the agent chooses files and branches. This covers `assign_copilot_to_issue` and `assign_copilot_to_issue_with_intent`, plus `create_pull_request_with_copilot` if exposed by another version. Ordinary review requests are not agent assignments. `github_api` classifies the first REST path segment case-insensitively without changing repository, branch or file names.
7. On the hosted Worker, keep profiles enabled and `STATE` bound for OAuth. Grant reads fail closed. Positive checks can be reused for 5 seconds per instance, plus KV propagation delay. Repeat an explicit `redirect_uri` exactly at code exchange. See [OAuth security and sign-in](AUTH.md).
8. `gh_run` checks file inputs and repository selectors in the Worker and again in the runner. The selected credential is written to a per-call `GH_CONFIG_DIR/hosts.yml` (0600 in a 0700 directory on POSIX), outside the work folder, and removed in `finally`. The `gh` child gets no token in its environment. Restrict access to runner scratch storage, especially on Windows and after an abrupt process termination. Use a dedicated runner account and least-privilege credentials: argument checks and a private work folder are not OS isolation.
9. Keep scratch storage private. At startup the runner sweeps stale Git credential files and `gh` call directories older than 10 minutes. The CLI repeats its directory sweep before each call. Git repeats its credential sweep at session open and before every command. A locked credential file triggers a generic warning, not a failed Git result; a later sweep retries removal. Git uses a 0600 per-command store outside the checkout; the isolated Git user creates its own file from the launcher's stdin. The helper is scoped to the requested HTTPS GitHub repository paths, not a global login. Windows relies on the scratch directory ACL.
10. Git sessions pin the checkout and metadata directory and limit discovery to the session. They reset `safe.directory` exceptions, disable hooks, filesystem monitoring, local file transport and submodule recursion, and ignore submodule worktrees in status and diff. Keep the separate Git user enabled. Guarded pushes use freshly verified remote commit IDs.

## Recent SQLite Durable Object migrations

| Tag | Class | Worker binding |
| --- | --- | --- |
| `v5` | `TimedShadow` | `TIMED_SHADOW` |
| `v6` | `PcHub` | `PC_HUB` |
| `v7` | `PolicyBook` | `POLICY_BOOK` |
| `v8` | `PcAuditInbox` | `PC_INBOX` |

**Forward only:** after deploying `v8`, retain the SQLite migration, binding and class export on rollback. Leave `PC_AUDIT_INBOX` unset until collection and verified archive are available. Deployment passes it only when nonempty. Delivery requires `PC_AUDIT_INBOX=on`, `PC_PROVIDER=on` and audit not off. Otherwise there is no inbox lookup or request. No new public route, KV write or alarm is required.

These migrations are **forward-only**. After deployment, keep the migration history, class exports and bindings when rolling back application logic. Do not deploy an older build that omits an already deployed class. `v7` registers a SQLite class on Workers Free; it does not migrate KV data. The comparison copy is off by default. With `POLICY_COPY=on` and the binding present, the existing 5-minute schedule adds at most 288 KV reads and 288 Book requests per day, plus manual checks. With both switches on, a classic write uses a mode read, start and finish checks around the KV write, and a background observation. A gap adds one KV read. A normal Book write uses 2 Book requests, 2 KV reads and 1 KV write. No Book alarms are scheduled. See [Policy store](ADMIN.md#policy-store).

## PC mode (preview, off by default)

**Tested in workerd.** From the repository root on Linux with Node 22, npm, Bash, curl, setsid and timeout, run `bash worker/test-workerd/pc/run.sh`. Keep port 8798 free. The probe starts Wrangler 4.169.1 locally on loopback with temporary SQLite state and generated credentials. No Cloudflare account or deployed configuration is needed. It checks both real connector transports against a stub runner, including WebSocket wake after idle, replacement (4409), and the first call after disconnect or HTTP lease expiry (`PC_OFFLINE`). Each check prints elapsed milliseconds and cumulative SQL cursor rows written per object instance, not a billing estimate.

Use a separate test Worker. Only the exact Worker setting `PC_PROVIDER=on` selects PC-only routing for the deployment. Leave it unset for normal Actions hosting. There is no automatic cloud fallback. In PC mode the Worker authenticates the MCP client, answers `initialize` locally and sends permitted `tools/list` and `tools/call` requests only to the assigned PC. The preview does not support Actions wake, administrative wake or handover, out-of-band files, tasks, hosted tool discovery wrappers or `full_app`. Do not reuse local session handles across providers. Keep permission profiles enabled and use a dedicated client connection for each PC.

Provision `PC_CONNECTIONS` as a Worker secret containing a JSON object keyed by the connector's `MCP_PC_CONNECTION_ID`. Each value contains `principal` (the existing 16-character lowercase hexadecimal Worker connection ID) and `sha256` (64 lowercase hexadecimal characters, the SHA-256 of the dedicated connector token, UTF-8 without a newline). IDs and token hashes must be unique. Never store the raw token in the Worker. Use a random 32–512 printable ASCII character token without spaces, not a GitHub credential. Use `MCP_PC_TRANSPORT=auto` (default), `ws` or `http`. Auto selects WebSocket when the connector runtime provides it, otherwise HTTPS polling. WebSocket uses one outbound `wss:` connection: `GET /pc/connect` with `Upgrade: websocket`, `Authorization: Bearer <token>` and `X-PC-Connection-ID` matching the registered connection. Never send a token in the URL or subprotocol. An invalid mapping cannot select Actions. See [PC protocol v1](PC-PROTOCOL.md).

On WebSocket, register within 10 seconds before any other frame. Calls are pushed, not polled. The connector sends `{"t":"ping"}` every 30 seconds; the runtime answers `{"t":"pong"}` without waking the object. A liveness alarm checks every 60 seconds while connected. After 90 seconds without a pong the next check expires the socket (4503); reconnect at the next generation. A superseded owner closes with 4409, malformed frames with 4400 and clean unregister with 1000. Send `draining:true` before unregistering. HTTP `POST /pc/connect` remains supported: heartbeats every 15 seconds maintain a 60-second lease and each poll waits up to 20 seconds. Up to 16 calls can be outstanding, with 8 MiB per envelope and 16 MiB total waiting payload. `PC_CALL_TIMEOUT_S` defaults to 60 seconds (5–300). No offline queue or automatic replay. Retired boots are fenced for 30 days. [Troubleshooting](TROUBLESHOOTING.md#pc-provider-preview) explains caller errors.

The `PC_HUB` binding uses a new SQLite Durable Object class (`PcHub`, migration `v6`). No provider requests or heartbeat writes occur by default. Budget shared Free capacity before enabling:

| One continuously connected PC | HTTP long polling | Hibernatable WebSocket |
|---|---|---|
| Idle traffic per day | 4,320 polls + 5,760 heartbeats | 2,880 auto-pongs + 1,440 liveness checks |
| Keepalive application writes per day | 5,760 heartbeat renewals | 0; separately, 1,440 alarm reschedules count as row writes |
| Duration against 13,000 GB-s/day | 86,400 s × 0.128 GB = 11,059.2 GB-s | 0 GB-s while hibernating. At an illustrative 100 ms of active time per alarm: 1,440 × 0.1 s × 0.128 GB = 18.432 GB-s/day. |

The WebSocket example is not a measured bill. Add registration, reconnects, active calls, deadlines and any other non-hibernating time. No periodic alarm runs without a socket or outstanding work. See [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

 To roll back, stop the connector and remove the opt-in; preserve the binding, class export and migration history. Removing the opt-in restores Actions routing for new requests.

## Edge inbox limits (preview)

These integer settings belong to each SQLite store, not to the account or the deployment environment. The private class uses the defaults. Values outside the ranges are rejected; the defaults are also hard ceilings.

| Setting | Minimum | Default and maximum |
| --- | ---: | ---: |
| `records` | 1 | 4,000 waiting records plus 1 reserved gap slot |
| `bytes` | 4,096 | 8,388,608 (8 MiB of UTF-8 bodies including gaps) |
| `softRecords` | 1 | 750 records |
| `softBytes` | 1 | 6,291,456 (6 MiB) |

Soft thresholds report `archive_due` and are capped at the hard settings. There is no daily admission limit. Each RPC counts against shared quotas, including retries. See JOURNAL.md for batching and failure handling.

**Archive quota (optional, SQLite only).** With `PC_INBOX_ARCHIVE` unset, no archive alarm or GitHub traffic is added. No KV, cron or new binding is needed. Each alarm handles one page of at most 128 records and 256 KiB before adding stream IDs. It produces at most 2 parts and 1 manifest. Per target: up to 2 App calls, 1 privacy check and 3 files × 3 calls (lookup, create, read-back). Three App targets use at most 36 subrequests; a guard refuses a 41st. No redirects. Further pages run on later alarms. Alarm scheduling, verification, deletes and retries consume shared Free quotas; this is not an account-wide reservation or a CPU benchmark.

Bodies are limited to 2,048 bytes. Pages hold at most 128 records and 256 KiB. Waking reads metadata and the two sequence endpoints, not all queued bodies. Workers Free quotas are shared across objects. The local PC probe restarts workerd on the same state directory and checks persistence, retry, release and SQL cursor reads with 1,000 waiting records.
## Hosted storage rollover

### Opt-in hosted proof

`ops: storage rollover drill` runs on main by dispatch or at 06:17 UTC on day 1 of each month, only with `STORAGE_DRILL_ENABLED=on`. One Actions job (10 minutes maximum) uses the hosted runner modules and the deployed Worker's runner-key-only `/runner/storage/drill` route. The separate `storage-rollover-drill` WakeLock uses the normal coordinator, without production broadcasts. Only the drill watch forces full at 0 MB. Neither the serving registry nor PC routing changes.

The job writes synthetic markers with the log commit helper, checks a competing claim, exits the leader after the private auto-initialized successor plan is stored, waits 125 seconds for the 120-second lease and starts a fresh process. PASS lines cover variable read-back, follower writes, historical log lookup and archival. Only the latest two numbered repositories stay active; earlier deployment-tagged private repositories are archived, never deleted. See [owner setup](OWNER-SETUP.md#storage-drill) for permissions.

The runner groups `AUDIT_LOG_REPO`, `LOG_KEEP_REPO`, `HOUSEKEEPING_BACKUP_REPO`, `FETCH_URL_REPO` and `PC_INBOX_REPO` by repository, ignoring case. Housekeeping and the PC pointer default to logs. The download default is a repository name under the first allowed owner. Previous destinations are comma-separated, newest first: `AUDIT_LOG_REPOS_OLD` (maximum 5), `LOG_KEEP_REPO_OLD`, `HOUSEKEEPING_BACKUP_REPO_OLD`, `FETCH_URL_REPO_OLD`, `PC_INBOX_REPO_OLD`. Retain read access.

Role-based archive discovery adds up to 3 variable pages of 100 and 1 coordinator read to the 36 publication calls (40 total). Fixed targets and sealed retries skip discovery. Server → Repos can request the same rotation before the full threshold. Commit and failure broadcasts invalidate live runner caches and recheck audit and log privacy immediately. Unreachable runners rely on normal refresh. After rollback, the coordinator remembers possible successor writes as per-role orphan history for monitoring and duplicate checks, not as redirects.

In auto mode the hosted runner uses a dedicated object in the existing WakeLock namespace. One 120-second renewable lease protects the change. The runner tries up to 20 numbered successors, skipping public, internal, archived, disabled, occupied and unwritable repositories. For `reserve` (logs default), rollover checks the pinned App, user PAT and reserve PAT. For `auto` (audit default) and `user`, it checks the user PAT first, then the pinned App and reserve PAT. Unconfigured or switched-off reserves are omitted. `user` can fall back on quota exhaustion. For `auto`, the runner also checks the writer selected by a repository rule or extra-token lookup for the successor. A dedicated `AUDIT_LOG_TOKEN` replaces the audit route. Each role shares one 6.5 s deadline per check. All must pass at selection and again before publication. With PATs alone, the runner skips an unwritable existing candidate or one whose name differs in the role PAT’s response. Any writer failure on a new repository, in an App-configured group or during final verification stops rollover. For PAT-only rotation, an ordinary existing candidate missing the configured audit branch is skipped without creating a branch there. The runner adds a deployment tag to the description of new PAT-only successors and also to new App-path successors when an audit branch is configured for the group. In both cases, a writer failure on the new successor records its name and ID for retry. The next watch cycle checks that successor first. A reusable private repository must contain exactly one README and be at most 64 KiB. New repositories are private with automatic initialization. Only the authenticated runner route can read or advance the registry. Each writer resolves at a group boundary, not halfway through a commit.

Each attempt can create at most one repository. If the remembered successor is missing, renamed, replaced, no longer tagged for this deployment, not private and active, larger than 64 KiB, or does not contain exactly one README, the coordinator drops the retry record. The runner logs the name and reason and resumes normal selection in the same cycle without modifying or deleting the rejected repository. Writer access, quota and availability problems retain the retry record.

The runner shares a cached view for `STORAGE_VIEW_MIN` minutes (default 10). Positive privacy checks are cached separately by repository and credential client. A write error or rotation invalidates the cache. A runner that cannot reach the coordinator uses its last known view or its startup settings and retries discovery after at most 60 seconds. Keep old destinations writable. A manual switch back takes precedence when the source is removed from the role's history. Housekeeping lists each destination's manifests once per month per call for an unchanged destination set.

GitHub variables are separate writes. The Worker retains the previous view through the update and publishes the grouped switch after read-back. Failed writes trigger compensation; an incomplete rollback leaves a plan for the next check. The normal other-slot handover reloads environment values without cancelling running calls. Existing archive groups finish against their pinned repository. Earlier manifest entries still require their matching ZIP. Local durable journals remain bound to their original destinations.

## Cloudflare Free: daily quotas and background inventory

For manual E2E checks, use [hybrid lanes and request budgets](CI.md#e2e-lanes-and-worker-request-budgets) to move eligible reads to the serving runner after [one-time provisioning](CI.md#one-time-provisioning-after-merge). Writes and deletes always use the Worker. Select `worker` for full-path checks. Scheduled smoke, OAuth, protocol and layout remain Worker-only. Missing tunnel access falls back to Worker requests, not skipped tests. Check the run summary for actual spend, including discovery and the audit receipt. `E2E_WORKER_BUDGET` is a post-run assertion, not a daily quota or a stop switch.

Account-wide, **00:00 UTC** reset. Admin → Usage → **Cloudflare daily quota** shows used / limit, percentage and projected end of day (ceiling of usage × 86,400 / elapsed UTC seconds at sample time). These are adaptive analytics estimates, not a billing ledger. The existing Status alerts show 50% and 80% levels by default (table below) based on measured use, not projection. The sampler logs threshold crossings. No new alert transport.

| Resource | Free per UTC day | 50% | 80% |
|---|---:|---:|---:|
| Worker requests | 100,000 | 50,000 | 80,000 |
| KV reads | 100,000 | 50,000 | 80,000 |
| KV writes, deletes and lists, each separately | 1,000 | 500 | 800 |
| Durable Object requests | 100,000 | 50,000 | 80,000 |
| Durable Object SQLite rows read | 5,000,000 | 2,500,000 | 4,000,000 |
| Durable Object SQLite rows written | 100,000 | 50,000 | 80,000 |

### Enable measurement

Deployment uses the existing `CLOUDFLARE_API_TOKEN` when `CF_ANALYTICS_TOKEN` is empty. A dedicated read-only `CF_ANALYTICS_TOKEN` in the `custom-github-mcp` environment is optional, takes precedence and is safer: reusing the deployment credential gives the Worker its broader permissions. The analytics account defaults to `CLOUDFLARE_ACCOUNT_ID`; set `CF_ANALYTICS_ACCOUNT` as a secret or variable to override it (secret first). The deployment target does not change.

Before installing either Worker binding, deploy checks **Account Analytics:Read** with a single `workersInvocationsAdaptive` query for today UTC, limited to 1 row with a 10-second timeout. An empty result for a visible account is valid. On failure, deployment warns and skips both puts without deleting existing bindings or trying a broader credential. Check the selected account, permission and API availability. Removing a dedicated token selects the deployment token on the next successful check; it does not disable monitoring.

`worker/wrangler.toml` has **one** trigger (`*/5 * * * *`). The sampler adds **zero** to the account limit of 5. Deploy reports a read-only account-wide count using the scripts/schedules API or warns if the count cannot be read. Repo configuration alone cannot count unrelated Workers.

With both `CF_ANALYTICS_ACCOUNT` and `CF_ANALYTICS_TOKEN` configured, the existing trigger samples at **:05 and :35 every UTC hour**, without anyone opening admin. The 30-minute cadence and the 60-minute freshness limit are unchanged. Each sample uses one batched GraphQL measurement request and at most one update of the daily file. In the 288-tick simulation with four supported datasets and seven history days to backfill, batching reduces Analytics HTTP requests from **460 to 53 on the first day and 48 per warm UTC day**. Both versions make **48 GitHub PUTs and zero quota KV writes**. The existing diagnostics record and file timestamp suppress duplicate work. A configured token without an account records a setup diagnostic without sampling. The shared 50-subrequest budget takes priority.

The next day's file carries forward history and refreshes yesterday's full UTC window. If that refresh fails, the last good values, original timestamp and script details stay together, with the error and attempt count recorded separately. Each batch can backfill one of the previous 7 complete UTC days. History can be incomplete when retention, permissions or budget prevent access. A 1,000-row result is treated as potentially truncated. The card marks missing measurements with a dash. Workers use workersInvocationsAdaptive by scriptName; KV uses account-wide kvOperationsAdaptiveGroups by actionType.

When no schema is stored, including after a repository or account change, the sampler runs full discovery before measuring (5 extra requests for the supported fixture). If discovery is pending, today's previous Durable Object and SQLite values and script counts are retained while Worker and KV counters refresh. Daily schema renewal shares the measurement requests and keeps the last known shape. An unsupported-query error is retried at the next sample, not cached for 24 hours. The sampler checks durableObjectsInvocationsAdaptiveGroups and durableObjectsPeriodicGroups, supported sums, scriptName and date/time filter pairs. Missing datasets or fields show `unsupported`, not zero. Completed unsupported history is not retried. Other failed historical days have at most 3 attempts per daily file. Where the API lacks a script dimension, only the account total is reported. Shared namespace activity is never assigned to a guessed script.

The existing Worker GitHub identity needs Variables read on the deployment repo and Contents read/write on its same-owner private `LOG_KEEP_REPO`. The live pointer is resolved again before writing `usage/cloudflare/YYYY-MM-DD.json` on the default branch. Each file holds at most 8 daily entries, capped at 300,000 bytes. It is updated in place, not appended per call. No KV counters, new cron, or monitoring-only Actions schedule. Admin and saver reads use a 5-minute isolate cache. The existing runner remains responsible for regular tool rollups.

Under **Server → Cloudflare quota settings**, save `cf_quota_saver` (on/off), `cf_quota_saver_percent` (50–99, default 90) and `cf_quota_alert_percents` (two increasing integer percentages from 1 to 100, default `50,80`). The admin switch wins, including explicit off. Choose **Use repository variable** to inherit `CF_QUOTA_SAVER` (deploy variable changes to apply; **off by default**). Only **Save** writes the settings document and an admin event, plus a snapshot if anything changed. No deploy is needed. Usage shows 8 UTC days from the cron snapshot, not an extra GraphQL query.

When enabled, the saver activates only when today's measured Worker requests reach the configured threshold (default 90,000), with sample age ≤60 minutes. The signal travels on existing authenticated polls. It slows normal replacement checks from 60 to 180 seconds, audit heartbeats from every 5 to every 15 minutes by default, and skips alternate healthy periodic storage checks. Initial checks, explicit checks, pending recovery, warnings, handovers, local supervision, token removals and installation approval polling keep their normal cadence. The runner timer hint expires within 180 seconds or at UTC midnight; the health loop refreshes on its next check. No user tool requests are blocked by saver mode.

### KV get inventory by request (2026-12-21)

Counts are namespace `get` operations, not internal Durable Object (DO) storage reads. Cold means all isolate entries expired, not a missing runner. Warm means the next request in the same isolate, less than 5 seconds from the first lookup. The examples use a seeded classic profile, a static client key, full listing without App commands, a live runner and no faults. `worker/test/kv-read-diet.test.mjs` counts the real fetch path with synthetic KV and a stub runner, draining `waitUntil`. The control clears only the two new projections, retaining the previous settings and runner caches. These are expected counts, not account analytics.

| Request | KV keys (one get each unless stated) | Before cold / warm | After cold / warm |
|---|---|---:|---:|
| `tools/call` forwarded | `settings`, `profiles` (includes policy and code guard), `runner` or `runner_b` | 3 / 1 | 3 / 0 |
| `tools/list`, `github_tools` and prefix find/schema | `settings`, `profiles`, `tools` | 3 / 2 | 3 / 0 |
| `initialize`, including background warm-up | `settings`, `runner` | 2 / 0 | 2 / 0 |
| `ping` | `settings` | 1 / 0 | 1 / 0 |
| Runner replacement poll | formerly detailed health; now `runner` or `runner_b` only | 10 / 9 | 1 / 1 |
| `/runner/tokens`, `/runner/connect` | previously `settings` too; always read `extra_tokens` or `connect_app` | 2 / 1 | 1 / 1 |
| `/runner/tokens/status`, `/runner/connect/status` | previously `settings`; writes existing status on accepted report | 1 / 0 | 0 / 0 |
| `/runner/storage`, `/runner/storage/drill`, `/runner/task` | `settings`; coordination and task store are DO operations | 1 / 0 | 1 / 0 |
| Detailed `/health` without poll header | `settings` overlay plus `runner`, `waking`, `tools`, `settings`, `runner_b`, `waking_b`, `branch_lock_open`, `last_wake`, `last_wake_b` | 10 / 9 | 10 / 9 |

Ten same-isolate calls starting cold inside 5 s: **12 → 3** gets for `tools/call`, **21 → 3** for `tools/list`, **2 → 2** for `initialize`. At one request per second for 10 requests (t=0 through 9 s), profiles refresh once at t=5: calls **12 → 4**, lists **21 → 4**, initialize **2 → 2**. From 5 to under 15 seconds after the initial fill, the first ordinary call or list costs 1 profile get; the next known-ID hit costs 0. Unknown IDs always require a fresh profile get before defaulting. A cold-only workload gets no MCP cache savings. The independent 60-second heartbeat and token poll save **14,400** budgeted gets/day for one continuously occupied slot (21,273 → 6,873 total recurring reads). No new inbound requests or KV writes. Existing runners without `X-Runner-Poll` still get full health; older Workers ignore the header.

**Conditional gets.** Add one `oauth_grant:<gid>` per OAuth grant-existence miss (unchanged 5 s; no new token cache). A profile-disabled owner skips `profiles`; first-time seeding adds a writer read. A refusal before routing skips the runner unless a queued audit needs it. `full_app_cfg` stays fresh on visibility and authorization checks; add one `extra_tokens` when the selected App is enabled. A permitted App call checks again before forwarding, up to 2 of each. Missing catalogs can warm the runner. `wake_runner` forces a slot read. Each fresh wait, forget, restore or settlement check can read its slot once; wake planning can read `waking[_b]`, `last_reg[_b]` and the slot. A failed branch-lock diagnostic may read `branch_lock_open` once. Anonymous health: both slots plus one waking key per absent slot (2–4), cached for 10 s, plus settings.

For routes below add `settings` once on a 30 s miss. Each conditional term is per execution, not a daily total.

- `/runner/register`: 0 without tools, 1 `tools` comparison for A; B checks existence then compares only if empty (1–2). Completed retry in WakeLock: 0. No claim or duplicate plus retry ID: one slot read; repair can add `last_reg[_b]` and `waking[_b]`. `/runner/unregister`: one slot, or one waking marker for a failed start. A storage commit/failure can add both slots for refresh and `admin` for the event.
- Admin: one `admin` session lookup unless served by the locked guard copy. Add 0–1 `runner` for usage/live panels; status adds the 9 detailed-health keys above, `extra_tokens`, `extra_tokens_status`, `profiles`, one `oauth_grant:<gid>` per indexed OAuth row, and `rerun_dropped` on a cold DO marker. Connections use the same profile and grant terms. Suggestions add `tools` and `extra_tokens`; token and Connect views read their config and status pair each; App panel reads `full_app_cfg`. Events use `events_cfg` on queue bootstrap. Settings saves read `settings` and `admin`; snapshot handling can read `profiles_snapshot`. Backup/export reads `profiles`, `settings`, `full_app_cfg`, `extra_tokens`, `connect_app` and `profiles_backups` as applicable. With cold settings, an uncached admin session, a cold runner, no recent guard copies and no OAuth rows or marker migration, budget 3 gets for Usage and 15 for Status. A warm runner and settings reduce those to 1 and 13 respectively. Profile writes, admin edits, imports and restores deliberately bypass hot authorization entries.
- Five-minute cron: `admin`, `admin_cleanup`, `profiles_snapshot`, `oauth_sweep_at` (4); reserve `housekeeping_backstop` and `schedule_backstop:<file>` for `e2e.yml`, `platform-e2e.yml`, `token-expiry.yml` (4). Timed mirror adds `profiles`, `timed_recon_oauth_pending`, `timed_recon_oauth`, `timed_recon_deletes` (4). With one cold settings read this is **13** before conditional work. Event replay adds `admin` every 15 min and `events_cfg` on bootstrap. Cold marker migration can read `rerun_dropped` and `schedule_watch:list`; watch repo and workflow markers are DO-only. OAuth sweep adds `profiles`, indexed grant lookups and fresh profile checks when due; approved-client seeding adds one read per grant scanned. Optional policy copy adds `profiles`; deferred repair adds `policy_registration_cursor`, one get per pending entry plus its referenced grant and writer reads. The quota sampler uses GitHub and DO, not KV.

**Visibility and safety.** Only wrapped classic policy reads with AuthGuard use the **5 s** profile projection. The catalog is only unfiltered tool metadata (30 s); its entries never grant permission. A successful policy transaction immediately replaces the local projection; registration primes the tool hash and an admin save primes runtime settings. A late read cannot replace a newer save. Other guarded isolates refresh on first use at or beyond 5,000 ms for profiles (including confirmed stop and disable) and 30,000 ms for settings and catalog. Hits do not reset these clocks. Each policy miss checks the existing recent guard document (`updated_at`); each settings miss checks `cron-state-v1` for the validated switches saved by the admin (one DO read each; one DO update per settings save). Recent copies bridge KV lag for 120 s. The reader compares raw profile text before parsing, including the guard copy.

**Profile refresh during outages.** If AuthGuard fails or does not respond within 1.5 s (including exhaustion of the free 100K/day DO limit), the Worker uses a fresh KV read for that call only, without caching the policy. The next call retries the guard. Each isolate warns at most once per minute. While the guard is unavailable, KV propagation can delay visibility beyond 5 s. The isolate never accepts a revision older than one already observed or required by the guard. If KV is behind that revision (including profiles over the 1,500,000-byte guard limit), or the policy cannot be validated, MCP returns HTTP 503 with a JSON-RPC error saying “retry shortly”. Emergency stop and connection saves still report an error without a confirmed guard receipt.

Unguarded installations and settings fallback depend on KV propagation. Routed Book writers, locked reads and unguarded profiles use the original fresh path. Authorization, expiry, limits and filtering still run per request. Neither secrets nor grant documents enter these caches. Only catalog metadata uses KV `cacheTtl:30`; a KV edge hit still counts as a get and metadata visibility also depends on propagation. Runner routing retains its existing 15 s generation-aware memo; replacement polls always bypass it.

### Planning inventory (2026-12-21)

Reference model, not a live meter: one continuously occupied slot (24 runner-hours), one watched repo, enabled OAuth with one established idle KV grant, no legacy rows, one timed mirror seed batch, warm markers and a healthy ordinary weekday. No optional Connect, PC, pending grants, retries or user activity. Budget one settings lookup and one cron-state read per settings-dependent invocation even though the 30-second cache can save both. Backstop reads reserve four keys/tick even before due. Count scheduled invocations separately from inbound HTTP, as a conservative allowance. DO means requests, not SQL rows.

| Recurring source per UTC day | Worker | KV reads | KV writes | KV deletes | KV lists | DO requests |
|---|---:|---:|---:|---:|---:|---:|
| `run.sh` authenticated health every 60 s: one uncached slot, formerly 14,400 reads | 1,440 | 1,440 | 0 | 0 | 0 | up to 1,440 |
| `/runner/tokens` every minute: fresh extra tokens only | 1,440 | 1,440 | 0 | 0 | 0 | up to 1,440 |
| `/runner/storage` 10-minute view refresh under sustained writes, including settings | 144 | 144 | 0 | 0 | 0 | 288 |
| Local 20 s status, 10 s memory, 288 audit heartbeats, 48 log tails (storage reads above) | 0 | 0 | 0 | 0 | 0 | 0 |
| Existing 5-minute cron, settings and revision check | 288 | 288 | 0 | 0 | 0 | 288 |
| Admin, cleanup marker and snapshot marker (3/tick) | 0 | 864 | 0 | 0 | 0 | 0 |
| Events due each tick, admin replay read every 15 min | 0 | 96 | 0 | 0 | 0 | 288 |
| Storage recovery inspect | 0 | 0 | 0 | 0 | 0 | 288 |
| OAuth sweep: 288 stamp reads; 4 locked rechecks with lock/unlock, profile guard, profile and KV grant reads, stamp written every 6 h | 0 | 300 | 4 | 0 | 0 | 12 |
| OAuth approved-client seeding: 288 checks, 1 daily list and 1 grant read | 0 | 1 | 0 | 0 | 1 | 288 |
| Timed mirror: profiles + pending + remembered + deletion receipts; active list, seed and note each tick | 0 | 1,152 | 0 | 0 | 0 | 864 |
| Weekly housekeeping and 3 schedule backstops; daily E2E slot | 0 | 1,152 | 1 | 0 | 0 | 0 |
| Rerun-dropped: 288 reads + 144 timed updates in DO | 0 | 0 | 0 | 0 | 0 | 432 |
| Schedule watch list: 288 reads + 144 timed updates in DO | 0 | 0 | 0 | 0 | 0 | 432 |
| Per watched repo: 288 reads + 96 markers + 48 cron-cache reads + 4 cache refreshes in DO | 0 | 0 | 0 | 0 | 0 | 436 |
| `registerDeferred` (writer routing off in this reference) | 0 | 0 | 0 | 0 | 0 | 0 |
| Quota sampler, 48 opportunities inside existing cron, read and record outcome | 0 | 0 | 0 | 0 | 0 | 96 |
| **Planning subtotal** | **3,312** | **6,877** | **5** | **0** | **1** | **up to 6,592** |
| **Sustained saver cadence** | **2,352** | **5,917** | **5** | **0** | **1** | **up to 5,632** |

With quota monitoring configured, a cold narrow health poll and a cold `/runner/tokens` call each add up to 1 cron-state DO read. The 30 s settings cache avoids that read on hits. The worst case adds 2,880 DO requests/day (1,440 + 1,440) to 3,712. At sustained saver cadence it adds 1,920 (480 + 1,440). If the runtime record is missing after deployment, the first cold hint loads `settings` from KV once per isolate and binding, outside the recurring totals. Subsequent misses reuse only the saver fields and still check cron-state for new saves. No manual save is needed.

The five-minute cron checks the OAuth cleanup timestamp before taking the state lock. Only an unambiguously recent stamp skips locking. Due, missing, unreadable, invalid, future or near-boundary stamps still go through the original locked check. Four due sweeps in 288 ticks save 568 DO requests for 4 extra KV reads, with no additional writes. Each extra locked check adds 1 KV read and a lock/unlock pair. No grant, policy or authorization decision is cached by this optimization.

Worker subtotal = 3,024 HTTP + 288 scheduled. Saver rate = 2,064 HTTP + 288 scheduled. These are rates, not a forecast of 24 hours above 90%. Fixed writes fall from 393 to 5 (0.5% of 1,000), saving 388. `AUTH_GUARD` is required: `cron-state-v1` is a separate instance. Rerun and watch-list KV mirrors are written only for changed content, without timestamps; repo, cron and workflow markers are DO-only. Cold loads can read previous KV markers. Without the binding legacy local storage remains in KV.

`POLICY_BOOK` is bound in Wrangler. Repository variables checked 2026-12-21 show `TIMED_SHADOW_MIRROR=on`, neither `POLICY_COPY` nor `POLICY_FOLLOW` set. That is not proof of live bindings or environment overrides. Both policy switches must be on for routed writer recovery. Previously `registerDeferred` cost 288 KV lists/day (28.8% of 1,000) when enabled. Now one generation check/tick and one daily safety scan plus notifications and pending pages: add 289 DO calls, 1 cursor read and 1 list/day when quiet (2 total lists including seeding), plus policy-copy work. One changed generation schedules an extra pass for KV lag. `oauthSweep` lists only with old unindexed OAuth labels: add 4 lists/day for one page. Together with seeding that is 5, or 6 including writer repair. Seeding pages hold 25 grants each.

| Conditional workload (add to subtotal) | Worker | KV reads | KV writes | KV deletes | KV lists | DO requests |
|---|---:|---:|---:|---:|---:|---:|
| Connect approval polling per enabled 24 h | 1,440 | 1,440 | 0 | 0 | 0 | 0 |
| Token or Connect status per accepted changed report | 1 | 0 | **1** | 0 | 0 | 0 |
| Register + unregister per clean lifecycle (plus startup health and repair) | 2 | budget 6 | 2–3 | 2 | 0 | budget 2 |
| Wake per dispatch; handover checks at 3/min while active | 1 | budget 5 | up to 2 | 0 | 0 | budget 2 |
| Storage watch first after 2 min, then 360 min, per uncached check | 1 | 1 | 0 | 0 | 0 | 1 |
| Ordinary tool request, warm to cold; add 2 DO calls on guarded writes | 1 | 0–3 | **0 unconditional** | 0 | 0 | 0–2 |
| Bearer cache miss on existing grant | 0 | 1 | 0 | 0 | 0 | 0 |
| OAuth hourly refresh per active connection (3,600 s lifetime) | 24 | budget 72 | **24** | 0 | 0 | 48 |
| Grant issuance (grant put only; exclude approval and policy changes) | 0 extra | up to 1 | 1 | 0 | 0 | 0 |
| Revoke by access or refresh token, excluding policy updates | 1 | budget 2 | 0 | 1–2 | 0 | 0–1 |
| Extra watched repo, before per-workflow slots | 0 | 0 warm | 0 | 0 | 0 | 436 |
| Admin cleanup or snapshot dispatch failure, each sustained all day | 0 | included | up to 288 each | 0 | 0 | 0 |
| Timed mirror provenance or deletion changes | 0 | included | 0–4/tick on change | 0 | 0–1/tick for one page when candidates exist | 1 per extra batch or observation |
| Task completion and 1-hour cleanup alarm | 1 | 1 | 0 | 0 | 0 | 2 |
| PC provider per continuously active object; inbox watchdog while outstanding | 0 | 0 | 0 | 0 | 0 | 1,440 + 144 watchdog opportunities, plus retries |
| E2E health: 02:15 UTC gate, every 7 days by default, per test day | 27–46 | budget 160 | 0 warm | 0 | 0 | budget 50 |

Weekly platform E2E, housekeeping, monthly drill and manual tests add actual calls, cleanup batches and lifecycle costs; the two Monday backstops add 2 writes. First profile creation, admin saves, failed-open branch locks, pending receipts and storage changes can write; **no KV counter is incremented per ordinary tool call**. Timed mirror compares pending, remembered and deletion documents before writing; an unresolved OAuth candidate may still cause 288 lists/day. SQLite rows are reported separately where supported, not inferred from RPC counts.

**OAuth compatibility and total KV writes:** Grant storage, idle TTL, bearer checks and refresh follow main. There is no grant migration. Each successful refresh writes the grant to KV, including the new rotating hash. A 3,600-second access lifetime at one refresh per hour gives 24 writes per active connection per UTC day. Budget **5 + 24 × N** writes/day before other conditional work, in both normal and saver modes. One continuously active connection: **29**. Five: **125** (12.5% of 1,000). Count actual refreshes if the client refreshes earlier or retries. Existing grants need no re-sign-in.

## Bulk requests and queue budgets

With `QUEUE=on`, the runner gives each connection one eligible call per turn. Writes to the same branch keep arrival order. A busy branch does not block unrelated work. With 100 waiting places and the default 50% share, a connection can wait on 50 places in addition to running calls. The next arrival gets `QUEUE_FULL`; changing the share never evicts accepted calls. Existing disconnect and `QUEUE_MAX_WAIT_MS` timeout rules still apply. The Worker sends the setting alongside the trusted connection ID; a runner without an override uses its local setting or 50%.

For load refusals, honor `Retry-After` even on HTTP 200. The last line of the tool error text is JSON, for example `{"retry_after_s":12}`. Wait that many seconds and reduce parallelism. Estimates use queue depth and recent service time, runner wake timing, or the remaining rate window, rounded up and bounded to 1–120 seconds. Profile synchronization still returns HTTP 503 with “retry shortly” and the policy refresh interval in the header and JSON-RPC `error.data.retry_after_s`. A write with `OUTCOME_UNKNOWN` must be checked before retrying.

Without a wake mark, the Worker uses the last wake duration observed for that runner role in this isolate within the past hour, or 30 seconds if unknown. `IDEMPOTENCY_BUSY` estimates the remaining wait from mean keyed-call duration (initially 5 seconds) minus the oldest active call’s age, with a 1-second minimum.

Admin status reports `worker_in_flight` separately from the runner's `in_flight`. Detailed health and the runner-bound audit summary (not the PC inbox event) include `in_flight`, the number of active tool requests including waiters in **this Worker isolate**, not a fleet total. The gauge adds no KV writes, reads or Durable Object calls. The two-agent test holds 5 slots, submits 200 calls from A then 5 from B, and checks B’s p95 wait within 2 release rounds and the warm storage budget.

Run `node --test worker/test/bulk-budget.test.mjs` from the repository root. This is an in-memory Worker test, not the live `runner/e2e-load.mjs` upload exercise. The limits below are per scenario, **not measured production throughput**. Each request must have one matching JSON-RPC response; a tool call expected to reach the runner must appear exactly once. No failed forward is retried by the Worker. Verify `OUTCOME_UNKNOWN` writes before retrying.

| Scenario | KV get / put / delete | DO requests | Outbound fetches | Extra ceiling |
|---|---:|---:|---:|---|
| 50 warm reads | 0 / 0 / 0 | 0 | 50 | no probes |
| 50 stale reads (+16 s) | 2 / 0 / 0 | 1 | 50 | no probes |
| 50 waiting for startup | 2 / 1 / 0 | 3 | 51 | 1 dispatch |
| 50 in flight, runner dies | 1 / 1 / 1 | 5 | 53 | 2 probes, 1 dispatch |
| 50 in flight, replacement registered | 2 / 1 / 0 | 3 | 52 | 2 probes, 0 dispatches |
| 100 refusals then 1 allowed | 0 / 0 / 0 | 0 | 7 | 6 audit POSTs, 101 events |
| 20 repeated lists | 1 / 0 / 0 | 0 | 0 | 1 result serialization |
| 1 MiB padding | 0 / 0 / 0 | 0 | 1 | no probes |

All rows allow 0 KV lists. `worker/test/bulk-budget.json` also caps elapsed time at 15,000 ms and longest handler at 12,000 ms as hang guards. Handler elapsed time includes waiting; it is not the Free plan's 10 ms CPU measurement. Setup warms settings and profile; startup begins with a known absent runner, uses 40 ms ticks and supplies the registration on poll 2. Stuck-run inspection is disabled in this fixture; production inspection and branch locks have their own costs.

- Concurrent misses in one isolate share a refill per raw KV binding and document generation. A cold burst of 50 calls and 50 lists reads `settings`, `profiles`, `tools` and `runner` once each, with 2 guard checks and 0 KV writes. An admin save or catalog replacement separates later readers from earlier work. Filtering, expiry and authorization still run per request.
- Guarded requests retain each shared refill with `waitUntil` at creation, even without an abort signal. Only parsed values are shared, never streams. After 2 seconds new callers start a separate read. Earlier callers still receive their own validated result, but it cannot overwrite a newer publication. Saves and version changes still invalidate pending reads. Hard deadlines are 5 seconds for profiles, 15 seconds for ordinary runner lookups and 30 seconds for settings and catalog. Without a retaining context, reads stay private.
- On a cold profile miss KV and AuthGuard start together. For a known ID whose projection matches a full guard publication, the next 5-second refill asks AuthGuard to confirm that publication first. Only an exact proof match skips KV. Even two publications in the same millisecond have different proofs. Guard restarts, expired copies (120 seconds), missing IDs, legacy answers and oversized revision markers require KV. A 1.5-second guard outage uses fresh KV, not cached policy. A joined outage seals the group before its fallback read. Revision floors and retryable HTTP 503 still apply.
- Every profile writer (including Book publication and repair) attempts retirement, checks the Stop fence, writes KV and attempts publication. Retirement and publication each wait at most 1.5 seconds. A missing acknowledgement does not block the save. The warning is `guard not confirmed: some isolates may serve the previous profile for up to 120 s`. Admin saves include the warning in the existing admin document; other writers offer it to the event queue. Normal saves cost one additional guard request for classic saves and two for raw Book writes, with no additional KV write.
- If retirement fails but publication reaches the guard, the guard deletes its profiles copy and drops the proof. If neither reaches it, other isolates may still receive matches until the original 120-second deadline. A restart loses the memory-only proof. After a missed write, an explicit guard failure or two consecutive lookup timeouts in one isolate, that isolate's next hot profile lookup rotates the writer ID and drops the proof. Even a single lookup timeout requires fresh KV.
- `worker/test/g6-evidence.test.mjs` measures 20 known-ID calls spaced 5,000 ms apart after priming both stores. With the same live publication: 20 → 0 profile reads, 29 → 9 total KV reads, 23 → 23 DO requests (20 profile checks), 0 KV writes. This is a conditional saving during the guard window, not a daily estimate or a change to the original 200-call cold burst.
- If settings KV fails or times out, the Worker keeps the last known settings for that binding, including admin profile enforcement. A newer guard copy can still win. Failure does not extend the 30-second memo; the next request retries. Deployment defaults apply on outage only when no settings are known.
- Startup shares one fresh lookup per poll interval per isolate, binding and role. Each caller retains its deadline (defaults: 40 seconds, polling every 3 seconds). Forced probes bypass ordinary runner refills. Failure recovery is scoped to a runner generation. A live answer lasts 2 seconds; a recovered incident lasts 15 seconds. Registrations without a generation use independent checks.
- Eligible guarded lists reuse up to 8 serialized results per binding, evicting the least recently used entry. Request IDs are never reused. Catalog identity/hash, profile revision and contents, listing options, origin, protocol, files and a 30-second bucket separate answers. Expiry is checked on every request. Dynamic App access and searches bypass reuse. The 5-second policy refresh, uncached fallback and 503 retry behavior are unchanged.
- A granted wake refreshes the 600-second KV marker used by health and admin. WakeLock keeps the detailed decision instead of a second KV write. Detailed health reads both roles' decisions and considers KV fallback notes for 7 days. Without a working lock, a changed decision can still require a second KV write; identical fallback notes are suppressed within an isolate for 24 hours.
- With AuthGuard, refusal events go by the existing `/audit` POST in groups of 20 or after 250 ms via `waitUntil`. Without it, delivery remains immediate. Failed batches return to the queue. An allowed call carries only the refusals that fit with its own event (40 entries and 12,000 encoded characters); the rest stay queued. No new KV write per call. Delivery is best effort, not a durable exactly-once log: a recycled isolate, a prolonged outage exhausting 4,096 buffered entries (warning logged), or a lost acknowledgement can cause gaps or repeats.

## Hosted write receipts

`WRITE_RECEIPTS` reuses SQLite-backed WakeLock with separate `write:` objects per connection. Only explicit `idempotency_key` writes participate. The Worker issues no MCP session ID. Request IDs and client-supplied session headers are never deduplication keys. Policy, confirmation and full_app owner checks precede admission. Abandoned claims expire after 3 minutes. A dispatched write still waiting after 150 seconds requests a 15-minute hold, as do `OUTCOME_UNKNOWN` and `IDEMPOTENCY_OUTCOME_UNKNOWN`. An observed request abort after dispatch retains a hold with `ctx.waitUntil` until the background operation completes. Other tool and JSON-RPC errors release the claim. The same owner can finish an unresolved row after the original deadline, starting a fresh 15-minute window. Failed finish and hold operations are each retried once, never the write; if both finish attempts fail the Worker requests a hold. Each hold or retry adds one DO request. A bound but unavailable store fails closed at admission; after dispatch a sustained outage or abrupt isolate loss can prevent settlement. Without the binding only the runner cache applies.

The object stores digests, a random attempt identifier, expiry and completion state. For eligible successful hosted writes it also stores the sealed JSON result (UTF-8 length ≤16,384 bytes) in the same row. The Worker uses a separate HKDF purpose on the configured signing root, AES-GCM with a fresh 12-byte IV and 16-byte tag, and binds the result to the connection/key digest, argument fingerprint, attempt and result digest. No plaintext result is sent to the DO. Credential-shaped replies, explicit token output, sensitive tools and unrestricted API/CLI surfaces are digest-only. Rotation, corrupt ciphertext or unavailable key material also degrade to the digest, never re-execution. PC calls and same-generation cache misses retain the existing digest behavior. An expired receipt is not evidence that a write failed.

Storage per successful explicitly keyed write: **one SQLite-backed receipt row**, 2 DO requests (claim + finish), 2 row puts, eventual deletion, and 0 additional Workers KV writes. A duplicate costs 1 DO request. The additional binary field is result bytes + 28 bytes (at most **16,412 bytes**, excluding record/storage overhead). The 53-byte fixture adds 81 bytes. There is no separate payload row or alarm. Cleanup uses the existing alarm and cursor; deletes and alarm scheduling also count as row writes. The 15-minute expiry is logical; physical cleanup remains paged. See [Durable Objects storage pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

`node --test worker/test/write-retries.test.mjs`: 50 writes plus 50 repeats per case. Keyed repeat executions on main → here: isolate restart 0 → 0, handover 50 → 0. Unkeyed repeats intentionally execute 50 → 50 in both cases. Each case used 102 KV reads and zero KV writes with profiles and audit off. Keyed DO requests: 0 → 150 (2 per success, 1 per duplicate). Unkeyed: 0 → 0. A lost response costs only the claim; a release costs 1 request instead of completion.

Cloudflare [Free limits](https://developers.cloudflare.com/durable-objects/platform/pricing/): 100,000 DO requests, 13,000 GB-s, 5 million row reads and 100,000 row writes per day; 5 GB storage. One row per explicit key, written twice on success and eventually deleted. Budget separately for alarms, cursor updates and existing traffic. Cleanup scans at most 128 rows per alarm per active principal. Unlike the 1,000 daily Workers KV writes, this budget supports bursts without eventual-consistency races. A runner-only cache cannot cover crashes or overlapping generations.
