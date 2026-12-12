## When to use

To check which server and version answered, the runner's health (uploads, memory, queue, audit log), the token in use and its remaining rate limit, or the list of this server's own tools. Use it first when several GitHub connectors are attached to one client.

## Example call

```json
// github
{ "tool": "server_info", "arguments": {} }
```

## Example reply

Abridged (runner 0.59.0, 2026-12-12; numbers are examples):

```json
{
  "server": "custom-github-mcp",
  "runner_version": "0.59.0",
  "commit": "<40-char sha>",
  "mode": "runner",
  "run_id": "<Actions run id>",
  "started_at": "2026-12-12T10:05:00.000Z",
  "runner_role": "a",
  "allowed_owners": ["your-name"],
  "audit_log": { "enabled": true, "sink": "repo", "buffered": 0, "written": 5, "failures": 0 },
  "queue": { "enabled": true, "mode": "branch_lock", "running": 0, "waiting": 0, "locked": 0 },
  "strict_args": { "...": "..." },
  "uploads": { "open": 0, "bytes": 0, "free_mb": 20000, "idle_minutes": 60, "max_open": 50, "max_total_mb": 2000, "min_free_mb": 256, "last_refusal": null },
  "lifecycle": { "max_minutes": 345, "handover_minutes": 15, "slot": "default", "started_by": "manual",
                 "ends_by": "...", "handover_at": "...", "minutes_left": 312 },
  "tokens": { "active": "primary", "has_reserve": true,
              "commit_signing": { "default": "unsigned (signed: true asks GitHub to sign)" },
              "sources": [ { "name": "primary", "kind": "pat", "enabled": true, "remaining": 4967, "limit": 5000, "reset_at": "..." } ],
              "choice": { "argument": "token: auto | user | reserve" } },
  "own_tools": ["read_file_any_size", "write_binary", "..."],
  "note": "Official GitHub MCP tools are also served (writes run directly, no forms)."
}
```

The full reply also has one block of counters per area: `storage`, `idempotency`, `output_budget`, `auto_paging`, `verbosity`, `github_api`, `git_sessions`, `gh_cli`, per-tool blocks (`download_folder`, `fetch_url`, `wait_for_checks`, `read_pull_requests`, `repo_overview`, `upload_release_asset`, `issue_tools`, `research_tools`, `wiki`, `undo_commit`), `ref_retry`, `gh_read_retry`, `official_write_guard`, `workflow_merge_guard`, `memory`, `redaction`, `ifc_labels`. `mode` is `local` when the server runs on your own machine (then `lifecycle` has no time limit).

## Limits and refusals

- Makes no GitHub API call; numbers are the runner's own counters since it started (a new runner starts at 0).
- Never shows token values, tunnel addresses or keys.
- Takes no arguments (any argument is refused: strict arguments). It is answered even when the runner is short of memory.

## Related

[`wake_runner`](wake_runner.md), [`github`](github.md)
