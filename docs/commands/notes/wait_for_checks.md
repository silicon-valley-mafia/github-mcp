## When to use

After a push or on a pull request: wait on the server until CI finishes and get one verdict plus the failing step and error lines - instead of polling run lists and downloading logs. It reads both check runs (GitHub Actions and apps) and commit statuses.

## Example call

```json
// github
{ "tool": "wait_for_checks", "arguments": { "owner": "your-name", "repo": "your-repo", "pull_number": 12, "timeout_s": 90, "ignore": ["runner", "*macos*"] } }
```

## Example reply

```json
{ "state": "success", "finished": true, "sha": "7a21eb17...", "pull_number": 12, "pr_state": "open", "head_ref": "feature-branch",
  "counts": { "total": 12, "success": 12, "failure": 0, "cancelled": 0, "pending": 0, "skipped": 0 }, "waited_s": 1, "polls": 1,
  "checks": [ { "name": "test", "kind": "check_run", "status": "completed", "conclusion": "success",
                "url": "https://github.com/your-name/your-repo/actions/runs/1/job/2", "app": "github-actions", "job_id": 2 } ] }
```

`state` is one of:

- `success` - every check passed (skipped / neutral count as passed);
- `failure` - at least one check failed and none is still running;
- `failing` - a check failed, others are still running;
- `pending` - checks are still running;
- `cancelled` - nothing failed, but some checks were cancelled (e.g. no runner picked them up); they are listed in `cancelled` with a `cancelled_note`, and no log is read;
- `no_checks` - no check reported for this commit (yet).

On failure, `failed` lists each failed Actions job (up to `max_failed_jobs`) with the failed step, the error lines and the last `log_lines` log lines before it stopped. When the wait ends before CI finishes (`finished: false`), the reply has `next` (the exact arguments for the follow-up call, pinned to the same commit sha) and a `note`. Other optional fields: `warnings` (missing token permissions), `filtered_out` (how many checks `names` / `ignore` left out), `filter_note` (when the filters left out every check reported so far), `checks_truncated` (over 300 checks), `adjusted` + `adjusted_note` (numbers that were capped).

## Limits and refusals

- Give `ref` (commit sha, branch or tag) OR `pull_number` (its current head commit is checked). Both: `give ref OR pull_number, not both`; neither: `ref or pull_number is required`; a bad number: `pull_number must be a positive integer`; a ref over 250 characters or with `..`: `bad ref`; an unknown branch: `could not resolve ref "<ref>"`. With `ref` the reply echoes `ref`; with `pull_number` it has `pull_number`, `pr_state` (open / closed / merged) and `head_ref`.
- `timeout_s` default 45, 0-90 per call (0 = report now). `poll_s` (seconds between looks) default 10, 5-30. `log_lines` (last log lines per failed Actions job) default 40, 0-200 (0 = no logs). `max_failed_jobs` (failed jobs whose logs are read) default 3, 0-10. Out-of-range numbers are capped, not refused: the reply's `adjusted` shows `{ asked, used }` and `next` carries the used value. For a wait longer than 90 s, call again with `next`.
- `fail_fast` (default true) returns at the first failure (`failing`); the `next` of a `failing` reply sets `fail_fast: false` to wait for all.
- `names`: only checks whose name contains one of these texts (case-insensitive). `ignore`: skip checks whose name is exactly one of these (case-insensitive); `*` is a wildcard (`"*macos*"` skips every check with macos in its name). Use it e.g. for a long-running service job that keeps a commit pending. Both must be lists of non-empty texts (`names must be a list of non-empty texts`, `ignore must be a list of non-empty check names`).
- Private repositories: a fine-grained token needs "Checks: read" for check runs and "Commit statuses: read" for statuses. If one is missing, the reply has a `warnings` line and uses the other; if both are missing: `this token can read neither the check runs nor the commit statuses of <owner>/<repo>: ...`.
- Up to 300 check runs are read (latest attempt of each). Read-only.

## Related

[`search_job_log`](search_job_log.md) (the whole log, for a failure the error lines miss), [`get_job_logs`](get_job_logs.md), [`actions_list`](actions_list.md), [`read_pull_requests`](read_pull_requests.md) (`include: ["checks"]`)
