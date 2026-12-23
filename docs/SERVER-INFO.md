# `server_info` visibility

The Worker constructs `x-mcp-conn` and `x-mcp-info-owner: 1` from the
authenticated key, not client headers or tool arguments. Only the `full`
tier gets the marker when profiles are enabled. Without profiles, only the
first valid static `MCP_KEY` entry gets it. Keep that key private. A runner machine file can
remove it, never grant it. After runner-key authentication, `withCallContext`
requires a valid connection ID and the exact marker inside the queue. An
older Worker without the marker gets limited results. Diagnostics bypass
idempotency replay so a downgrade takes effect on the next call.

Local stdio and authenticated HTTP build fresh headers per message. They
are owner-level without rules; otherwise the file or composed effective
tier must be `full`. The PC relay does not attest the Worker tier, so it
gets limited results. Neither token access nor workflow permission implies
ownership.

## Views and discovery

Use `server_info {}` for the full **permitted** reply with a `views` hint. Select `{"view":["summary"]}` for a short health and quota check, or combine `rate`, `apps`, `tokens`, `health`, `logs`, `usage`, `tools` and `full`. Unknown selections return valid names. See [examples](commands/server_info.md).

`rate` is based on existing observations. Restricted connections receive eligible identities and totals recomputed for those identities; absent or expired balances are not zero. The restricted `tokens` view groups permitted rate rows, not private pool diagnostics.

Owners and full-tier connections see the runner inventory in `own_tools`. Restricted connections see only runner tools permitted by their tier and tool rules, or an empty list when visibility cannot be verified. Repository and argument checks still apply to each call. Use [tool discovery](TOOL-CHOOSER.md#discovery-and-identity) for schemas and official tools.

## Provider inventory

All callers allowed to use the tool see server/version/commit, mode, run
ID, start time, boot ID/kind, runner role, own tool names and four upload
limits (`idle_minutes`, `max_open`, `max_total_mb`, `min_free_mb`).
For load and CLI checks they also see upload open/bytes/refused, memory
peak_pct/refused/restarts, gh_cli calls/refused/failed and HTTP enabled.
The remaining diagnostics stay in the original owner response only:

* `storage`, `git_sessions`, `run_command`: scratch, upload, audit, Git
  isolation and command directories, session settings and command allowlist.
* `tokens`: entire pool, including source/account names, extra tokens,
  quotas, expiry, repository routing, internal use, signing and choice stats.
* `allowed_owners`, `audit_log`, `ifc_labels`, `full_app`, `gh_read_retry`:
  scope, sink, errors, repository, account and request-path details.
* Local extras `http`, `rules`, `sinks`, `audit_durable`, `local_log_tail`:
  listener and key counts, policy digests, App identifiers, journal backlog,
  tail path and errors. New extras are private by default.
* `queue`: limits, pending/running counts, timeouts and refusals.
* `idempotency`: stored, replayed, joined, conflicts, running, entries, TTL and cap.
* `output_budget`: shaping settings and trims; `auto_paging`: settings, paged calls, pages and pageable tools; `verbosity`: settings, slimmed, refused and kept.
* `memory`: heap, RSS, machine size, load, thresholds and warnings; `uploads`: remaining disk, spent, expired, evicted, deleted and last refusal.
* `lifecycle`: runner timing; `redaction`: scrubbing settings and counters.
* `github_api`: calls, refusals, pages and GraphQL write switch.
* `download_folder`: calls, archives, hits, cached entries and bytes.
* `fetch_url`: calls, jobs, bytes, saved files, failures, retained jobs and reserved bytes.
* `wait_for_checks`: calls, wait seconds, searches, reruns and rerun errors.
* `read_pull_requests`: calls, PRs and errors; `repo_overview`: calls.
* `upload_release_asset`: calls, uploaded assets, bytes and replacements.
* `issue_tools`: milestone and comment calls, comments scanned and repos created.
* `research_tools`: searches, fetches, results and errors by kind.
* `wiki`: calls, reads, writes, retries and open sessions.
* `undo_commit`: calls, undone commits, restored and skipped files.
* `strict_args`, `ref_retry`, `official_write_guard`, `workflow_merge_guard`:
  refusal/retry counts and recent tool or action details.

## Separate runner `GET /status`

Unchanged, runner-key protected, used by supervision and the Worker/admin
panel, not an MCP tool. Base fields report idle time, request count and
hosted discovery. `extraStatus` supplies version, run ID, start and timeout,
`official_health` probes, memory `in_flight`, `calls` tally, `log_keeper`
destination/errors, `storage` repository sizes and rollover state,
`heartbeat` timing and `live_log` upload path/errors. It does not merge
`server_info` or the token pool. Keep this operational response private.
