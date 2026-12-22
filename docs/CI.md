# CI coverage and job time

## E2E lanes and Worker request budgets

Choose **hybrid** (default), **worker** (original full Worker path) or **tunnel** (maximum eligible direct calls, never removes mandatory Worker checks) when dispatching smoke, tools, safety, Git, gh or load. Scheduled smoke and its schedule backstop always use **worker**; the usual 7-day health gate is unchanged. Protocol, OAuth and layout including admin/control always use the Worker.

The table counts outbound requests, not KV or Durable Object operations. These are offline traffic rehearsals, **not live results**. Baseline is Worker-only. Hybrid Worker totals include discovery (twice for tools, once for each other selectable suite) and one audit request. Tunnel MCP totals exclude the matching status probes. Counts assume one warm runner, no retries, default sizes, no stale branches and no missing catalogue batches. The fake replies exercise transport, not GitHub semantics. In particular the matrix stub lacks real catalogue and repository data and does not complete all success branches.

| Suite | Baseline Worker | Hybrid Worker | Tunnel MCP | Worker budget |
|---|---:|---:|---:|---:|
| Smoke | 27 | 28 | 1 | 150 |
| Tools (fixture) | 193 | 110 | 89 | 400 |
| Safety | 14 | 13 | 3 | 150 |
| Git | 77 | 70 | 9 | 150 |
| gh | 23 | 20 | 5 | 150 |
| Load | 67 | 67 | 2 | 150 |
| Protocol | P | P | 0 | 150 |
| OAuth | 17–22 | 17–22 | 0 | 150 |
| Layout | 104 + P + 2B | 104 + P + 2B | 0 | 350 |

Baseline formulas for a completed run (add retries and polls):

- Smoke includes 3 public checks, 4 handshake/list requests, 1 first wake attempt and 19 tool calls. Each further wake attempt adds 1.
- B = ceiling(missing catalogue entries / 20) per suite. Add B to safety, Git and gh; layout combines Git + gh + protocol + 4 health/control requests. For tools the exact baseline is 3 + B + all `call()` invocations, including failed attempts. There are 235 `call()` sites, not a fixed 235 executions: pages, cleanup, conditional features and checks vary. Hybrid adds 3 Worker probes (unauthenticated refusal, prefix, App dry-run).
- Load is 7 + (big MB + 2 if enabled) + (parallel uploads × pieces + 2 if enabled), plus stale branch deletes. Defaults: 24 MB, 8 × 4 pieces.
- P varies: 79 protocol request sites counting each optional path once, including 1 server-info attempt (up to 8), 1 task poll (up to 40), and 1 resource per advertised skill. Subtract absent capabilities and add repeated calls. OAuth is 16 + 1–6 revocation checks.

Set `E2E_WORKER_SAMPLE` to a comma-separated list of extra tool names or a fraction of eligible requests (default `0.1`, deterministic). **All non-reads** stay on the Worker, including uploads. The first eligible read and the prefix, guard, large-reply, identity, wake and protocol probes do too. This is why small or write-heavy runs may not save requests. The matrix also runs isolated Worker policy, audit and 429 retry tests: no live permission changes or forced overload. No suite is filtered by the lane selector.

Discovery requires both the separate `E2E_TUNNEL_KEY` and a static client credential. It refuses during emergency stop, with restricted profiles, or without a single-layout Actions runner. The harness masks each discovered address, checks the serving run, and repeats discovery before exceeding 50 direct calls and after each refusal. A stop sends remaining requests to Worker policy. This is a checkpoint, not instant revocation of in-flight reads. Missing credentials or an unavailable tunnel select Worker fallback. No discovery for full Worker runs.

On VPC, the existing discovery request asks the registered runner over its private binding to open a separate E2E-only Quick Tunnel. Do not switch production transport. The runner checks both credentials (runner and E2E), the test marker and target run ID. No listener or connector starts before a request. Concurrent discoveries share one loopback listener and one pinned cloudflared process. Startup is bounded at 30 seconds; the pair closes on failure, runner shutdown or 20 minutes after readiness. Rechecks do not extend that lifetime. The side listener exposes only marked E2E reads and a minimal run-ID probe, never the main router. The side address is not registered, persisted or logged. Ordinary Quick Tunnel deployments continue to use their existing endpoint.

