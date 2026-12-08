## When to use

After a push or on a pull request: wait server-side until CI finishes and get one verdict plus the failing step and error lines - instead of polling run lists and downloading logs.

## Example call

```json
// github
{ "tool": "wait_for_checks", "arguments": { "owner": "your-name", "repo": "your-repo", "pull_number": 12, "timeout_s": 90, "ignore": ["runner"] } }
```

## Example reply

```json
{ "state": "success", "finished": true, "sha": "7a21eb17...", "ref": "main",
  "counts": { "total": 12, "success": 12, "failure": 0, "pending": 0, "skipped": 0 }, "waited_s": 1, "polls": 1,
  "checks": [ { "name": "test", "kind": "check_run", "status": "completed", "conclusion": "success",
                "url": "https://github.com/your-name/your-repo/actions/runs/1/job/2", "app": "github-actions", "job_id": 2 } ] }
```

On failure each failed Actions job adds the failed step, the error lines and the log lines before it stopped. Still running after the wait: `state: "pending"` and `next` = the arguments for the follow-up call.

## Limits and refusals

- `timeout_s` default 45, max 90 (0 = report now); `fail_fast` (default true) returns at the first failure.
- `names` (only these checks) / `ignore` (exact names) - e.g. ignore a long-running service job that keeps a commit pending.
- Private repositories need the token's Checks: read permission, otherwise only commit statuses are seen (the reply warns).
- Read-only.

## Related

[`search_job_log`](search_job_log.md) (the whole log, for a failure the error lines miss), [`get_job_logs`](get_job_logs.md), [`actions_list`](actions_list.md), [`read_pull_requests`](read_pull_requests.md) (`include: ["checks"]`)
