# Troubleshooting

**Active incident? Start with [the first 5 minutes](INCIDENT.md), then use the [operator runbooks](runbooks/README.md).**

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: a symptom -> cause -> fix list for the hosted server (Worker + Actions runner) and local mode.
Find the symptom, check the cause, apply the fix. First check is always the health page:
`https://github-mcp.<your-cloudflare-subdomain>.workers.dev/health` (no key needed) shows `runner`: `up` /
`starting` / `sleeping`. With your key (header `Authorization`, value `Bearer` + space + key) it also shows which
secrets are set (true / false only), the layout and the cached tool count.

## Housekeeping skipped runs or failed before deletion

Check that runner and workflow use the same private `HOUSEKEEPING_BACKUP_REPO` (fallback `LOG_KEEP_REPO`),
with Contents read/write and Actions read/write on the source. Restart stale runners. Fix permission 403s before
retrying. A verified manifest and matching part cover that attempt on retries. A log-download 404 retains an existing
run in `logs_missing`. A run or artifact-list 404 counts as `already_gone`; check source access if unexpected.
Neither fails the job; only 410 means expired. Retain oversized attempts (95,000,000 bytes
including headers is already too big). Cleanup refuses unarchived deletion.

The scheduled summary separates initial and final listings from distinct runs processed across batches. Failed targets are counted separately from the exit status. A `partial` audit outcome means the RPC returned but not all operations succeeded. Persistent reasons use `stage:class` without IDs or raw errors:

- `metadata:invalid` or `recheck:changed`: check run metadata or wait for the rerun to finish. Start a fresh backup; a changed attempt cannot use the old snapshot.
- `log_download:invalid_zip`, `empty_unconfirmed` or `oversize`: retain the source. Check GitHub availability and Actions and Checks read access, then retry. Save oversized logs separately. If jobs are listed, the complete page (at most 100 jobs) must include a current-attempt job. Every current-attempt job must be accounted for. A never-started job is completed with zero steps, a missing, null or numeric `0` runner ID and conclusion `cancelled`, `skipped` or `failure`. A copied job on a rerun needs a matching job from a lower attempt of the same run with a verified non-empty log ZIP. Check job IDs first; when IDs change, compare the exact job name, runner ID and every step’s start and finish timestamps in order. The earlier ZIP must list a log file for that exact job name, even for an ID match. Missing, unreadable, empty, expired or unrelated source logs cannot prove inheritance. Entries labelled only with older attempts do not establish what happened on the current attempt.
- A run cancelled in the queue can have no jobs and a 22-byte empty ZIP. Cleanup accepts that ZIP only after two HTTP 200 attempt listings at least 1 second apart both report zero jobs, a fresh read confirms the same completed attempt with conclusion `cancelled`, `skipped` or `startup_failure`, and its check suite reports zero check runs. Any error or inconsistent evidence retains the source. Run duration is not evidence.
- `artifact_list:incomplete`: retry after GitHub catches up. The current run stays eligible if the delete budget runs out. `artifact_delete`, `log_delete` and `run_delete` identify the failed operation.
- `http_NNN`, `transport` or `timeout`: check permissions for 401/403, wait for quota on 429, and retry service or network failures. `unknown` means the runner gave no recognized reason; check runner version.
- `destination_changed`: stop, confirm the new private backup destination and restart with a fresh preflight and metadata snapshot. Never override the destination assertion.

## Connecting

| Symptom | Cause | Fix |
|---|---|---|
| HTTP **401** `unauthorized` | wrong or missing key; the word `Bearer` and one space missing from the header value; key shorter than 16 characters | Header `Authorization`, value `Bearer <key>`, key exactly as in `MCP_KEY` (one of the comma-separated keys). |
| HTTP **403** `Forbidden: this Origin is not allowed` | a browser-based client sends an `Origin` header | Add that origin to the variable `MCP_ALLOWED_ORIGINS`, run **"ops: apply Worker settings"**. |
| HTTP **405** | a GET to `/mcp` | MCP uses POST; set the client's transport to "Streamable HTTP". |
| HTTP 400 with code `-32022` / `-32020` | protocol version not supported / headers don't match the body (modern clients) | See [PROTOCOL.md](PROTOCOL.md); update the client. |
| The client lists only about 22 tools | default `prefix` listing: the 17 core tools in `worker/src/listing.js`, the `github` dispatcher, and the extras named in the variable `LISTED_TOOLS` (4 on 2026-12-12, so 22; with `LISTED_TOOLS` unset the 6 default extras give 24) | Intended: everything else goes through `github` {tool, arguments}. Other modes: [USAGE.md](USAGE.md) "Prefix listing" / "Compact tool listing". |
| A new tool is missing in the client | the client cached the old list | Start a new chat / reconnect / republish the agent. Meanwhile call it through `github` {tool: "<name>", arguments}. |
| Copilot Studio refuses the server (too many tools) | Copilot Studio caps a server at 128 tools | Keep the default `prefix` listing (setting `TOOL_LISTING`). |

## Signing in (OAuth, chat apps)