After discovery, the client allows up to 30 seconds for side readiness, at most 8 status probes and at most 8 seconds per probe. It backs off for 1, 2, 4, then 5 seconds between transient failures (transport errors or HTTP 502, 503, 530). Authentication failures, invalid responses and wrong runner IDs go straight to Worker fallback. The matrix log shows the validated runner ID, probe number and HTTP status or fixed failure category; it never includes raw errors or response bodies. This retry window applies only to readiness, not tool execution.

If the E2E host cannot resolve the discovered side name, the next probe uses Cloudflare DNS over HTTPS (DoH), the same resolver used in the runner's Quick Tunnel self-test. Only the hostname is queried; no tool payload or credentials go to DNS. A successful probe keeps that lookup for reads on the same origin and runner ID. HTTPS still verifies the original hostname. A failed DNS answer cannot redirect credentials to a private address. This is a client-only fallback inside the existing readiness budget; it changes neither production DNS nor the VPC transport.

The side listener also closes after **3 minutes idle**. Only successful readiness probes and reads restart this timer. Emergency Stop contacts both private slots and the registered Quick endpoint. It requires a strictly newer policy to reopen. A policy restriction closes only the matching opener's session; an unrestricted key can open at the same policy time. An unconfirmed policy close is logged without reversing the save. The client queues direct reads above 24 per harness, leaving 8 of 32 connections for probes and turnover.

The runner independently requires `x-mcp-test: 1` and a read classification. It rebuilds requests without caller-supplied policy, workflow, code-guard or dispatch headers. Only a minimal run ID is available from the status probe. No new E2E job receives `RUNNER_KEY`. The reporting step for provisioned hybrid/tunnel jobs sends one Worker receipt with tool counts and the run attempt, never arguments or addresses. Look for **E2E reads** in admin events.

Each job reports actual lane counts, Worker requests, probes and fallback even on failure. `E2E_WORKER_BUDGET` overrides the table. The check fails **after** the suite so cleanup and coverage are not cut short; it is not a hard traffic cap. Counters do not include GitHub API calls made by the runner. Run `node --test worker/test/e2e-lane.test.mjs runner/test/e2e-read.test.mjs` offline.

Worker routing counts separate protocol/auth checks, wrappers and App calls, Git, other restricted calls (including writes and identity overrides), pinned reads, the first eligible read, the configured sample, unavailable tunnel, read replays and Worker-only mode. Discovery reasons and the audit are counted separately from Worker calls. A matched tool error, including an expected GitHub refusal, still triggers fresh Worker discovery. If the private open confirms the same side origin and runner ID, the client can reuse a successful status check for less than 30 seconds from the original probe. This never caches policy or extends that deadline. Periodic checkpoints, changed identities, malformed replies, HTTP and transport failures still require a fresh probe when discovery succeeds.

### Conditional REST reads and March 2025 batches

Run `node --test runner/test/{conditional,g6-load}.test.mjs worker/test/march-batch.test.mjs` offline. With a stable ETag, 20 authenticated reads of a 4,127-byte fixture still make 20 HTTP requests. One full response and 19 validated 304s replace 20 full responses. Modeled primary cost falls from 20 to 1; response body bytes fall from 82,540 to 4,127. This is not a reduction in secondary-limit traffic.

The pooled REST adapter keys validators by the selected credential, URL and representation headers. It keeps only consumed bodies (maximum 512 KiB each, 128 entries, 8 MiB total) in runner memory. No blind hits or stale-on-error. Mutations invalidate the whole pool to cover aliases, different credentials and opaque writes. A 304 crossing a write requires an unconditional GET. This does not intercept GitHub calls inside other servers.

Only explicit `MCP-Protocol-Version: 2025-03-26` supports small read batches on the Actions path. Use 1–4 unique IDs, at most 16,384 input characters, and at most 256 KiB per reply. Use `ping` or direct `get_`, `list_`, `search_`, `read_` tools classified as reads. The Worker preflights the entire array, shares transport authentication, then applies the normal policy, rate and audit checks per member in order. Other versions keep the existing array refusal.

### Runner poll budget (G5)

`node --test worker/test/do-diet.test.mjs` counts Worker-to-object requests, not GitHub or loopback traffic. With Analytics configured and cold full settings, one day of paired health and token polls costs 1,440 requests instead of 2,880 (1,920 at saver cadence before pairing). Separate isolates may save nothing. Only the two quota switches are shared, once across opposite poll types, for less than 30 seconds from lookup start. The Worker still evaluates the current quota sample, reads the role registration and pulls credentials afresh. With Analytics absent both hint paths cost zero.

