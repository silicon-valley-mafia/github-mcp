# Local mode: run the server on your own computer

### Runner request size

The runner aggregator reads `MCP_MAX_BODY_MB` at startup. Its automatic POST `/mcp` limit is `max(8 MiB, Worker limit + 1 MiB)` (8 MiB without configuration); `off` disables the automatic limit. A valid `RUNNER_MCP_MAX_BYTES` environment value (1–67,108,864 bytes) overrides automatic sizing. Restart after changes. A separate local HTTP front end can impose its own limit. For example, two 4 MiB files encoded together as base64 exceed 8 MiB: use separate calls, upload chunks, or raise both limits.
> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: running the server on your own computer over stdio, with client set-up and settings.

Local mode runs the same tools as the hosted runner, on your own Windows, macOS or Linux machine. It talks to your
MCP client over **stdin / stdout** (the "stdio" transport), so it needs **no Cloudflare Worker, no GitHub Actions runner,
no tunnel and no client key**. Use it with any client that can start a local MCP server: Claude Desktop (also on the
free plan), VS Code + GitHub Copilot, Cursor, Windsurf, Zed, Cline, Continue, Gemini CLI, LM Studio and others.

For web chat apps (ChatGPT, Claude.ai, Gemini, Grok, Le Chat, Perplexity, Copilot Studio) use the hosted server
instead: they can only reach a public HTTPS address ([SETUP.md](SETUP.md), [AUTH.md](AUTH.md)). To serve other
machines from your own server without Cloudflare / GitHub Actions, use **HTTP mode** (`MCP_HTTP_PORT`):
[HOSTING.md](HOSTING.md).

