# Using the custom GitHub MCP

What this file is for: how to connect to the server and use its tools, what each setting and limit does, and which
errors mean "try again". See the [changelog](../CHANGELOG.md) for release history.

For any MCP client (Copilot Studio agents, VS Code, Claude, scripts). Set up your own copy first: [SETUP.md](SETUP.md).
Every tool's arguments: [TOOLS.md](TOOLS.md) (generated from the code); every command explained with examples: [commands/](commands/README.md). Rules to paste into an agent:
[AGENT-INSTRUCTIONS.md](AGENT-INSTRUCTIONS.md). Something not working: [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Connection

For ready-to-use hosted examples, see [Connect a client](CONNECT.md).

### Repository and branch limits

With a repository list, calls must identify an allowed repository. An owner, user or organization alone requires the explicit `OWNER/*` entry. For example, `acme/widget` allows `repo:acme/widget` in a search, but not `org:acme` or a team membership listing. Unscoped searches, `search_users`, `get_teams` and account-wide REST reads such as `/user/repos` are refused. To search repositories, include an allowed scope in the query itself.

The repository-free exceptions are `get_me`, `server_info`, `wake_runner`, `upload_chunk`, `delete_upload`, `GET /rate_limit` via `github_api`, and the session-bound `git_run`, `git_session_write` and `git_session_close`. Other permission checks still apply. Opening a session and pushing still require a repository. For `fetch_url` on a repository-limited connection, supply `owner` and `repo` even in `send` mode. Repeat both with `download_id` on every poll and slice request; do not repeat `url`.

When write branches are limited, supply plain names such as `agent/topic`, including for `update_ref`. Do not prefix them with `heads/`, `refs/` or `tags/`, or include `..` or `@{`. For a transfer, name the destination branch explicitly or the source name becomes the destination. Moving also requires permission to delete the source branch.

**`full_app` account limits.** The target must be in `ALLOWED_OWNERS` on the Worker and runner (exact login, case-insensitive). The Worker defaults to the owner of `GH_REPO`. The hosted runner gets `ALLOWED_OWNERS` from `runner.yml`, which defaults to `github.repository_owner` and does not set `GH_REPO`. Set `ALLOWED_OWNERS` or `GH_REPO` explicitly on a local runner; without either, no account is allowed. The App still needs an approved installation for installation commands, and a connection’s repository list can narrow access further. `accounts` lists only permitted accounts. Adding another token or approving an installation does not expand the deployment list. Update both deployments and restart the runner after changing owners.

The runner’s blob download route refuses the path segments `.` and `..`, but accepts repository names such as `.github`. Storage and fetch failures do not expose local paths or upstream error details.


| Field | Value |
|---|---|
| Server URL | `https://github-mcp.<your-account-subdomain>.workers.dev/mcp` |
| Transport | Streamable HTTP (POST only; JSON replies) |
| Authentication | **API key** |
| Parameter type | **Header** |
| Header name | `Authorization` |
| Key value | `Bearer <one of the keys in MCP_KEY>` (the word `Bearer` and one space are part of the value) |

Copilot Studio: agent -> Tools -> Add a tool -> New tool -> Model Context Protocol -> fill the table above -> Create
-> create the connection (paste the key value) -> Add to agent.

Give each agent or platform its own key (comma separated in `MCP_KEY`), so one can be removed alone.

## What happens on the first call

The tools run on a GitHub Actions job that sleeps when nobody uses it.

- `initialize`, `tools/list`, `ping` are answered at once by the Worker, even while the runner sleeps (`initialize`
  also starts the runner in the background).
- A tool call while the runner sleeps returns: *"the runner ... is starting. Wait about 60 seconds, then call the same
  tool again with the same arguments. Nothing was changed by this call."*
- Typical start: 1-2 minutes from the first call. After that every call is forwarded directly.
- The runner stops after **15 minutes** without requests (at most 345 minutes per run; the next call starts a new one).
- `wake_runner` tool: start it ahead of time (for example at the start of a conversation).

Agent instruction that works well: *"If a custom GitHub MCP tool says it is starting, wait about a minute and call the
same tool again with the same arguments."*

## Tools

1. **Every official tool**: github-mcp-server (pinned version, see `runner/run.sh`) with all toolsets on, write tools
   subject to [client confirmation rules](PROTOCOL.md).
2. **Every tool that exists only on GitHub's hosted MCP server** (`api.githubcopilot.com/mcp/`), e.g. Copilot Spaces
   and `github_support_docs_search`: bridged with the same token. Tools the hosted server shows only to some accounts
   (e.g. `create_pull_request_with_copilot`, which needs the Copilot coding agent) appear when your account has them.
3. **Our own tools:** [TOOLS.md](TOOLS.md) is the generated list, including App commands (`full_app`). See [command examples](commands/README.md) for individual tools. The exact binary and large-file tools include:

| Tool | Use |
|---|---|
| `read_file_any_size` | any file up to 100 MB, exact bytes; always size, SHA-256, git blob sha; content inline when the slice is at most `max_inline_bytes` (default 30000, max 200000); `offset` / `length` for slices; `as`: auto / text / base64 / none / link (a resource link instead of the content) / image (PNG/JPEG/GIF/WebP up to 1 MiB as an MCP image item) |
| `write_binary` | one file with exact bytes; source `content_base64`, `url` (https, the runner downloads it) or `upload_id`; `expected_sha256` refuses on mismatch; never forced |
| `upload_chunk` | big files in small pieces (e.g. 3,600 base64 characters); start with `seq` 0 and no `upload_id`; pieces live only while the runner is up; store limits: see "Uploading more" |
| `commit_files` | many files in one atomic commit (text, base64, upload_id, delete); retries if the branch moved, unless `expected_head_sha` is given; deleting a path that is not there is skipped and listed in `not_found`; `dry_run` / `plan` (see below) |
| `append_text` | append on the server side (old content never passes through the client); safe with parallel writers; `dry_run` / `plan` |
| `list_files` | files under a folder with size, blob sha, MIME type, over-1-MiB flag |

4. **`wake_runner`** (Worker).

**Preview first: `dry_run` and `plan`.** `commit_files`, `patch_text`, `append_text` and `undo_commit` take
`dry_run: true`: nothing is written; the reply shows what would change (a diff per file, blob shas) and a `plan`
token. The same call with `plan: <token>` then writes exactly that, or refuses if the branch moved meanwhile (run the
dry run again).

Guards in our tools: owner must be in `ALLOWED_OWNERS` (default: the owner of your repository); writes refuse
`.git/`, absolute paths, `..`, empty segments and backslashes, and `.github/workflows/` unless the connection's
*workflows* setting allows it (admin page; [PERMISSIONS.md](PERMISSIONS.md)).

## File write integrity and retries

- `upload_chunk`: only a new sequence 0 without an ID creates a directory. Expired, empty or missing uploads cannot be continued. A replacement is verified in a temporary sibling before rename. A delayed commit marks only the generation it consumed as spent.
- `append_text`: use an idempotency key. A lost ref response is checked against the tip and its history. If the result is unknown, inspect the candidate commit before any new write. The runner does not replay an ambiguous append while its key is retained. Records are process-local (defaults: 86,400,000 ms and 2,000 entries); they cannot guarantee deduplication after eviction, expiry or handover.
- `patch_text`: a branch retry may proceed if the target blob is unchanged. For changed blobs every positional replacement must have a matching `expect`; `at_line` has no such guard and requires a fresh read. Multi-file edits fail together.
- `fetch_url`: one target ref update publishes a split save. A running job is not confirmation: poll the same `download_id`. A terminal failure is an MCP error, not a successful save. Check the target history on uncertain outcomes. All integrity checks are runner-side, with no new Worker calls or KV receipts.

Use generated `read_calls` as returned: each includes its own inline budget and immutable commit or blob. For padded reads use `next_call` with `blob_sha` instead of repeating a branch. URL and ZIP slices advance by bytes delivered. The folder cache counts both extracted files and the ZIP against 256 MiB. It evicts other entries before the active folder and keeps the last entry even over budget, so slices reuse the same download until expiry or eviction. A full commit SHA avoids the extra GitHub lookup used to resolve a branch. A plain `download_folder` read ignores the key. Some clients may still ask for confirmation because `save_to` can write.

When replacing an older split download with fewer parts, verify and remove leftover higher parts manually if the checksum file lacks part IDs. At 1,000 directory entries the runner checks Git trees instead of relying on a capped listing. Use only the first checksum line for verification (`head -n 1 ./file.parts.sha256 | sha256sum -c -`, or `shasum -a 256 -c -` on macOS).

Each runner reserves up to 6,000,000,000 bytes for downloads (running jobs reserve `max_bytes`, retained files count actual bytes). A sweep every 60 seconds expires idle send files after 60 minutes and failed jobs after 10 minutes. Startup and periodic recovery inspect up to 64 local directory entries per pass, removing only recognized jobs with a dead owner PID. Legacy unmarked folders and uncertain owners require manual inspection. Stats include `cleanup_failures`, `recovered` and `reserved_bytes`.

### Discovery, delivery and usage counts

Official and hosted discovery follow up to 20 pages per backend, with at most 512 definitions per backend. Cold calls share discovery even with strict argument checks off. Each backend keeps its last valid list and refreshes on demand after 5 minutes. With the hosted bridge on, failed discovery retries after 1, 2, 4, 8, 16, 32 then 60 seconds. A missing route during degraded discovery is not sent to another backend. An incomplete list is not published to the Worker. Catalog updates use existing registrations only.

Hosted requests select the identity by tool before initialization. Each identity shares one pending handshake. Hosted HTTP 400/404 clears the affected session. Discovery and confirmed reads retry once on a fresh session with the same identity, without another Worker request. Writes are never replayed; retry explicitly. Cold discovery waits up to 3 seconds; warm calls use the last valid catalog during background refresh. The runner matches JSON and SSE request IDs. The Worker streams classic reads unchanged and checks write replies for a matching ID. Runner HTTP 4xx indicates refusal, not an uncertain write. For keyed operations, the initial call keeps its GitHub request counts; a cached replay contributes none.

`github.find` checks every distinct word, with a 2,048-character query limit. `gh_run` marks oversized stdout and stderr separately. For `--json` over 60,000 characters, stdout is a JSON summary instead of a broken prefix; narrow the fields or use `--jq`. All text blocks share the output budget, including the trimming notice.

### Aggregator results and retries

- `pull_request_read` uses `page` and `perPage` for `get_files`, commits, reviews, comments and check runs. Only `get_review_comments` uses `after`. With `all_pages`, check `_auto_paging.complete` and `_auto_paging.error`; absent or stalled cursor evidence is not proof of completion. For a budget stop, continue from `_auto_paging.next` with the original filters. Partial replies reserve up to 256 characters when possible. A missing or stalled cursor returns `complete:false` and no safe next cursor. For a partial first page use `page_offset` exactly as returned, with the original page size and filters. Only a single oversized item requires narrowing the query before retrying.
- `repo_overview` still defaults to 100 entries (1–300), depth 1 (1–3). When capped, folders and submodules are selected shallowest first, then files by turns across parents. Rows still display in lexical order. `directories_omitted` includes submodules; `files_omitted` counts eligible files omitted locally. `github_truncated` separately signals incomplete upstream totals. To explore an omitted subtree use `list_files` with `path` and a pinned commit.
- A hosted session-expired refusal clears that session. The write is not replayed; retry explicitly to initialize a new session. HTTP 401/403 is a definite authorization refusal. A PR number, path or line number such as 547 is not a server status.
- If three rounds of trimming do not fit a JSON reply, a read may show only control fields and a trimming notice rather than a partial JSON string.
- A shortened reply describes display size, not whether a write happened. Check `isError`, `failed`, `refused`, commit/receipt fields and any `outcome_unknown`. After a lost or malformed write reply, inspect the destination before resubmitting. A retained key blocks automatic replay in this process only. Official branch writes retry only explicit non-fast-forward or expected/current ref conflicts, not generic update failures or 5xx responses.
- A `fetch_url` job returning `running` is counted through final cleanup, even without polling. Shutdown drains accepted jobs and refuses new downloads. Poll by ID while the runner is available. If the shutdown deadline expires, the runner log identifies unresolved jobs; verify saves in the destination repository. Jobs are not migrated to another process.

### Upload errors

Upload successes retain the runner response body. Failures use safe JSON instead of runner diagnostics. Check `reason`: `invalid_or_expired` (request a fresh target), `bad_size` (known Content-Length mismatch), `bad_request` (unspecified runner HTTP 400), `too_large`, `bad_id`, `expired`, `conflict`, `unauthorized`, `forbidden`, `rate_limited`, `unavailable` or `refused`. A target belonging to another connection gets the same response as an unknown or expired target.

## Limits

- GitHub: 100 MB per file.
- Cloudflare: see [Costs and limits](COSTS.md) for the daily request and storage budgets.

- Each client has its own limit on tool argument size; use `upload_chunk` when a file does not fit in one call.
- Notifications tools need a classic token (GitHub does not accept fine-grained tokens there).

<a id="uploading-more--upload-store-limits-runner-0161--worker-076"></a>
## Uploading more — upload store limits

`upload_chunk` keeps pieces on the runner's disk in ONE pool for the whole runner. Defaults: an upload unused for **60 min** is deleted, at most **50** uploads and **2000 MB** together, and **256 MB** of disk must stay free (the runner has about 88 GB free). A piece over a limit is refused with `upload_chunk refused, piece not stored: ...` (nothing written; send it again later).

| Variable | Default | Allowed | `off` means |
|---|---|---|---|
| `UPLOAD_IDLE_MS` | 3600000 (60 min) | 60000 .. 604800000 (7 days) | never delete idle uploads |
| `UPLOAD_MAX_OPEN` | 50 | 1 .. 1000000 | no count limit |
| `UPLOAD_MAX_TOTAL_MB` | 2000 | 50 .. 10000000 | no total limit (only the free-disk floor) |
| `UPLOAD_MIN_FREE_MB` | 256 | 0 .. 1000000 | no floor: the disk may fill and other tools fail |

Three ways to change them, all writing the same **repo variables** (the single source of truth):
1. **Admin page → Runner settings** — shows the current values, refuses invalid ones before anything is written; empty = default.
2. **GitHub** → Settings → Secrets and variables → Actions → Variables.
3. **An LLM**: `gh_run` with `["variable","set","UPLOAD_MAX_OPEN","--body","500"]` (or `github_api` PATCH `/repos/<owner>/github-mcp/actions/variables/UPLOAD_MAX_OPEN`).

The runner reads them **when it starts**: a running runner keeps its old values until it stops (15 idle minutes) or is restarted. Check with `server_info` → `uploads` (current limits, `free_mb`, and `config_warnings` listing any value that was invalid and replaced by the default).

Other limits that usually bite first: GitHub refuses a single file over 100 MB without Git LFS (`concat_parts` / `write_binary` results are capped at 100 MB); one `upload_chunk` piece given as a `file://` path is at most 4 MiB; uploads never survive the runner (throwaway VM), so finish an upload within one runner run.

<a id="big-files-runner-0210-and-measured-upload-speed"></a>
### Big files and measured upload speed

GitHub's REST blob API refuses large files ("Sorry, your input was too large to process": 48 MB refused, 24 MB accepted, measured 2026-12-02) although git itself allows up to 100 MB per file. Since runner 0.21.0 every committing tool (`write_binary`, `commit_files`, `concat_parts`, `copy_path`, ...) sends files of 30 MB or more — and any file GitHub calls too large — with **git** instead: a temporary carrier commit is pushed to a hidden ref `refs/mcp-tmp/blobs-<random>` (a tag `mcp-tmp-blobs-<random>` only if GitHub refuses that namespace), the real commit is then made exactly as before (atomic, never forced, `expected_head_sha` and retries unchanged), and the carrier ref is deleted. The result shows `"via": "git"` for such files. No push workflow fires for the hidden ref.

Load test (workflow "dev: test - upload load", `e2e-load.yml`, sizes are inputs): 24 MB in 1 MB pieces uploaded at ~11.5 MB/s; 8 uploads × 4 × 768 KB in parallel at ~21.6 MB/s; piece latency p50 ~360 ms, p95 ~650 ms; 90 pieces of 1 MB p50 ~190 ms; runner memory peak 2.1 %; no errors, no retries. After a successful `write_binary` / `commit_files` an upload is **spent** (runner 0.21.1): it stays usable, so the commit can be repeated, but when a new upload would cross `UPLOAD_MAX_OPEN` or `UPLOAD_MAX_TOTAL_MB`, spent uploads are deleted first, oldest first, instead of refusing the new one (seen live: committed uploads from one load run blocked the next at 50). Unfinished uploads are never deleted to make room. Sending a new piece to a spent upload makes it unspent. `server_info` → `uploads.spent` / `uploads.evicted_spent`. Parallel calls: the runner's tunnel takes at most 200 calls in flight; more get `RUNNER_BUSY (retryable)`.

**Big multi-file commits (runner 0.21.2).** A single `commit_files` of 30 files / 409 MB took longer than the Worker's 110 s limit when every file went through the REST blob API one by one (measured 2026-12-02). Now: when the files that would go through REST add up to **64 MB or more**, all of them are sent in **one git push** (same temporary ref, deleted afterwards); smaller commits create REST blobs **4 at a time**. The resulting commit is the same either way.

**Clearing abandoned uploads: `delete_upload` (runner 0.22.0).** An upload that was never finished (a client crashed, a run failed) is never cleared automatically to make room — only after 60 idle minutes or a runner restart. `delete_upload` removes it at once: `{ "upload_id": "..." }`, `{ "upload_ids": [...] }` (up to 100), or `{ "idle_minutes": 20 }` (every upload untouched for 20+ minutes). Reply: `deleted` (id, bytes, pieces, spent, idle_minutes), `not_found`, `freed_bytes`, `uploads_now`. Unknown ids go to `not_found`, so repeating the call is safe. Nothing on GitHub changes; permission class = write (same as `upload_chunk`). Reach it through the `github` tool: `{ "tool": "delete_upload", "arguments": { ... } }`. `server_info.uploads.deleted` counts deletions.

<a id="memory-guard--no-crash-on-big-files-runner-0170"></a>
## Memory guard — no crash on big files

Some tools hold whole files in memory (`concat_parts`, `copy_path` across repos, `grep_repo`, `download_folder`: up to 100–300 MB each). Several at once used to risk the runner server dying mid-call. Now:

| Variable | Default | Allowed | What happens |
|---|---|---|---|
| `MEM_REFUSE_PCT` | 85 | 30 .. 99, `off` | above this % of memory a NEW tool call is refused before it starts: `RUNNER_LOW_MEMORY (retryable)`, nothing read or changed; running calls finish |
| `MEM_RESTART_PCT` | 92 | 30 .. 99, `off` | above this % and with NO call running, the server restarts itself at once (same tunnel, same registration); calls in that second get `RUNNER_RESTARTING (retryable)` |

Memory % = the higher of JS heap used / heap limit and process memory / machine RAM. A forced garbage collection is tried before refusing or restarting. A restart keeps uploads (on disk) but drops in-memory state: open git sessions (their folders are deleted), idempotency keys, the call queue. At most 5 restarts per runner (`SUPERVISE_MAX_RESTARTS`); after that the run ends red so it shows in the Actions list. `server_info` → `memory` shows `pct`, heap / RSS / machine MB, `peak_pct`, `refused`, `restarts`, the limits and any `config_warnings`. Change the limits like the upload limits: admin page → Runner settings, repo variable, or `gh variable set MEM_REFUSE_PCT --body 90`; next runner start.

Scratch folders (`git-sessions`, `gh-cli`, uploads) are deleted when the runner stops and, for git / gh, after every planned restart; each `gh_run` call already deletes its own folder.

<a id="reserve-token--more-than-5000-calls-an-hour-runner-0180-todo-6-103"></a>
## Reserve token — more than 5,000 calls an hour

(#103 = the TODO item "reserve token".) GitHub gives a personal token 5,000 REST calls per hour **per account**: every token of the same account shares that one bucket, so a second PAT of the same account adds nothing. A reserve only helps with its own bucket:

| Reserve | Own bucket | Set up |
|---|---|---|
| **GitHub App** (recommended, works with one account) | at least 5,000/h per installation; +50/h per repo above 20 repos; at most 12,500/h | variable `GH_APP_ID`, secret `GH_APP_PRIVATE_KEY`, optional variable `GH_APP_INSTALLATION_ID` (OWNER-SETUP.md) |
| PAT of **another** GitHub account | that account's 5,000/h | secret `MCP_GH_PAT_B`; `runner.yml` passes it to runner A as `RESERVE_PAT` (on runner B of the split layout the roles swap: `MCP_GH_PAT_B` is B's main token and `MCP_GH_PAT` its `RESERVE_PAT`). Checked at start: same account → not used, reason in `server_info` |

How it works: the main token `MCP_GH_PAT` is used until it has `TOKEN_RESERVE_SWITCH_AT` (100) calls left this hour or GitHub answers "rate limit"; then the reserve with the most calls left takes over until the main token's hour resets. `off` = never use a reserve. Our own tools repeat a call GitHub refused for rate limit once with the reserve (GitHub did not carry it out). Official read tools (`get_*`, `list_*`, `search_*`) are repeated too; official write tools are not (one tool can make several GitHub calls) — the reply says the next call uses the reserve. `gh_run`, git sessions and the hosted MCP bridge take the current token per call.

Differences while the **App** token is in use: commits and comments show the app (`<app-name>[bot]`) as author; the app only reaches repos it is installed on and only with the permissions you gave it; a few endpoints are not open to apps (e.g. `/user/...`, gists, starring, creating or forking a repo into your account) — those calls keep using the main token while it has calls left (`server_info` → `tokens.user_scoped_on_primary`). A 403 that only *says* "rate limit" while the token still has calls left (the runner checks `/rate_limit`, which is free) is reported as a refusal and does not switch tokens. `server_info` → `tokens` shows which token is active, each token's account, calls left and reset time (never the tokens).

<a id="extra-github-tokens--other-accounts-repositories-runner-0480--worker-0170-131"></a>
## Extra GitHub tokens — other accounts' repositories

A PAT of **another** GitHub account (e.g. a friend's, for a joint project in their account) can be added; nothing
changes in how you call tools. For each call that names `owner` + `repo`, the server picks the token:

- the extra tokens that can reach that repository (push access for writes) and that this connection may use;
- preference **mine** (default): the main token whenever IT can do the call; the extra token only where it is needed
  (a repository the main account can't see, or can't push to);
- preference **this**: the extra token for every repository it reaches.

Covered: custom tools (REST), official tools, `github_api` on `/repos/...`, git sessions (clone + push) and `gh_run`.
Owners an extra token reaches are added to `ALLOWED_OWNERS` automatically (re-checked every 10 minutes).

Where tokens come from:

| source | how | applies |
|---|---|---|
| admin page → **Extra GitHub tokens** | name + token + preference; checked with GitHub (`/user`) before saving; stored AES-GCM encrypted in KV | within about a minute |
| repo secret `EXTRA_GH_PATS` | one `name=token[,mine\|this]` per line | next runner start (runner.yml must pass it) |
| admin page → **Add a GitHub App** | name + App ID + private key (.pem) + preference; checked with GitHub (`/app`) before saving; key stored AES-GCM encrypted in KV. The runner lists the App's installations, mints one installation token each (renewed before expiry) and treats their repositories as this name's | within about a minute |

Per connection (admin page → Connections → *extra tokens*): `default` (all when the tier can write, none when
read-only), `all`, `none`, or a list of names. `server_info.tokens.extra` shows each token's account, repository count,
expiry and use counts (never the token). Commits made with an extra token appear as that account. Ask for a
fine-grained, repository-limited, expiring token; remove it on the admin page when the project ends.

<a id="choosing-the-github-identity-per-call--token-runner-0490-152"></a>
## Choosing the GitHub identity per call — `token`

Every tool that talks to GitHub takes an optional `token` argument (not `server_info`, `upload_chunk`,
`delete_upload`, `run_command` (local mode only, [LOCAL.md](LOCAL.md)), `wake_runner`):

| `token` | Runs as | Hourly pool | Author shown on commits / PRs / comments |
|---|---|---|---|
| `auto` (default) | the server decides: the main token, the reserve when the main one runs low ([Reserve token](#reserve-token--more-than-5000-calls-an-hour-runner-0180-todo-6-103)), extra tokens per repository ([Extra GitHub tokens](#extra-github-tokens--other-accounts-repositories-runner-0480--worker-0170-131)) | — | — |
| `user` | the owner, with the main token (`MCP_GH_PAT`) | the owner's 5,000/hour, **shared** with every app the owner has authorized on GitHub (PATs, OAuth apps, GitHub Apps acting as the user) | the owner |
| `reserve` | the reserve: the GitHub App installation (`<app>[bot]`) or `RESERVE_PAT` | the reserve's own pool | the app's bot (or the reserve account) |

Example: `{"owner":"me","repo":"site","branch":"main","path":"a.txt","text":"hi","message":"m","token":"reserve"}`;
through the prefix tool the argument goes inside `arguments`: `github {"tool":"create_or_update_file","arguments":{...,"token":"user"}}`.

Rules:
- **No silent fallback.** `user` when the main token has no calls left -> `RATE_LIMITED: ... until <time>`; `reserve` when
  the reserve is exhausted -> the same for the reserve. An explicit choice is never repeated with the other token.
- **Refused before anything is sent** (`TOKEN_CHOICE_REFUSED`): `reserve` for calls that only work as the signed-in
  user (`get_me`, notifications, gists, stars, `create_repository`, `fork_repository`, Copilot spaces, user Projects,
  `github_api` paths under `/user`, `/notifications`, `/gists`); `reserve` when no reserve is set up or
  `TOKEN_RESERVE_SWITCH_AT=off`; a value other than `auto` / `user` / `reserve`.
- With `user` or `reserve` the extra per-repository tokens (#131) are not used: the caller asked for one identity.
- git sessions, `gh_run` and big-file pushes use the chosen identity for clone / push too.
- The audit line records the source used (`token: primary` / `app` / `reserve_pat`, names only).
- `server_info.tokens.choice` counts calls per choice and refusals.
- `idempotency_key` repeats only match the same choice (a different `token` is a different call).
- **Owner pin (Worker 0.23.0):** admin page → Connections → *GitHub identity* = `auto` (default) / `user` / `reserve`.
  A pinned connection always runs as that identity; it may still pass the pinned value or `auto`, any other `token`
  is refused (`this connection is pinned to token "reserve" by the owner`). The Worker sends the pin on every call
  (header `x-mcp-token-pin`, never taken from the client). Removing a pin, or `reserve` -> `user`, asks for
  confirmation like other changes that give more access.
- **Owner allow-list (runner 0.50.0 / Worker 0.25.0, #155):** admin page → Connections → *GitHub tokens it may use* =
  `default` or a list of `main` (owner's token), `reserve` (GitHub App / `RESERVE_PAT`) and extra token names. The
  Worker sends it on every call (`x-mcp-token-access` for main / reserve, `x-mcp-tokens` for extra names; never taken
  from the client). The runner never uses a token outside the list: without `main`, an extra token that reaches the
  repository is used even where the owner's token could; without `reserve`, there is no switch to the reserve when
  the owner's token runs low; `token: "user"` / `"reserve"` outside the list and user-scoped tools without `main` are
  refused before anything runs (`TOKEN_NOT_ALLOWED`); a call none of the listed tokens can do is refused with
  nothing sent to GitHub.
- **Per-repository rules (runner 0.51.0, #156):** with `token` `auto` (or absent), a repository rule set on the admin
  page (*Token rules per repository*, e.g. `me/site = reserve`, `friend/game = friend only`) picks the token for that
  repository. It never widens the connection. An `only` rule that cannot run answers
  `REPO_TOKEN_RULE: the rule "…" allows only that token for owner/repo, and …. Nothing was sent to GitHub.`
  Details: [ADMIN.md → Token rules per repository](ADMIN.md#token-rules-per-repository).
- **The server's own calls (#157):** audit-log writes, label look-ups and safety-check reads follow the admin page's
  *Internal actions* choice (auto / reserve / user per area), not the call's rules.
  Details: [ADMIN.md → Internal actions](ADMIN.md#internal-actions).

<a id="long-sessions--hand-over-to-a-fresh-runner-runner-0190--worker-077"></a>
## Long sessions — hand-over to a fresh runner

A runner is one GitHub Actions job and must stop before GitHub's 6-hour cap: at most `MAX_MINUTES` (345). A runner still busy at `MAX_MINUTES - HANDOVER_MINUTES` (330 min) starts its successor itself. The new runner registers with the Worker, which sends every new call to it. The old one notices (another run id in the Worker's `/health`), keeps answering for 30 s more, waits for calls still running (up to 120 s) and stops. Clients see no gap, at most one call that takes a little longer.

Not carried over: unfinished uploads (`upload_chunk`) and open git sessions live on the old runner only. In the last 20 minutes `upload_chunk` replies carry a `warning`; `server_info` → `lifecycle` shows `handover_at`, `ends_by`, `minutes_left`, `slot` and `started_by`. If the new runner cannot start, the old one serves until `MAX_MINUTES` and the next call wakes a runner as usual.

| Variable | Default | Allowed | Notes |
|---|---|---|---|
| `MAX_MINUTES` | 345 | 20 .. 345 | lower only to test the hand-over |
| `HANDOVER_MINUTES` | 15 | 3 .. 120, `off` | `off` = no hand-over, the runner just stops at `MAX_MINUTES` |

The two runners use different concurrency slots in runner.yml (input `slot`: empty / `h`), so the new one does not queue behind the old. Change like the other runner settings: admin page → Runner settings, repo variable, or `gh variable set`; next runner start.

<a id="request-size-limit--one-call-at-most-2-mb-worker-080--runner-0200-79-part-4"></a>
## Request size limit — one call at most 2 MB

Every call passes through the Cloudflare Worker. On Cloudflare's free plan a Worker request gets **10 ms of CPU** and 128 MB of memory, and Cloudflare itself refuses request bodies over 100 MB. Reading and checking a call costs Worker CPU in proportion to its size (measured: ~1.5 ms at 1 MB, ~4 ms at 2 MB, ~8 ms at 4 MB), so the Worker refuses calls larger than `MCP_MAX_BODY_MB` **before reading them**:

`REQUEST_TOO_LARGE: this call is 3.0 MB; this server accepts up to 2 MB per call (owner setting MCP_MAX_BODY_MB). Nothing was read or changed. ...`

It comes back as a normal tool error (or JSON-RPC error 413 if the call's id isn't near the start). What to do: send big content in pieces with `upload_chunk` (e.g. up to 1 MB of base64 each), then `write_binary` / `commit_files` with the `upload_id`. Files over 100 MB need `concat_parts` from parts anyway.

| Variable | Default | Allowed | Notes |
|---|---|---|---|
| `MCP_MAX_BODY_MB` | 2 | 1 .. 100, `off` | `off` = only Cloudflare's own 100 MB cap. A **Worker** setting: applies within ~30 s, no runner restart. On the free plan keep 2–4; on Workers Paid (30 s CPU) you can raise it freely |

Change it on the admin page (Runner settings → row marked **Worker, applies at once**), or as the repo variable + workflow "Worker settings" (an LLM: `gh variable set MCP_MAX_BODY_MB --body 8`, then run `worker-settings.yml`). `/health` (with the runner key) shows `settings.max_body_mb`.

Also since this version the `github` / `github_call` wrapper is unwrapped by the **runner**, not re-encoded by the Worker: the Worker still checks permissions and writes the audit on the inner call, but forwards the caller's bytes unchanged (header `x-mcp-unwrap`). That halves the Worker CPU for big wrapped calls (2 MB: 8.8 → 3.8 ms). Older runners (no `unwrap` capability in their registration) still get the re-encoded call, so mixed versions keep working.

KV writes (free plan: 1,000 a day): no tool call, `tools/list` or `initialize` writes KV — a test enforces it. Writes happen only per runner start (registration, wake mark), per hand-over, and on settings / admin changes: a few dozen a day.

## Health

`GET https://github-mcp.<your-account-subdomain>.workers.dev/health` (no key): `runner` is `up`, `starting` or
`sleeping`. Client keys get the same basic response. Detailed health requires the runner key; the authenticated admin page uses the same detailed view. See [server_info visibility](SERVER-INFO.md).

<a id="extra-tools-runner-040-todo-78"></a>
## Extra tools

Gaps in the official GitHub MCP server, added on owner ruling 2026-12-01 (#78 = the TODO item "extra tools"). Per-connection permissions (#76, since added) apply to them like to every tool: [PERMISSIONS.md](PERMISSIONS.md). Prefer official tools when they can do the job.

| tool | use it for | arguments (required in bold) | guard |
|---|---|---|---|
| `read_blob` | exact bytes of a blob by SHA (e.g. old or deleted versions) | **owner, repo, blob_sha**, offset, length, max_inline_bytes, as, name_hint | verifies git blob SHA |
| `grep_repo` | search a whole repo incl. private ones (official code search can't) | **owner, repo, pattern**, ref, regex, ignore_case, path_prefix, path_regex, context, max_matches, max_file_bytes, max_line_chars (default 300, 20–5000; a longer line shows the part around the match), fields | 1 tarball download; binary/large files skipped |
| `patch_text` | edit big files without re-emitting them | **owner, repo, branch, message** + **path, edits** (one file) or **files** (`[{path, edits, expected_blob_sha}]`, up to 20 files / 200 edits, one commit), expected_blob_sha; each edit = **one** target + `new`: `old`, `regex` (+ `flags`), `after` / `before`, `between` (`[start, end]`, + `inclusive`), `lines` (`"7"`, `"120-140"`, 7 or `[120, 140]`; + `expect`), `at_line`; `count` (1 by default, 0 = all) or `nth` (1 = first, -1 = last); `ignore_whitespace` | any failing edit in any file -> nothing written; unknown edit fields refused; see [patch_text edit kinds](#patch_text-edit-kinds) |
| `delete_branch` | delete a branch | **owner, repo, branch**, expected_sha | refuses the default branch; returns the SHA to restore it |
| `update_ref` | move or rewind a branch or tag | **owner, repo, ref, sha**, force, expected_sha, create_if_missing | fast-forward only unless `force`; returns the old SHA to undo |
| `update_repository` | settings: name, description, homepage, visibility, default_branch, has_*, is_template, archived, merge options, topics | **owner, repo** + only the fields to change | sends only the given fields; topics via their own endpoint |
| `delete_repository` | delete a repo | **owner, repo, confirm** | `confirm` must equal `owner/repo` |
| `issue_dependencies` | blocked-by / blocking links | **owner, repo, issue_number, action** (list_blocked_by, list_blocking, add_blocked_by, remove_blocked_by), blocking_issue_number (the issue that blocks issue_number), blocking_owner, blocking_repo | lean output |
| `sub_issues` | list / add / remove / reprioritize sub-issues | **owner, repo, issue_number, action**, sub_issue_number, sub_owner, sub_repo, replace_parent, after_number, before_number | lean output |

PAT needs: Administration RW for `update_repository` / `delete_repository`; Issues RW for dependencies and sub-issues; Contents RW for the rest. `update_ref` moving a branch to commits that change `.github/workflows/` also needs Workflows RW. See [PERMISSIONS.md](PERMISSIONS.md).

## patch_text edit kinds

Runner 0.44.0 (TODO #118), extended in 0.45.0 (`between`, `nth`, `ignore_whitespace`, `files`, more `lines` forms,
unknown-field check). One call = one commit or nothing; `dry_run: true` shows the diff first.

| edit | does | example |
|---|---|---|
| `{old, new, count}` | replace exact text | `{"old": "v: 1", "new": "v: 2"}` |
| `{regex, new, flags, count}` | replace a JavaScript regex (2 s time limit, empty matches refused) | `{"regex": "^version = \\S+$", "flags": "m", "new": "version = 1.2"}` |
| `{after, new}` / `{before, new}` | insert next to an exact anchor, anchor kept | `{"after": "## Changes\n", "new": "- fixed X\n"}` |
| `{between, new, inclusive}` | replace everything between two anchors without quoting it; the end anchor is the first one after the start; `inclusive: true` replaces the anchors too | `{"between": ["<!-- list -->\n", "<!-- /list -->"], "new": "- a\n- b\n"}` |
| `{lines, new, expect}` | replace whole lines; `new: ""` deletes them; `expect` = what they hold now | `{"lines": "120-122", "expect": "a\nb\nc", "new": "abc"}` |
| `{at_line, new}` | insert whole line(s) before line N (last + 1 appends) | `{"at_line": 1, "new": "#!/bin/sh"}` |

Options:

- `count` (old / regex / after / before): exact number of occurrences, default 1, 0 = every occurrence.
- `nth` (old / regex / after / before / between): touch only that occurrence - 1 = first, 2 = second, -1 = last.
  Instead of `count`; no need to add surrounding text just to make a match unique.
- `ignore_whitespace: true` (old / after / before / between): every run of spaces, tabs and line breaks in the text
  matches any such run in the file; leading / trailing whitespace of the text is dropped. The reply's `matched`
  shows the file text that was hit.
- `lines` takes `"7"`, `"120-140"`, `7` or `[120, 140]`.
- Several files: `files: [{path, edits, expected_blob_sha}]` instead of `path` + `edits` (up to 20 files, 200 edits
  in all). All files land in one commit or none; an error names the file (`b.txt: edit 2: ...`); the reply lists
  each file's edits, size and blob sha.

Rules:

- Line edits (`lines`, `at_line`) use the line numbers of the file **before** the call, may not overlap, and run
  first; the other edits then run in the order given, each on the previous result.
- To see line numbers first: `read_file_any_size` with `lines: "100-160"` (or `"100-"` to the end) and
  `numbered: true` returns `N<tab>line` text plus `lines.total`.
- Reply: per edit `kind`, how many replaced / inserted / deleted, and `at` = where it landed (line, end_line,
  2 lines before / after, the new text), line numbers right after that edit. `between` also gives the anchors'
  lines and what was removed (chars, lines).
- Not found: the error names the closest line (same text with other whitespace / indentation, or the most similar
  line). Found too often: it lists the lines (set `count` or `nth`).
- A misspelt field in an edit (e.g. `exepct`) is refused instead of silently ignored.
- CRLF files: line breaks in the edit texts are matched and written as CRLF, unless the target text contains a
  carriage return (then used exactly as given). Regex patterns are never changed (use `\r?\n`).

<a id="file-tools-runner-050"></a>
## File tools

| tool | use it for | arguments (required in bold) | guard |
|---|---|---|---|
| `copy_path` | copy, move or rename files without sending their bytes (same repo: re-uses the blobs, any size; other repo: the runner copies up to 100 MB per file) | **owner, repo, branch, message, items** (`[{from, to}]`, up to 100), source_owner, source_repo, source_branch, delete_source, overwrite, expected_head_sha | refuses to overwrite unless `overwrite`; move only inside one repo; one commit; files only |
| `concat_parts` | join part files (`x.zip.001`, `x.zip.002`, ...) into one file on the server | **owner, repo, branch, message, parts, target**, expected_sha256, delete_parts, overwrite | SHA-256 mismatch -> nothing written; result up to 100 MB |
| `download_folder` | get a whole folder (all sub-folders + files) in one call, as a zip in base64 slices, as paged file contents, or committed to a repo (`save_to`) | **owner, repo, path** (`""` = whole repo), ref, include/exclude globs, format `zip`\|`files`, offset/length/max_inline_bytes, expected_sha256, file_offset/file_limit, manifest_offset/manifest_limit, save_to {owner, repo, branch, path, message, overwrite} | follow `next_offset` with `ref` = the returned `commit` and `expected_sha256`; base64-decode each slice, join the bytes, compare `zip.sha256`; manifest gives every file's `git_blob_sha`, `mode` (100755 = executable) |
| `read_file_padded` | get a file (up to 100 MB, up to 16 MiB per call) as a result big enough that the client saves it to disk instead of showing it inline | **owner, repo** + path (and ref) or blob_sha, offset, length (max 16777216), compression (none/gzip), min_output_bytes (default 65536) | decode `content_base64` only (gunzip if compression is gzip), ignore `padding`; check size, sha256; repeat with offset = next_offset until null, then check file_sha256 |

<a id="safe-retries-idempotency_key-runner-080"></a>
## Safe retries: `idempotency_key`

Every write tool accepts an optional `idempotency_key` (any unique string, e.g. a UUID, no spaces, max 200 chars).
Use it when a write might be repeated, above all after a timeout, where you cannot tell whether the first call landed:

- Hosted `/mcp` writes require an explicit `idempotency_key` for deduplication. Reuse the key and arguments across restarts and handover. Unkeyed calls always run independently, even with identical JSON-RPC IDs. The server issues no session ID. `download_folder` accepts a key for `save_to` writes.
- Same key with **different arguments**: `IDEMPOTENCY_CONFLICT`. Use a new key for a different write.
- Replayed results carry `_meta.idempotent_replay: true`. Across a hosted runner handover, eligible successful results up to 16 KiB of UTF-8 JSON retain the original content and metadata, with the replay flag set and the retry's JSON-RPC ID. Large, credential-sensitive or unavailable payloads and same-runner cache misses return the completion digest (`_meta.result_sha256`); verify details at the destination. `IDEMPOTENCY_IN_PROGRESS` means still running or uncertain; respect `Retry-After` and `retry_after_s`. Never assume a timeout or an expired receipt means nothing ran.
- An abandoned claim expires after 3 minutes. Slow hosted forwards request an extension after 150 seconds. Success starts a 15-minute receipt. `OUTCOME_UNKNOWN` and `IDEMPOTENCY_OUTCOME_UNKNOWN` request a 15-minute hold across handover. Other tool and JSON-RPC errors and known non-admission release the claim. `IDEMPOTENCY_UNAVAILABLE` means this attempt did not forward. Verify uncertain outcomes before retrying: expiry or a receipt service outage is not proof the first write failed.
- Standalone runners still have only the process-local cache (defaults: 86,400,000 ms and 2,000 entries). See [receipt costs](HOSTING.md#hosted-write-receipts).

## Retryable errors

| Text starts with | Meaning | What to do |
|---|---|---|
| `RUNNER_STARTING` | the runner is waking up | call `wake_runner` or wait ~60 s, then repeat the same call |
| `QUEUE_FULL` / `QUEUE_TIMEOUT` | the optional call queue is busy (`QUEUE=on`), or another write to the same branch held it longer than `QUEUE_MAX_WAIT_MS` (branch lock, on by default) | wait a few seconds, repeat |
| `RATE_LIMITED` | this connection's calls-per-minute limit | wait ~60 s, repeat |
| `PERMISSION_DENIED` | this connection may not do that | do not repeat; ask the owner to change the setting named in the message |

All of these mean **nothing was read or changed**.

**Branch moved under an official write (retried automatically).** Even one at a time, GitHub can still serve the old branch head for a moment right after a write. The official `push_files`, `create_or_update_file` and `delete_file` then fail with "not a fast forward" (seen live: 1 of 18 back-to-back writes). A refused ref update changes nothing, so the runner repeats such a call with a fresh read, up to 4 tries in total (waits 0.5 / 1.5 / 3 s; environment variable `REF_RETRY_TRIES`, 1-6, 1 = off); any other error is returned at once. Our own write tools already did this (`"attempts"` in their reply). Counters: `server_info` → `ref_retry`.

**One writer per branch (on by default).** When several agents write to the same branch at the same time, the runner lets one write through and holds the others until it finishes (in arrival order, at most `QUEUE_MAX_WAIT_MS`, default 60 s). Reads, writes to other branches and writes that name no branch (issues, uploads, gists) never wait. Turn it off with the repository variable `BRANCH_LOCK=off` (then restart the runner). `QUEUE=on` always includes it. Across runners too (Worker 0.16.0): before forwarding such a write, the Worker waits for that branch's turn in a Durable Object (one per `owner/repo#branch`), so during the hand-over overlap or in the split layout a write that reaches the new runner still starts only after the old runner's write to that branch has finished. Same keys, same `QUEUE_TIMEOUT (retryable)` after `BRANCH_LOCK_WAIT_MS` (Worker variable, default 60 s). A turn ends by itself after the forward timeout + 10 s, so a crashed call never holds a branch. If the Durable Object can't be reached the write goes ahead (the runner's own lock still applies), but never silently (Worker 0.16.1 / runner 0.47.1): the call's audit line gets `lock: "open"`, the Worker logs a warning, and `/status` -> `branch_lock_open` shows `{first_at, at, reason, count}` (no repo names). Worker off switch: `WORKER_BRANCH_LOCK = "off"` under `[vars]` in `worker/wrangler.toml` (redeploy); `/status` -> `configured.branch_lock` shows it. Calls that bypass the Worker (local mode, direct HTTP) only get the runner's lock.

<a id="when-a-call-runs-too-long-or-ends-unclearly-worker-051--runner-081"></a>
## When a call runs too long or ends unclearly

| Error starts with | Meaning | What to do |
|---|---|---|
| `TIMEOUT (retryable)` | A **read** took longer than ~110 s and was stopped. Nothing changed. | Repeat, or ask for less. |
| `OUTCOME_UNKNOWN` | A **write** took longer than ~110 s. It MAY have been made. | Check the state first (read the file / branch head). Retry with the same `idempotency_key`, or with `expected_head_sha` / `expected_blob_sha`. |
| `IDEMPOTENCY_OUTCOME_UNKNOWN` | The first call with this key ended unclearly (timeout, dropped connection, GitHub 5xx), so it is never run again with that key. | Check the state; if the change is missing, retry with a NEW key. |
| `IDEMPOTENCY_BUSY (retryable)` | Over 500 keyed calls are running at once. | Wait a few seconds, repeat. |

`write_binary` with `url`: the address and every redirect must be `https://` and not a local / private address; downloads are capped at 100 MB while reading.

<a id="actions-housekeeping-actions_cleanup-runner-085"></a>
## Actions housekeeping: `actions_cleanup`

Deletes old workflow runs of one repository, or only their logs and artifacts.

| argument | meaning |
|---|---|
| **owner, repo, confirm** | `confirm` must be exactly `owner/repo` |
| mode | `runs` (default): delete whole runs (their logs and artifacts go with them). `logs_artifacts`: delete only logs + artifacts, the run records stay |
| keep_latest | newest runs never touched (default 5; counted over all runs, or over `workflow` when given) |
| workflow | optional workflow file name or id, e.g. `ci.yml` |
| dry_run | **default true**: only reports what would go. Pass `false` to delete |
| archive_logs | Both modes require a private backup and verified logs and metadata. False refuses deletion. |
| backed_attempts | Scheduled batches and retries only process committed `id:attempt` pairs. New completions and reruns wait for a fresh snapshot. |
| backup_repo | Optional assertion: must match the runner's configured destination; cannot redirect logs. |
| max_deletes | delete calls per batch (default 40, max 150) |
| below_run_id | Continue below this run ID when returned in `logs_artifacts` or in `runs` mode with archiving. |
| below_created_at | UTC timestamp paired with `below_run_id`. Return both unchanged; the ID breaks ties at the same instant. |
| retry_run_ids | Optional array of 1–50 positive integer run IDs from `errored`. Restricts the normal candidate set after protecting the newest runs. Never bypasses completion, workflow, archive or permission checks. |
| time_budget_ms | stop a batch after this long (default 70000, 5000–90000; runner 0.8.7, see below); the reply then says `done: false` |

- Runs that are not completed (queued, in progress) are never touched.
- Delete calls are spaced 0.6 s apart; on a GitHub rate limit the batch stops cleanly (`stopped`) and can be repeated later.
- Repeat while `done` is `false`, passing `below_run_id` and `below_created_at` together when returned. A bare ID retains the legacy numeric filter.
- Permission profiles: a dry run counts as a **read**; `dry_run: false` is **destructive** (full tier only).
- The token needs **Actions: Read and write** on the target repository.

**From the Actions tab:** workflow *ops: Actions housekeeping* (`housekeeping.yml`): inputs `repo`,
`mode`, `keep_latest`, `workflow`, `dry_run` (ticked by default). It calls the tool through the Worker in batches
and writes counts only to the log (the target repository name is masked; this repository is public).
Leave `repo` empty to run the weekly schedule below right now.

**Exit status:** A real pass ends at `done` or the batch cap (60 for `runs`, 300 for `logs_artifacts`). Each answer lists up to 50 distinct failed run IDs
in `errored`; the tool stops at that bound rather than losing failures. The workflow makes **one** targeted
retry pass over the collected IDs in groups of up to 50, starting each group without the original cursor.
It reuses the same mode, workflow, retention and backup settings. It does not retry `logs_missing`,
`already_gone`, protected or unfinished runs as errors. A clean cap prints **continues next run** and exits 0.
Persistent errors, permission failures, refusals or exhausted batch-wide retries exit 1. The schedule continues
with the other targets and preserves failures. Dry runs report only; no retry pass or deletion.

The summary counts deleted runs, logs and artifacts separately, newly archived and expired attempts, distinct
`logs_missing` runs, `already_gone` reports, distinct runs submitted for retry and those still failing.

**Backup before deleting:** when the repository variable `HOUSEKEEPING_BACKUP_REPO` (else `LOG_KEEP_REPO`) names a
repository, every real (non-dry) clean-up first commits the records of the runs it may delete there, as JSON lines in
`actions-runs/<owner>/<repo>/<yyyy-mm-dd>T<hhmm>Z-pN.jsonl` (id, workflow name and file, run number / attempt, event,
status, conclusion, branch, commit, title, actor, times, link). If that write fails, nothing is deleted.
Both workflow modes require a **private** destination and verified logs and metadata before deletion. Artifacts are not copied. For an empty ZIP, the manifest stores `logs_empty_per_github: true` and `empty_evidence` with counts and the check time. The original 22 bytes are kept.

For listed jobs, `never_started_jobs` counts completed jobs with no steps, no assigned runner (`runner_id` absent, null or numeric 0) and conclusion `cancelled`, `skipped` or `failure`. The `conclusions` array covers those jobs. A rerun may copy earlier work under new job IDs. Cleanup processes attempts in ascending order and verifies the earlier non-empty ZIP and manifest before accepting a copy. Each match uses a job ID first or an exact fingerprint: job name, positive runner ID and every step’s `started_at` and `completed_at` in order. `inherited_jobs` groups matches by earlier `attempt` and `matched_by` (`id` or `fingerprint`) with `count` and source ZIP `sha256`. Both match methods require the exact job name in the earlier ZIP index (a numbered job log or a job folder with a log file). `source_entries_verified: true` records this check without storing job names. Reuse requires the matching source archive and digest; older inherited rows without this proof are checked again. Any unexplained current job retains the run.

A queued run can be cancelled before any job starts. For a zero-job attempt, cleanup requires a fresh completed run with the same attempt and conclusion `cancelled`, `skipped` or `startup_failure`, two successful empty jobs listings at least 1 second apart, and a separate empty check-suite listing. No run timestamps are compared. The manifest marks `zero_job_attempt: true` and `logs_empty_per_github: true` and stores `jobs_this_attempt: 0`, `jobs_reads: 2`, `check_runs: 0`, `run_conclusion` and `checked_at` in `empty_evidence`. Missing proof blocks reuse; cleanup rechecks the source instead.

Each `actions-logs/<owner>/<repo>/<yyyy-mm>/part-NNNN.zip` (run creation month, strictly under 95,000,000 bytes)
contains `<run_id>-<attempt>.zip` files. Its sibling `part-NNNN.jsonl` maps run IDs and attempts to ZIP names, byte counts
and SHA-256 digests. Both files are read back at the commit and verified before deletion. HTTP 410 is recorded
as `logs: expired`; other download failures, oversized logs and failed verification leave the run untouched.
In either mode return both cursor fields. The first listing spans up to 60 pages of 50 runs.
Each call recomputes the kept set on the full workflow, so new runs can move a previously protected run out of that set.
Continuations search through `below_created_at` plus one second in windows of up to 20 pages of 50.
The original timestamp and ID exclude already processed rows even when the search includes the extra second. The final second of a capped window is deferred so ties are not split.
A window may have zero candidates and still have a continuation, including on targeted retries. A repeated
window or an unresolvable timestamp tie stops the pass instead of restarting at the top or skipping runs.

New archive work stops at `time_budget_ms` (default 70,000 ms, range 5,000–90,000 ms). Both modes allow
10,000 ms more for persistence, verification and drain, never beyond 100,000 ms from the start. At the hard
limit, resume at the first unprocessed run using the returned cursor, or repeat the same request if none was
returned. A timed-out write may have landed. The next batch checks the current private archive listing,
manifest and matching ZIP blob ID before reuse; a missing or changed part cannot authorize deletion.
Check `errors` even when `done` (end of pass); use `retry_run_ids` for failed runs.
Each attempt must be verified or recorded expired. Monthly manifest entries with matching part blob IDs are reused
without downloading logs again. After a log-download 404, housekeeping checks the run. If it exists, the run is
retained in `logs_missing`. If the run check or artifact list returns 404, `already_gone` reports the batch
`count` and up to 50 run `ids`. The job prints the count only. Neither case fails the job or counts as a deletion.
If many runs disappear unexpectedly, check the token's access to the source repository.
Verified groups (up to 12 runs) may finish after the deadline, subject to the delete cap. In `logs_artifacts`
the drain stops 10 seconds after the deadline or 100 seconds from call start, whichever comes first. The next batch
resumes unfinished runs from their manifests. The workflow retries an archive lookup, commit or verification failure
twice (2 seconds between attempts by default). Permission errors fail immediately. Dry runs never write archives
or delete anything.

**Weekly (optional):** the same workflow also runs every Sunday at 02:30 UTC. It cleans the repositories listed
in the repository variable `HOUSEKEEPING_SCHEDULE` (Settings → Secrets and variables → Actions → Variables),
one per line: `owner/repo [runs|logs_artifacts] [keep_latest] [dry]` — defaults `runs`, `5`, real deletion
(add `dry` to only report). Blank lines and `#` comments are ignored. Example:

```
your-name/github-mcp runs 20
your-name/other-repo runs 5
your-name/busy-repo logs_artifacts 10   # keep run records, drop logs
```

No variable = the weekly run does nothing. An invalid line is reported and skipped; the other lines still run,
and the run is marked failed so you notice. Weekly deletion needs the full tier, like a manual `dry_run: false`.

**Backstop:** GitHub does not always start a scheduled workflow (for example when the workflow file was last
changed by a bot or App, or under load). From Sunday 03:30 UTC the Worker's cron therefore checks, at most once an
hour, whether this week's housekeeping run exists. If not, and `HOUSEKEEPING_SCHEDULE` lists a target, it starts
the workflow once (empty repo = run the schedule) with `MCP_GH_PAT`. Turn it off with the Worker variable
`HOUSEKEEPING_BACKSTOP=off`; another workflow file name goes in `HOUSEKEEPING_WORKFLOW`.

<a id="changes-in-runner-083--085"></a>
## Earlier changes to writes and cleanup

- `update_ref` and `delete_branch` are **atomic**: GitHub itself checks that the ref is still at the commit that was
  read (GraphQL `updateRefs` with `beforeOid`). A push by someone else in between makes the call fail with nothing
  changed, so it is never overwritten or deleted. `update_ref` with `expected_sha` never creates a missing ref.
- `copy_path`: if the connection drops while the branch is moved, it re-reads the branch and reports the real
  outcome (`written` + note, or "not written, safe to retry"); it never commits twice.
- New: `actions_cleanup` (above).

**runner 0.8.7:** a batch also stops after `time_budget_ms` (default 70000; GitHub takes a few seconds per run
delete, so a big batch would otherwise outlast the Worker's ~110 s call limit), and the run list is paged by
`total_count` (right after deletions GitHub returns short pages, which must not be read as the end of the list).

<a id="reply-budget-runner-090"></a>
## Reply budget

Every tool reply is kept under a budget (repository variable `OUTPUT_MAX_CHARS`, default 100,000 characters) so one
call cannot flood the chat (Claude Code warns at ~10k tokens and caps at 25k; claude.ai ~150k characters).
A bigger reply is **trimmed honestly, never silently**:

- JSON replies stay valid JSON: the biggest list is shortened to its first items (e.g. `workflow_runs`, `items`), or
  one long string such as a job log keeps its **first and last part** (the middle is cut and marked).
- A last text item starts with `OUTPUT TRIMMED by custom-github-mcp` and says exactly what was cut, e.g.
  `showing 212 of 3412 items of items`. Our own tools add an `_output_trimmed` field instead.
- To get the rest: page (`page` / `perPage` / `after` / `offset`) or narrow the filters.
- `list_files` (runner 0.9.1) pages with `offset` + `limit`; every reply has `next_offset` (null = done). If the
  budget cuts a page, `returned` and `next_offset` are corrected, so calling again with `offset: next_offset`
  continues exactly where the cut reply stopped. Folders at any depth work with `recursive: false` too, and only
  the asked folder's sub-tree is read (not the whole repository).
- Never trimmed: `read_file_any_size`, `read_blob`, `read_file_padded` (exact bytes; use their `offset`/`length`),
  file resources, and `tools/list`.
- `server_info` shows the active budget and how many replies were trimmed (`output_budget`).

<a id="auto-paging-runner-092"></a>
### Auto-paging

Every official / hosted list tool that pages (by `page` + `perPage`, or by an `after` cursor) gets extra
arguments: **`all_pages: true`** fetches the following pages in the same call, **`max_items`** caps it (default 200,
max 1000). One call instead of many, never unbounded, never silently incomplete:

- The reply has `_auto_paging: {pages, items, complete, stopped_by, next}`. Merge `next` into your original arguments; it is null when complete. `pages` counts full pages and `items` counts delivered rows. If the starting page is too large, the runner returns the largest whole-item prefix that fits. For example, `{page: 3, perPage: 6, all_pages: true, page_offset: 2}` resumes at the third item of page 3. Cursor tools use the starting `after` plus `page_offset`, not the upstream end cursor. Use the same filters and order, and pin a revision where possible; changing results may shift positions.
- Stops at `max_items` (whole pages, so you may get up to one page more), 20 pages, the time budget (variable
  `AUTO_PAGING_MS`, default 40 s - clients time out at 60-120 s) or the reply budget (a later page that would cross
  `OUTPUT_MAX_CHARS` is not added; `next` re-fetches it).
- A failing later page keeps the pages already fetched and reports `_auto_paging.error`; `next` = the failed page.
- For cursor tools use `_auto_paging.next` rather than `pageInfo` when a page is partial. If a single item cannot fit, no row is consumed; narrow the query or increase the display budget.
- `all_pages` / `max_items` / `page_offset` are removed before the call reaches GitHub's server. `server_info.auto_paging` shows
  usage. Our own `list_files` pages with `offset` / `next_offset` instead.

<a id="fewer-fields-per-item-runner-093"></a>
### Fewer fields per item

`list_files` and `grep_repo` take **`fields`**: only those keys are kept in every item (`path` is always kept), the
rest of the reply (counts, paging) is unchanged. An array or a comma string (`"size,mime"`); unknown names are
refused before anything is read, with the allowed list.

| tool | allowed fields |
|---|---|
| `list_files` | `path`, `type`, `size`, `git_blob_sha`, `mime`, `over_1mib` |
| `grep_repo` | `path`, `line`, `text`, `before`, `after` |

Example: `list_files` with `fields: ["path"]` fits several times more entries into one reply (more than 3x in the tests). Official GitHub tools that
have their own `fields` (e.g. `list_commits`, `get_file_contents` for folders, `list_releases`) keep it.

<a id="detail-levels-verbosity-runner-094"></a>
### Detail levels: `verbosity`

GitHub API objects are mostly links and repeated sub-objects (one pull request carries two full repository objects
with ~50 link keys each). Read-only official / hosted tools take **`verbosity`**:

| level | effect |
|---|---|
| `full` | unchanged (default) |
| `lean` | API links dropped (`*_url`, `url` pointing at api.github.com) but `html_url`, `download_url`, `browser_download_url` kept; `node_id`, `gravatar_id`, `_links` dropped; a nested user object becomes its `login`, a nested repository its `full_name`; `reactions` becomes its total count. List items that ARE users / repositories stay objects. |
| `minimal` | `lean` + text over 400 characters cut (marked) + null values and empty lists dropped |

Only JSON replies are changed (file contents, plain text and errors never). Named `verbosity` because some official
tools (e.g. `get_commit`) already have their own `detail`. A bad value is refused before anything is read.
**Repository variable `DEFAULT_VERBOSITY`** (`full` / `lean` / `minimal`) applies to every official / hosted call
that does not pass `verbosity` - useful for clients whose tool list cannot be refreshed. `server_info.verbosity`
shows the default and usage.

<a id="github_api---any-github-rest-or-graphql-call-runner-0100"></a>
## `github_api` - any GitHub REST or GraphQL call

For everything the other tools don't cover: releases, webhooks, deployments and environments, branch protection,
branch merges / compare, Actions variables, collaborators, milestones, commit statuses, repository settings...

| Argument | Meaning |
|---|---|
| `method` | `GET` (default), `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` |
| `path` | REST path starting with `/`, e.g. `/repos/OWNER/REPO/releases`. Never a full URL. |
| `query` | Query parameters as an object, e.g. `{"per_page": 100, "state": "open"}` |
| `body` | JSON body for `POST` / `PUT` / `PATCH` / `DELETE` |
| `accept` | Optional media type: `application/vnd.github.raw+json`, `application/vnd.github.diff`, ... |
| `graphql` + `variables` | A GraphQL document instead of `method` + `path` |
| `repo` (+ `owner`) | GraphQL only: the repository the query is about (`OWNER/REPO`, or `owner` + `repo` = name), so the call uses that repository's token (e.g. another account's repo via the connect App or an extra token). Default: taken from `variables` owner + name (or repo) when that owner is allowed |
| `all_pages` + `max_items` | `GET` lists only: `max_items` default 1000, max 5000 (not the 200 / 1000 of the official tools' auto-paging); follows `page=1,2,...` in whole pages (at most 20), merges the list (also `{total_count, items}`-style replies); explicit `query` overrides embedded parameters. Merge `_auto_paging.next` into `query` with `all_pages:true`; `mcp_page_offset` skips delivered rows inside `next_page` and is not forwarded to GitHub |
| `verbosity` | `full` / `lean` / `minimal`, as for the official tools |
| `fields` | (runner 0.26.0) REST only: keep just these keys in every list item, or in the single object, e.g. `["number", "title", "head.sha"]`. Dotted paths go into objects and through arrays (`labels.name`); a missing key is left out; up to 50 names, also as comma text. The reply echoes `fields`. Applied after `verbosity`, so with `lean` a user is already its login (`"user"`, not `"user.login"`). |
| `show_tokens` | REST only: `true` keeps the short-lived tokens GitHub puts in some replies (`temp_clone_token`, `?token=` on raw download links). By default they are hidden and the reply says `tokens_hidden` |

Unknown arguments are refused with the list of valid ones (runner 0.26.0) - before that, a typo such as `feilds`
or a `fields` on an older runner was silently ignored and the full reply came back.

Smallest replies: `verbosity: "minimal"` alone turns a ~25 KB pull request into ~1.5 KB; add `fields` for less.

Examples:

```json
{"path": "/repos/OWNER/REPO/releases", "query": {"per_page": 5}}
{"method": "POST", "path": "/repos/OWNER/REPO/releases", "body": {"tag_name": "v1.2.0", "generate_release_notes": true}}
{"method": "POST", "path": "/repos/OWNER/REPO/merges", "body": {"base": "main", "head": "feature"}}
{"path": "/repos/OWNER/REPO/compare/main...feature"}
{"path": "/repos/OWNER/REPO/actions/runs", "query": {"per_page": 10}, "verbosity": "lean", "fields": ["id", "name", "status", "conclusion", "head_sha"]}
{"graphql": "query($o:String!,$r:String!){ repository(owner:$o,name:$r){ stargazerCount } }", "variables": {"o": "OWNER", "r": "REPO"}}
```

**Permissions.** Each call is judged by its arguments: `GET` / `HEAD` and GraphQL queries are reads, `POST` / `PUT` /
`PATCH` and GraphQL mutations are writes, `DELETE` and `.../transfer` are destructive. So a `read-only` connection can
use `github_api` for reads only. A connection may also get **API rules** (admin page → API rules, profile field
`api_rules`): `"METHOD path-glob"` entries such as `GET *`, `POST /repos/OWNER/*/releases*` or `GRAPHQL query`; when
set, only matching calls are allowed. A connection limited to repositories can't use GraphQL or account-wide writes;
one limited to write branches can't use `github_api` writes (a raw call can't be tied to one branch).

**Server-wide guards.** `/repos/OWNER/...` and `/orgs/OWNER/...` must name an owner in `ALLOWED_OWNERS` (reads too);
account-wide writes only to `/user/repos`, `/gists`, `/notifications`, `/markdown`; no writes to `.git` through the
contents API, nor to `.github/workflows` unless the connection's *workflows* setting allows it; no `..`, empty or encoded separators in paths; GraphQL mutations only with the
variable `API_GRAPHQL_WRITES=on`. Write calls accept `idempotency_key`. The reply budget applies.

<a id="git-sessions---real-git-on-the-server-runner-0110"></a>
## Git sessions - real git on the server

For what the file tools can't do: executable files, annotated tags, real merges / rebases / cherry-picks / reverts,
several commits in one push, Git LFS. A session is a private clone on the runner; only `git_push` changes GitHub.

| Tool | Does |
|---|---|
| `git_session_open` `{owner, repo, ref?, depth?}` | Clones (file contents load on demand) and returns `session_id` |
| `git_session_write` `{session_id, files: [{path, text \| content_base64 \| delete, executable, append}]}` | Edits the work tree (not committed); `append: true` adds the text / bytes to the end of the file instead of replacing it (creates it if missing), so a big file never has to be sent whole |
| `git_run` `{session_id, args: [...]}` | One git command as an argument list without `git` |
| `git_push` `{session_id, owner, repo, branch, tags?, force_with_lease?}` | Pushes HEAD to `branch` (+ tags); uploads LFS objects first |
| `git_session_close` `{session_id}` | Deletes the clone (unpushed work is lost) |
| `git_branch_transfer` `{source_owner?, source_repo, source_branch, owner, repo, branch?, mode?, message?, lfs?, delete_source?}` | One call: a whole branch to another repository (or branch name). `mode: "history"` (default) = same commits / SHAs; `"snapshot"` = one commit with exactly the source files, on top of the target branch if it exists. LFS objects carried over. `delete_source` = move (source deleted only after the target is verified; never the default branch). Never rewrites the target. |

`git_session_open` also takes `extra_sources: [{owner, repo}]` (up to 5): read-only remotes `src1`, `src2`... for doing the same by hand - `git_run ["fetch","src1","dev"]`, merge / cherry-pick / `checkout -b x src1/dev`, `["lfs","fetch","src1","src1/dev"]` for LFS files, then `git_push` to the session repository.

Example - executable script + annotated tag:

```json
{"tool": "git_session_open", "args": {"owner": "OWNER", "repo": "REPO"}}
{"tool": "git_session_write", "args": {"session_id": "…", "files": [{"path": "bin/run.sh", "text": "#!/bin/sh\necho hi\n", "executable": true}]}}
{"tool": "git_run", "args": {"session_id": "…", "args": ["add", "-A"]}}
{"tool": "git_run", "args": {"session_id": "…", "args": ["commit", "-m", "add run.sh"]}}
{"tool": "git_run", "args": {"session_id": "…", "args": ["tag", "-a", "v1.0", "-m", "first release"]}}
{"tool": "git_push", "args": {"session_id": "…", "owner": "OWNER", "repo": "REPO", "branch": "main", "tags": ["v1.0"]}}
{"tool": "git_session_close", "args": {"session_id": "…"}}
```

**Session ownership.** Use the same connection for `git_session_open`, `git_run`, `git_session_write`, `git_push` and `git_session_close`. A session ID alone is not authorization. If your connection changes or an old session has no binding, open a new session. With `PROFILES=off`, all clients using the same shared key count as one connection and can use or close one another’s sessions. A renewed App token from the same named pool entry works without reopening. A changed or withdrawn entry blocks reuse, but the opener can still close the session. Unknown and other connections’ session IDs both return “not found”, including on close. Only the opener can get an already-closed confirmation while the runner remembers it.

**Branch transfers.** Both history and snapshot mode check the outgoing tree before LFS upload or push, including merge results and non-ASCII names. The runner verifies the destination tip in a private ref. On a new branch, only the verified default tip or its merge base with the outgoing commit can establish matching guarded content. Other remote tips are used for counts only. Without a verified default, the full tree and history are checked. The push uses a lease on the verified destination state.

`git_run` allows: status diff log show add rm mv commit merge rebase cherry-pick revert tag reset restore checkout
switch branch fetch stash ls-files ls-tree rev-parse rev-list blame describe shortlog grep apply update-index cat-file
merge-base lfs (track / untrack / ls-files / status / version / fetch) clean notes show-ref for-each-ref count-objects.
Refused: push / config / remote / submodule / clone, options that run programs (`rebase -x` / `--exec`,
`grep -O`, `--upload-pack`, `--ext-diff`...), `--recurse-submodules`, absolute or `../` paths, URLs. A failed git
command is a normal reply with `exit_code` and `stderr` (for example a merge conflict: fix with `git_session_write`,
then `add` + `commit`).

**Rules.** Git sessions, branch transfers and large-blob pushes use a temporary Git credential store
outside the worktree, scoped to HTTPS on github.com and the selected repository paths (including LFS).
The runner creates a private file (0600 on POSIX) per command that may need authentication and removes
it when that command finishes, including on failure. No token or authorization header is passed in the
Git child environment or command line. Output scrubbing remains enabled. `git config` and `git lfs env`
are not available via `git_run`. No hooks, no global config, no editor
(`rebase -i` runs non-interactively). Session writes and renames refuse `.git` at any depth, including case variants, trailing dots or spaces and `GIT~1`. Git stays in the session checkout, with ownership checks enabled and submodule recursion disabled. Direct index entries are not supported.

Use a source-only fetch such as `git_run ["fetch","origin","dev"]`; destination refspecs and refmaps are refused, including for LFS fetch. `git_push` verifies the remote target tip during the call, not from local tracking refs. For a new branch, `git_push` and the API guard use the same rule: workflow and guarded-code trees must match the default branch tip or its merge base with the proposed commit. No other remote branch can authorize the push. If remote HEAD is absent, the runner verifies the API default by its exact advertised name. Without a verified default it checks the entire tree and history. Each tag also gets a tree and history check against the selected base, including a tagged merge. A changed fetch tip or incomplete path listing stops the guarded push. `git_push` refuses commits that touch
`.github/workflows` (unless the connection's *workflows* setting allows it), never uses plain `--force`, and `force_with_lease` (history rewrite) needs full access **and** the
variable `GIT_FORCE_PUSH=on`. A rejected push (the branch moved) says so: `git_run ["fetch","origin","BRANCH"]`, then
merge or rebase, then push again. Sessions are deleted after 15 idle minutes or when the runner stops.

**Permissions.** Opening, editing and local commands count as reads (they change nothing on GitHub); `git_push` is a
write, `force_with_lease` is destructive; `git_branch_transfer` is a write (target branch), with `delete_source` destructive (write branches must then also list the source branch); `extra_sources` must be on the repo list. Repo lists apply to `git_session_open` and `git_push`, write branches to
`git_push` (tags can't be pushed by branch-limited connections), and connections with protected paths can't use
`git_push` (a push carries whole commits). Limits: `GIT_MAX_SESSIONS` (8; at the limit the refusal lists each open session's repository and when it expires - never its id), `GIT_SESSION_IDLE_MS` (900000),
`GIT_SESSION_MAX_MB` (2000 per session), 100 s per command.

<a id="github-cli--gh_run-runner-0120-todo-6-94c"></a>
## GitHub CLI — `gh_run`

One allow-listed `gh` command per call, always against `owner`/`repo` (set as `GH_REPO`; `-R` / `--repo` / `--hostname` / `--web` are refused).

```json
{ "owner": "OWNER", "repo": "REPO",
  "args": ["release", "create", "v1.2.0", "dist/app.zip", "--notes", "Fixes"],
  "files": [{ "name": "dist/app.zip", "content_base64": "..." }] }
{ "owner": "OWNER", "repo": "REPO", "args": ["secret", "set", "API_KEY"], "stdin_text": "the value" }
```

| Group | Sub-commands (effect) |
|---|---|
| release | list, view (read) · create, upload, edit (write) · delete, delete-asset (destructive) |
| secret | list (read) · set (write; value only in `stdin_text`) · delete (destructive) — repository level only |
| variable | list, get (read) · set (write) · delete (destructive) — repository level only |
| workflow | list, view (read) · enable, disable, run (write) |
| run | list, view (read) · rerun, cancel (write) · delete (destructive) |
| cache | list (read) · delete (destructive) |
| label | list (read) · create, edit (write) · delete (destructive) |
| ruleset | list, view, check (read) |
| repo | view (read) · sync (write; `--force` = destructive; may only name owner/repo) |
| pr | list, view, checks, diff, status (read) · comment, edit, ready, close, reopen, review (write) · merge (destructive) |
| issue | list, view, status (read) · create, comment, edit, close, reopen, pin, unpin, lock, unlock (write) · delete (destructive) |

- Not available: `gh api` (use `github_api`), `auth`, `config`, `extension`, `alias`, downloads, clone / checkout (use git sessions).
- Rules: argv only, no shell; short options stand alone (`-y -t "x"`, not `-yt`); no absolute / `~` / `../` paths, no URLs or `other/repo#N` targets (message text may contain URLs and literal mentions); org / user secrets and variables are refused.
- Bodies, titles, release notes and positional text accept literal mentions like `@octocat please look` and `a=@b`. The Worker and runner reject `@` references in fields and file inputs, including joined option values. For `workflow run`, use `-f name=value` or `--raw-field=name=value`; `-F` and `--field` are disabled even for literal values.
- Never pass a runner path. File-input options (`--input`, `-i`, `--body-file`, `--notes-file`, `-F`, `*-file`) require `-` and nonempty `stdin_text` where supported, e.g. `args: ["issue","comment","3","--body-file","-"]` with `stdin_text: "Reviewed"`. Local templates, recovery files and interactive editors are refused. `secret set` takes the value directly from `stdin_text`.
- Release assets must match explicit relative names in `files`; no wildcards. `repo view` and `repo sync` accept only the requested `owner/repo` as an explicit repository. This includes `--source OWNER/REPO`, `--source=OWNER/REPO` and `-s OWNER/REPO` on sync. `-R` and `--repo` remain disabled in all forms.
- Output filters (`--jq`, `-q`, `--template`, `-t`) reject the whole words `env` and `$ENV`, not names like `environment`. A `-t` title is text, not a filter.
- The selected GitHub credential is stored only for the call in a private `GH_CONFIG_DIR/hosts.yml` outside the work folder (POSIX modes 0700 directory, 0600 file). The runner removes this directory on success and failure. It does not set token variables in the `gh` child environment. At startup and before every `gh_run`, the runner sweeps inactive `c-` call folders older than 10 minutes, including their private config and work folders.
- Each call runs in a new empty work folder (no inherited gh config, aliases or extensions); `files` (≤ 50, ≤ 100 MB total, relative names) are written there first; the folder is deleted afterwards. The token and `stdin_text` are scrubbed from stdout / stderr. 100 s per command.
- Reply: `{ exit_code, command, effect, repo, stdout, stderr }` — a failing gh command is a normal reply with `exit_code` ≠ 0.
- Permissions: listed for every level; each call is judged by its sub-command (table above). Repo-limited connections: owner/repo must be listed. Branch-limited connections: gh writes are refused (they can't be tied to one branch).
- Live test: workflow "dev: test - gh CLI" (`e2e-gh.yml`) on the sandbox repo.

<a id="waiting-for-ci--wait_for_checks-runner-0230"></a>
## Waiting for CI — `wait_for_checks`

One call waits **on the server** until the checks of a commit, branch or pull request finish, so an agent doesn't
have to call list tools again and again. It reads both kinds of checks: check runs (GitHub Actions and other apps) and
the older commit statuses.

```json
{"tool": "wait_for_checks", "arguments": {"owner": "OWNER", "repo": "REPO", "pull_number": 12}}
```

- Give `ref` (commit SHA, branch or tag) **or** `pull_number` (its current head commit is used).
- `timeout_s`: longest wait, 0–90 seconds, default 45 (fits ChatGPT's ~60 s and Copilot Studio's 120 s tool limits).
  `0` = look once and answer at once. A larger value is capped at 90 and reported in `adjusted` (for a longer wait,
  call again with `next`). `poll_s`: seconds between looks, 5–30, default 10.
- `state` in the reply:

  | state | meaning |
  |---|---|
  | `success` | every check finished; none failed (skipped and neutral count as passed) |
  | `failure` | every check finished; at least one failed, timed out or needs action |
  | `cancelled` | every check finished; none failed, but some were cancelled (e.g. no runner picked the job up, or a newer push replaced the run) |
  | `failing` | at least one failed, others still running (returned at once while `fail_fast` is true, the default) |
  | `pending` | still running when `timeout_s` ran out |
  | `no_checks` | nothing reported yet (checks can take a few seconds to appear) or the repository has no CI |

- When the state is not final, the reply has `next`: the exact arguments for the next call, pinned to the same commit
  SHA, so a push in between doesn't change what is watched. After `failing`, `next` has `fail_fast: false`.
- `counts` (total / success / failure / cancelled / pending / skipped; a cancelled check never counts as a failure) and `checks` (name, kind, status, conclusion, link).
- For failed **GitHub Actions** jobs, `failed` lists the failed step, the error lines (up to 20, the ones nearest the
  failure) and the `log_lines` lines just before the job stopped (default 40, max 200, `0` = don't download logs),
  with colours and timestamps removed. "Stopped" = the first `##[error]` line, so the later "Post job cleanup" output
  is not shown. Error lines are lines that state a failure (`##[error]`, `✖`, `not ok`, `FAIL`, `SomethingError:`,
  `npm ERR!`, `error TS1234:`, `Traceback`, `panic:`, a `| name | FAIL |` results-table row); lines of passing tests are skipped even when their names
  contain "fail" or "error". Logs of at most `max_failed_jobs` jobs are read (default 3, max 10). An expired log is
  reported in `log_error`, not as an error.
- `names`: only checks whose name contains one of these texts (not case-sensitive). It is a plain "contains":
  `"test"` also matches `ubuntu-latest`.
- `ignore` (runner 0.23.3): skip checks whose name is **exactly** one of these (not case-sensitive). Use it for jobs
  that never finish soon, e.g. a long-running service job that runs on the same commit (in this repository: the MCP
  `runner` job, so `"ignore": ["runner"]`). `*` is a wildcard: `"*macos*"` skips every check with macos in its name
  (a plain word still matches only that exact name). Kept in `next`. If `ignore` leaves out every check reported so
  far, the reply's `filter_note` says so.
- Token permissions: on **private** repositories a fine-grained token needs **Checks: read** (check runs, i.e.
  GitHub Actions jobs) and **Commit statuses: read**; public repositories need neither. If one kind is refused, the
  other is still used and `warnings` says which permission is missing; only when both are refused does the call fail.
  The failed-job logs need **Actions: read**.
- Cost: about 2 GitHub API calls per look (more with over 100 check runs), plus 2 per failed job read.
- Read-only. It isn't listed directly by default; call it through `github` (as above) or add it to `LISTED_TOOLS`.

<a id="many-pull-requests-in-one-call--read_pull_requests-runner-0240"></a>
## Many pull requests in one call — `read_pull_requests`

Reads up to 30 pull requests of one repository in one call, instead of one `pull_request_read` per PR. Each item
keeps only the facts an agent usually needs (GitHub's full PR object is about 25 KB, mostly repository copies).

```json
{"tool": "read_pull_requests", "arguments": {"owner": "OWNER", "repo": "REPO", "numbers": [12, 15, 18], "include": ["checks"]}}
```

- `numbers`: 1–30 PR numbers, no repeats (numeric strings like `"12"` are accepted). Items come back in the same order.
- Each item: `number`, `title`, `state`, `draft`, `merged`, `mergeable`, `mergeable_state`, `author`,
  `head` (`ref`, `sha`, `repo`), `base.ref`, `labels`, `additions`, `deletions`, `changed_files`, `commits`,
  `comments`, `review_comments`, `created_at`, `updated_at`, `closed_at`, `merged_at`, `merged_by`, `url`, and `body`
  cut to `body_chars` (0–5000, default 300; `0` = no body; `body_truncated` = characters cut).
- `include` (any of):

  | value | adds | extra GitHub calls per PR |
  |---|---|---|
  | `files` | `files`: path, status, additions, deletions (+ `previous_path` for renames); max 100, `files_truncated` = how many more | 1 |
  | `reviews` | `reviews`: the latest review of each reviewer (a later comment doesn't hide an approval or change request), `requested_reviewers` (teams as `team:<slug>`) | 1 |
  | `checks` | `checks`: `state` + `counts` like `wait_for_checks` (no waiting) and the names of failed checks | 2 |

- A PR that can't be read comes back as `{number, error}` (e.g. "pull request #99 not found"); the others are still
  returned. Totals: `requested`, `read`, `failed`. A failing extra part is reported on the item (`files_error`,
  `reviews_error`, `checks_error`); a 403 on one kind of check is a `checks.warnings` entry, as in `wait_for_checks`.
- Reads at most 5 PRs at a time. Read-only; reach it through `github` or add it to `LISTED_TOOLS`.

<a id="what-is-this-repository--repo_overview-runner-0250"></a>
## What is this repository? — `repo_overview`

One call gives an agent the picture of a repository before it starts opening files.

```json
{"tool": "repo_overview", "arguments": {"owner": "OWNER", "repo": "REPO", "depth": 2}}
```

| part of the reply | what it holds |
|---|---|
| `repository` | full name, description, link, visibility, default branch, the `ref` used, fork / archived / template, homepage, topics, license (SPDX id), size in KB, stars, forks, open issues + PRs, which features are on, created / last push |
| `languages` | languages in % of code bytes, largest first |
| `last_commit` | SHA, first line of the message, author, date (of `ref`) |
| `latest_release` | tag, name, date, number of assets; `null` when there is no release |
| `tree` | `files`, `bytes`, `by_extension` (15 most common), `entries` = folder outline to `depth` (1–3, default 1): each folder with the files and bytes below it, each file with its size, submodules; at most `max_entries` (1–300, default 100), `entries_truncated` = how many more; `github_truncated` when GitHub cut the tree (over 100,000 entries) |
| `key_files` | well-known files found, grouped: readme, license, contributing, changelog, agent_instructions (AGENTS.md, CLAUDE.md, llms.txt, copilot-instructions), node / python / go / rust / java / dotnet / c_cpp / ruby / php / dart manifests, container, ci (workflow files), cloud (wrangler, vercel, netlify, fly ...), git — top-level files, CI workflow paths, and (runner 0.25.1) manifests / container / cloud / agent files one folder down too (monorepos: `worker/package.json`, `api/go.mod`); README, license, changelog and git files only at the top |
| `readme` | the first `readme_chars` characters of the README (0–8000, default 1500; `0` = skip), `readme_truncated`; `null` when there is none |
| `package_json` | name, version, type, private, engines, script names, dependency names, number of dev dependencies, workspaces |
| `errors` | a part that failed (e.g. `{"tree": "GitHub API 409: Git Repository is empty."}`); the other parts are still returned |

- Give `ref` (branch, tag or commit) to look at another branch; default = the default branch.
- About 7 GitHub API calls, run in parallel. Only a missing repository fails the whole call. Read-only; reach it
  through `github` or add it to `LISTED_TOOLS`.

<a id="release-assets--upload_release_asset-runner-0270"></a>
## Release assets — `upload_release_asset`

Create, edit and publish the release itself with `github_api` (`POST /repos/OWNER/REPO/releases`, `PATCH .../releases/ID`).
What `github_api` can't do is the **asset upload**: GitHub takes the raw file bytes at `uploads.github.com`. This tool
does that part.

```json
{"tool": "upload_release_asset", "arguments": {"owner": "OWNER", "repo": "REPO", "tag": "v1.2.0", "from_path": "dist/app-linux-x64.zip", "from_ref": "v1.2.0"}}
```

- The release: `tag` (draft releases are found too, by looking through the release list) **or** `release_id`.
- The bytes: exactly one of `content_base64` (small files), `url` (an https download, `max_bytes` up to 100 MB),
  `upload_id` (big files sent in pieces with `upload_chunk`), `from_path` (+ `from_ref`) = a file already in the
  repository. Up to 100 MB per call (GitHub itself allows 2 GiB per asset).
- `name`: the asset file name (default: the `from_path` file name); plain name only, no `/`. Optional `label`.
  `content_type` is guessed from the name (`.zip` → `application/zip`, unknown → `application/octet-stream`).
- An asset with the same name is **refused** (`uploaded: false`, `existing_asset_id`) unless `overwrite: true`: the
  new file is uploaded first and the old asset is deleted only after that worked — so `overwrite: true` counts as a **destructive** call for connection permissions.
- `expected_sha256`: nothing is uploaded when the bytes differ. After the upload, GitHub's stored size is compared with
  the bytes sent; a difference is an error, not a success.
- Reply: `asset` (id, name, label, size, content_type, state, download_url), `sha256`, `bytes`, `release` (id, tag,
  draft, prerelease, url), and `replaced` when an old asset was deleted.
- Token: a fine-grained token needs **Contents: write** on the repository.

<a id="profile-snapshots--versioned-permissions-worker-071-todo-6-91"></a>
## Profile snapshots — versioned permissions

Every admin-page save / reset (connections, presets, token page, connect-App approve / revoke), `PROFILES_CONFIG` import and real settings change starts the workflow **"ops: profiles snapshot"** (`profiles-snapshot.yml`). It reads the state back from the Worker (`/admin/control {action:"export_profiles"}`, runner key) and commits `profiles/profiles.json` (connections + your presets), `profiles/settings.json`, `profiles/tokens.json` (token page: token names, accounts, preferences, expiry, the repository rules text as typed, internal-token choice - never a token, sealed copy or hint) and `profiles/connect.json` (approved connect-App installations: id, account, time) to the PRIVATE repo named by `CONFIG_REPO`, only when they changed: the git history of that repo is the version history. Nothing is printed in the public run and the dispatch carries no data. Many saves in a row collapse into one pending run; a refused dispatch is retried by the Worker's 5-minute cron (gives up after a day). Turn off with `PROFILE_SNAPSHOTS = "off"` under `[vars]` in `worker/wrangler.toml` (redeploy). Restore an old version (since 2026-12-11): admin page section **Backups (private config repo)** - restore the latest snapshot, a **named save** (Save as ... writes `profiles/saves/<name>/` in the config repo; up to 50) or any of the last 30 snapshot versions, choosing the parts (connections + presets, settings, token page, connect-App approvals). The workflow **"ops: profiles backups"** (`profiles-backups.yml`, `scripts/profiles-backups.sh`) reads the backup and sends it to the Worker (`/admin/control restore_state`, runner key): each restored connection keeps an undo entry, connections not in the backup stay, settings are also written to their repo variables, approvals are replaced; tokens themselves are never backed up (a missing token name is reported - paste it again, then restore once more). The old route (copy `connections` into `PROFILES_CONFIG` and redeploy) still works. Not in any snapshot, by design: tokens, the admin password, OAuth sign-ins.

<a id="prefix-listing--one-github-tool-worker-070-todo-6-102--the-default"></a>
## Prefix listing — one `github` tool — THE DEFAULT

Owner ruling 2026-12-02: tools that only duplicate a generic channel are not listed. `tools/list` shows:

- **mandatory:** `server_info`, `wake_runner`
- **our tools with a real advantage:** `read_file_any_size`, `read_blob`, `list_files`, `grep_repo`, `download_folder`, `write_binary`, `upload_chunk`, `commit_files`, `append_text`, `patch_text`, `copy_path`, `concat_parts`, `update_ref`, `delete_branch`, `fetch_url` (17 core tools with the two mandatory ones; `PREFIX_CORE` in `worker/src/listing.js`)
- **`github`** — the single prefix command for everything generic. Give exactly one of:

| form | goes to |
|---|---|
| `github {tool: "list_issues", arguments: {...}}` | any tool by name (every official GitHub MCP tool, git sessions, `actions_cleanup`, ...) |
| `github {api: {method, path, query, body} }` or `{api: {graphql: "..."}}` | `github_api` (REST / GraphQL) |
| `github {gh: {owner, repo, args: [...]}}` | `gh_run` (gh CLI) |
| `github {find: "actions logs", limit?}` | search the reachable tools (answered by the Worker, no runner) |
| `github {schema: ["get_job_logs"]}` | their full input schemas |

The Worker unwraps `github` into a normal call of the inner tool **before** permissions, rate limits, the audit log, routing (#95, the runner layout below) and forwarding: rules and results are exactly the inner tool's, and the audit log records the inner tool. Its description lists every reachable tool name. Nothing is removed: every tool is still callable by its own name, and `github_call` / `github_tools` keep working as aliases for older clients.

**Extra tools listed directly (`LISTED_TOOLS`, Worker 0.7.2):** by default the prefix listing also shows `delete_repository`, `update_repository`, `issue_dependencies`, `sub_issues`, `actions_cleanup`, `read_file_padded` as their own tools, so a client can ask for confirmation per tool. Value: `""` / unset = those six, `none` = none (only the 17 core tools + `github`), or a comma list of any tool names (official ones too, e.g. `get_job_logs`; up to 40). Unlisted tools stay reachable through `github`. Applies to every connection; ignored in compact / full mode.
- **Admin page:** section "Tools listed directly" (ticks + other names, Save / Default / None). It applies at once AND writes the repo variable `LISTED_TOOLS` (deletes it for the default), so later settings runs keep it.
- **An LLM (or you) via the MCP:** `github {gh: {owner: "<you>", repo: "github-mcp", args: ["variable", "set", "LISTED_TOOLS", "--body", "none"]}}` (or `["variable", "delete", "LISTED_TOOLS"]` for the default), then run the workflow `worker-settings.yml` (`github {tool: "actions_run_trigger", arguments: {method: "run_workflow", owner: "<you>", repo: "github-mcp", workflow_id: "worker-settings.yml", ref: "main"}}`). Clients re-read the list on their next refresh.

Modes (`TOOL_LISTING` variable / setting, or the per-connection `listing` column on the admin page, which wins): `prefix` (default, also when empty) · `compact` (the #93 layout below) · `full` (every tool listed).

<a id="compact-tool-listing--github_tools--github_call-worker-058-todo-6-93"></a>
## Compact tool listing — `github_tools` / `github_call`

Some clients accept only so many tools (Copilot Studio: 128; this server has ~146, counted 2026-12) and every listed tool costs context. In **compact** mode `tools/list` shows a core set (at most 40) plus two dispatchers; nothing is removed:

- `github_tools {query?, names?, limit?}` — search the tools that are not listed (`query: "actions logs"`), or get full input schemas (`names: ["get_job_logs"]`). Answered by the Worker from the cached list: no runner, nothing read from GitHub. Only shows tools this connection may use.
- `github_call {name, arguments}` — run any tool by name. The Worker unwraps it into a normal call of the inner tool **before** permissions, rate limits, the audit log and forwarding, so the result and the rules are exactly those of the inner tool. Its description lists every tool that is not listed directly. Nesting (`github_call` → `github_call`) is refused.
- Every tool also stays callable by its own name. Both dispatchers work in full mode too.
- Core set: server_info, wake_runner, read_file_any_size, list_files, grep_repo, write_binary, upload_chunk, commit_files, append_text, patch_text, copy_path, update_ref, delete_branch, github_api, git_session_open/write/close, git_run, git_push, git_branch_transfer, gh_run, get_file_contents, create_or_update_file, push_files, create_branch, list_branches, list_commits, get_commit, search_code, create_pull_request, pull_request_read, update_pull_request, merge_pull_request, issue_read, issue_write, list_issues, add_issue_comment (each only if the connection may see it).

**Choosing the mode:** per connection on the admin page (column "listing": default / full / compact — wins), else the repository variable `TOOL_LISTING` = `prefix` (default since Worker 0.7.0), `compact` or `full`, applied by the workflow "ops: apply Worker settings" (no redeploy). A settings update that does not mention `TOOL_LISTING` (e.g. an older deploy) keeps the current value.

<a id="runner-layout--one-or-two-github-actions-runners-worker-060--runner-0130-todo-6-95"></a>
## Runner layout — one or two GitHub Actions runners

Repository variable **`RUNNER_LAYOUT`** (runtime setting, applied by the workflow "ops: apply Worker settings", no redeploy):

| Layout | Runner A | Runner B |
|---|---|---|
| `single` (default) | every tool | — |
| `split` | official GitHub MCP tools + our file / repo tools | `github_api`, `git_session_open/write/close`, `git_run`, `git_push`, `gh_run` |

- Both runners run the same code and can serve every tool; the Worker only routes. Results are identical in both layouts.
- Runner B is started only when one of its tools is called (workflow input `role=b`, its own concurrency group, so it never waits behind A) and stops after 15 idle minutes like A. `wake_runner` and `initialize` warm runner A only.
- `github_call` is unwrapped first, so the inner tool decides the runner.
- A tool always reaches the same runner, so each runner's idempotency keys and per-branch write queue still see every call of that tool. Writes by A and B to the same branch are kept safe by GitHub's own compare-and-swap ref updates (`expected_head_sha`, fetch-before-push), not by a shared lock.
- Optional secret **`MCP_GH_PAT_B`**: a separate token for runner B (e.g. a fine-grained token with only the rights git / gh / raw API need). Unset = B uses `MCP_GH_PAT`. The same secret is runner A's reserve PAT (`RESERVE_PAT`, see [Reserve token](#reserve-token--more-than-5000-calls-an-hour-runner-0180-todo-6-103)); on runner B `MCP_GH_PAT` is the reserve.
- `/health` (with the runner key) shows `layout`, `runner` and `runner_b` (up / starting / sleeping); `server_info.runner_role` says which runner answered.