Separately, 144 cold storage reads cost 144 instead of 288 requests and skip 144 settings KV reads. Mutations still load settings. Neither optimization adds KV writes. These are isolated replay budgets, not additive production savings.

### One-time provisioning after merge

1. On `main`, run `gh workflow run e2e-tunnel-key.yml --ref main` in the repository. This uses the existing App signer (`GH_APP_ID`, `GH_APP_PRIVATE_KEY`, optional `GH_APP_INSTALLATION_ID`). The installation must have repository **Secrets: write**. The workflow requests that permission for this repo only, checks for an existing secret, and otherwise generates 32 random bytes. It does not deploy.
2. If the App lacks permission, a repository administrator can instead create the missing secret directly: `openssl rand -hex 32 | gh secret set E2E_TUNNEL_KEY --repo silicon-valley-mafia/github-mcp`. Do not run that command over an existing secret.
3. After provisioning succeeds, run `gh workflow run deploy.yml --ref main` and wait for secret sync. Let a fresh runner start from `main` before testing. No manual copying of the value is required. Until both ends are configured, use the Worker fallback.

## Baseline — 2026-12-21 UTC, through 20:55:03

This is a partial day. Counts use run creation time; times are summed job **minutes:seconds**, not wall time, paid minutes or OS-weighted billing. Includes operational workflows for context, not as savings targets. The earlier 667-run count preceded this 671-run snapshot.

| Workflow | Event | Runs | Cancelled | Linux | Windows | macOS | Other | Total |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| admin-browser.yml | pull_request | 115 | 82 | 2593:46 | 0:00 | 0:00 | 0:00 | 2593:46 |
| admin-browser.yml | push | 20 | 0 | 1153:40 | 0:00 | 0:00 | 0:00 | 1153:40 |
| container.yml | pull_request | 121 | 59 | 158:01 | 0:00 | 0:00 | 0:00 | 158:01 |
| container.yml | push | 23 | 0 | 38:04 | 0:00 | 0:00 | 0:00 | 38:04 |
| deploy.yml | pull_request | 124 | 1 | 304:44 | 0:00 | 0:00 | 0:00 | 304:44 |
| deploy.yml | push | 23 | 0 | 99:07 | 0:00 | 0:00 | 0:00 | 99:07 |
| e2e-git.yml | workflow_dispatch | 2 | 0 | 1:52 | 0:00 | 0:00 | 0:00 | 1:52 |
| e2e-tools.yml | workflow_dispatch | 4 | 0 | 18:19 | 0:00 | 0:00 | 0:00 | 18:19 |
| e2e.yml | schedule | 1 | 0 | 0:06 | 0:00 | 0:00 | 0:00 | 0:06 |
| e2e.yml | workflow_dispatch | 1 | 0 | 0:05 | 0:00 | 0:00 | 0:00 | 0:05 |
| file-tools-docgen.yml | push | 2 | 0 | 0:18 | 0:00 | 0:00 | 0:00 | 0:18 |
| freeze-oauth-once.yml | push | 2 | 0 | 0:13 | 0:00 | 0:00 | 0:00 | 0:13 |
| local-mode.yml | pull_request | 124 | 73 | 255:11 | 432:51 | 574:37 | 0:00 | 1262:39 |
| local-mode.yml | push | 23 | 1 | 100:00 | 156:11 | 238:45 | 0:00 | 494:56 |
| pc-audit-contract.yml | pull_request | 73 | 38 | 20:28 | 31:19 | 35:21 | 0:00 | 87:08 |
| platform-e2e.yml | schedule | 1 | 0 | 32:00 | 21:52 | 25:14 | 0:00 | 79:06 |
| platform-e2e.yml | workflow_dispatch | 1 | 0 | 26:08 | 21:03 | 24:57 | 0:00 | 72:08 |
| runner.yml | workflow_dispatch | 9 | 0 | 795:06 | 0:00 | 0:00 | 0:00 | 795:06 |
| token-expiry.yml | schedule | 1 | 0 | 0:14 | 0:00 | 0:00 | 0:00 | 0:14 |
| token-expiry.yml | workflow_dispatch | 1 | 0 | 0:09 | 0:00 | 0:00 | 0:00 | 0:09 |
| Total | all | 671 | 254 | 5597:31 | 663:16 | 898:54 | 0:00 | 7159:41 |

