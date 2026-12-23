## When to use

To check which server and version answered, the runner's health (uploads, memory, queue, audit log), the token in use and its remaining rate limit, or the list of this server's own tools. Use it first when several GitHub connectors are attached to one client.

**No arguments returns the full legacy reply plus a `views` hint.** The short `summary` is opt-in. Pass an array such as `{"view":["summary"]}` or `{"view":["rate","health"]}` to merge sections at the top level. Only arrays are advertised in the schema. At runtime a single name or comma-separated string is also accepted. Repeated choices are harmless. An unknown choice, even in a list, returns just `views` with the valid names, not an error.

- `summary`: runner version, commit, slot, minutes left, audit failures, memory and queue indicators, `rate_totals` and `lowest_remaining` (ignores unknown balances).
- `rate`: the complete permitted `rate` block, including totals.
- `apps`: installation accounts, states and rates. Owner/full also gets installation IDs and reported App permissions.
- `tokens`: sources and extra identities. Owner/full retains reserve installation labels, Connect installation IDs, routing rules and errors, and extra token scopes and owners even with a repository filter. Restricted callers get only their permitted rate rows grouped by source.
- `health`: memory, queue, uploads, git sessions, lifecycle, retries and guards.
- `logs`: audit log statistics, including grouped write counters and effective settings on runners that report them.
- `usage`: feature counters such as `github_api`, `gh_cli`, `download_folder`, `fetch_url` and `full_app`.
- `tools`: own tools and, for owner/full, official names from the current discovery cache (empty before discovery).
- `full`: all legacy fields for this connection, without the hint.

Choosing a view never grants access. Unavailable fields are omitted or null; a restricted logs request can return `{}`.

User and reserve pins bypass ordinary extra and Connect routing. Independently authorized `full_app` commands can still select the configured App installation under a pin.

On an owner/full connection, `rate.identities` lists the primary and reserve PATs, the reserve App, Connect installations, extra PATs and Apps (including the App selected for full commands), and signed-in App users. `tokens.sources` and `tokens.extra` remain available. Other connections receive only permitted rate rows and totals computed from those rows, not server-wide totals. The Worker or local rules supply the scope, never tool arguments. Token access, identity pins, repository filters, installation approvals and token classes apply. A missing trusted scope returns no rows. Restricted results omit installation IDs, permission and repository lists, and runner-wide usage counters.

`limit`, `remaining`, `used_this_hour`, `reset_at` (UTC) and `minutes_to_reset` describe the last observed GitHub REST core window. `runner_calls_last_hour` is a separate rolling 60-minute count of observed requests in this runner process, including retries, upkeep with installation or user credentials, and one call per official MCP tool dispatch. Subrequests inside GitHub's hosted service, git and CLI subprocesses are not visible. A new runner starts its counters at zero. No new GitHub requests are made for these fields.

`rate.totals` sums known values, counting a shared user account or installation only once for quota. Compare `known_remaining` with `buckets` for coverage. `seen: false` means no core quota sample was observed for that identity. Unknown values and expired balances are `null`, not zero. The runner's own count can still be known. Each identity resets independently. Use the authenticated admin Apps inventory for installation IDs and permissions.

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
  "rate": { "resource": "core", "identities": [
    { "name": "primary", "kind": "pat", "account": "example", "seen": true, "limit": 5000,
      "remaining": 4967, "used_this_hour": 33, "reset_at": "2026-12-12T11:00:00.000Z",
      "minutes_to_reset": 55, "runner_calls_last_hour": 12 }
  ], "totals": { "seen": true, "limit": 5000, "remaining": 4967, "used_this_hour": 33,
    "runner_calls_last_hour": 12, "buckets": 1, "known_remaining": 1 } },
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
- Only `view` is declared; strict argument checking still rejects unknown argument names. It is answered even when the runner is short of memory.

## Related

[`wake_runner`](wake_runner.md), [`github`](github.md)
