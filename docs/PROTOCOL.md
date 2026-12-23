# MCP protocol versions (dual-era)

**What this file is for:** which MCP protocol versions and extensions the Worker (now 0.42.0) speaks, and exactly
how it answers each kind of request. Client setup is in [CLIENTS.md](CLIENTS.md).

The Worker (from 0.5.0) answers **both eras** of the MCP protocol on the same `/mcp` address. Nothing changes for
clients that use the classic handshake.

| Era | Versions | How a client talks | What the Worker does |
|-----|----------|--------------------|----------------------|
| Legacy | 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 | `initialize` first, then calls | Same as before (Copilot Studio, ChatGPT, Claude today). |
| Modern | 2026-07-28 | No handshake. Every request carries `_meta` with `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`, plus the headers `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call`) `Mcp-Name` | Validates the request, answers `server/discover`, adds `resultType` and `serverInfo` to results, `ttlMs` / `cacheScope` to lists. |

A request is treated as modern when it is `server/discover`, carries the modern `_meta` version, or its
`MCP-Protocol-Version` header is not one of the legacy versions. `initialize` is always legacy.

## Modern requests

- `server/discover` → supported versions (`2026-07-28`), capabilities (`tools`, `prompts`, `resources`, `completions`), instructions, server identity;
  cacheable for 5 minutes (`cacheScope: public`). Answered by the Worker itself, so it works while the runner sleeps
  (it also starts the runner in the background, like `initialize`).
- `tools/list`, `resources/list` → `ttlMs: 60000`, `cacheScope: private` (the tool list depends on the connection's
  permission profile, so shared caches must not keep it).
- `prompts/list`, `resources/templates/list` → `ttlMs: 300000`, `cacheScope: public` (the same for everyone).
- `tools/call` → forwarded to the runner exactly as before (permission profiles, audit, queue and idempotency all
  apply). The runner's reply (JSON or a stream) comes back as **one JSON object**; progress notifications are not
  passed on.

## Prompts, resources and completions (both eras)

Answered by the Worker; none of them grants anything a tool call would not.

| Feature | Since | What it does | Clients that use it |
|---|---|---|---|
| Prompts (`prompts/list`, `prompts/get`) | Worker 0.12.0 | `review_pr`, `triage_ci`, `repo_tour`, `safe_edit`: a ready-made first message naming the right tools. No runner, nothing read. | Claude, VS Code, Cursor (slash commands). Copilot Studio / ChatGPT ignore them. |
| Resources (`resources/templates/list`, `resources/read`) | Worker 0.13.0 | `github://{owner}/{repo}/{+path}?ref=&offset=&length=` read through `read_file_any_size` (same permissions, ≤ 200000 bytes per read). Tools hand these out as `resource_link` items for big files. `resources/list` lists only the skill files (see Skills below; empty with `SKILLS=off`). | Clients that follow `resource_link`s. Clients that can't also get `read_calls` (exact tool calls) in the same reply. |
| Completions (`completion/complete`) | Worker 0.14.0 | Suggests `owner` / `repo` values for the prompts and the resource template. Source: one `github_api` `GET /user/repos?affiliation=owner` call through the normal permission path, cached 10 min, then filtered per connection (only repos the connection may read). Other arguments, a refused or failed listing, or a runner that is still starting give an empty list, never an error. | Claude, VS Code, Cursor (argument autocomplete). |

## Errors (all with HTTP status as the spec requires)

| HTTP | Code | When |
|------|------|------|
| 400 | -32602 | `_meta` protocol version or client capabilities missing |
| 400 | -32020 | A required header is missing, or a header does not match the body (`Mcp-Name` may be `=?base64?…?=`) |
| 400 | -32022 | Version not supported; `data.supported` lists every version this server speaks, `data.requested` echoes yours |
| 404 | -32601 | Method that does not exist in the modern era (`ping`, `logging/setLevel`, …) |
| 400 | -32602 | `requestState` failed verification (changed, or issued to another connection) - see below |

<a id="a-person-confirms-destructive-calls-multi-round-trip-requests-worker-0360"></a>
## A person confirms destructive calls

For a modern client that declares form elicitation (`_meta` client capabilities `elicitation: {}` or
`elicitation: { form: {} }`), a **destructive** `tools/call` (same table as the permission tiers: `delete_branch`,
`delete_repository`, forced `update_ref`, `actions_cleanup` with `dry_run: false`, `github_api` DELETE, file deletions
in `commit_files`, …; through the `github` prefix tool the inner tool counts) first answers:

```json
{ "resultType": "input_required",
  "inputRequests": { "confirm": { "method": "elicitation/create", "params": { "mode": "form",
    "message": "An AI agent wants to run a destructive GitHub action: delete_branch (owner: o, repo: r, branch: old). ...",
    "requestedSchema": { "type": "object", "properties": { "confirm": { "type": "boolean" } }, "required": ["confirm"] } } } },
  "requestState": "<signed>" }
```

The client asks the person and repeats the same call with `requestState` (unchanged) and
`inputResponses: { "confirm": { "action": "accept", "content": { "confirm": true } } }`. Then it runs (audit code
`user_confirmed`). Decline, cancel or an unticked box answer `CANCELLED_BY_USER ... Nothing was changed.` (audit
`deny` / `user_declined`). `requestState` is HMAC-SHA256 signed and bound to the connection, the exact tool +
arguments and 10 minutes: changed or foreign state is error -32602; expired state or changed arguments are asked again.
Legacy clients and clients without elicitation see no change; the usual safeguards (typed `confirm`, `dry_run`,
`expected_sha`) apply to everyone. Worker variable `CONFIRM_DESTRUCTIVE=off` switches the step off.

<a id="long-reads-as-tasks-tasks-extension-iomodelcontextprotocoltasks-worker-0370"></a>
## Long reads as tasks

`server/discover` lists `capabilities.extensions["io.modelcontextprotocol/tasks"]`. A modern client that declares the
same in `_meta` client capabilities (`extensions: { "io.modelcontextprotocol/tasks": {} }`) and calls one of
`wait_for_checks`, `download_folder`, `search_job_log`, `get_job_logs`, `grep_repo`, `fetch_url` as a **read** (never
a write, e.g. not `download_folder` with `save_to`; `fetch_url` only with `mode: "send"` or a `download_id`
follow-up) gets at once:

```json
{ "resultType": "task", "taskId": "<uuid>", "status": "working", "createdAt": "...", "lastUpdatedAt": "...",
  "ttlMs": 3600000, "pollIntervalMs": 3000 }
```

Poll `tasks/get { taskId }` (header `Mcp-Name: <taskId>`) until `status` is `completed` (`result` = the normal
tool result), `failed` (`error` = JSON-RPC error) or `cancelled`. `tasks/cancel` marks it cancelled (a read: nothing to
undo; the work itself may still finish). `tasks/update` is accepted and ignored (these tasks never ask for input).
A task is visible only to the connection that created it; it is kept 1 hour. No report from the runner for 30 minutes
(it was restarted) = `failed`. Results over 1.5 MB are replaced by a `RESULT_TOO_LARGE` tool error.
How: the Worker stores the task in a Durable Object (`TaskStore`), forwards the call with `x-mcp-task`; the runner
(caps `tasks`) answers 202, runs the call through its own normal pipeline in the background (audit, queue, memory
guard - a hand-over waits for it) and POSTs the reply to `/runner/task`. Writes keep the synchronous path (branch lock,
`OUTCOME_UNKNOWN`). Worker variable `TASKS=off` switches it off; legacy clients see no change.

<a id="skills-skills-extension-iomodelcontextprotocolskills-sep-2640-worker-0410"></a>
## Skills

The server's proven recipes are served as Agent Skills, answered by the Worker alone (no runner, no GitHub call, the
same for every connection):

| Skill | Use it for |
|---|---|
| `skill://github-mcp/safe-code-change/SKILL.md` | any change: base commit -> branch -> patch_text / commit_files -> pull request -> wait_for_checks -> merge |
| `skill://github-mcp/read-repository/SKILL.md` | exact, complete reads: big files, folder listings, grep in private repos, paging rules |
| `skill://github-mcp/triage-ci-failure/SKILL.md` | red checks: wait_for_checks -> search_job_log -> name the failing test |
| `skill://github-mcp/troubleshoot-github-mcp/SKILL.md` | this server's error replies (RUNNER_STARTING, PERMISSION_DENIED, ...) and checking what is live |

- `server/discover` (and legacy `initialize`) declare `capabilities.extensions["io.modelcontextprotocol/skills"] = {}`
  (no `directoryRead`: every skill is one SKILL.md).