Run `node scripts/ci-minutes.mjs 2026-12-21 2026-12-21 OWNER/REPO` with Node 20+ and a read-only Actions `GITHUB_TOKEN` in the environment. Dates are inclusive UTC. One REST call per 100 runs, then one per 100 jobs per run, including prior attempts. Split ranges above 1,000 runs. Optional fourth argument: local JSON array of REST runs with `jobs` arrays, instead of live reads.

This table used snapshot mode: Actions REST run metadata joined by run ID to batched GitHub workflow check timestamps, with OS from matrix names and fixed runner definitions. All 671 run IDs matched. All attempts were queried for the 11 rerun workflows (all local-mode runs); a REST jobs spot check confirmed copied successes. A cancellation counts once per cancelled run; finished job intervals still count. Skip skipped jobs, 21 incomplete records, 15 reversed intervals and 72 repeated name/start/end triples on reruns. Jobs finishing during or after collection can change a later report.

## Which jobs run?

| Workflow | Matching PR | Matching main push | Sunday UTC / full dispatch |
|---|---|---|---|
| deploy | Every non-Markdown change or `docs/ADMIN.md`: existing tests, dry run and workerd | Original push paths, tests and deployment unchanged | No new schedule or inputs |
| local-mode | Runner, Worker source except admin-next, `worker/test/**`, Worker packages, platform scripts or attributes: Ubuntu + Windows, Node 20 and 22; add macOS for platform changes | Ubuntu, Node 22, full test steps | 04:07, all 6 legs |
| pc-audit-contract | Runner, platform changes, Worker index, burst and audit/budget fixtures: Ubuntu + Windows, plus macOS for platform changes | No push trigger | 04:17, all 3 OSes on Node 22 |
| container | Dockerfiles, dockerignore, HTTP smoke script, packages, runner and Worker source except admin-next: all 3 images | node-slim with existing mirror fallback | 04:27, all 3 images |
| admin-browser | Admin UI, admin-next, browser fixtures, admin-next tests, Worker packages, index and admin/OAuth dependencies | browser and click-all (bundle, all) | 04:37, both suites and all 4 click shards |

Every workflow watches its own YAML. Markdown-only PRs skip these workflows except `docs/ADMIN.md`, which the unit gate checks via `admin-events-wire-piece10.test.mjs`. Run `node --test worker/test/ci-admin-paths.test.mjs` to check the browser workflow against transitive admin imports. The existing browser classifier selects next-only for next UI/assets, classic for classic fixtures and both for shared code. Classic PRs keep source and bundle × pages and all. Platform detection uses a NUL-delimited three-dot diff with renames split into old and new paths: `runner/**`, `.gitattributes`, `scripts/git-devnull-probe.mjs`, `scripts/git-user-ci.mjs`, `scripts/e2e-local.mjs`. If the diff fails it keeps macOS.

To force coverage, select **Actions → Run workflow → full: true** (default) on each of the four matrix workflows, or use `gh workflow run local-mode.yml --ref BRANCH -f full=true` and substitute the other workflow filenames. False requests smoke. This does not require dispatching deploy. Sunday coverage is staggered, not a substitute for relevant PR tests.

## Worker admission and key checks (G6 slice 7)

Retryable MCP tool refusals carry `result._meta.retry_after_ms` (an integer from 80% to 120% of the seconds estimate in milliseconds). JSON-RPC errors use `error.data._meta.retry_after_ms`. The existing `Retry-After` header and `retry_after_s` values are unchanged. The Worker preserves a valid runner hint instead of drawing twice. An unknown write outcome is not a retry instruction: verify the destination first.

`node --test worker/test/g6-slice7.test.mjs` holds 150 tool calls and sends 50 more. At or above 150 in flight in this isolate, new tool calls get `QUEUE_FULL (retryable)` before settings, authentication or dispatch. This is a snapshot, not a hard cap: requests already past ingress continue. No action was taken. Retry the same call after `result._meta.retry_after_ms` (base ±20%); the integer `Retry-After` header and `retry_after_s` text remain available. The Worker examines at most a 64 KiB prefix for large requests; when it cannot identify the call it returns HTTP 503 with retry hints in the RPC error data. Control routes are unaffected.

Admissions release on completion or observable request abort. Each gauge sample drops abandoned entries after 300 s by default: configured forward (110 s) + wake (40 s) + 150 s covering branch wait and recovery. Expiry does not cancel work. No request-signal compatibility flag is required.

