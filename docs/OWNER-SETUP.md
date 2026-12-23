# Owner setup — steps only the owner can do

**Every initial `MCP_KEY` entry is seeded as `full` on a fresh deployment's first profile load.** Before sharing, [lower its tier or add a second key after seeding](SETUP.md#6-check-access-before-sharing-a-key). Changing `DEFAULT_TIER` does not narrow seeded profiles.

**What this file is for:** the optional extras after [SETUP.md](SETUP.md): admin page, private repos for the passcode
and the audit log, every optional secret and variable, connection permissions, extra tokens and the runner tunnel.

These steps set values that no agent should choose or ever see. Do them in your own copy (fork or independent copy) of this
repo. Nothing here contains real names, addresses or secrets.

**Where:** your repo → Settings → **Environments → `custom-github-mcp`** for secrets (next to `MCP_KEY`,
`RUNNER_KEY`, `MCP_GH_PAT`, …), and Settings → Secrets and variables → Actions → **Variables** for variables.
After changing a secret or variable, re-run **"ops: test + deploy Worker"** (Actions → Run workflow)
so the Worker picks it up.

## 1. Admin page master password — secret `ADMIN_MASTER_PASSWORD`
- Choose a strong password (5+ random words) and keep it in a password manager.
- The deploy workflow stores it as an encrypted Worker secret; it is never printed or returned by any route.
- Change: update the secret, re-run deploy. Remove the secret to remove it from the Worker.
- What a change affects: only **new** admin logins and **new** OAuth approvals ask for the new password. Nothing
  else uses it: client keys (`MCP_KEY`), signed-in chat apps (OAuth tokens use the configured signing key), the
  runner and every connection's settings keep working. An admin page already open stays logged in until its session
  ends (default 60 minutes, configurable 5–480, capped by auto-off) or you log out. (What DOES sign every app out: changing the signing key; what cuts one agent
  off: removing its key from `MCP_KEY`.)