Step by step for your system (install Node, where the client's config file is, keeping it running): 
[platforms/](platforms/README.md).

## What you need

- **Node.js 20 or newer** (`node --version`). No `npm install`: local mode uses Node's built-in modules only.
- **This repository** on your disk: `git clone https://github.com/<owner>/github-mcp` or "Code -> Download ZIP".
- **A GitHub token** (fine-grained or classic) with the rights you want the tools to have. The token's own rights are
  the only limit in local mode, so give it only the repositories and permissions you need.
- `git` and `gh` on your PATH **only** if you want the `git_*` tools and `gh_run`.

## Client settings

Replace the path with where you put the repository, and the token with yours. On Windows write the path with `\\`
(for example `C:\\Users\\me\\github-mcp\\runner\\local.mjs`).

**Claude Desktop**: Settings -> Developer -> Edit Config (`claude_desktop_config.json`), then restart Claude:

```json
{
  "mcpServers": {
    "github-custom": {
      "command": "node",
      "args": ["/path/to/github-mcp/runner/local.mjs"],
      "env": { "MCP_GH_PAT": "github_pat_..." }
    }
  }
}
```

**Cursor**: `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project): the same `mcpServers` block.

**VS Code**: `.vscode/mcp.json` (asks for the token once instead of storing it in the file):

```json
{
  "inputs": [{ "type": "promptString", "id": "gh_pat", "description": "GitHub token", "password": true }],
  "servers": {
    "github-custom": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/github-mcp/runner/local.mjs"],
      "env": { "MCP_GH_PAT": "${input:gh_pat}" }
    }
  }
}
```

**Other clients** (Gemini CLI, Windsurf, Zed, Cline, Continue, LM Studio ...): add a stdio server with command
`node`, argument `/path/to/github-mcp/runner/local.mjs` and the environment variable `MCP_GH_PAT`. Each client's
MCP settings page shows where that goes.

Check it works: ask the client to call **`server_info`**. You should see `"mode": "local"`, your account under
`allowed_owners`, and where files are kept under `storage`.

## Settings (environment variables, all optional)

| Variable | Default | What it does |
|---|---|---|
| `MCP_GH_PAT` | - | The GitHub token. `GITHUB_PERSONAL_ACCESS_TOKEN`, `GITHUB_TOKEN` and `GH_TOKEN` also work (first one set wins, in that order). |
| `ALLOWED_OWNERS` | the token's own account | Accounts / organisations the custom tools may touch, comma separated. |
| `REMOTE_MCP_URL` | GitHub's hosted MCP server | Where the **official** GitHub tools come from (same token). `off` = custom tools only. |
| `REMOTE_TOOLSETS` | `all,copilot,copilot_spaces,github_support_docs_search` | Which official toolsets to load, e.g. `repos,issues,pull_requests`. Fewer tools helps clients with a tool limit. |
| `GMS_URL` | - | Use a `github-mcp-server` you run yourself (http mode) for the official tools instead of the hosted one. |
| `AUDIT_SINK` | `off` (`repo` when `AUDIT_LOG_REPO` is set) | `off` = no audit log; `file` = JSON lines on this computer; `repo` = append to the private repo in `AUDIT_LOG_REPO`. |
| `AUDIT_FILE_DIR` | `<MCP_DATA_DIR>/audit` | Folder for `AUDIT_SINK=file` (one file per day). |
| `MCP_SCRATCH_DIR` | `/tmp` (Linux, macOS), `%TEMP%` (Windows) | Git sessions and other scratch files. |
| `UPLOAD_DIR` | `<scratch>/custom-mcp-uploads` | Where `upload_chunk` pieces wait. |
| `MCP_DATA_DIR` | `%LOCALAPPDATA%\github-mcp` (Windows), `~/Library/Application Support/github-mcp` (macOS), `$XDG_STATE_HOME/github-mcp` or `~/.local/state/github-mcp` (Linux) | Files that should survive a restart (the file audit log). |
| `MCP_RULES_FILE` | unset | Path to [local JSON rules](#rules-from-a-local-file). Optional `MCP_RULES_SEED` supplies the initial file only. |
| `LOCAL_LOG_TAIL` | off | `on` (with `LOG_KEEP_REPO`) = keep a short diagnostic tail of this server (fixed records, no console text) in your private log repository; see "Console tail" below. |
| `MCP_TAIL_DURABLE` | off | `1` = [durable console tail (preview)](JOURNAL.md#console-tail-preview). Requires Node 22.13+ on the 22 line or 23.4+, `LOCAL_LOG_TAIL=on`, private `LOG_KEEP_REPO` and `MCP_TAIL_UPLOAD_AUTH` (`token`, `main` or `app`). Independent of durable audit. |
| `LIVE_LOG_MAX_KB` | 256 | Size limit in KiB for the durable `tail.txt` view. The oldest complete lines leave the view first; the history stays intact. |
| `MCP_AUDIT_DURABLE` | off | `1` = durable audit journal (preview, Node 22.13+): see "Durable journal" below and [JOURNAL.md](JOURNAL.md). Needs `AUDIT_SINK=file`, or `AUDIT_SINK=repo` with `MCP_AUDIT_UPLOAD_AUTH`. |
| `MCP_JOURNAL_DIR` | `<MCP_DATA_DIR>/journal` | Durable audit uses this folder. Durable console tail uses its own `tail/` subfolder. |
| `MCP_JOURNAL_GROUP_MS`, `MCP_JOURNAL_MAX_MIB`, `MCP_JOURNAL_RESERVE_MIB`, `MCP_JOURNAL_MIN_FREE_MIB`, `MCP_JOURNAL_CLAIM_MODE`, `MCP_UPLOAD_BATCH_MIN_AGE_S`, `MCP_UPLOAD_BATCH_EVENTS`, `MCP_UPLOAD_BATCH_KIB` | see [JOURNAL.md](JOURNAL.md) | Tuning of the durable journal; no effect while it is off. |
| `QUEUE`, `BRANCH_LOCK`, `OUTPUT_MAX_CHARS`, ... | as on the runner | The runner's other settings work the same ([OWNER-SETUP.md](OWNER-SETUP.md)). |

The audit log records who / what / where (tool, repository, branch, path, result, duration), never file contents; an error no known kind fits also keeps a short cleaned message (see PERMISSIONS.md, "Audit log").
Each line of a stdio call has `"conn": "local"`. In HTTP mode ([HOSTING.md](HOSTING.md)) the line has
`"conn": "http:<11 hex>"`: the audit log keeps at most 16 characters of a connection id, so of the key id (the first
16 hex digits of the key's SHA-256) only the first 11 are stored after `http:`. It is a label that tells clients
apart, never the key and not a guaranteed unique identifier.

`server_info` also has `boot`: `{ "id": "local-<12 hex>", "kind": "local" }`. The id is random, made when the server
starts and kept until it stops (48 random bits, generated independently per process); it tells one start from the next and says nothing
about your computer, you or your token. (On GitHub Actions it is the run id with `"kind": "actions"`.) `mode`
(`"local"`), `run_id` (`null` here) and the audit lines' `conn` are unchanged; audit lines do not carry `boot`.

### Console tail (off by default)

Off unless you set **both** `LOCAL_LOG_TAIL=on` and `LOG_KEEP_REPO=owner/repo` (a private repository your token can
write). Then a short diagnostic tail of this server (at most `LIVE_LOG_MAX_KB`, default 256 KB, kept in memory) is
written to `runner-logs/<yyyy-mm>/live/run-<boot id>.txt` on `LOG_KEEP_BRANCH` (default: the repository's default branch): every
`LIVE_LOG_EVERY_MIN` minutes (default 30) and when the server stops. One file per start (`run-local-<12 hex>.txt`,
the `boot` id above), replaced each time. Its upload identity is configured separately below. `server_info` shows `local_log_tail` while it is on.

**What is in it.** Not the console. Only diagnostic records the server itself makes, one per line:
`<UTC time> <level> <event> key=value ...`, for example `2026-12-18T08:00:00.000Z info message method=tools/call
outcome=ok ms=25`. The event is one of a fixed list (`ready`, `tail_on`, `message`, `http_request`, `tail_upload`,
`account_unreadable`, `stopping`, `unrecorded`); every value is a number or a word from a fixed list (anything else
is written as `other`); a failure is a code such as `http_403`, never its message. So no path, address, name, tool
argument, file content, error text or token can be in the file. What the server prints to the console is only
counted (`unrecorded count=N`).

**Where it goes.** The repository must be **private**: the server asks GitHub before every write and, if the answer is
not "private", writes nothing, says so once and stops the tail. The file belongs to one start of the server: it is
created, never taken over (if the name exists, one new name with a random suffix is used), and if someone else
changes or deletes it the server stops the tail instead of overwriting. If another writer moves the branch while the
tail is being written, the server reads the branch again and writes on top of it (a few tries, never forced).

**Stopping.** At a clean stop (end of input, Ctrl-C, SIGTERM) the server takes no new work, lets the calls that are
already running end, stops the timed writes, waits for a write that is still running and then writes what is newer -
all within the shutdown time limit. A server that is killed keeps only what the last timed write saved; on Windows
a SIGTERM from another program is a kill. This tail lives in memory: it is a preview, not a durable log.

Unset, `off`, `0`, `false` and `no` all mean off and do not announce the tail. A separately configured but unused
`LOG_KEEP_TOKEN` gets the startup notice below. `on` without a usable `LOG_KEEP_REPO`, or any other value, prints
one line saying why the tail is off.

### Upload identities (PC only)

| Upload | Select identity | Dedicated credential | Destination branch |
|---|---|---|---|
| Audit repository | `MCP_AUDIT_UPLOAD_AUTH` | `AUDIT_LOG_TOKEN` | `AUDIT_LOG_BRANCH` or repository default |
| Console tail | `MCP_TAIL_UPLOAD_AUTH` | `LOG_KEEP_TOKEN` | `LOG_KEEP_BRANCH` or repository default |

**Strict mode is opt-in per sink.** Set its selector to `token` for that sink's credential, `main` for the primary token, or `app` for a repository-scoped GitHub App installation. None of these modes borrows a reserve or extra token. An invalid selector or missing selected credential pauses the sink without fallback. Selecting an identity does not enable an upload or change file-only audit.

With explicit `token`, `main` or `app`, the sink verifies `private: true` once per commit with the selected credential. A 401 allows one credential refresh and retry; a changed credential must verify privacy again. A second 401 or any 403 pauses that sink. Correct the configuration and restart to resume. Isolated uploads that exceed REST blob limits fail rather than using the tool git pusher.

| Selector set to `app` | App ID | Installation ID | RSA private key file |
|---|---|---|---|
| `MCP_AUDIT_UPLOAD_AUTH` | `MCP_AUDIT_UPLOAD_APP_ID` | `MCP_AUDIT_UPLOAD_INSTALLATION_ID` | `MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE` |
| `MCP_TAIL_UPLOAD_AUTH` | `MCP_TAIL_UPLOAD_APP_ID` | `MCP_TAIL_UPLOAD_INSTALLATION_ID` | `MCP_TAIL_UPLOAD_PRIVATE_KEY_FILE` |

Install the App on the destination with **Contents: write** and **Metadata: read**. Each sink requests just its named repository and those permissions and checks the returned grant before using it. A missing installation (`app_installation`), a mint refused with 422, or a broader/mismatched grant (`app_scope` for either scope error) pauses that sink. A mint refused with 401 or 403 pauses immediately with `http_401` or `http_403`; for 401, check the system clock as well as the App ID and signing key. A temporary mint failure, such as a timeout or 5xx, leaves the batch available for the next flush.

`app_config` means a missing or invalid ID or missing key-file setting; `app_key` means the file or key was refused. Use the physical path to a regular RSA PEM file: **a symlink in any parent directory is refused**, even if the PEM itself is not a symlink. On POSIX the process user must own the file and its mode must be `0400` or `0600`. On Windows protect it with an owner-only ACL. The process reads the key once; restart to pick up a replacement.

Installation tokens are kept only in memory. They normally last one hour; concurrent requests share one mint, refreshing 5 minutes before `expires_at`. A rejected installation token is re-minted once, not replaced by a tool token. `server_info.sinks` reports the App and installation IDs and `token_expires_at` (null before minting), not the PEM, JWT or installation token. App settings without an explicit `app` selector are ignored.

**No selector means legacy behavior, even when a token is set:**

- **Audit:** `AUDIT_LOG_TOKEN` still selects the original audit client; without it, audit uses the tool client as before. Reads retain `GH_READ_RETRIES` (default 2 retries) on 502, 503 and 504; the client does not retry writes on these responses. `audit_log.last_error` retains GitHub's error text, and a 403 does not pause subsequent flushes. Legacy audit does **not** enforce repository privacy: configure a private `AUDIT_LOG_REPO` for confidential audit data.
- **Tail:** uploads still use the existing tool client and require a private repository. A nonempty `LOG_KEEP_TOKEN` without a selector is ignored for authentication, with one startup notice to set `MCP_TAIL_UPLOAD_AUTH=token`. `LOG_KEEP_BRANCH` changes only the target branch.

These logs remain RAM previews, not durable queues. `server_info.sinks.audit` and `.tail` report the identity (`auth`), state (`off`, `ready` or `paused`), and a reason code when paused; they never report token values. `auth: token` for a selector-less audit describes its existing credential, not strict mode.

## Rules from a local file

For `MCP_RULE_SOURCES`, repository and admin pulls, the `/2` `all` cap and approval commands, see [Combining access rules](RULES.md). An empty `MCP_RULES_FILE` is an error; unset it instead.

Leave `MCP_RULES_FILE` **unset** for the usual behavior. There is no automatic file discovery. To enable rules,
save the following as `rules.json` in a directory only trusted administrators can edit. Set `MCP_RULES_FILE`
to its absolute path in the server's environment and start `node runner/local.mjs` as usual. Anyone who can
replace the file can grant access. Keep it outside writable workspaces and never include credentials or personal data.

```json
{
  "schema": "github-mcp-rules/1",
  "default_tier": "read-only",
  "connections": {
    "local": {
      "tier": "read-write",
      "repos": ["example/project"],
      "write_branches": ["review-*"],
      "deny_tools": ["run_command"],
      "calls_per_minute": 30
    },
    "0123456789abcdef": { "enabled": false }
  }
}
```

This limits stdio (`local`) to 30 tool calls per minute and restricts repository and branch access.
Replace the sample HTTP ID with the first 16 hexadecimal digits of SHA-256 of the authenticated key, **not**
the key itself or the shortened audit label. That key is disabled in this example. Unlisted connections get
`default_tier`, which is required: `read-only`, `read-write` or `full`. PC connector requests use the default,
not the stdio row. Rules limit access; they do not supply GitHub credentials or override repository permissions.

Try adding `server_info` to `deny_tools`, save and wait for `rules file: applied` on stderr. The next call is
refused and the tool disappears on the next `tools/list`. Remove it and save again: the change applies immediately
on reload, marked `WIDENED`. There is no approval prompt. Deleting a row restores the default and may widen access.
Use `enabled: false` to disable a connection instead. Calls already admitted are not cancelled.

- UTF-8 JSON only, at most 256 KiB and 1024 connections. See the [editor schema](rules.schema.json).
  The server also rejects unknown fields, duplicate keys, invalid profiles and credential-like strings.
  A top-level or row `note` is optional and has no effect. Use an explicit time zone for `expires_at`.
- Use arrays of strings for `allow_tools`, `deny_tools`, `repos`, `write_branches`, `deny_paths` and `api_rules`.
  Empty allow lists impose no additional limit. `workflow_writes` defaults to `off`. Token settings refer to
  names only. `full_app`, `listing` and `oauth_idle_days` must retain their defaults (`"off"`, `""`, `null`).
  Local rules do not import hosted settings, timed grants, OAuth state or the admin stop switch.
- The server watches the parent directory, debounces events for 100 ms and polls content every second.
  Allow about 2 seconds after saving. Prefer atomic replacement. An invalid or missing file prevents startup;
  after startup, a bad edit or deletion keeps the last good rules. Restart with `MCP_RULES_FILE` unset to disable.
  With audit enabled, a reload records the old and new digests and whether permissions widened, not rule text.
- Optional `MCP_RULES_SEED` points to a local copy to validate and copy only if the configured file is missing
  at startup. It never overwrites a file or fetches one over the network. The parent directory must exist.

## PC connector (preview)

Use this only with a **trusted Worker** that implements [PC v1](PC-PROTOCOL.md), authenticates clients and checks their tool permissions.
The Worker can submit calls to this runner with its local permissions. Do not point it at an untrusted origin.
The connector does not install a service, listen on a port, wake a sleeping PC or automatically start, cancel
or hand work to GitHub Actions. With `MCP_PC_CONNECT` unset or `0`, ordinary stdio and HTTP are unchanged.

1. Configure the normal local GitHub credentials and allowed owners. Leave `MCP_HTTP_PORT` unset.
2. Set `MCP_PC_URL` to the Worker's HTTPS origin (no path, query or credentials). Set `MCP_PC_CONNECTION_ID`
   to the connection authorized by that Worker: 1–64 ASCII letters, digits, underscores or hyphens.
3. Supply `MCP_PC_TOKEN` through your secret manager. Use a dedicated random bearer secret shared with the
   Worker (32–512 printable ASCII characters without spaces), **not** a GitHub token. Do not put it in a URL.
4. Set `MCP_PC_CONNECT=1` and run `node runner/local.mjs` in the foreground from the repository root.
   This replaces stdio with outbound connections to `/pc/connect`. Keep `MCP_PC_URL` as an HTTPS origin even
   for WebSocket. Redirects are not followed. Plain HTTP is only for loopback tests on `127.0.0.1` or `[::1]`.

**Refusal inbox (preview, off by default).** In a test deployment only, set `MCP_PC_INBOX=1` together with
`MCP_PC_CONNECT=1`, `MCP_AUDIT_DURABLE=1` and a configured `AUDIT_SINK=file` or `AUDIT_SINK=repo`.
The connector needs the SQLite audit writer; without it collection stays disabled. Restart to change the
switch. Unset `MCP_PC_INBOX` to stop collecting; do not remove the journal or its receipts. The Worker
must separately enable and echo [v1.1](PC-PROTOCOL.md#v11-capability-refusal-inbox). Keep production
`PC_AUDIT_INBOX` unset pending verified archive and owner controls.

On WebSocket, a wrong token, connection ID or a Worker without the opt-in shows as repeated `PC_OFFLINE` (the refusal happens before the upgrade and is invisible to the client). Run once with `MCP_PC_TRANSPORT=http` to see `PC_AUTH` / `PC_PROTOCOL`.

| `MCP_PC_TRANSPORT` | Behavior |
|---|---|
| `auto` (default) | Use the built-in WebSocket client for HTTPS when available, otherwise HTTP long polling (including standard Node 20). Plain HTTP loopback fixtures use HTTP by default. |
| `ws` | Require a built-in WebSocket client with upgrade header support. Use one socket for pushed calls. This also selects WebSocket for loopback tests. |
| `http` | Force HTTP long polling, for example when a proxy blocks upgrades. |

WebSocket sends an application ping every 30 seconds. After 90 seconds without a pong the connector
re-registers. A newer owner fences out the old socket. HTTP uses 15-second heartbeats and a poll of up to
20 seconds. Both transports limit JSON messages to 8 MiB. A network failure starts reconnect delays of
1, 2, 4, 8, 16 and then 30 seconds (capped). A pong or successful HTTP heartbeat resets the delay.
Calls stay with their original registration; the connector never replays them. See [PC v1](PC-PROTOCOL.md#websocket-transport).

Use Ctrl+C or SIGTERM to stop accepting work, finish admitted calls and unregister. A stuck call can delay exit.
After a hard stop, wait for the lease to expire. Optional `MCP_AUDIT_DURABLE=1` and `MCP_TAIL_DURABLE=1` use
[the existing journals](JOURNAL.md), not a separate connector log. See [connector errors](TROUBLESHOOTING.md#pc-connector-preview).

## Running programs: `run_command` (off by default)

Lets the AI run programs on your computer, e.g. `npm test` in a project. It is **off** unless you switch it on, and only
exists in local mode. It is never offered by the hosted runner: GitHub's terms do not allow GitHub-hosted runners to be
used as a general computer.

| Variable | Default | What it does |
|---|---|---|
| `RUN_COMMAND` | off | `on` offers the `run_command` tool |
| `RUN_COMMAND_ALLOW` | - (nothing runs) | programs it may start, comma separated: `npm,node,python,make`. `*` = any program (not recommended) |
| `RUN_COMMAND_DIR` | the folder the server was started in | programs run in this folder or a folder inside it, never outside (symbolic links included) |
| `RUN_COMMAND_TIMEOUT_S` | 60 | default time limit (1-600 s; the AI may ask for up to 600 per call) |
| `RUN_COMMAND_MAX_CHARS` | 200000 | output kept per stream; the rest is cut with a note |
| `RUN_COMMAND_ENV` | - | extra environment variables the programs may see. Names starting with `MCP_`, `GH_`, `GITHUB_` and the server's other secrets are never passed |

Rules the server enforces whatever the AI asks:

- **No shell.** The program and its arguments are passed as a list, so `;`, `|`, `&&` and `$( )` are plain text. To
  allow a shell anyway, put `bash`, `cmd` or `pwsh` in `RUN_COMMAND_ALLOW` yourself.
- **Program names only** (found on `PATH`), no paths like `/bin/sh` or `..\tool`.
- **The program never sees your GitHub token** or any other secret of this server: it gets `PATH`, `HOME` and the
  operating system basics only.
- **Time limit**: the program and everything it started are stopped when it runs out.
- **Audit**: with `AUDIT_SINK=file` or `repo`, every call is logged as folder + program name (never the arguments or
  input).
- On Windows, `.cmd` / `.bat` programs (e.g. `npm`) need a shell: allow `cmd` and run
  `{"command":"cmd","args":["/c","npm","test"]}`.

Example (Claude Desktop `env`): `"RUN_COMMAND": "on", "RUN_COMMAND_ALLOW": "npm,node", "RUN_COMMAND_DIR": "/home/me/code"`.
Check with `server_info`: the `run_command` section shows whether it is on, why not, and what is allowed.

### Durable journal (preview)

Off by default. With `MCP_AUDIT_DURABLE=1` every audit event is written to a local SQLite journal before the
reply goes back, and a background drain copies it to the audit destination (`AUDIT_SINK=file`, or `AUDIT_SINK=repo`
with `MCP_AUDIT_UPLOAD_AUTH` set), each batch exactly once. It needs Node 22.13 or newer; on an older Node the
server prints one line and exits. With the switch off nothing here changes.

How it works, every setting, the file layout, error codes and known limits: [JOURNAL.md](JOURNAL.md).
Recovery steps: [journal-recovery.md](journal-recovery.md).

## How it differs from the hosted server

- **No Worker in front.** Hosted profiles and confirmation forms are not loaded locally. To restrict local access,
  use [Rules from a local file](#rules-from-a-local-file). Custom tools still check `ALLOWED_OWNERS` and GitHub
  still checks the token's permissions.
- **Every tool is listed by its own name.** The Worker's short default listing and its `github` / `github_call` entry
  tools are not used in local mode (the runner code that unwraps them only acts on calls the Worker forwards), so call
  tools directly. Narrow a long list with `REMOTE_TOOLSETS`.
- **No time limit.** The server runs until the client closes it; no hand-overs. Uploads and git sessions are kept
  until then (`server_info.lifecycle.mode` is `local`).
- **Logs go to stderr.** Most clients show them in their MCP log view. stdout carries only MCP messages.
- **Official tools unreachable?** (offline, proxy) The custom tools are still listed; the next tool list tries
  again.

## Tested on

Every change to `runner/` runs [`.github/workflows/local-mode.yml`](../.github/workflows/local-mode.yml) on Linux,
macOS and Windows with Node 20 and 22: the whole test suite (including the real-git tests), a start-up smoke test, and
a check that git accepts the runner's isolation settings (`GIT_CONFIG_GLOBAL=/dev/null`, `core.hooksPath=/dev/null`) on
that system, plus [`scripts/e2e-local.mjs`](../scripts/e2e-local.mjs) (stdio + HTTP, start-up to shutdown; run it
yourself to check your machine). On Windows, `git_session_write` with `executable: true` records the mode in git's index (the Windows file
system has no executable bit), so scripts keep mode 100755 on GitHub.