The test counts SHA-256 operations for bearer matching separately from deriving the connection ID. With K configured keys, expect K+1 on a cold lookup or revision change, then 1 per check. All configured digests are compared. A `full_app` call uses one snapshot unless it waits for wake. After wake it reloads the configuration and refuses Off before dispatch.

## Bulk catalogue, token pacing and uploads (G6 slice 8)

`worker/test/g6-evidence.test.mjs` compares 100 identical list replies in one window and another 100 across 30-second windows. The Worker sorts unfiltered tools including `wake_runner` once per catalogue hash per binding, then filters against current permissions. Unversioned lists are sorted afresh.

`runner/test/g6-pacing.test.mjs` checks the pool with a virtual clock. Each credential normally has six write slots with no fixed spacing. A burst bucket of 20, refilling one per second, applies to PUT repository contents; POST issues, issue comments, pulls, reviews, review comments and replies, releases, milestones, discussions and comments, deployments, check runs, commit comments, gists and gist comments; and GraphQL mutations. Git data (blobs, trees, commits and refs), uploads, edits and deletes need only a slot and can pass a credit-starved request. GET, HEAD, OPTIONS and GraphQL queries bypass the queue.

Forks, repository creation (user, organization and template generation) and reactions also spend content credit. Only a 429 or a confirmed rate-limit 403 on a write triggers strict pacing. A permission 403 with a future reset or a read 403 does not qualify. Wait for Retry-After, an explicit text delay, a future x-ratelimit-reset or a 60-second fallback, then allow one write at a time with 1,000 ms between starts. Five quiet minutes after cooldown restore normal mode. Other credentials proceed independently. Internal logs, audit, handover and housekeeping bypass pacing, including local shutdown sinks. This covers pool traffic, not independent processes, CLI calls or external clients.

The earliest supplied caller or operation deadline wins, without a 110-second ceiling. Background tasks use the 30-minute stale cutoff, not the initial handshake timeout. The 600-second files PUT streams directly to the runner; its subsequent commit is a separate MCP call.

Queued work reserves 250 ms to return a retryable `QUEUE_TIMEOUT` with `retry_after_s` before the caller deadline. A known wait that cannot fit is refused immediately. The pending GitHub write is not sent; verify earlier steps before retrying a multi-step tool. No automatic replay on ambiguous failure.

`runner/e2e-load.mjs` prefers the files extension for BIG: discover, request an upload, stream one PUT, verify size and SHA-256, then commit with the single-use request state. Without support it uses 1 MiB chunks. It never switches to a second write after attempting the upload. PARALLEL still stress-tests `upload_chunk` and `commit_files`; the report identifies the BIG transport.

## Merge safety

On 2026-12-21 main was unprotected: required checks off, no contexts or checks, no applicable branch rules and no repository or inherited rulesets. No protection was changed. Each triggered workflow has a distinct `always()` summary. Classifier failure, cancellation, unexpected skips and failed selected legs do not pass. Intentional matrix omissions create no required leg; the admin summary checks both classification outputs. The deploy test summary covers the test job, not deployment. A workflow excluded by top-level paths cannot emit a summary. Do not require a filtered workflow or individual leg globally; move filtering inside an unfiltered required workflow first if protection changes.

## Estimated gross savings per successful PR update

Sum of omitted job medians from successful PR runs in the snapshot, before classifier and summary overhead, weekly runs and billing adjustments. These are estimates, not measured net savings.

| Example | Jobs avoided | Minutes:seconds |
|---|---|---:|
| Admin UI only | 6 local legs; next tests remain | 15:42 |
| Worker core (`skills.js`, outside admin imports) | 2 local macOS legs plus browser classifier, browser, next and 4 click shards | 67:24.5 |
| Runner only | None before merge; savings come on main | 0:00 |
| Markdown under `worker/` outside source/UI | 6 local legs and unit gate | 19:08 |
| `docs/` Markdown except `ADMIN.md` | Already skipped | 0:00 |

Local medians in seconds (20/22): Ubuntu 98/111, Windows 158/237, macOS 160/178. Browser classifier 3, browser 67, next 218.5, click shards 840, 881, 817 and 880. Unit gate 206. Shared admin dependencies still run browser tests; a Worker-only index change instead avoids the 2 local macOS legs and the 21-second macOS audit leg.