To enable admin, configure the private repository in section 2, run **ops: test + deploy Worker**, then follow [section 4](#4-turning-the-admin-page-on-and-off) to run **admin: turn admin page ON** and sign in. The [new admin preview](ADMIN.md#new-admin-page-adminnext-in-progress) shares the classic login.

## 2. Private repos for the passcode and the audit log — secrets `AUDIT_LOG_REPO` and `CONFIG_REPO`
- Value: `owner/repo` of a **private** repository. The name is never written in any file or log, so you can switch
  repos by changing the secret.
- Where it is read from: the environment secret first, else a variable of the same name (`scripts/resolve-pointers.sh`).
  The workflow **"setup: private repo pointers (one-time)"** (`repo-pointers.yml`) can set both secrets for you; it
  checks first that the repo is private and readable. Restart the runner after a change.
- `AUDIT_LOG_REPO` has two uses:
  1. **"admin: turn admin page ON"** writes the one-time passcode to `admin/PASSCODE.md` there (this repo is public: run
     logs and summaries are readable by others, so the passcode is never shown in the run). **"admin: turn admin page OFF"**
     deletes the file. **If `CONFIG_REPO` is set, the passcode goes there instead** (written with `CONFIG_TOKEN` when
     that secret is set).
  2. The **audit log**: one JSON line per tool call, appended every 30 s (variable `AUDIT_FLUSH_MS`) while the runner
     is up, to `github-mcp-audit/<YYYY-MM>/<YYYY-MM-DD>.jsonl` (folder: variable `AUDIT_LOG_DIR`; branch: default
     branch, or variable `AUDIT_LOG_BRANCH`).
- Optional `CONFIG_REPO` (secret, private repo): also holds the profiles snapshots and backups (workflows
  **"ops: profiles snapshot"** and **"ops: profiles backups"**; see USAGE.md). Optional secret **`CONFIG_TOKEN`**: a
  narrow fine-grained token with Contents read + write on that repo only; without it `MCP_GH_PAT` is used.
- **Same account as the server token:** `MCP_GH_PAT` needs **Contents: Read and write** on that repo. If you set up a
  reserve GitHub App, give it the same access: audit writes are internal area `audit`, which switches to the reserve
  when the main token runs low (admin page → internal actions, see ADMIN.md).
- **Another account (or an organization):** also add the secret **`AUDIT_LOG_TOKEN`** — a fine-grained token created
  *by that account*, resource owner = that account, **Only select repositories → the log repo**, permission
  **Contents: Read and write** (nothing else). The passcode file and the audit log are then written with this token
  only; `MCP_GH_PAT` never touches the log repo, and `ALLOWED_OWNERS` does not need to include that account (agents
  still cannot reach it through the tools).
  Why a separate token: a fine-grained token can only reach repos of its own resource owner, so `MCP_GH_PAT` cannot
  write to another person's repo even if you are a collaborator there.

## 3. Optional variables
**When a change takes effect.**
- **Worker settings** (`DEFAULT_TIER`, `PROFILES`, `AUDIT`, `MCP_ALLOWED_ORIGINS`, `TOOL_LISTING`, `RUNNER_LAYOUT`,
  `LISTED_TOOLS`, `MCP_MAX_BODY_MB`, `OAUTH`, `RUNNER_STUCK_MIN`): run **"ops: apply Worker settings"** (Actions →
  Run workflow, ~20 s, no redeploy). The Worker uses the new values within about 30 seconds. Deleting a variable and
  running it again returns that setting to its default. Every deploy also re-sends `DEFAULT_TIER`, `PROFILES`, `AUDIT`
  and `MCP_ALLOWED_ORIGINS`; for the others, run "ops: apply Worker settings" after a change.
- **Deploy-time Worker variables** (`ADMIN_LOGIN_MODE`, `OWNER_ALIASES`): re-run **"ops: test + deploy Worker"**.
  `ADMIN_LOGIN_MODE` is also sent by every **ENABLE** run, so re-running ENABLE is enough for it.
- **Runner variables** (everything else in this table): the next runner that starts uses them.

| Variable | Values | Effect |
|---|---|---|
| `ADMIN_LOGIN_MODE` | `both` (default) / `either` | `both`: passcode **and** master password. `either`: one of them. Applied by each ENABLE run (it wins over an earlier page choice). Also changeable on the admin page while it is on (weakening asks for both once). |
| `DEFAULT_TIER` | `read-only` (default) / `read-write` / `full` | Level of a client key that has no settings yet. |
| `PROFILES` | `on` (default) / `off` | `off` = emergency switch: no per-connection limits at all (every key acts as full). |
| `AUDIT` | `on` (default) / `off` | `off` = the Worker sends no audit events. |
| `MCP_ALLOWED_ORIGINS` | origins, comma separated (default: none) / `*` | `/mcp` refuses (403) any request that carries a browser `Origin` header other than the Worker's own, before the key is checked (MCP rule against DNS rebinding / web pages). Server-side clients (Copilot Studio, ChatGPT and Claude connectors, SDKs) send no `Origin` and are not affected. List a browser-based client here, e.g. `http://localhost:6274` for the MCP Inspector; `*` turns the check off. |
| `OAUTH` | `on` / `off` or unset (default off) | OAuth 2.1 sign-in for chat apps that only offer a sign-in button (Claude.ai, ChatGPT, Gemini app, grok.com, Perplexity). The Worker becomes its own authorization server for `/mcp`; approving an app needs `ADMIN_MASTER_PASSWORD`; every sign-in is a new **read-only** connection. The API-key header keeps working. Off = OAuth addresses answer 404 and existing sign-ins stop at once. Details: [AUTH.md](AUTH.md#chat-apps-oauth-sign-in-oauthon-todo-6-76-a1). Live check: workflow **"dev: test - OAuth sign-in"** (`e2e-oauth.yml`). |
| `TOOL_LISTING` | `prefix` (default) / `compact` / `full` | How `tools/list` shows the tools: `prefix` = a small core plus the `github` tool that reaches every other tool; `compact` = a core of at most 40 tools + `github_tools` / `github_call`; `full` = every tool. The per-connection "listing" column on the admin page wins. Every tool stays callable by its own name in every mode. See "Prefix listing" in USAGE.md. |
| `LISTED_TOOLS` | comma list of tool names / `none` / unset | `prefix` mode only: extra tools listed directly next to the core (`worker/src/listing.js`, at most 40). Unset = the built-in extras (`delete_repository`, `update_repository`, `issue_dependencies`, `sub_issues`, `actions_cleanup`, `read_file_padded`); `none` = no extras. Also on the admin page ("Tools listed directly"). For ChatGPT add `search,fetch`. |
| `RUNNER_LAYOUT` | `single` (default) / `split` | `split` = two runners: runner A (official tools + our file tools) and runner B (`github_api`, git sessions, `gh_run`; started only when one of those is called). Runner B uses the secret `MCP_GH_PAT_B` if set (else `MCP_GH_PAT`). See "Runner layout" in USAGE.md. |
| `RUNNER_STUCK_MIN` | `2`..`60` (10), or `off` | When no runner answers, a runner run still "in progress" for longer than this is treated as dead: the Worker cancels it and starts a new runner on the free slot (work item #194, runner recovery). `off` = no check. Also on the admin page → Runner settings. |
| `OWNER_ALIASES` | `old=new` pairs, comma or space separated / unset | For an account that was **renamed**: calls that name the old owner are mapped to the new one before permissions, audit and forwarding (otherwise they are refused with `owner "old" is not allowed`). Deploy-time: re-run the deploy workflow. |
| `STRICT_ARGS` | `all` (default) / `own` / `off` | Unknown tool arguments are refused (nothing done) with a message that lists the real ones. `all` = our tools and official tools; `own` = our tools only; `off` = no check. |
| `QUEUE` | `on` / `off` (default) | Optional call queue on the runner (work item #77). A manual runner start can also set it for that run only. With `on`: `QUEUE_CONCURRENCY` (1..64, default 4) calls at once, `QUEUE_MAX_PENDING` (0..10000, default 100) may wait (more = `QUEUE_FULL`), `QUEUE_MAX_WAIT_MS` (100..105000, default 60000) longest wait (`QUEUE_TIMEOUT`). |
| `BRANCH_LOCK` | on (default) / `off` | One writer per branch: writes to the same branch run one after the other (at most `QUEUE_MAX_WAIT_MS`). Reads, other branches and writes without a branch never wait. See USAGE.md. |
| `OUTPUT_MAX_CHARS` | `10000` .. `2000000` (default `100000`), or `off` | Reply budget per tool call (runner 0.9.0). A bigger reply is trimmed honestly: the biggest list is shortened (JSON stays valid) or a long text/log keeps its head and tail, and a note says what was cut and how to page for the rest. Exact-bytes tools (`read_file_any_size`, `read_blob`, `read_file_padded`) are never trimmed. Takes effect on the next runner start. |
| `AUTO_PAGING_MS` | `5000` .. `110000` (default `40000`) | Time budget for one `all_pages` call (runner 0.9.2): paging stops between pages when it runs out and the reply says where to continue. Keep it under your client's tool timeout (ChatGPT ~60 s, Copilot Studio 120 s). Takes effect on the next runner start. |
| `DEFAULT_VERBOSITY` | `full` (default) / `lean` / `minimal` | Detail level for official / hosted tool replies when a call does not pass `verbosity` (runner 0.9.4; docs/USAGE.md). `lean` cut a pull request object by more than 70% in the tests (mostly link keys and repeated user / repository objects). Invalid = `full`. Takes effect on the next runner start. |
| `REDACT_PATTERNS` | `logs` (default) / `on` / `off` | Secret redaction in tool replies (runner 0.31.0). This server's OWN secrets (its GitHub tokens, RUNNER_KEY, audit / config / Cloudflare tokens, App key) are always replaced by `[redacted: server secret]` in every reply. This setting adds well-known secret SHAPES (GitHub tokens, AWS key ids, PEM private keys, Slack / Google / OpenAI-style keys): `logs` = only in log tools (get_job_logs, wait_for_checks, gh_run), `on` = every reply except exact-content reads/writes (a placeholder inside a file read could be written back into the file), `off` = own secrets only. Counts in `server_info.redaction`. Invalid = `logs`. Takes effect on the next runner start. |
| `IFC_LABELS` | `on` (default) / `off` | Information-flow labels on tool results (runner 0.32.0): `result._meta.ifc = {integrity: trusted\|untrusted, confidentiality: public\|private}`, the official server's schema. Official and hosted tools are labelled by the official server (feature `ifc_labels`); our own tools by `runner/ifc.mjs` with the same policy (public repo content = untrusted, private repo = trusted, confidentiality from the repository's visibility, cached 10 min). A missing label means unknown. Clients without an IFC engine ignore `_meta`. `off` = no labels anywhere. Takes effect on the next runner start. |
| `API_GRAPHQL_WRITES` | `on` / unset (default off) | `github_api` (runner 0.10.0): GraphQL **mutations** are refused unless this is `on`, because the owner they touch can't be checked against `ALLOWED_OWNERS` (REST paths are checked). Queries always work. Per-connection permissions still apply (a mutation is a write). Takes effect on the next runner start. |
| `GIT_FORCE_PUSH` | `on` / unset (default off) | Git sessions (runner 0.11.0): `git_push` with `force_with_lease` (history rewrite) is refused unless this is `on`; the connection also needs `full`. Plain `--force` is never used. |
| `GIT_MAX_SESSIONS` / `GIT_SESSION_IDLE_MS` / `GIT_SESSION_MAX_MB` | `1`..`20` (8) / `60000`..`21600000` (900000) / `50`..`10000` (2000) | Git session limits per runner: open sessions, idle time before a session is deleted, disk per session. Invalid = default. Next runner start. |
| `UPLOAD_IDLE_MS` / `UPLOAD_MAX_OPEN` / `UPLOAD_MAX_TOTAL_MB` / `UPLOAD_MIN_FREE_MB` | `60000`..`604800000` (3600000) / `1`..`1000000` (50) / `50`..`10000000` (2000) / `0`..`1000000` (256); each also `off` = no limit | `upload_chunk` store (runner 0.16.1): an upload not written or read for this long is deleted (checked every 5 min); most uploads kept at once; MB of all uploads together; MB of runner disk that must stay free (`off`/`0` = none, the disk may fill). One pool for the whole runner. A piece over a limit is refused before it is stored. Change them on the **admin page → Runner settings**, here as repo variables, or by an LLM (`gh_run` → `gh variable set UPLOAD_MAX_OPEN --body 500`). Invalid = default, listed in `server_info` → `uploads.config_warnings` (the admin page refuses invalid values). Applied at the next runner start. See "Uploading more" in USAGE.md. |
| `MEM_REFUSE_PCT` / `MEM_RESTART_PCT` | `30`..`99` (85) / `30`..`99` (92); each also `off` | Memory guard (runner 0.17.0): above the first, new tool calls are refused (retryable, nothing done); above the second with no call running, the runner server restarts itself (tunnel and uploads stay). Admin page → Runner settings, repo variable, or `gh variable set`. Next runner start. See "Memory guard" in USAGE.md. |
| `SIGNING_KEY_MODE` | `runner_key` (default) or `separate` | Worker deployment variable. Switching signs every OAuth app out once. See [rollout and sign-in impact](AUTH.md#optional-worker-only-signing-key). |
| `MCP_SIGNING_KEY` | optional secret; at least 16 characters | Independent Worker-only secret required for `separate`. Never put it in a variable or runner configuration. |
| `CF_ANALYTICS_TOKEN` | optional deployment environment secret | Takes precedence over `CLOUDFLARE_API_TOKEN`. A dedicated read-only token is safer because the fallback gives the Worker deployment privileges. Requires Account Analytics:Read. A failed preflight warns and skips both analytics bindings without failing deploy. See [Cloudflare Free inventory](HOSTING.md#cloudflare-free-daily-quotas-and-background-inventory). |
| `CF_ANALYTICS_ACCOUNT` | optional secret or variable | Analytics account ID: secret first, then variable, otherwise `CLOUDFLARE_ACCOUNT_ID`. Independent of token selection. |
| `CF_QUOTA_SAVER` | `off` (default) or `on` | Deploy to change the fallback. The admin setting under Server → Cloudflare quota settings wins, including explicit off. Default threshold: 90% (90,000 Worker requests in the current UTC day), adjustable from 50% to 99%. Does not change client permissions. |
| `RUNNER_MCP_MAX_BYTES` | `1`..`67108864` (automatic if unset or invalid) | Optional runner POST `/mcp` override in bytes. Otherwise `runner.yml` passes `MCP_MAX_BODY_MB` at startup: the runner uses the larger of 8 MiB and the Worker limit plus 1 MiB. Worker `off` disables the automatic runner cap. An explicit override wins even when the Worker is off. Oversized declared or streamed bodies get HTTP 413. File routes are independent. |
| `RUNNER_REGISTER_MAX_BYTES` | `1`..`16777216` (`4194304`) | Worker environment binding in bytes for `/runner/register` only. Defaults to 4 MiB if unset or invalid. Allow room for all tools and their schemas. |
| `MCP_MAX_BODY_MB` | `1`..`100` (2), or `off` | Largest MCP call the Worker accepts (Worker 0.8.0, work item #79 part 4: request size limit); bigger calls get `REQUEST_TOO_LARGE` before they are read. A Worker setting: admin page → Runner settings (Worker applies at once) or variable + workflow "Worker settings". Restart the runner after saving to synchronize its cap. Until then, or with a smaller explicit override, the runner can reject calls accepted by the Worker. For example, 12 MiB at the Worker gives 13 MiB automatically at the next runner start. Free plan: keep 2–4 (10 ms CPU per request). See "Request size limit" in USAGE.md. |
| `MAX_MINUTES` / `HANDOVER_MINUTES` | `20`..`345` (345) / `3`..`120` (15), or `off` | Runner lifetime and hand-over (runner 0.19.0, work item #79: long sessions): a busy runner starts its successor `HANDOVER_MINUTES` before `MAX_MINUTES` and stops once it took over. Admin page → Runner settings. See "Long sessions" in USAGE.md. |
| `TOKEN_RESERVE_SWITCH_AT` | `0`..`4999` (100), or `off` | Reserve token (runner 0.18.0, work item #103: reserve token): switch to the reserve when the main token has this many calls left this hour. Admin page → Runner settings. See "Reserve token" in USAGE.md and the GitHub App recipe below. |
| `HEALTH_CHECK_DAYS` | `1`..`30` (7), or `off` | Scheduled health check (2026-12-14): `e2e.yml` is scheduled daily at 02:15 UTC and runs the full end-to-end test every this many days (a failed run e-mails you like any failed workflow). `off` = no scheduled run; manual and dispatched runs always work. Admin page → Runner settings (read by the workflow at each run, no restart). GitHub's own schedule is unreliable here (2026-12-14: none of e2e / platform-e2e / token-expiry started), so the Worker's 5-minute cron starts each of them one hour after its slot if no run exists yet (`worker/src/schedule-backstop.js`); off: Worker variable `SCHEDULE_BACKSTOP=off`, or `SCHEDULE_BACKSTOP_SKIP="platform-e2e.yml"` for some. The admin page's alerts show a warning while the latest run of any of these (or `housekeeping.yml`) ended `failure`, `timed_out` or `startup_failure`, with a link to the run; it goes when a run passes (`cancelled` is not shown: mostly GitHub having no free macOS runner; a run GitHub marks `failure` only because some jobs never got a runner is shown as an info line asking for "Re-run failed jobs", not as a warning). Off: Worker variable `SCHEDULED_ALERTS=off`. |
| `SCHEDULE_WATCH_REPOS` | `owner/repo` list (comma or space), max 5 / unset | Schedule watch (2026-12-14) for **other** repositories: GitHub's `schedule` trigger is best effort and can skip slots for hours. For each listed repository the Worker's 5-minute cron reads the active workflows' `cron:` lines (UTC; cached 6 h), and every 30 min checks the latest slot that is at least 30 min old: no run since then (any event) -> it starts the workflow on the default branch with `MCP_GH_PAT` (the run's actor is that token's account) and `as_schedule=true`. **Only workflows that declare a `workflow_dispatch` input `as_schedule` are started** - that input is the workflow's promise to behave like its scheduled run (e.g. `EVENT: ${{ inputs.as_schedule == 'true' && 'schedule' \|\| github.event_name }}`); schedules with `timezone:` are skipped. One start per slot. Admin page -> Repos -> Schedule watch (empty = off; the Worker sees a change within ~10 min). Emergency off: Worker variable `SCHEDULE_WATCH=off`. Code: `worker/src/schedule-watch.js`. |
| `RERUN_DROPPED` (Worker variable) | `on` (default) / `off` | Dropped-job re-run (2026-12-15): GitHub sometimes drops queued jobs it found no runner for (mostly macOS: annotation "The job was not acquired by Runner of type hosted even after multiple attempts"), and marks the run `failure`. The Worker's cron (every `RERUN_DROPPED_MINUTES`, 5..60, default 10) looks at the runs of the last `RERUN_DROPPED_HOURS` (1..48, default 12) and re-runs such jobs with `MCP_GH_PAT` ("Re-run failed jobs"), also when nobody is watching. Only when **every** job that did not pass was cancelled before any step ran without a runner (a run with one real failure, or one someone cancelled / a newer push replaced, is never re-run), only the newest run per workflow + branch, only while its commit is still the branch head (and, for a pull request, the PR is open), at most `RERUN_DROPPED_MAX` (1..5, default 3) re-runs per run, 5 per check. Repositories: `RERUN_DROPPED_REPOS` (`owner/repo` list, max 10; default: this deployment's `GH_REPO`). Code: `worker/src/rerun-dropped.js`; the last check and the last 30 re-runs are kept in the Worker's state under `rerun_dropped`. Admin page → Status alerts: a warning when the last check had errors or no check ran for 2× the interval + 10 min; info lines for re-runs in the last 24 h and for runs it gave up on (limit reached); `/admin/api/status` returns the state as `rerun_dropped`. |
| `GH_APP_ID` / `GH_APP_INSTALLATION_ID` (variables), `GH_APP_PRIVATE_KEY` (secret) | app id / installation id (optional) / the whole `.pem` text | GitHub App reserve token — its own pool of at least 5,000 calls/hour (more with many repositories, at most 12,500). `GH_APP_ID` may also be a secret. Recipe below the table. |
| `MCP_GH_PAT_B` (secret) | fine-grained token of the same or another account | Two uses: the token of runner B in the `split` layout, and a reserve PAT next to (or instead of) the App (checked at start: a token of the same account is not used as reserve; `server_info` says why). See "Reserve token" in USAGE.md. |
| `GH_APP_ACCOUNT` (optional runner variable) | Installation account login | Display fallback for a pinned `GH_APP_INSTALLATION_ID` when existing responses do not include the owner. Never used for routing or authorization. |
| `GH_CONNECT_APP_ID` (variable or secret), `GH_CONNECT_APP_PRIVATE_KEY` (secret) | app id / the whole `.pem` text | Connect App. `server_info.rate` reports installations separately, including pending and suspended accounts. See "Connect App" below. |
| `EXTRA_GH_PATS` (secret) | lines `name=token[,mine\|this]` | Extra PATs of other accounts. See "Extra GitHub tokens" below. |
| `AUDIT_FLUSH_MS` | `5000` .. `3600000` (default `30000`) | How often the runner writes audit events (one commit per write while busy). E.g. `300000` = every 5 min = less history noise, but up to 5 min of events lost if the runner is killed. Invalid = default. |
| `AUDIT_LOG_DIR` | folder (default `github-mcp-audit`) | Folder inside the log repo. Plain relative path only; invalid = default. |
| `USAGE_ROLLUP` | `on` (default) / `off` | Usage summaries (work item #160): with every audit write, also update the day's usage summary `<USAGE_DIR>/<yyyy-mm>/<yyyy-mm-dd>.json` in the same commit (counts per hour, tool, connection and token source; per repo; 20 slowest calls - no paths or arguments; a few KB per day). Rebuild a day from its raw log with `node scripts/usage-rollup.mjs <day>.jsonl <out>.json`. |
| `LOG_KEEP_REPO` | `owner/repo` / unset = off | Log keeper (work item #172 b): the runner copies the job logs of its own finished runs, byte-exact, to `runner-logs/<yyyy-mm>/run-<run_id>-job-<job_id>.txt` in this repository (first sweep 3 min after start, then every `LOG_KEEP_EVERY_MIN` = 5..720, default 30 min; newest `LOG_KEEP_RECENT` = 1..30, default 5 finished runs; at most 6 copies per sweep. The first-sweep delay and the per-sweep cap are fixed: `runner.yml` does not pass `LOG_KEEP_FIRST_MIN` / `LOG_KEEP_MAX_PER_SWEEP`). A file already there is not copied again, so two runners during a hand-over are harmless. Runs as internal area `logs` (default the reserve App, which needs Contents write on that repository and Actions read here). Keeps logs past GitHub's log retention for later bug hunting; `/status` and `server_info` show `log_keeper` counts. Use a private repository: job logs name repositories and tools. |
| `STORAGE_WARN_MB` / `STORAGE_FULL_MB` | MB (defaults `800` / `1000`) | Hosted runners check all distinct current and historical storage repositories after 2 minutes and every `STORAGE_EVERY_MIN` (default 360, range 30..1440). Only current destinations rotate. `STORAGE_WATCH=off` disables monitoring and automatic rollover. |
| `STORAGE_ROLLOVER` | `auto` (default), `warn`, `off` | Auto requires the deployment PAT to read and write Actions variables, read repository metadata and contents, create private repositories (Administration and owner or organization permission), and dispatch runner.yml (Actions write). Each writer must also have Contents read/write on the next repository. Use `warn` for monitoring only or `off` for neither. |
| `STORAGE_VIEW_MIN` | 1–360 minutes, default 10 | Cache the hosted storage view and successful privacy checks. For PATs, when GitHub omits `permissions.push` for a private successor, rollover checks Contents write by creating an empty, unreferenced Git blob. No file, branch or commit changes. Explicit denial stops that PAT. A configured reserve App writer must itself read the private successor and write the empty blob regardless of `permissions.push`. `auto` (audit default), `user` and `reserve` (logs default) check `MCP_GH_PAT`, the pinned App when both `GH_APP_ID` and `GH_APP_PRIVATE_KEY` are set, and `RESERVE_PAT` when set. `user` prefers the user PAT but allows fallback. `TOKEN_RESERVE_SWITCH_AT=off` disables those reserves. `auto` also checks any extra writer selected for the successor by repository rules or token discovery. `AUDIT_LOG_TOKEN` overrides the audit route and is checked alone. All must pass, regardless of quota ranking. |
| `AUDIT_LOG_REPOS_OLD` | `owner/repo` list (comma or space), newest first, max 5 / unset | Log repo rollover (work item #162 step 2), set **after a rollover.** The runner only READS these, and only for a day the current `AUDIT_LOG_REPO` does not have, so the admin **Usage** page keeps showing the days written before the switch. The audit token must still be able to read them; an old repo it can't read just shows no data for its days. Rollover: (1) create the new private log repo **with a README**, (2) give the audit token (or `AUDIT_LOG_TOKEN`) Contents read + write on it, (3) set this variable to the OLD repo, (4) change the secret `AUDIT_LOG_REPO` to the new repo - the next runner writes there. Old raw `.jsonl` files stay where they are. |
| `USAGE_DIR` | folder (default `github-mcp-usage`) | Folder for the usage summaries, same rules as `AUDIT_LOG_DIR`. |
| `AUDIT_LOG_BRANCH` | branch (default: the log repo's default branch) | Branch the audit log is written to. Invalid = default. Allow the audit writer to create this branch from the default head on new rollover repositories. The runner verifies it before planning the switch. |
| `HEARTBEAT_MIN` | `1`..`60` (5), or `0` / `off` | Every this many minutes one "(internal)" heartbeat note in the audit log (uptime, memory, calls in flight, free disk), so the last heartbeat shows when a runner was last alive (work item #194, runner recovery). |
| `LIVE_LOG_EVERY_MIN` / `LIVE_LOG_MAX_KB` | `5`..`720` (30), or `off` / `16`..`2048` (256) | Live log (work item #194): every this many minutes and when the server stops, the tail of the runner's own log (secrets scrubbed) is written to `LOG_KEEP_REPO` at `runner-logs/<yyyy-mm>/live/run-<run_id>.txt`, so a runner whose VM dies still leaves a log. Off unless `LOG_KEEP_REPO` is set. |
| `HOUSEKEEPING_SCHEDULE` | lines `owner/repo [runs\|logs_artifacts] [keep_latest] [dry]` / unset | Targets of the weekly **"ops: Actions housekeeping"** run (Sunday 02:30 UTC; `housekeeping.yml`). Unset = the weekly run does nothing. See "Actions housekeeping" in USAGE.md. |
| `HOUSEKEEPING_BACKUP_REPO` | private `owner/repo` / unset | Run records and verified logs for every attempt. Falls back to `LOG_KEEP_REPO`; both unset = real deletion refused by default. Use an allowed owner, initialized `main` branch and Contents read/write. Restart the runner after changes. |

**Worker-only switches.** No workflow passes these; they are on unless set to `off` in `worker/wrangler.toml` under
`[vars]` (a value typed in the Cloudflare dashboard is removed by the next deploy). `CONFIRM_DESTRUCTIVE` (ask a
person before destructive calls), `TASKS` (long reads as tasks), `SKILLS` (Agent Skills), `FILES` (files extension):
see [PROTOCOL.md](PROTOCOL.md). `ICONS`: tool and prompt icons in `tools/list`.

### GitHub App as reserve token (about 5 minutes, one account is enough)

1. github.com → your picture → **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Name: anything unique (e.g. `my-mcp-reserve`). Homepage URL: your profile URL. **Webhook: untick "Active".**
3. Repository permissions (match what the MCP does): Contents RW, Pull requests RW, Issues RW, Actions RW, Workflows RW, Administration RW (only if you use update_repository / delete_repository), Metadata R (automatic), Variables RW, Secrets RW (only if gh_run sets secrets).
4. "Where can this GitHub App be installed?" → **Only on this account** → Create.
5. Note the **App ID** at the top. Scroll to **Private keys → Generate a private key**: a `.pem` file downloads.
6. Left menu **Install App** → your account → All repositories (or the ones the MCP may touch) → Install.
7. In this repo: Settings → Secrets and variables → Actions: variable `GH_APP_ID` = the App ID; secret `GH_APP_PRIVATE_KEY` = the whole `.pem` text (including the BEGIN/END lines). Optional variable `GH_APP_INSTALLATION_ID` (the number at the end of the installation page URL); without it the runner finds the installation on your account.
8. Next runner start: `server_info` → `tokens` → source `app` shows `enabled: true`, your account and its calls left. Delete the downloaded `.pem` from your computer once stored.

### Storage drill

Deploy the updated Worker first. Reserve the entire `github-mcp-drill-` namespace under the deployment owner; never point real storage or custom sinks there. For first dispatch set these **repository** variables (not environment overrides):

1. `STORAGE_DRILL_REPO=<owner>/github-mcp-drill-1` (full name; let the job create it).
2. `STORAGE_DRILL_ENABLED=on` (also enables the monthly run; unset to disable).

Leave `STORAGE_DRILL_REPO_OLD` absent. The job creates that comma-separated history and advances both pointers. Never reset them between runs. No new secrets or production threshold changes. Use the existing `custom-github-mcp` environment, `RUNNER_KEY` and `WORKER_URL` or existing Cloudflare discovery credentials. `MCP_GH_PAT` needs Variables read/write on the deployment, permission to create private repositories for this owner, Administration write for archival and Contents read/write on the drill family. With `GH_APP_ID` and `GH_APP_PRIVATE_KEY` configured, the logs App must cover newly created repositories with Contents read/write (`GH_APP_INSTALLATION_ID` optional); otherwise the writer uses the PAT. Dispatch **ops: storage rollover drill** on main.

## 3a. Repository variable or environment variable?

Every workflow that reads these settings runs in the environment `custom-github-mcp`. If a variable with the same
name exists both in the repository and in that environment, **the environment value wins** (GitHub Docs, Actions
→ Variables reference → "Configuration variable precedence"; checked live 2026-12-03: environment `OAUTH=on` beat
repository `OAUTH=off`). So a setting can live in either place:

| Where | Good for | Watch out |
|---|---|---|
| **Repository variables** (Settings → Secrets and variables → Actions → Variables) | the default; the admin page writes here | nothing special |
| **Environment variables** (Settings → Environments → `custom-github-mcp` → Environment variables) | keeping every server setting next to its secrets, under the environment's protection rules | 1. A value here **hides** the repository value of the same name. 2. The admin page writes **repository** variables only (`LISTED_TOOLS` and the Runner settings rows such as `UPLOAD_MAX_OPEN`, `MAX_MINUTES`, `MCP_MAX_BODY_MB`). If one of those names also exists in the environment, the admin page change is undone at the next "Worker settings" run or runner start. Keep those names in one place only. 3. A workflow without `environment: custom-github-mcp` would not see it (every settings workflow here has it). |

**Moving a variable** (for example `OAUTH`): create it in the environment with the same value → delete the
repository one → run **"ops: apply Worker settings"** (Worker settings) or let the runner restart (runner
settings) → the run summary lists the value that was applied. The order (create first, then delete) means the
setting is never missing.

## 4. Turning the admin page on and off
Everything on the page (each section, status panel, hand-over, emergency stop, common tasks): [ADMIN.md](ADMIN.md).
- **On:** Actions → **"admin: turn admin page ON"** → Run workflow. Read the passcode from `admin/PASSCODE.md` in your
  private repo, then open `<your worker address>/admin` (address: Cloudflare dashboard → Workers & Pages).
  Each ENABLE run makes a new passcode and ends all open admin sessions.
- **Off:** Actions → **"admin: turn admin page OFF"**. `/admin` answers 404, sessions end, the passcode file is deleted.
  Permissions you set stay as they are.
- **Auto-off timer:** set on the admin page; default is none (on until DISABLE runs). When it runs out the page is
  off at once, and within about 5 minutes the Worker starts **"admin: turn admin page OFF"** by itself (a Cloudflare cron
  trigger, every 5 min), which deletes `admin/PASSCODE.md`. You will see that run in the Actions tab. The server token
  `MCP_GH_PAT` needs **Actions: Read and write** on this repo for that (it already needs it to start the runner).
- Safety: 5 wrong logins lock that address for the remainder of its 15-minute window. Admin sessions default to 60 minutes, configurable from 5 to 480 whole minutes and capped by admin auto-off.

## 5. Connection permissions
- Each client key in `MCP_KEY` is one **connection**, shown by a 16-character id (first 16 hex characters of the
  SHA-256 of the key; compute it yourself with `printf %s "<key>" | sha256sum | cut -c1-16`). The key itself is never shown.
- On a fresh deployment, keys present at initial profile seeding are saved as **full**. Keys added later without a saved tier use `DEFAULT_TIER` (`read-only` by default). [Check access before sharing a key](SETUP.md#6-check-access-before-sharing-a-key).
- Per connection: level (`read-only` / `read-write` / `full` — full adds delete, merge and other destructive actions),
  on/off, calls per minute, repositories (`owner/repo`, `*` wildcards), write branches, protected paths, allowed tools,
  denied tools, expiry date, label, workflow writes (`off` default / `on` / include `owner/repo` and exclude `!owner/repo` - see
  [PERMISSIONS.md](PERMISSIONS.md#per-connection-permissions)).
- Two ways to set them (same store):
  - **Admin page** (section 4) — confirmed profile changes apply immediately in the saving isolate and within 5 seconds in other guarded isolates.
  - **Config secret `PROFILES_CONFIG`** — JSON applied on every deploy; listed connections are replaced, others are
    left alone. Use a profile object per 16-character lowercase hexadecimal connection ID. Invalid IDs, rows or tiers reject the whole import before saving. An emergency stop stays in force: connections requested on are held off until Resume, just as on backup restore. The control response lists `held_off_by_emergency_stop` and `widened` when applicable. Review the admin event log for wider access. Identical stored settings leave history and snapshots untouched. Example:
    ```json
    { "connections": {
        "0123456789abcdef": { "label": "chat agent", "tier": "read-write", "repos": ["my-org/*"], "deny_paths": [".github/*"] },
        "fedcba9876543210": { "label": "ci bot", "tier": "read-only", "calls_per_minute": 30 } } }
    ```
- A refused call answers `PERMISSION_DENIED (<code>, connection <id>): <reason>. Nothing was read or changed.` and
  names the setting to change. Too many calls answer `RATE_LIMITED`.
- **OAuth sign-ins** (`OAUTH=on`): every app you approve is its own connection, shown as `OAuth: <app name>` with the
  note "(OAuth sign-in)". It starts at `DEFAULT_TIER` and is edited like any other connection. With `PROFILES=off`
  or no `STATE`, OAuth access is refused; owner API keys retain their rollback behavior. After revocation, other
  Workers can reuse an existing positive grant check for up to 5 seconds, plus KV propagation time. See [AUTH.md](AUTH.md).

<a id="extra-github-tokens-optional-131"></a>
## Extra GitHub tokens

To work in repositories of another account (a friend's joint project), add their PAT on the admin page → *Extra
GitHub tokens*, or put lines `name=token[,mine|this]` in the secret `EXTRA_GH_PATS` (`runner.yml` already passes
it to the runner; restart the runner after a change). Details: USAGE.md → *Extra GitHub tokens*.
Note: GitHub may limit a token of a new or flagged account to 60 calls/hour; `server_info` → `tokens` shows the real
limit of each token.

<a id="connect-app-other-accounts-repositories-without-their-pat-optional-187"></a>
## Connect App: other accounts' repositories without their PAT

A second way to work in other people's repositories: **your own** public GitHub App that they install on the repos
they choose. Every deployment (every fork of this project) creates its **own** App; an App and its private key are
never shared between deployments.

1. GitHub -> Settings -> Developer settings -> GitHub Apps -> **New GitHub App**. Webhook **off**. Repository
   permissions: Contents, Pull requests, Issues **Read and write** (Metadata read is automatic; Workflows / Checks
   only if you need them). "Where can this GitHub App be installed?" -> **Any account**.
2. Generate a private key. In the environment the runner job uses (`custom-github-mcp`): variable
   (or secret) `GH_CONNECT_APP_ID` = the App ID, secret `GH_CONNECT_APP_PRIVATE_KEY` = the whole `.pem` text. `runner.yml`
   already passes both; restart the runner.
3. Send `https://github.com/apps/<your-app>/installations/new` to the repo owner. Their installation appears on the
   admin page under **Other accounts via the App** as *pending*; nothing is used until you **Approve** it (approval =
   installation id + account; a re-install must be approved again). **Revoke** stops it within a minute.

After approval, calls on that owner's repositories (only the ones they selected; writes need Contents write) use the
App; the owners in your `ALLOWED_OWNERS` variable never do (`server_info`'s `allowed_owners` also lists owners added
later by extra tokens and approved installations - those are not "own"). Name in audit lines, connection token lists and repository rules:
`app:<account>` (`app:*` in a token list = every approved installation). `server_info` -> `tokens.extra.connect_app`
shows the state; the admin guide explains the page section ([ADMIN.md](ADMIN.md#other-accounts-via-the-app)).
Approvals are copied to `profiles/connect.json` in your config repo by the profiles snapshot.

## Token expiry reminder (optional, nothing to set up)

Tokens without an expiry date are fine: they show as "never expires". If you give a token an expiry date, you get a reminder before it runs out:

- **`server_info` → `tokens`** shows, for each GitHub token the runner uses, `token_expires_at` (date, `never`, or `null` = not checked yet), `days_left` and `expiry_warning`. GitHub reports the date itself (reply header `github-authentication-token-expiration`), so there is nothing to type in.
- **Workflow "ops: token expiry reminder"** (`token-expiry.yml`) runs every Monday 03:30 UTC and by hand. It checks `MCP_GH_PAT`, `MCP_GH_PAT_B`, `AUDIT_LOG_TOKEN`, `CONFIG_TOKEN` (whichever are set) and **fails** when one expires within the warning window, has expired, or is refused. GitHub then e-mails you about the failed run. The job summary shows a table; token values are never printed.
- **Tokens GitHub cannot report** (for example `CLOUDFLARE_API_TOKEN`): add the date by hand in the repository variable `TOKEN_EXPIRY_DATES`, one per line, `NAME YYYY-MM-DD` (`#` starts a comment).
- **Warning window:** repository variable `TOKEN_EXPIRY_WARN_DAYS` (0..365, default 14).
- **Local machine:** `node scripts/token-expiry-check.mjs` with the tokens in the environment does the same check.

## Audit log: GitHub repo, local file, or off — and where files go

Not everyone runs this on GitHub Actions + Cloudflare. Every place the server writes to can be changed, and the audit log can be switched off. Nothing has to be set for the GitHub setup: it keeps working exactly as before.

| Variable | Values | Default |
|---|---|---|
| `AUDIT_SINK` | `repo` (JSON lines into the private repo named by `AUDIT_LOG_REPO`), `file` (JSON lines into local files), `off` (no audit log) | `repo` when `AUDIT_LOG_REPO` is set, else `off` |
| `AUDIT_FILE_DIR` | folder for `AUDIT_SINK=file` | `<MCP_DATA_DIR>/audit` |
| `MCP_DATA_DIR` | folder for files that should outlive a restart | Windows `%LOCALAPPDATA%\github-mcp` · macOS `~/Library/Application Support/github-mcp` · Linux `$XDG_STATE_HOME/github-mcp` or `~/.local/state/github-mcp` |
| `MCP_SCRATCH_DIR` | temporary work folders (git sessions, gh CLI, big-file pushes) | `RUNNER_TEMP`, else the OS temp folder (`/tmp` on Linux/macOS, `%TEMP%` on Windows) |
| `UPLOAD_DIR` | `upload_chunk` pieces | `<MCP_SCRATCH_DIR>/custom-mcp-uploads` if set, else `<OS temp>/custom-mcp-uploads` |

**Repos the hosted server writes to** (each one setting in the `custom-github-mcp` environment; change it and restart
the runner - nothing is moved, the old repo stays readable):

| Setting | What goes there | Default |
|---|---|---|
| `AUDIT_LOG_REPO` (secret) | audit log + daily usage summaries | none = no audit log |
| `AUDIT_LOG_REPOS_OLD` (variable) | earlier audit repos, read-only, so the Usage page still shows their days | none |
| `LOG_KEEP_REPO` (variable) | copies of the runner's job logs + live log tails | off |
| `HOUSEKEEPING_BACKUP_REPO` (variable) | private run records and full log ZIPs (not artifacts) | = `LOG_KEEP_REPO` |
| `FETCH_URL_REPO` (variable, repo name only) | `fetch_url` downloads when the call names no repo | `github-mcp-artifacts-1` |
| `CONFIG_REPO` (secret) | admin settings copies | none |

- File layout is the same as in the log repo: `<AUDIT_FILE_DIR>/<AUDIT_LOG_DIR>/<yyyy-mm>/<yyyy-mm-dd>.jsonl`. Events never contain argument values or tokens.
- A wrong value never crashes the server and never writes somewhere unexpected: the log is switched **off** and `server_info.audit_log.warning` says why (e.g. `AUDIT_SINK=repo` without `AUDIT_LOG_REPO`).
- `server_info` shows `audit_log.sink` (`repo` / `file` / `off`) and `storage` (the folders in use).

<a id="runner-tunnel-quick-tunnel-or-named-tunnel-optional-104"></a>
## Runner tunnel: Quick Tunnel or named tunnel

By default the runner is reached through a Cloudflare **Quick Tunnel** (random `trycloudflare.com` address, no setup).
Quick Tunnels are sometimes refused at start (`429 Tunnelstore request failed`). A **named tunnel** reached by the
Worker through a **Workers VPC** binding avoids that, needs **no domain** and has **no public address**.

Switch with the repository variable **`RUNNER_TUNNEL`** (no redeploy needed; the next runner start uses it):

| value | behaviour |
|---|---|
| `quick` or unset | Quick Tunnel only (default) |
| `named` | named tunnel only; the runner stops with the reason if it can't use it |
| `auto` | named tunnel first; Quick Tunnel by itself if the named one fails or the Worker refuses it |

**Fallback toggle:** set `RUNNER_TUNNEL` back to `quick` (or delete it) and restart the runner.

One-time setup:
1. Give the deploy token (`CLOUDFLARE_API_TOKEN`) these extra permissions (editing a token keeps its value):
   **Account > Cloudflare Tunnel: Edit** and **Account > Connectivity Directory: Admin** (includes Bind/Read).
2. Run the workflow **"dev: probe - Workers VPC end to end"** (`vpc-probe.yml`). It creates two tunnels (`github-mcp-runner`,
   `github-mcp-runner-h`, one per hand-over slot) and one VPC Service each (http, `127.0.0.1:8090`), then proves the
   route end to end with a throw-away Worker that it deletes again. Safe to re-run; it only creates what is missing.
3. Re-run **"ops: test + deploy Worker"** once: the deploy adds the bindings `RUNNER_VPC` /
   `RUNNER_VPC_H` (step "Workers VPC bindings"). Without them a `named` runner is refused (HTTP 409) and `auto` falls back.
4. Set `RUNNER_TUNNEL=auto`, then restart the runner (cancel its run; the next call starts a new one).

Check: `wake_runner` answers `runner is up (named tunnel via Workers VPC, slot default)` or `(Quick Tunnel)`.
No new secrets: the runner fetches the tunnel's run token at start with the deploy token, masked, and deletes it
after handing it to cloudflared. Runner B (split layout) always uses a Quick Tunnel. Workers VPC is in beta.

Measured 2026-12-04 (same load profile as the Quick Tunnel run of 2026-12-02: 90 MB in 1 MB pieces 8 at a time, then
30 uploads x 10 pieces x 768 KB all in flight):

| | Quick Tunnel (run 46883228605) | named tunnel via Workers VPC (run 47238996498) |
|---|---|---|
| runner start to registered | 44 s (incl. two 429 retries, run 47132592495) | 7–8 s |
| 30 parallel uploads, 225 MB | 7.1 s (31.8 MB/s) | 4.9 s (45.6 MB/s) |
| piece latency p50 / p95 / max | 1369 / 5167 / 5710 ms | 1562 / 3004 / 3649 ms |
| RUNNER_BUSY retries (edge limit of ~200 in flight) | 37 | 0 |
| 90 MB big file upload / commit | 4.4 s / 12.7 s | 5.8 s / 11.9 s |

Hand-over works in both directions on the named tunnel (slot default to h: runs 47238297481 to 47240109239; h to default:
47240109239 to 47242411264), each taking over about 60 s after the successor started, with old runners drained and signed off.

## PC inbox archive (preview)

**Routing change:** `PC_PROVIDER=on` makes the whole deployment PC-only. There is no automatic Actions fallback.

**Maintenance → PC: Actions fallback** stores the owner choice in `STATE` under `pc_actions_fallback`, separate from the admin login. No new binding, migration or variable is required. Missing means OFF. Invalid or unavailable data fails closed. No environment setting can enable fallback before the eligible route ships. Keep the PC connected for PC calls.
Use a separate test Worker first. Provision the connector and archive permissions before switching routing.
Do not disable the archive or remove an identity while an inbox has a sealed batch.

### Switch-on checklist: rolling repository, GitHub App, 7 days

Set these Actions **repository variables**. Use the actual private storage owner and repository in place of `owner/github-mcp-artifacts-1`.

| Variable | Value |
|---|---|
| `GH_APP_ID` | Numeric GitHub App ID, not its installation ID. A same-name Actions secret is the fallback if the variable is absent. |
| `PC_INBOX_REPO` | `owner/github-mcp-artifacts-1` (current private repository with an existing `main` branch) |
| `PC_INBOX_ARCHIVE_TARGETS` | `[{"role":"pc_inbox","auth":"app"}]` (literal JSON, no outer shell quotes) |
| `PC_INBOX_ARCHIVE_DAYS` | `7` |
| `AUDIT` | `on` (also the default; check the runtime setting is not off) |
| `PC_INBOX_ARCHIVE` | `on` |
| `PC_AUDIT_INBOX` | `on` |
| `PC_PROVIDER` | `on` — set last, then deploy |

Set these **Actions secrets** for the `custom-github-mcp` deployment environment or repository:

- `GH_APP_PRIVATE_KEY`: the complete App PEM including header, footer and line breaks. Install the App with
  **Contents: read and write** on the private repository and all successors. An installation covering all
  repositories of that owner includes newly created successors; with selected repositories grant each new one
  access before rotation. Keep access to old sealed destinations. No `GH_APP_INSTALLATION_ID` or archive PAT is
  required for the App profile.
- `PC_CONNECTIONS`: JSON object, for example
  `{"home":{"principal":"<16 lowercase hex>","sha256":"<64 lowercase hex>"}}`.
  Each key is a unique `MCP_PC_CONNECTION_ID` (1–64 letters, digits, `_` or `-`). The principal is the existing
  Worker connection ID (first 16 hex characters of SHA-256 of that client's MCP key). The digest is SHA-256
  of the **separate** PC connector token, UTF-8 without a newline. Use distinct principals and token hashes.
  Never upload the raw PC token to the Worker.

Retain the five existing deployment secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `MCP_KEY`,
`RUNNER_KEY`, `MCP_GH_PAT`. The last needs **Variables: read** on the deployment repository for role discovery.
`ADMIN_MASTER_PASSWORD` is also needed for the default `both` admin login. No storage, timed or policy switches
need changing for this profile. `PC_CALL_TIMEOUT_S` defaults to 60 (5–300 seconds).

On the **PC**, use Node 22.13+ with built-in SQLite, normal local GitHub credentials and allowed owners.
Set `MCP_PC_URL` to the HTTPS Worker origin, `MCP_PC_CONNECTION_ID=home` (matching the map),
`MCP_PC_TOKEN` to the dedicated random 32–512 printable ASCII character token without spaces,
`MCP_PC_CONNECT=1`, `MCP_PC_INBOX=1`, `MCP_AUDIT_DURABLE=1` and `AUDIT_SINK=file` for a local durable
destination. Leave `MCP_HTTP_PORT` unset. Start `node runner/local.mjs`. For a PC repository destination
instead, follow [LOCAL.md](LOCAL.md) for `AUDIT_SINK=repo` and its separate upload identity.

After merging, run **ops: test + deploy Worker** from main after changing variables or secrets. Deploy syncs
`PC_CONNECTIONS`, `GH_APP_ID`, `GH_APP_PRIVATE_KEY` and the selected `PC_INBOX_PAT_*` names, removing absent
managed secrets. Move any dashboard-only values into Actions first. For PAT-only page overrides, include the
secret **names** in `PC_INBOX_PAT_NAMES` (comma/space separated). At most 3 distinct PAT references total,
including those in the target JSON. The `PC_INBOX_PAT_` prefix is deployment-managed: unlisted names are removed.

In **Repos**, check the deployment credential for `pc_inbox`; in **Maintenance → PC inbox**, check each
inbox's effective override. `verified` checks the current private repository, target branch and a scoped
Contents-write grant. A PAT check creates only an empty unreferenced blob, not a file, ref or commit.
Results are cached for 60 seconds per identity, repository and configuration. This does not bypass branch
rules or replace archive read-back. Verify a test refusal and its manifest before relying on the archive.

In **Maintenance → PC inbox**, check every inbox including Unattributed. Per-inbox page settings win over deployment
defaults; resolve warnings with **Use deployment settings** if appropriate. Verify private target access, alarm
execution and read-back before broad use. Measure CPU and shared object quotas in a test deployment. Before
switch-off, resolve every **BLOCKED** seal. A deployment variable change cannot be prevented by the page: the
release fence stays in force even if the engine is off. Keep the PC and inbox switches on during recovery.

To follow storage rollover use `PC_INBOX_ARCHIVE_TARGETS=[{"role":"pc_inbox","auth":"app"}]`. Set `PC_INBOX_REPO` to a private owner/repo or leave it empty to follow `LOG_KEEP_REPO`. The Worker needs Variables read access on `GH_REPO` via `MCP_GH_PAT` for discovery, not for archive writes. Grant the archive identity access to successors and retain access to sealed destinations. Use either `role` or `repo` per entry. Fixed targets do not follow switches.

`PC_INBOX_ARCHIVE_DAYS` is an integer from 0 to 3650, default 7; 0 disables the age trigger only. `PC_INBOX_ARCHIVE_TARGETS` is a JSON array of 1–3 distinct private repositories with an existing branch (default `main`). Example:

```json
[{"repo":"example/pc-logs","branch":"main","auth":"pat","secret":"PC_INBOX_PAT_LOGS"},{"repo":"example/second-copy","auth":"app"}]
```

For `pat`, set the named Worker secret (`PC_INBOX_PAT_` followed by 1–64 uppercase letters, digits or underscores) to a fine-grained token with Contents read/write only on its target. Never put a token in the JSON. For `app`, provide the existing `GH_APP_ID` and `GH_APP_PRIVATE_KEY` as Worker secrets. Install the App on the target with Contents read/write. Each alarm looks up the installation and requests a token restricted to that repository and permission. There is no credential fallback. Keep target order, repository, branch and secret names unchanged while a batch is sealed; rotate the credential value in place.