Only with the variable `OAUTH=on` ([AUTH.md](AUTH.md#chat-apps-oauth-sign-in-oauthon-todo-6-76-a1)). Quick check:
`<worker>/.well-known/oauth-protected-resource` must answer JSON, not 404.

| Symptom | Cause | Fix |
|---|---|---|
| The app finds no sign-in / "no authorization server" / plain 401 | `OAUTH` is off (the 401 then has no `resource_metadata`) | Set the variable `OAUTH=on`, run **"ops: apply Worker settings"**, add the connector again. |
| Approval page: `unknown client_id (registered with another key? register again)` | `RUNNER_KEY` changed after the app registered (client ids are signed with it) | Remove the connector in the app and add it again. |
| Approval page: `redirect_uri is missing or not registered for this app` | the app's return address is not one it registered (or not in its client metadata document) | Remove and re-add the connector. http return addresses are only allowed to `localhost` / `127.0.0.1` / `[::1]`. |
| Approval page answers 503 "ADMIN_MASTER_PASSWORD is not set" | approving needs the master password | Add the secret `ADMIN_MASTER_PASSWORD` ([OWNER-SETUP.md](OWNER-SETUP.md) section 1) and redeploy. |
| "Too many wrong passwords" (HTTP 429) | 5 wrong passwords in 15 minutes | Wait the minutes shown; a right password afterwards clears the count. |
| "This approval page expired" | the page was open longer than 15 minutes | Start the connection again from the app. |
| The app gets `invalid_request` "PKCE ... S256 is required" | the app did not send PKCE (S256) | Use a current version of the app; PKCE is required by OAuth 2.1. |
| The app gets `invalid_target` | it asked for another resource than `<worker>/mcp` | Give the app the exact address ending in `/mcp`. |
| Signed in, reads work, writes answer `PERMISSION_DENIED (tier_too_low ...)` | every new sign-in is read-only | Admin page → the connection `OAuth: <app>` → raise its level, if you want that app to write. |
| The app could write before, now it is read-only again | it **reconnected** (connector removed/re-added, "disconnect", unused past its idle limit (30 days unless changed), or `RUNNER_KEY` changed) - a new sign-in starts read-only ([AUTH.md](AUTH.md#sessions-reconnects-and-permissions)) | Admin page → the new `OAuth: <app>` row → yellow **Reconnected?** box → **Restore these permissions** (check the site it shows first). New chats, runner restarts and deploys never cause this. |
| The app asks to sign in again | refresh token unused for the connection's idle limit (30 days unless changed); the connection was switched off or revoked; `OAUTH` was turned off; `RUNNER_KEY` changed | Sign in again (approve with the master password). To stop it happening for an app you use rarely: admin page → its `OAuth: <app>` row → *sign-in idle limit* → more days, or **off**. |

## Waking up

For a silent runner, failed start, or overlapping runs, follow the [runner decision list](runbooks/runner.md#runner-stuck) before cancelling anything.

| Symptom | Cause | Fix |
|---|---|---|
| `RUNNER_STARTING` | the runner was asleep | Normal. Call `wake_runner` or wait ~60 s, repeat the same call. |
| `RUNNER_BUSY (retryable): too many calls in flight at once` | more than 200 calls in flight at the same moment: the runner's Cloudflare tunnel refuses the rest at the edge with a bare 429 (hard limit of a Quick Tunnel; seen live on 2026-12-02 with 300 parallel upload pieces) | Nothing happened. Repeat after a few seconds and send fewer calls in parallel (up to ~100 at once is safe). The tunnel type is the variable `RUNNER_TUNNEL` ([OWNER-SETUP.md](OWNER-SETUP.md#runner-tunnel-quick-tunnel-or-named-tunnel-optional-104) "Runner tunnel"). |
| `RUNNER_BUSY (retryable): <tool> did not get through to the runner` | a short network problem between Worker and runner on a **read**; the runner is up | Nothing was changed. Repeat the same call. |
| `OUTCOME_UNKNOWN (verify before retrying): <tool> did not get a reply from the runner` | the same network problem on a **write**: it may or may not have landed | Read the current state first; retry with the same `idempotency_key`, or `expected_head_sha` / `expected_blob_sha`. |
| `REQUEST_TOO_LARGE` (or HTTP 413) | the call is bigger than `MCP_MAX_BODY_MB` (default 2 MB), checked by the Worker before reading it | Nothing happened. Send the content in pieces with `upload_chunk`, then `write_binary` / `commit_files` with the `upload_id`. Owner can raise the limit (admin page → Runner settings, or variable + workflow **"ops: apply Worker settings"**); on the free plan above ~4 MB the Worker may run out of CPU (Cloudflare error 1102). |
| Cloudflare error 1102 "Worker exceeded resource limits" | one call needed more than 10 ms of Worker CPU (free plan) | Usually a big call: lower `MCP_MAX_BODY_MB` back to 2, or send smaller pieces. |
| `RUNNER_STARTING` again and again for more than 3 minutes | the runner job fails to start | Actions → **"ops: runner (started by the Worker)"**: open the newest run and read the failed step. Common: `MCP_GH_PAT` expired or without **Actions: Read and write** on this repo; a download failed (re-run). |
| `Could not start the runner: error: GH_REPO is not set` | the Worker was not deployed by the workflow | Run **"ops: test + deploy Worker"**. |
| `Could not start the runner: error: GitHub answered 401/403/404` | `MCP_GH_PAT` can't start workflows here | Give it **Actions: Read and write** on this repository; update the secret; redeploy. |
| `Runner refused the request (runner key mismatch)` | `RUNNER_KEY` changed but only one side picked it up | Redeploy (the Worker gets the new key), then let the runner restart (15 idle minutes, or cancel its run). |
| `wake_runner` says "up" but calls fail | before Worker 0.7.5 a cancelled run's registration could linger | Update to the current code; 0.7.5 checks the runner answers before saying "up". |
| Two runner runs at the same time | a spare start | Harmless (the later one exits or idles out). Cancel the older one if you want. |

## Calls

| Symptom | Cause | Fix |
|---|---|---|
| `PERMISSION_DENIED (<code>, connection <id>)` | this key's profile forbids it; the message names the setting | Change it on the admin page or in `PROFILES_CONFIG` ([OWNER-SETUP.md](OWNER-SETUP.md) section 5). New keys start `read-only`. |
| `RATE_LIMITED` | the connection's calls-per-minute limit | Wait ~60 s, or raise the limit. |
| `owner "x" is not allowed (ALLOWED_OWNERS: ...)` | this repo's own tools only touch listed owners | Add the owner to the variable `ALLOWED_OWNERS` (next runner start), **or** add an extra token of that account on the admin page, **or** approve that account's connect-App installation: owners reached by extra tokens and approved installations are added by themselves within about 60 s, no restart. `server_info` → `allowed_owners` shows the current list. |
| `TOKEN_NOT_ALLOWED: ...` | the connection's *GitHub tokens it may use* list leaves out every token that could do this call, or the call asked for `token: "user"` / `"reserve"` that the list leaves out | Repeat with `token: "auto"`, or widen the list on the admin page (Connections → the connection → *GitHub tokens it may use*; `app:<account>` / `app:*` for the connect App). Nothing was sent to GitHub. |
| `REPO_TOKEN_RULE: the rule "owner/repo = x only" allows only that token ...` | an `only` rule on the token page, and that token cannot do this call now (no access, out of calls, not allowed for this connection, or, for `app:<account>`, not installed / not approved / repo not selected) | The message ends with the exact reason. Fix that, or drop `only` so other tokens may try (admin page → Extra GitHub tokens → Token rules per repository). Nothing was sent to GitHub. |
| Another account's repository: `404 Not Found` or `403 Resource not accessible by personal access token` | the connect App is not installed on that repository, its installation is still *pending*, or (writes) they gave it no Contents write - so the call fell back to your own token, which cannot see or write that repository | Admin page → *Other accounts via the App*: **Approve** (new installations show within about 5 minutes). Ask the owner to add the repository to the installation (their GitHub → Settings → Applications → the App → Configure). A rule `owner/repo = app:<account> only` makes the reply name the exact reason. |
| `PERMISSION_DENIED (workflow_not_allowed ...)` or `... workflow files are off limits for this connection` | writes to `.github/workflows/` are off for this connection (the default) | Admin page → the connection → *workflows* → `on`, or list repositories to include (`owner/repo`) / exclude (`!owner/repo`); an exclusion always wins. The token also needs Workflows RW. Local mode always refuses. |
| `branch x not found in owner/repo; nothing written (...)` or `repository owner/repo not found (or the token cannot see it); nothing written` | a write tool (`commit_files`, `append_text`, `patch_text`, `write_binary`, `update_ref`, `delete_branch`, ...) was given a misspelt branch or repository (before 2026-12-09 this was a bare `GitHub API 404: Not Found`) | Check the name with `list_branches`; create a new branch with `update_ref` + `create_if_missing`. A repository the token can't see looks the same as a missing one. Since 2026-12-09 every own tool (reads too: `repo_overview`, `grep_repo`, `download_folder`, `wait_for_checks`, ...) names a missing repository or `ref` instead of GitHub's bare `404: Not Found`. |
| `issue #N not found in owner/repo` or `GitHub has no sub-issues / dependencies for issue #N ...` | `sub_issues` / `issue_dependencies` got a wrong issue number (the parent, or the `sub_issue_number` / `blocking_issue_number`), or the repository doesn't offer that feature | Check the number with `issue_read`; links across repositories need `sub_owner`/`sub_repo` or `blocking_owner`/`blocking_repo`. |
| `unknown tool "x"; did you mean a, b? (github {find: "words"} searches every tool)` | a misspelt tool name (the suggestions are the closest real names) | Use one of the suggestions, or search with `github {find: "words"}`. |
| `<path> is a folder, not a file; use list_files (or download_folder)` | `read_file_any_size` / `read_file_padded` was given a folder | List it with `list_files`, then read a file inside. |
| GitHub `403 Resource not accessible by personal access token` | `MCP_GH_PAT` lacks that permission (or the feature needs a classic token, e.g. notifications) | Add the permission ([PERMISSIONS.md](PERMISSIONS.md)), update the secret, restart the runner. |
| GitHub `403 API rate limit exceeded` | 5,000 calls per hour per **GitHub account**; every token of one account shares it | Wait for the reset time in the message. A second token of the same account does not help; one of another account (or a GitHub App) does. |
| `TIMEOUT (retryable)` | a read took over ~110 s | Repeat, or ask for less (smaller slice, fewer pages, `fields`, `verbosity: "lean"`). |
| `OUTCOME_UNKNOWN` | a write took over ~110 s; it may have landed | Read the state (branch head / file) before retrying; retry with the same `idempotency_key` or `expected_head_sha`. |
| Reply ends with a "trimmed" note | the reply budget (`OUTPUT_MAX_CHARS`, default 100,000) | Follow the paging hint in the note. |
| `upload <id> not found (uploads live only while this runner is up, ...)` | the runner stopped (15 idle minutes) or restarted, or the upload sat unused longer than `UPLOAD_IDLE_MS` (60 min) | Upload again from seq 0 without `upload_id`; finish an upload within one runner run. |
| `upload_chunk refused, piece not stored: ...` | a store limit: `UPLOAD_MAX_OPEN` (50 uploads), `UPLOAD_MAX_TOTAL_MB` (2000 MB), or under `UPLOAD_MIN_FREE_MB` (256 MB) disk free | Use the uploads you have (`write_binary` / `commit_files`), wait for idle ones to expire, or raise the limit (admin page → Runner settings, repo variable, or `gh variable set`; `off` = no limit; next runner start — USAGE.md "Uploading more"). Nothing was stored, so re-send the same piece. |
| `GitHub API 403: API rate limit exceeded` | the main token used its 5,000 calls this hour and no reserve is usable | Add a GitHub App reserve (OWNER-SETUP.md); `server_info` → `tokens` shows each token's calls left, reset time and why a reserve is off. |
| `tokens` → `reserve_pat` "same GitHub account as MCP_GH_PAT" | `MCP_GH_PAT_B` belongs to the same account: same 5,000/hour bucket | Use a GitHub App or a token of another account. Harmless to leave. |
| `Resource not accessible by integration` while the reserve is active | the GitHub App lacks that permission or is not installed on that repo | Add the permission / repo to the app installation, or wait for the main token's reset (`tokens` → `reset_at`). |
| upload / git session gone after ~5.5 hours | the runner handed over to a new one (`server_info` → `lifecycle`); these live on one runner only | Upload again / open a new session; watch for the `warning` in `upload_chunk` replies in the last 20 minutes. |
| two runner runs at once in the Actions list | a hand-over: the new run (slot `h` or default) starts while the old one drains, for about 1–3 minutes | Normal; the old run ends green with "hand-over done" (also when the hand-over was started by hand; from runner 0.45.1 the old run notices within about a minute). |
| a hand-over run stays queued (no jobs) and the old runner keeps serving | it was started on the SAME slot as the live runner: runs of one slot queue behind each other (`cancel-in-progress: false`). Common after a sleep, because the Worker wakes the runner on the default slot | Cancel the queued run, check `server_info` → `lifecycle.slot`, start the hand-over on the other slot. |
| `owner "OLD" is not allowed` for your own repo | the account was renamed and the agent still uses the old name (GitHub redirects it, the allow-list does not know it) | Set the repo variable `OWNER_ALIASES` to `old=new` (comma separated for several) and redeploy the Worker; calls naming the old owner are then mapped to the new one. |
| `RUNNER_LOW_MEMORY (retryable)` | the runner is above `MEM_REFUSE_PCT` (85%) of its memory, usually several big-file calls at once | Wait a few seconds and repeat; send big files one at a time or use git sessions. `server_info` → `memory` shows the current %. |
| `RUNNER_RESTARTING (retryable)` | the server is restarting itself to free memory (above `MEM_RESTART_PCT`, nothing running) | Repeat in ~5 s. Open git sessions were closed: open a new one. Uploads are kept. |
| I raised an upload limit but nothing changed | the runner only reads the variables when it starts, or the value was invalid | Wait until the runner stops (15 idle min) or restart it; check `server_info` → `uploads` and its `config_warnings` (an invalid value falls back to the default). |
| `git_push` rejected | the branch moved | `git_run ["fetch","origin","<branch>"]`, then rebase / merge, push again. |
| `git_branch_transfer`: "never rewrites a branch" | the target branch has commits the source lacks | Pick another target branch, or `mode: "snapshot"` to add one commit on top. |
| `git session "..." not found` | idle 15 minutes, closed, or the runner restarted | Open a new session; push before long pauses. |
| `unknown argument(s) x; <tool> takes a, b, ...` | an argument name the tool does not have (misspelt, or from another tool). Unknown arguments are refused (variable `STRICT_ARGS`, default `all` = own and official tools) | Use one of the names listed in the message. Nothing was read or changed. |
| `QUEUE_TIMEOUT (retryable): waited ... ms for another write to owner/repo#branch to finish` | another write to the same branch held its turn for longer than the wait (default 60 s); see [Branch lock](#branch-lock) | Nothing was read or changed. Wait a few seconds and repeat the same call. |
| `QUEUE_TIMEOUT` / `QUEUE_FULL` from the runner | the runner's own write queue: a write to a busy branch waited `QUEUE_MAX_WAIT_MS` (60 s), or (only with `QUEUE=on`) more than `QUEUE_MAX_PENDING` (100) calls were already waiting | Repeat after a few seconds; send fewer writes to one branch at once. |
| `IDEMPOTENCY_CONFLICT: ... was already used with different arguments` | the same `idempotency_key` was sent with other arguments or another tool | Use a new key for a different write. Nothing was changed. |
| `IDEMPOTENCY_BUSY (retryable)` | too many keyed calls running at once | Wait a few seconds and repeat the same call. |
| `IDEMPOTENCY_OUTCOME_UNKNOWN` / `IDEMPOTENCY_IN_FLIGHT_FAILED` | the first call with that key ended without a clear result (the change MAY have been made) / failed | Unknown: check the state, then retry with a NEW key if it is not there. Failed: repeat the call. |
| `IDEMPOTENCY_KEY_INVALID` | the key is not 1-200 printable characters without spaces | Pick a shorter key without spaces. |
| `TOKEN_CHOICE_REFUSED: ...` | the call asked for `token: "reserve"` but no reserve is set up / ready / allowed, or the call only works as the signed-in user | Use `token: "user"` or `"auto"`; `server_info` → `tokens` shows the reserve's state. |
| `CANCELLED_BY_USER: the person did not allow ...` | a destructive call asked the person to confirm (modern clients with form elicitation) and they did not accept | Nothing was changed. Do not repeat it unless they ask again. The owner can switch the question off with the Worker variable `CONFIRM_DESTRUCTIVE=off`. |
| `RESULT_TOO_LARGE` | a call run as an MCP task produced more than 1,500,000 characters, so the result was not kept | Repeat without tasks, or ask for less (smaller range / fewer items). |

## Branch lock

Writes to one branch run one at a time, in two layers:

- **Runner lock** (`runner/queue.mjs`, variable `BRANCH_LOCK`, on unless `off`): inside ONE runner, a write that names
  a branch waits for the previous write to that `owner/repo#branch`. `server_info` → `queue.branchLock` is `true`
  when it is on (`queue.mode` is `branch_lock`, or `queue` with `QUEUE=on`).
- **Cross-runner lock** (Worker, Durable Object `BranchLock`, binding `BRANCH_LOCKS`, one object per
  `owner/repo#branch`): during a hand-over or in the split layout two runners serve calls at once, so the Worker takes
  the branch's turn before it forwards the write. Reads never lock. A turn ends when the call ends, or by itself after
  the forward timeout + 10 s. Off switch: Worker variable `WORKER_BRANCH_LOCK=off` (redeploy); the runner lock stays.
  The health page with your key shows `configured.branch_lock`.

| Symptom | Cause | Fix |
|---|---|---|
| `QUEUE_TIMEOUT (retryable): waited 60000 ms for another write to owner/repo#branch to finish (place N in line)` | other writes to that branch took longer than `BRANCH_LOCK_WAIT_MS` (default 60 s) | Nothing was read or changed. Repeat the same call; send writes to one branch one after another. |
| Admin page warning `N write(s) went ahead without the cross-runner branch lock since ...; see TROUBLESHOOTING "branch lock"` | the Worker could not reach the lock store (Durable Object error). The lock **fails open**: it coordinates writes, it is not a permission, so the write went ahead (the runner lock still applied). Every such pass is recorded: a console warning, `lock: "open"` on that call's audit line, and `branch_lock_open` {first_at, at, reason, count} on the health page (with key) | Rare and usually short. Check the writes marked `lock: "open"` in the audit log (two writes to one branch at the same moment could have raced; a `expected_head_sha` / `expected_blob_sha` guard would have refused the loser). If it keeps happening, look at the reason and the Cloudflare logs. |

## Deploying

| Symptom | Cause | Fix |
|---|---|---|
| Deploy fails at "Check secrets" | a required secret is missing or in the wrong place | The five secrets go into the **environment** `custom-github-mcp`, not repository secrets ([SETUP.md](SETUP.md) step 2). |
| Deploy fails at "Cloudflare token check" | token not made from the "Edit Cloudflare Workers" template, or wrong account id | Make a new token from that template; copy the account id again. |
| Tests fail after you changed a tool: "docs/TOOLS.md is out of date" | the tool reference is generated from the code | `node scripts/gen-tools-doc.mjs`, commit `docs/TOOLS.md`. |
| Tests fail: "stale pages" / "no docs/commands/notes/<name>.md" | the per-command reference is generated, and every tool of this server needs a hand-written note | write `docs/commands/notes/<name>.md` (sections When to use, Example call, Example reply, Limits and refusals, Related), run `node scripts/gen-commands-doc.mjs`, commit `docs/commands/`. |
| A variable change has no effect | Worker settings apply after **"ops: apply Worker settings"**; runner variables after the next runner start | Run that workflow, or let the runner restart. |

## Combining rule sources

| Symptom | Action |
|---|---|
| `no good cache; refusing to start` | Check the private repository, read-only credentials or HTTPS export, and the [schema](RULES.md#file-format). Do not remove a required source to get past startup. |
| `keeping last good` | The current restrictions remain active. Restore access, then request `node runner/local.mjs --sync`. |
| `rules: CONFLICT` | The page row remains selected by default. Compare the named fields and [choose a version](RULES.md#when-the-page-and-a-file-disagree) with `node runner/local.mjs --rules-follow local=page` or `local=file` (substitute the connection ID). Approve any pending widening separately. Machine and `all` caps still apply. |
| `WIDENING waiting` | Review the pending documents, then [approve the exact digest](RULES.md#refresh-and-approve-locally). A changed proposal needs a new digest. |
| `no matching pending digest` | Check `rules-status.json`, source settings and `MCP_DATA_DIR` on the running machine. |
| `refused by rules source` | Check every configured source and its `all` cap. A wider setting elsewhere does not override a refusal. |

## Rules from a local file

| Symptom | Cause and action |
|---|---|
| `rules file: ...; refusing to start` | Check `MCP_RULES_FILE`, permissions and the [required JSON fields](LOCAL.md#rules-from-a-local-file). Remove credential-like values. Do not paste the file into a ticket. |
| `rules file: ...; keeping last good rules` | An edit was invalid or the file disappeared. Restore a complete valid file at the same path. Wait for `rules file: applied` before relying on the change. |
| `WIDENED` on an applied change | Review the listed connection IDs and fields. Access increases take effect without confirmation. `WIDENED=none` means no widening was detected. |
| `PERMISSION_DENIED` or `RATE_LIMITED` from local rules | Check the `local` row or the full 16-hex HTTP key ID, then the default tier, expiry and tool restrictions. For a rate limit, wait for the 60-second window to clear. |
| `rules file: audit write failed` | The rules changed but the audit event could not be stored. Check the audit sink and disk space; do not assume the edit was rolled back. |

## PC connector (preview)

**`PC_INBOX_PENDING` or records not released:** check `MCP_PC_INBOX=1`, `MCP_AUDIT_DURABLE=1`, journal capacity,
free disk, and the file or private repository destination. Confirm publication and ordered acknowledgement on
the original bound stream, even after rotation. A page may span several batches. Leave the journal intact:
the connector refetches on registration and after 15 minutes, reusing verified positions. A strict old Worker
gets a plain v1 registration retry; without a capability echo there is no collection. Do not manually release
based on a successful fetch or flush.

**No refusal records:** the inbox is intentionally dormant. Leave `PC_AUDIT_INBOX` unset until collection and verified archiving are available. In a test deployment check `PC_PROVIDER=on`, `PC_AUDIT_INBOX=on`, audit not off, the private `PC_INBOX` binding and `PC_CONNECTIONS`. Unmapped callers and authentication failures go to `unattributed`. An `archive_failed` gap can mean both submit attempts failed; check object availability and quotas. Do not retry counted `inbox_full`, `bad_record` or `too_large` replies or discard waiting records.

**Inbox fetch or release refused:** keep wire version 1. Without a `v1.1` capability echo, use normal calls only. On fetch `PC_BAD_REQUEST`, stop probing this registration. On release `PC_BAD_REQUEST`, `PC_INBOX_PENDING PC_INBOX_REFETCH` means the next pass will fetch again without waiting for re-registration. Check the live owner, contiguous page order and lowercase SHA-256 over the exact record lines including final LF. `PC_INBOX_PENDING PC_INBOX_INVALID:<reason>` identifies a rejected page or record without logging its content. Do not delete records or replay tools. A matching release replay reports zero. Serialize requests on `PC_BUSY`; retry `PC_UNAVAILABLE` later. Anonymous summaries are not part of a PC page.

See [foreground setup](LOCAL.md#pc-connector-preview). There is no automatic Actions handover.

| Code | What to do |
|---|---|
| `PC_CONFIG` | Check the Worker origin, connection ID and dedicated secret. Unset `MCP_HTTP_PORT`. |
| `PC_AUTH` | The Worker refused authentication or authorization (401 or 403). Check the shared secret and connection grant before restarting. |
| `PC_STALE` | A registration, call or response belongs to a different or expired generation. Stop duplicate connectors, wait for the old 60-second lease to expire, then restart. |
| `PC_BAD_VERSION` | The connector and Worker disagree on the protocol version. Use matching [PC v1](PC-PROTOCOL.md) versions and restart. The connector exits without retrying. |
| `PC_PROTOCOL` | Check the `/pc/connect` endpoint and PC v1 compatibility. Check for malformed or duplicate calls and the 8 MiB message limit. |
| `PC_OFFLINE` | Check connectivity and Worker availability. The foreground connector retries transient failures with backoff; start it manually if it is not running. On WebSocket a wrong token, connection ID or a Worker without the opt-in also shows as repeated `PC_OFFLINE`: run once with `MCP_PC_TRANSPORT=http` to see `PC_AUTH` / `PC_PROTOCOL`. |
| `PC_DRAINING` | Shutdown has begun. This new call was refused; wait for a fresh registration. |
| `PC_BUSY` | The connector already has 16 calls in progress. Wait for capacity. |
| `PC_BAD_REQUEST` | Send one MCP JSON-RPC 2.0 request with a string or safe integer ID, not a notification or batch. |
| `OUTCOME_UNKNOWN` | Execution may have finished but the reply could not be confirmed or was too large. Verify the target before retrying a write. |

## Durable journal (preview)

With `MCP_AUDIT_DURABLE=1` or `MCP_TAIL_DURABLE=1` in local mode ([JOURNAL.md](JOURNAL.md)). "Halted" means: publishing of that
stream stopped, the data stays in the journal, and stderr has
`journal drain: audit stream <id> halted: <code> (data kept)` or `journal drain: tail stream <id> halted: <code> (data kept)`. Fix the cause, then restart the server. "Retried"
means the drain tries again by itself with a growing wait; act only if it does not go away.

**At start**

| Symptom | Cause | Fix |
|---|---|---|
| `MCP_TAIL_DURABLE=1 requires built-in node:sqlite (Node 22.13+); no RAM fallback`, server exits | Built-in SQLite is unavailable. | Use Node 22.13+ on the 22 line or Node 23.4+, or unset `MCP_TAIL_DURABLE` to restore the previous tail behavior. |
| `MCP_TAIL_DURABLE: check storage, LOCAL_LOG_TAIL, private LOG_KEEP_REPO and MCP_TAIL_UPLOAD_AUTH`, server exits | The tail could not start or store its first diagnostic. | Check write access and space in `<MCP_JOURNAL_DIR>/tail/`, `LOCAL_LOG_TAIL=on`, a reachable private `LOG_KEEP_REPO` on first start, and [tail upload authentication](JOURNAL.md#console-tail-preview). |
| `MCP_AUDIT_DURABLE=1 requires built-in node:sqlite (Node 22.13+); no RAM fallback`, server exits | this Node has no `node:sqlite` (Node 20, or 22 before 22.13) | Use Node 22.13 or newer, or unset `MCP_AUDIT_DURABLE`. |
| `MCP_AUDIT_DURABLE: check storage, AUDIT_SINK and repo upload authentication`, server exits | A journal setting is out of range or the journal folder cannot be opened. | Check the [journal settings](JOURNAL.md) and folder permissions. On Linux and macOS, only the owner may access the folder and its files. For destination, authentication or competing-writer messages, see [Durable audit startup and recovery](#durable-audit-startup-and-recovery). |

**A call fails**

| Symptom | Cause | Fix |
|---|---|---|
| `AUDIT_STORAGE_FULL` | the audit record could not be stored: journal at its size limit, 8,192 records waiting, disk below the free-space floor, or the journal file is busy or failing. A writing call was **not** run; a read-only call ran but its reply is withheld | Look at `server_info` -> `audit_durable.backlog` and at stderr for a halted or retrying drain. Free disk space or fix the destination; the backlog drains by itself and calls work again. Raise `MCP_JOURNAL_MAX_MIB` only if the disk has room. |
| `OUTCOME_UNKNOWN` (durable audit) | A write ran but its audit outcome could not be stored. | Check the target before retrying. The running audit writer retries about once a second and records `outcome_unknown` once storage works again. Restart is a fallback for intents still outstanding. |
| `OUTCOME_UNKNOWN` (durable tail, JSON-RPC `-32603`, HTTP `500`) | The server could not store a required diagnostic after handling the request. This can affect reads and tail-only setups, even if an audit entry says `ok`. | Verify any write before retrying. Check disk space and the tail drain's `last_error`. Restore uploads if the backlog reached its default quota of 8192 records or 6 MiB. Keep the journal files. |
| No diagnostic on stderr and `oversize` increased | The sanitized JSON string plus newline exceeded 1024 bytes. | Check `oversize` and `rejected` in `server_info.local_log_tail`. Increasing `LIVE_LOG_MAX_KB` only enlarges the view; it does not change the line limit. |
| An audit line with `"code": "outcome_unknown"` | the server stopped between a writing call and its outcome record | Check what that call did; the log cannot know. |
| `AUDIT_INVALID` | the call could not be turned into an audit event | Report it with the tool name; the call was not run. |

**Journal file.** A code that halts shows on stderr in lower case (`halted: journal_corrupt`). `journal_locked` and `journal_io` are retried without a log line. A call itself only ever fails with the codes above.

| Code | Meaning | What to do |
|---|---|---|
| `JOURNAL_LOCKED` / `journal_locked` | the SQLite file was busy longer than the short wait | Retried. If it stays: another program holds the file (a second server, a backup or sync tool). Stop it. |
| `JOURNAL_IO` / `journal_io` | a read or write of the journal failed (disk full, I/O error) | Retried. Free space, check the disk. |
| `journal_full` | internal reason behind `AUDIT_STORAGE_FULL`: no room for a new record; nothing was evicted | Same as `AUDIT_STORAGE_FULL`. |
| `JOURNAL_CORRUPT` | the file is not a valid journal, or a sealed batch no longer matches its checksum | Halted. Stop the server, **keep** the whole journal folder (copy it), then restore it from a backup or start with a new empty `MCP_JOURNAL_DIR`. |
| `JOURNAL_UNSAFE` | the journal folder or a file is not private, not yours, or not a plain file | Fix owner and permissions (folder `0700`, files `0600`), remove links. |
| `JOURNAL_SCHEMA` | the file is not a journal, or was made by a newer version | Use the matching version, or another folder. |
| `JOURNAL_CONFIG` | SQLite could not switch on WAL with full sync on this file system | Put `MCP_JOURNAL_DIR` on a local disk. |
| `JOURNAL_ARGUMENT` | a setting is outside its range (`MCP_UPLOAD_BATCH_*`) or an internal call was wrong | Correct the setting. |
| `JOURNAL_STATE` | a batch was asked to do a step out of order | Halted. Keep the journal folder and report it. |
| `drain_locked` | another drain holds this journal | Nothing: it waits and takes over when the other is gone (at the latest 120 s after its last heartbeat). If no other server should be running, find and stop it. |

**GitHub destination**

| Code | Meaning | What to do |
|---|---|---|
| `rate_limited` | GitHub's primary or secondary rate limit | Retried after the wait GitHub asked for (at most one hour). |
| `github_request_failed`, `incomplete_tree`, `retry_exhausted` | network or server error; a folder listing came back incomplete; five attempts lost against other pushes | Retried. If `retry_exhausted` repeats, something else pushes to that branch all the time. |
| `dest_mismatch` | the repository is not private any more, is gone, or its ID is not the one the stream was bound to; or the branch name is not valid | Halted. Make the repository private again or restore access. Records of this stream never go anywhere else; to log to another repository change `AUDIT_LOG_REPO` (new records start a new stream). |
| `receipt_divergent` | receipts, checkpoint and data in the repository do not fit the batch: a rollback, a manual edit, a file where a folder should be, or another digest for the same range | Halted. Do not delete receipts. Follow [journal-recovery.md](journal-recovery.md). |
| `legacy_inventory_limit` | an old flat receipt folder has more than 8,192 entries and no checkpoint | Halted. See [journal-recovery.md](journal-recovery.md). |
| `http_401`, `http_403`, `http_404` | the upload identity was refused, or the branch does not exist | Halted. Renew the token or permissions (Contents: write), create the branch, restart. |
| `missing_token`, `invalid_auth`, `unpinned_client` | `MCP_AUDIT_UPLOAD_AUTH` is missing or wrong, or its credential is not set | Halted. Set it to `token`, `main` or `app` with the matching credential ([LOCAL.md](LOCAL.md), "Upload identities"). |
| `app_config`, `app_key`, `app_installation`, `app_scope`, `app_grant` | GitHub App settings, key file, installation or granted permissions are wrong | Halted. See [LOCAL.md](LOCAL.md), "Upload identities". |
| `invalid_batch` | a sealed batch failed its own check before sending | Halted. Keep the journal folder and report it. |

**File destination** (`AUDIT_SINK=file`)

| Code | Meaning | What to do |
|---|---|---|
| `LEGACY_ROOT_UNMIGRATED` | the folder has files but no `.mcp-drain-owner` marker (for example day files of the ordinary file log), or the marker is wrong | Halted. Point `AUDIT_FILE_DIR` at a new, empty folder, or follow [journal-recovery.md](journal-recovery.md). Never create the marker by hand. |
| `root_locked` | another process is writing this folder, or an ordinary file-log writer is active in it | Retried. A claim left by a dead process expires after 120 s. |
| `disk_full` | no space or quota | Retried. Free space. |
| `file_io` | a file error. Passing ones (busy, interrupted, missing entry, I/O error) are retried; any other one halts | If stderr shows `halted: file_io`: check the disk and the folder, then restart. |
| `dest_mismatch` | the folder is gone, or its path now leads to another place than when the stream was bound | Halted. Restore the folder or mount; or choose a new folder (new stream). |
| `receipt_divergent` | receipts, checkpoint, index or day files do not fit the batch | Halted. Restore the folder from one consistent backup; see [journal-recovery.md](journal-recovery.md). |
| `unsafe_path` | a link or a non-folder inside the destination path | Halted. Remove the link. |
| `read_only`, `access_denied`, `fs_unsupported` | read-only file system; no permission; the file system lacks hard links or similar | Halted. Use a writable local disk. |
| `DRAIN_ROOT_OWNED` (ordinary file log, only with the test switch `MCP_JOURNAL_DRAIN_TEST=1`) | the ordinary writer was pointed at a folder the journal owns | Use another `AUDIT_FILE_DIR` for the ordinary log. |

## Still stuck

Run the live checks in the Actions tab; each acts as a real client against your deployment and the run summary names
the failing step. They use the environment `custom-github-mcp`, so start them from `main`:

- **"dev: test - protocol"**: connect, list, call (no writes).
- **"dev: test - OAuth sign-in"**: the whole chat-app sign-in (needs `OAUTH=on`; no writes; its final
  revoke removes its own connection "OAuth: e2e-oauth probe" again).
- **"dev: test - end-to-end"**: binary writes / reads on branch `e2e-test` of this repo.
- **"dev: test - tool matrix"** and **"dev: test - git sessions"**: every tool / git sessions.
  They write only to a throwaway repository you create first (input `repo`, default `mcp-tool-sandbox`, same owner;
  the name must contain "sandbox").

## Durable audit startup and recovery

With `MCP_AUDIT_DURABLE=1`, startup errors exit with status 1 instead of falling back to RAM. Both durability switches remain off by default.

| Diagnostic or symptom | What to do |
|---|---|
| `AUDIT_SINK=off is incompatible` | Set `AUDIT_SINK=file` with a dedicated empty folder or `AUDIT_SINK=repo` with a private destination. Otherwise turn durable audit off. |
| `AUDIT_SINK=repo requires MCP_AUDIT_UPLOAD_AUTH=token, app or main` | Choose one method explicitly and configure its credentials. A token alone is not a selector. |
| `set AUDIT_LOG_REPO to a private owner/repo`, `cannot verify private AUDIT_LOG_REPO` or `AUDIT_LOG_REPO must be private and have a verified repository ID` | Check name, privacy, connectivity and upload identity access. A public repository or denied access cannot use the offline fallback. |
| `journal folder … already owned (pid=…, boot=…)` | Check the PID and startup UUID, stop the other writer cleanly or use a separate `MCP_JOURNAL_DIR`. `unknown` means diagnostic metadata was unavailable. Never delete the lock database or `audit-owner.json` to force access. |
| `check storage, AUDIT_SINK and repo upload authentication` | Check numeric settings against their allowed ranges and verify that the journal folder can be opened. |
| `repository lookup unavailable; keeping the pinned repository ID and branch` | Temporary lookup failure. Only an existing matching name and branch can continue. Restore connectivity and restart to verify the current ID. |
| `repository ID changed …; new stream, old backlog stays pinned` | Confirm the replacement is intended. Restore access to the original ID to drain old records. Never redirect those records by name. A rename alone with unchanged ID and branch keeps the stream. |
| `AUDIT_STORAGE_FULL` or `OUTCOME_UNKNOWN` | A row-specific failure does not invalidate other rows. A failed storage transaction can affect the whole group. Free space or restore uploads. An admission refusal prevents the write; for an unknown result, inspect the destination before repeating it. The writer attempts settlement every 1 second for up to 64 failed outcomes, releases each 12 KiB reservation only with a committed replacement record and never reruns the effect. Still-pending intents are recovered on restart. |

See [Journal](JOURNAL.md) for the corresponding stdio and HTTP guarantees.

## PC provider (preview)

[PC mode](HOSTING.md#pc-mode-preview-off-by-default) returns caller failures as JSON-RPC `-32000` with `error.data.code`. It cannot start a PC or fall back to Actions.

| Symptom | Action |
|---|---|
| `PC_OFFLINE` — PC offline | No execution. Check the Worker opt-in, principal mapping and foreground connector. Reconnect before retrying. Wake and handover are disabled. |
| `PC_BUSY` or `PC_DRAINING` | Not executed. Wait for capacity or a new registration. |
| `PC_BAD_REQUEST` | Correct the request, ID, method or envelope size before retrying. |
| `OUTCOME_UNKNOWN` | Execution may have occurred. Check the target; never automatically retry a write. |
| Connector `PC_AUTH` (401/403) or `PC_BAD_VERSION` (400) | Check the connection-specific token hash or upgrade to protocol v1. Do not send secrets in URLs or logs. |
| Connector `PC_STALE` (409) | Stop the old process. A competing boot must wait for release or for the 60-second lease to expire. |
| Connector 503 `PC_OFFLINE` with `reregister:true` | Register the same boot at the next generation; do not replay the old exchange. Ordinary 503 `PC_UNAVAILABLE` is transient. A discarded reply is acknowledged, not executed again. |

## Policy store comparison

**Follow affects saves before you switch writers.** With both switches on, even KV saves wait for the Book to check mode and acknowledge the start and finish of a write. If the Book cannot be reached, ordinary saves return 503 and admin lists that load profiles may fail. Sign-ins continue with registration queued. Emergency Stop uses a direct marked KV write if a marker is unavailable or conflicts exhaust the retries. Resume removes the marker from the policy document.

**Outstanding write markers:** a missing finish can leave a marker. Ordinary saves continue past 32; switching remains blocked. Wait for all writes and sign-ins to finish. Compare the copies and, if necessary, refresh the comparison copy from verified KV. When identical, the owner can confirm **Clear stuck markers**. Check the reported count and compare again. Never clear a marker for a running write. After **Clear stuck markers**, the store ignores a late finish from a cleared write, so **Flip** may still be refused until the next ordinary save completes.

Before switching, repair gaps and require `seed_equal` yes on every check for 72 hours. Historical gaps need not reset to zero.

- **saved, not yet in force (publishing)**: the store accepted the change but KV has not confirmed it. The previous permissions may still apply. Use **Retry publication** or wait for the next 5-minute check. Do not flip back or repeat the save.
- **live copy behind the store**: KV matches an older published version. The next scheduled check republishes the latest stored text. You can also use **Retry publication**. Do not re-seed from the older text.
- **live copy differs** (409): KV is neither the current version nor one of the last 32 published versions. Normal writes are blocked. Investigate before accepting the live text with **Re-seed copy**. A marked Stop is applied over the stored restrictions instead.
- **changed meanwhile, nothing saved** (409): reload after the initial attempt and 3 retries conflicted. **Compare copies again before continuing** means the comparison or writer changed, or a classic write has not finished. Wait and compare again.
- **policy storage unavailable, nothing changed** (503): check the binding and storage. Stop can still use its marked fallback and sign-in can queue registration. **save outcome unknown; compare copies before retrying** means the reply was lost; do not assume the save failed.

- **gap increased:** the observed base differed from the Book. Delivery may have been missed or reordered. The Book reads KV to refresh its private copy, rather than replaying a late payload. If recovery fails, the gap remains visible; compare again after the next 5-minute check. No permission is published back to KV.
- **would_conflict increased:** two observations used the same recent base and the later one did not match the Book. Review overlapping saves and delivery order; this is diagnostic only, not a rejected save. The comparison retains 32 recent base digests internally.
- **seed_equal: no** means the last completed follow cron check differed before repair. Manual re-seeding does not erase this result. **not checked** means no result yet. If KV changes during all 3 comparison attempts, the panel reports comparison unavailable rather than claiming equality. Retry when saves settle.

- **All connections identical: no**: the store is unseeded or the serialized documents differ. Check the differing IDs. Metadata, history or formatting alone can also cause a mismatch. Do not edit permissions just to make the comparison pass.
- **Policy comparison unavailable** or **Policy store unavailable**: check login, storage and bindings, then compare again. A missing source is not an empty policy.
- **Panel absent / 404**: check `POLICY_COPY=on` and `POLICY_BOOK`. The owner controls also require `POLICY_FOLLOW=on`. Keep the v7 binding and export.

## PC inbox archive (preview)

- After changing Actions settings, deploy from main. [Switch-on checklist](OWNER-SETUP.md#switch-on-checklist-rolling-repository-github-app-7-days).
  `PC_CONNECTIONS` is a secret, not a repository variable. Use the connector token digest, not the token itself.
  Missing optional secrets are deleted on deploy. Check `PC_INBOX_PAT_NAMES` for page-only PAT overrides.
- **Rotate now disabled:** `PC_PROVIDER=on` prevents hosted runner rotation. This is not a failed credential
  check. Do not change routing just to clear the warning. Check the current role and coordinate rollover with
  the owner. Previously sealed ranges remain pinned to their original destinations.
- **Archive write access not confirmed:** compare Repos (deployment configuration) with the selected inbox
  (effective override). `not_targeted` means the deployment is not using this role/repository. `role_unavailable`
  means check Variables read on the deployment repository and `PC_INBOX_REPO` or its `LOG_KEEP_REPO` fallback.
  `write_denied`, `unconfirmed` or `branch_missing` require checking Contents write and the configured branch.
  For `http_404` after rotation, check the App installation includes the successor. All-repository installations
  cover new repositories for that owner. Refresh after 60 seconds; status is not a successful archive receipt.
- `request_budget`: the alarm's 40-request ceiling was reached. Records remain queued. Check target count
  and variable-page count before retrying; the owner status check has its own budget.

When enabled, private inbox status includes `archive.last_archive`, cumulative `failures`, `next_due` (Unix milliseconds), `requested`, `error` and `targets` with each repository and its result. A pending target has not been verified. No credential or log content is returned.

- `invalid_config`, `credential`, `installation` or `http_401`/`http_403`: check Worker settings, App installation and Contents access. `not_private` refuses public, internal or mismatched repositories.
- `seal_changed`: restore the original target list and branch. `divergent`: inspect the exact path and read-back hashes; never overwrite a conflicting part or force a release. `archive_pending` means the PC must wait for the sealed prefix.
- **BLOCKED** in Maintenance → PC inbox: do not switch the archive off. If already off, restore the original settings and re-enable it. If the seal cannot complete, the owner can confirm **Abandon sealed batch** while recording remains enabled. No rows are released. Existing copies can be duplicated. Check Recent admin events and then let the PC publish or set corrected targets and choose **Archive now**. Refresh on a stale confirmation or busy alarm.
- `schedule_failed`: the event was committed. Check alarm availability and use **Archive now**; do not resubmit it. A page override takes priority over deployment settings until reset.
- A strict legacy Worker is remembered by its public `/health` version for the life of the PC connector (up to 32 entries). A version change allows another v1.1 offer. If version discovery is unavailable or the upgrade retained its version, restart the connector to clear the cache.
- `unconfirmed`, `release_failed`, `http_429` or server errors: records stay queued. Alarms retry after 1 minute, doubling to 1 hour, honoring longer numeric `Retry-After` seconds. A retry rechecks previously written files. No target is silently skipped. If the switch was disabled, re-enable only after checking configuration and schedule Archive now for a remaining backlog.
## Storage rollover failed

**Hosted drill only:** A skipped job needs main and repository variable `STORAGE_DRILL_ENABLED=on`. Check the deployed drill route, runner key and WakeLock if there is no initial PASS. Leader exit 86 followed by 125 seconds of silence is intentional. A dispatch interrupted after plan storage can resume that plan on the next dispatch with unchanged pointers. Do not edit the production lock, reset history or delete repositories.

Look for `writer check failed: reserve PAT - no write access (push=false)` in the storage alert. The runner log shows `storage writer check duration_ms=… retries=… failed=reserve PAT:no write access (push=false)`. Only the writer label and reason are reported, never a credential or GitHub response.

- **No access / no write access:** For `App`, grant the installation access to the new private repository and Contents write. For `user PAT` or `reserve PAT`, check the named token's repository selection, expiry and Contents write permission. `user PAT (audit)` means the dedicated `AUDIT_LOG_TOKEN`. Check any non-default audit branch too.
- **Rate limited:** Wait for the named writer's quota to reset. Another writer's quota cannot substitute for it.
- **Not answering:** Check GitHub availability and, for the App, installation token renewal. Each role check has one 6.5 s deadline. An unavailable App gets retries after 500 ms, 1 s and 2 s.
- **Wrong probe result:** Verify the repository identity and that the empty blob request returns HTTP 201 and the expected empty blob SHA. Do not edit the pointer by hand.
- **Repo not private:** Check that the successor is private, active and not archived. Do not publish to a public or internal repository.

`auto`, `user` and `reserve` check the user PAT and enabled reserves. `user` can fall back when quota runs out. For `auto`, check the successor's write rule first, then extra-token routing if the rule did not select a writer. An `extra token <label>` alert means to check that token's access and Contents write permission. An unavailable `only` rule blocks rollover. For `rate limited`, wait for quota to reset; for `no access`, check the rule and repository permissions. A dedicated audit token replaces the audit route.

Each attempt can create at most one repository. With PATs alone, the runner can skip unwritable existing candidates. A writer failure on a new repository, in an App-configured group or at final verification stops the attempt. The drill keeps its pinned credential and one candidate.

New PAT-only successors and App-path successors with a configured audit branch receive a deployment tag in their description. If a writer check fails, the coordinator remembers the successor name and ID. Grant Contents write only for an access denial. For rate limits, wait for quota to reset. If the writer is not answering, the next cycle retries automatically. For a privacy or probe error, check the repository and GitHub response. These writer failures keep the same retry target.

`previous successor <repo> dropped: <reason>` means the runner discarded the retry record, not the repository. This happens if the repository is missing, renamed, replaced, loses its deployment tag, is not private and active, exceeds 64 KiB or no longer contains exactly one README. Selection resumes automatically in the same cycle. You can inspect the named repository and its settings; no pointer edits or manual deletion are needed. Rollover never modifies or deletes the rejected repository.

For private creation failures check the deployment PAT's owner/organization creation rights and Administration permission. For Variables errors grant Variables read/write on the deployment repository, not just Contents. For writer failures check installation coverage of new private repositories and Contents write. In both the drill and hosted rotation, GitHub App installation tokens can return `push: false` even when writable. Rollover checks private repository metadata and verifies an empty Git blob with the App credential; it retries 403/404 up to 3 times (500 ms, 1 s, then 2 s backoff), without moving pointers on persistent failure. PAT push checks are unchanged. After correcting access, dispatch again without resetting pointers. With no pending plan the drill can reuse the next private, active, deployment-tagged repository only if it contains just a README and passes fresh write checks. For archival check Administration write. For a collision or partially edited pointers, inspect the numbered repository, deployment tag and drill state privately before retrying.

Check `storage.rollover` in runner status and the admin event log. Do not delete the previous repository or remove its read permissions. Check the deployment PAT's Administration, Variables write and Actions write permissions, the internal logs identity, audit credential and repository installation access. A secret that overrides `AUDIT_LOG_REPO` must be switched manually. If 5 audit history entries already exist, review them before adding another. Changing a pointer during a rotation can stop publication.

- **`<repo> skipped: missing branch <name>`:** In PAT-only rotation, the runner leaves an ordinary existing repository alone and tries the next number. It creates branches only on new or identity-checked remembered successors, never on a skipped repository. App-configured groups still stop on writer failure.
- **Branch provisioning:** `missing branch <name>` means the branch could not be established at the default head. Check the branch name, ref and branch rules. An existing divergent branch is never overwritten. For `rate limited`, wait for quota reset. For `not answering`, check GitHub availability and allow the next cycle to retry. For `no access`, check the audit writer’s Contents write permission.
- **`committed, handover pending`:** The switch succeeded. The runner retries only the local handover marker every 30 seconds. Check free space and write permissions in `RUNNER_TEMP`; do not rotate again or undo the variables.
- **App quota:** A zero sample expires at GitHub’s reported reset without needing another request. A longer cooldown still applies. An expired installation token or one with 60 seconds or less remaining needs renewal before pinning.

If GitHub accepted only some variable updates, the Worker keeps the previous view while the runner attempts to restore the values. A pending plan resumes on a later check. If handover fails, use **Hand over now** once the pointers are consistent. A failed archive upload never authorizes source deletion; retry housekeeping with the current backup repository. Size errors on individual files, rate limits and permission failures are not repository quota signals.

## Pending storage changes and missed housekeeping

**Admin → Repos** shows the affected roles, source, successor, age and recovery error. A live lease lasts 120 seconds from its last renewal. Wait while another writer holds it. After expiry the Worker cron (or a Save) checks the live Actions variables, including histories. A complete switch is committed; unchanged variables mean the switch was rolled back. For mixed values the Worker restores and verifies the previous values before closing the plan. Recovery records an admin event and requests a runner refresh, not a handover.

To retry immediately, choose **Resolve pending change** and confirm. If recovery fails, check variable permissions and the current pointers. A stale plan does not lock out Save. Recovery will not overwrite a manual correction to a pending variable. Only after failed recovery, **Clear plan (keep current pointers)** lets you retain the current configuration. Check all affected roles first, confirm the risk and type `CLEAR owner/repo` using the source shown. Clearing does not delete repositories or logs. Both locations remain in read history. A late failure report cannot move pointers.

**Admin → Status** shows the weekly housekeeping backstop’s last failure reason and time. A dispatch alone is not completion. Manual, dry, single-target, failed and cancelled runs do not satisfy the weekly schedule. Check permissions and the full scheduled run summary before intervening.

The backstop starts at most **2** runs per scheduled Sunday (hourly retries Sunday 03:30 through Saturday 23:59 UTC, one budget keyed by Sunday’s UTC date through the following Saturday, including across New Year). Set the repository variable `HOUSEKEEPING_BACKSTOP_MAX_PER_WEEK` to an integer from **1 to 5** and redeploy to change the limit. An accepted dispatch counts even if GitHub returns no run ID. At the limit, check **Status** for the failure and start count; no further backstop runs start that week. A preflight error warns and continues archive-first cleanup without spending a backstop start. A delayed scheduled run that finds verified backstop completion since the last schedule edit in this window exits successfully before deletion and reports `already completed this week`. A green run marked **partial** still needs attention: Status lists persistent errors by reason and count. Check the workflow summary for affected targets.

Blocked storage recovery continues checking live values, but sends an event and refresh only on a changed outcome or reason, with at most one reminder per hour while the same problem persists. Late failure reports still trigger an alert and refresh without replacing a newer rotation result.

## Incomplete usage after rotation

Usage reads the current audit destination and up to 5 previous repositories. For older destinations it reads only the branch indexes. Days present there are labelled `history_limit`; other days remain usable. A failed or truncated index cannot establish coverage and is reported as incomplete. `AUDIT_LOG_REPOS_OLD` can record `owner/repo@branch` (commas separate entries). A bare entry uses `AUDIT_LOG_BRANCH` when configured, otherwise its own default branch. Check read permission and the exact branch on each repository. On split UTC days the runner reads the raw audit files to distinguish copied calls from new calls. If those files are unavailable or counts disagree it cannot establish a full total. Legacy records without IDs are compared by exact normalized content and occurrence number; truly identical legacy calls on different shards cannot be distinguished from copies.

**Incomplete usage range** means the page cannot verify all requested data. Retry the read; do not interpret a partial count as a period total. A `YYYY-MM-DD.rebuild.json` marker beside a daily rollup means raw audit lines were kept but the summary needs repair. Check access first, then use `usage-rebuild` for the affected day from its original JSONL. Do not remove the marker to hide an error. Verify the destination and branch before rebuilding historical data.

## Connection draft after reload

Reload in the same browser tab while still signed in. Logout or an HTTP 401 clears all connection drafts in that tab. Closing the editor, confirming discard, or completing a save or reset removes the submitted draft. Newer edits made during a save are protected. If the stored baseline changed, the page opens conflict review immediately instead of sending a stale write. The **restored draft** banner identifies unsaved edits; the original comparison baseline is retained. Resolve concurrent changes and Save explicitly. If browser session storage is blocked, copy edits before reloading. Closing the tab ends the session.

## Policy store: BLOCKED versus pending

Choose **Admin → Policy store → Compare copies**. Pending means a saved revision has not been published to live KV. **BLOCKED** means the live copy also differs unexpectedly. Calls still use live permissions. Retry, re-seed and writer switches cannot resolve this conflict. Do not import again to force a result.

1. Review the differing connection IDs against the intended settings and private configuration history. Compare the live and pending digests and revision in **Review and publish pending version**. Cancel if the live changes are intentional or you cannot verify the pending permissions. No automatic merge is attempted.
2. Confirm only if the pending revision should replace live permissions. This can expand access. The private Policy Book archives both exact documents in `policy_reviews` before KV publication. No policy text is returned by the review action. A stale revision, changed digest, active Stop or failed archive prevents this write. A failed publication leaves the pending revision available for review.
3. Compare again after a lost reply. Verify the copies agree and publication is no longer pending before relying on the permissions. Resolve an emergency Stop through its existing controls, not this review.

### Download archived policy versions

In the authenticated Policy store panel, choose **List archived versions**, select the revision and side (live or pending), then **Download selected JSON**. The download checks the archived digest and does not restore or publish anything. Treat these files as private permission records.

## Shadow reconciliation health

The timed admin status reports `last_reconcile_at` (attempt), `last_attempt_outcome` and `last_success_at` separately. `lag_s` and `late` use the last full success. A failed or partial attempt does not reset age. More than 900 seconds since success is late. With no confirmed success, lag is unknown, not zero. Check the last reconciliation summary and gate state before treating the shadow as current.

## Deployment: absent settings and pending profile imports

When `ADMIN_MASTER_PASSWORD` is removed, deployment checks Worker secret binding names, not values. It lists up to 4 times with waits of 1, 2 and 3 seconds. A still-present binding or an unverifiable listing fails deployment. Check the selected Worker and account permissions before retrying.

`accepted: true` means the import was accepted, not necessarily published. Deployment checks `published` and `publish_pending`, polling the same publication ID up to 4 times, 3 seconds apart, with an 8-second timeout per status request. A pending or unconfirmed result produces a warning in the Actions log and step summary. Check **Compare copies** before relying on the change. The workflow does not replay the import while polling.
