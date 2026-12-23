# Choose a GitHub tool

Use the direct tool if listed. Otherwise check the connection's catalogue before guessing a name. Start with a read; identify the target repository and branch before any write.

| Task | Choose | Why and where to stop |
|---|---|---|
| Read ordinary text or an immediate directory | [get_file_contents](commands/get_file_contents.md) | Simple path lookup. The file may be an MCP resource item. Prefer exact reads above 1 MiB or if the bytes matter. |
| Read large files, numbered lines, checksums or images | [read_file_any_size](commands/read_file_any_size.md) | Up to 100 MiB (104,857,600 bytes). Inline slices default to 30,000 bytes, maximum 200,000. Use `as:"none"` for facts, `as:"image"` for a supported whole image up to 1 MiB. |
| Read a known immutable version | [read_blob](commands/read_blob.md) | Use the 40-character **blob** SHA, not a commit SHA. Same 100 MiB file and 200,000-byte inline ceilings. |
| Transfer a huge binary to a client that saves large replies | [read_file_padded](commands/read_file_padded.md) | Up to 16 MiB (16,777,216 bytes) per slice of a file up to 100 MiB. `min_output_bytes` defaults to 65,536, maximum 2,097,152. Padding does not guarantee delivery. |
| List paths and sizes | [list_files](commands/list_files.md) | No file contents. Default 500 entries, maximum 2,000 per call. Narrow the folder if GitHub truncates the tree. |
| Search code | [search_code](commands/search_code.md) or [grep_repo](commands/grep_repo.md) | Use indexed search across repositories; use grep for a private repo or particular ref. Grep defaults to 200 matches, maximum 2,000; inspect skipped files and truncation. |
| Retrieve a directory | [download_folder](commands/download_folder.md) | ZIP or paged files, at most 20,000 files and 200 MiB selected. `save_to` writes a ZIP up to 100 MiB. |
| Edit existing UTF-8 text | [patch_text](commands/patch_text.md) | Send anchors or guarded lines, not the file. Use `path` + `edits` or `files`: 50 edits per file, 20 files, 200 edits total. |
| Append at the end | [append_text](commands/append_text.md) | Creates missing text files. Check the tail before retrying; appending twice duplicates content. |
| Create or replace one text file | [create_or_update_file](commands/create_or_update_file.md) | Send complete `content`. For replacement, read the current file SHA on the target branch first. |
| Commit several complete text files | [push_files](commands/push_files.md) | One commit using `files[].content`. Use `commit_files` for previews, an expected branch head, binary data or deletes. |
| Commit a mixed change | [commit_files](commands/commit_files.md) | One atomic commit, up to 200 paths. Each uses `text`, `content_base64`, `upload_id` or `delete:true`. Pin `expected_head_sha` to refuse a race. |
| Write a binary | [write_binary](commands/write_binary.md) | One file up to 100 MiB. Supply base64, HTTPS URL or upload ID; use `expected_sha256` for exact bytes. |
| Input exceeds a client or Worker request limit | [upload_chunk](commands/upload_chunk.md) | Send sequence 0 without an ID, then successive pieces with the returned ID. Up to 100 MiB per upload. Finish with a write tool before runner shutdown. |
| Create, move or delete a ref | [create_branch](commands/create_branch.md), [update_ref](commands/update_ref.md), [delete_branch](commands/delete_branch.md) | Use a full commit SHA for a ref move and `expected_sha` to protect an existing tip. Avoid force. Check the ref after a lost reply. |
| Inspect PRs and checks | [pull_request_read](commands/pull_request_read.md), [read_pull_requests](commands/read_pull_requests.md), [wait_for_checks](commands/wait_for_checks.md) | Use one PR method, batch 1–30 distinct PRs from one repository, or poll one revision for 45 seconds by default (90 maximum). Follow `next` if unfinished. Rerunning jobs is a write. |
| Diagnose Actions failures | [actions_list](commands/actions_list.md), [search_job_log](commands/search_job_log.md), [get_job_logs](commands/get_job_logs.md) | Find the run and job IDs, then search before downloading logs. Search defaults to 30 matches, maximum 200. |
| Confirm the runner or inspect quota | [server_info](commands/server_info.md) | `{}` gives permitted diagnostics and `views`. Use `{"view":["summary"]}` or combine `rate`, `apps`, `tokens`, `health`, `logs`, `usage`, `tools`, `full`. No new GitHub API calls. |
| Merge, tag, change executable bits or work with LFS | [git_session_open](commands/git_session_open.md) → [git_run](commands/git_run.md) → [git_push](commands/git_push.md) → [git_session_close](commands/git_session_close.md) | Local changes are not published until pushed. Defaults: 8 simultaneous sessions, 15 minutes idle, 2,000 MB per session. Sessions do not move on handover. |
| Run a supported CLI operation | [gh_run](commands/gh_run.md) | Pass an argument array, not a shell command. Up to 50 input files, 100 MB combined. Check the subcommand's effect. |
| Call REST or GraphQL | [github_api](commands/github_api.md) | Use a REST path, not a URL, or a GraphQL document. GET auto-paging caps at 20 pages and 5,000 items (default 1,000). Mutations require permission. |
| Run an App-specific command | [full_app](commands/full_app.md) | Use `find`, `schema` and `accounts` first. The App, account and risk ceiling (1–5) must permit it. For `update-a-repository`, `allow_forking` and `is_template` are risk 3 only on confirmed public targets; private, internal or unverified targets require risk 5. See [policy](ADMIN.md#app-commands-full_app). |

## Discovery and identity

`tools/list` describes this connection. `server_info.own_tools` is runner inventory, not proof of permission. Missing rate or audit data does not mean zero usage.

- **Prefix:** use `github` with one mode: `{"find":"issue comments"}`, `{"schema":["list_issues"]}`, `{"tool":"list_issues","arguments":{"owner":"example","repo":"demo"}}`, `api` or `gh`. Search defaults to 50 results (maximum 200); schema accepts up to 20 names. A description preview is only 300 characters.
- **Compact:** use `github_tools` with `query` or `names`, then `github_call` with `name` and `arguments`. **Full:** use the listed names directly. A missing tool can mean policy filtering. Dispatch preserves the target's permissions and side effects.
- **Identity:** `auto` selects an eligible identity under routing policy. `user` selects the main authenticated user, not necessarily the repository owner (typically 5,000 calls/hour shared by that account). `reserve` selects the configured reserve pool. Explicit choices do not silently fall back. A pin can restrict these choices. Identity never grants permission. Supply `token` only where supported, inside the target's `arguments`, not on `server_info`.

## Retry safety

**First decide whether the original request could have changed anything.** A lost response is not a refusal.

| Outcome | Action |
|---|---|
| Read-only request timed out or lost its reply | Repeat the read, preferably at a pinned ref. For `TIMEOUT` reduce the page or slice. A tool with `save_to`, a rerun or a mutation is not a plain read. |
| `RUNNER_STARTING`, `QUEUE_FULL`, `QUEUE_TIMEOUT`, or `RATE_LIMITED` explicitly before dispatch | For `RUNNER_STARTING`, call `wake_runner` or wait. Respect any retry delay, then repeat the exact request. Keep the original write key. An identity quota may require waiting for its reset, not just a minute. |
| `PERMISSION_DENIED`, `TOKEN_NOT_ALLOWED`, `TOKEN_CHOICE_REFUSED`, `REPO_TOKEN_RULE` | Stop. Resolve the named restriction. Do not silently change identity or weaken a guard. |
| `IDEMPOTENCY_KEY_INVALID` or `IDEMPOTENCY_CONFLICT` | Correct invalid input or reconcile the original operation. A different tool or payload is a different write. |
| `IDEMPOTENCY_BUSY` or `IDEMPOTENCY_UNAVAILABLE` | This attempt was not admitted. Respect the retry hint, preserve the key and check any earlier ambiguous attempt. |
| `IDEMPOTENCY_IN_PROGRESS` | The first attempt may still be running. Wait and read the destination; never submit a parallel write with a fresh key. |
| `OUTCOME_UNKNOWN`, `IDEMPOTENCY_OUTCOME_UNKNOWN`, lost write reply, interrupted push or ambiguous 5xx | Verify the destination first. If applied, report success without repeating. If uncertain, stop and report what is unknown. A new execution with a new key is appropriate only after proving the intended change did not land and the old attempt cannot still finish. |

`result._meta.retry_after_ms` (tool result) or `error.data._meta.retry_after_ms` (RPC error) is a wait in **milliseconds**, not an absolute timestamp or permission to replay. Otherwise honor `Retry-After`, `retry_after_s` or the reported reset. Keep the same arguments, target and identity.

**How to verify:** inspect the target branch tip and recent commits, then compare the affected file's blob SHA or SHA-256, or confirm the intended deletion. For an issue, PR or comment, look for the matching author, target, content and creation time; for a merge check `merged` and its commit; for dispatch inspect runs for the exact workflow/ref. Look for partial effects, not just an unchanged current tip.

Use `idempotency_key` on the **first** supported write that might be retried: one unique key per exact operation, 1–200 printable ASCII characters without spaces. Omitted keys and repeated JSON-RPC IDs do not deduplicate hosted writes. A keyed retry is not a permanent guarantee. Hosted claims last 3 minutes, successful receipts 15 minutes and uncertain outcomes request a 15-minute hold. Eligible replies up to 16 KiB can replay across handover; a completion digest is not the result bytes. Look for `_meta.idempotent_replay` and `_meta.result_sha256`. Standalone defaults are 86,400,000 ms and 2,000 cached results per process. Expiry, eviction or restart does not prove a write failed. See [receipt semantics](USAGE.md#safe-retries-idempotency_key).

## Preview and apply

`commit_files`, `patch_text`, `append_text` and `undo_commit` support a read-class preview. For line edits, read numbered lines first and include `expect` or `expected_blob_sha`. Here are two calls to `github`:

```json
{"tool":"commit_files","arguments":{"owner":"example","repo":"demo","branch":"docs","message":"Add note","files":[{"path":"note.txt","text":"Hello\n"}],"dry_run":true}}
```

Inspect the diff and target. If authorized, omit `dry_run`, copy the returned plan and choose a fresh write key:

```json
{"tool":"commit_files","arguments":{"owner":"example","repo":"demo","branch":"docs","message":"Add note","files":[{"path":"note.txt","text":"Hello\n"}],"plan":"<returned-plan>","idempotency_key":"<unique-write-key>"}}
```

A plan binds the preview, not access. If stale or mismatched, preview again and review the new diff. Do not bypass the plan. Other tools' preview flags need not produce a plan.

## Paging and byte integrity

Keep the same filters and immutable commit or blob across slices. A trimmed reply is not the last page. `MCP_MAX_BODY_MB` defaults to 2 MB per request, separate from the default 100,000-character output budget and the file limits above.

- **Offset:** `list_files` with `{"owner":"example","repo":"demo","ref":"<commit>","limit":500}` → if `next_offset` is 500, repeat with `"offset":500` until null. If `github_tree_truncated:true`, query smaller subtrees. For `download_folder`, ZIP uses `next_offset` → `offset`; files mode uses `next_file_offset` → `file_offset`.
- **Cursor:** `list_issues` with `{"owner":"example","repo":"demo","perPage":20}` → if `pageInfo.hasNextPage`, repeat with `"after":"<endCursor>"`. Use `fields`, `keep_fields`, `verbosity`, `all_pages` and `max_items` only where declared. For automatic paging use `_auto_paging.next` when present. For `github_api`, `_auto_paging.next_page` identifies the next page; merge the full `next` object into `query` to preserve `mcp_page_offset` on partial pages.
- **Exact files:** `auto` can return UTF-8 text. For byte reconstruction request `as:"base64"`, follow pinned `read_calls` (up to 8 per response) and continue from `read_calls_next_offset` if more remain. Decode each slice separately, concatenate in offset order and verify the whole-file SHA-256. A resource link is not the bytes.
- **Padded files:** use the returned `next_call` with `blob_sha` until `next_offset` is null. Preserve an explicit `token` if required. Ignore padding, base64-decode `content_base64`, then gunzip each compressed slice. Verify slice `size` and `sha256` before joining and comparing `file_sha256`.