- `skills/list` returns all skills on one page (a `cursor` is refused with -32602); `skills/get {uri}` returns one entry,
  -32602 for an unknown URI. Each entry: `uri`, `frontmatter` (`name`, `description`, identical to the SKILL.md YAML),
  `resources` = complete manifest with `sha256:<hex>` digest and byte size. `ttlMs` 300000, `cacheScope` public.
- `resources/read` of a `skill://` URI returns the exact bytes the digest covers; `resources/list` lists the SKILL.md
  files (name + description from the frontmatter). `github://` reads keep going to the runner as before.
- The server instructions name the four URIs, so clients without the extension can still read them.
- Worker variable `SKILLS=off` removes the extension, both methods (method not found) and the resources.
- Live check: workflow **"dev: test - protocol"** (`e2e-protocol.yml`; declared, listed, every SKILL.md digest + size verified, unknown URI refused).

<a id="files-without-the-model-files-extension-iomodelcontextprotocolfiles-draft-worker-0390"></a>
## Files without the model

The extension is still a draft (protocol 2026-07-28); breaking changes are expected. Off switch: Worker variable `FILES=off`.
Only modern clients that declare the extension in `_meta` `io.modelcontextprotocol/clientCapabilities.extensions` see any change.

- **Discover** advertises `{ upload: {}, maxInlineBytes }`. `maxInlineBytes` = min(1 MiB, 0.7 × the request cap `MCP_MAX_BODY_MB`).
- **tools/list**: `write_binary` and `upload_release_asset` get a `file` argument (`x-mcp-file`, `maxSize` 100,000,000 bytes, the Cloudflare request limit). It has `id`, `mimeType`, `size` and optionally `name`, `digest` {sha-256, base64url} and `data` (base64). Give `file` OR `content_base64` / `url` / `upload_id` / `from_path`.
- **Inline** (`data` present): the Worker checks the size from the base64 length and passes it on as `content_base64`. `digest` becomes `expected_sha256`, so the tool refuses other bytes. For `upload_release_asset`, `mimeType` fills `content_type` and the file name fills `name` when they are not given.
- **Out of band** (no `data`, client declared `upload`):
  1. The answer is `resultType: "upload_required"`. It holds one PUT target `/files/u/<signed token>`; append it to the MCP address. It uses `credentials: "include"` (send the same Authorization as for `/mcp`) and expires after 30 minutes. A signed `requestState` comes with it.
  2. PUT exactly `size` bytes there. The Worker streams them to the runner, which stores them as an upload (same disk limits as `upload_chunk`). Each target accepts one write: wrong size → 400, second write → 409.
  3. Repeat the same call with `requestState`. The Worker checks it (HMAC: connection, tool + arguments, expiry) and consumes it once (Durable Object), then runs the tool with `upload_id`. If the call is retried after that, or its arguments changed, the answer is -32602 and nothing is changed.
- If `data` is missing and the client did not declare `upload`, the answer is -32021 with `requiredCapabilities`. A runner without caps `files` answers a tool error asking for inline data. An empty file (size 0) is refused.
- **With the person's confirmation** (section "A person confirms destructive calls" above): a destructive file call (e.g. `upload_release_asset` with `overwrite: true`) asks the person first. After the yes, the upload state remembers it, so the retry with the bytes is not asked again.
- **Downloads**: `read_file_any_size` for a client that declared `download` adds `_meta["io.modelcontextprotocol/files"].downloads[0]`. It has the name, mimeType, size and sha-256 digest, plus a GET target `/files/d/<signed token>` (credentials `include`, 15 minutes). The target returns that exact git blob, streamed from the runner. Targets never appear in the content.
- Uploads live on the runner's disk until they are used or idle out. A runner hand-over between the PUT and the retry loses the upload; the tool then says the upload_id is unknown, so start again.

The off switches named above (`CONFIRM_DESTRUCTIVE`, `TASKS`, `SKILLS`, `FILES`) are Worker variables that no
workflow passes: set them in `worker/wrangler.toml` under `[vars]` and redeploy
([OWNER-SETUP.md](OWNER-SETUP.md), "Worker-only switches").

Not implemented (not needed by our tools yet): `subscriptions/listen` (task notifications: poll instead),
`Mcp-Param-*` headers.

Spec: <https://modelcontextprotocol.io/specification/2026-07-28> (basic/versioning, basic/transports/streamable-http,
server/discover, basic/patterns/mrtr).
