## When to use

To check which server and version answered, the runner's health (uploads, memory, queue, audit log), the token in use and its remaining rate limit, or the list of this server's own tools. Use it first when several GitHub connectors are attached to one client.

## Example call

```json
// github
{ "tool": "server_info", "arguments": {} }
```

## Example reply

Abridged:

```json
{
  "server": "custom-github-mcp",
  "runner_version": "0.48.3",
  "commit": "<40-char sha>",
  "mode": "runner",
  "started_at": "2026-12-08T03:37:21.713Z",
  "audit_log": { "enabled": true, "sink": "repo", "written": 5, "failures": 0 },
  "queue": { "mode": "branch_lock", "running": 0, "waiting": 0 },
  "uploads": { "open": 0, "max_open": 50, "max_total_mb": 2000, "idle_minutes": 60 },
  "lifecycle": { "max_minutes": 345, "minutes_left": 324, "handover_at": "..." },
  "tokens": { "active": "primary", "sources": [ { "name": "primary", "remaining": 4967, "limit": 5000 } ] },
  "own_tools": ["read_file_any_size", "write_binary", "..."]
}
```

## Limits and refusals

- Makes no GitHub API call; numbers are the runner's own counters since it started (a new runner starts at 0).
- Never shows token values, tunnel addresses or keys.

## Related

[`wake_runner`](wake_runner.md), [`github`](github.md)
