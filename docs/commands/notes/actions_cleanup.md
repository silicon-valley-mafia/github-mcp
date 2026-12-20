## When to use

Housekeeping of GitHub Actions: delete old workflow runs (or only their logs and artifacts) while keeping the newest ones. Always look at the dry run first.

## Example call

```json
// github
{ "tool": "actions_cleanup", "arguments": { "owner": "your-name", "repo": "your-repo", "confirm": "your-name/your-repo", "keep_latest": 10, "workflow": "ci.yml" } }
```

Then the same call with `"dry_run": false`.

## Example reply

Dry run:

```json
{ "repo": "your-name/your-repo", "mode": "runs", "dry_run": true, "total_runs": 42, "kept": [ 9001, 9000 ],
  "skipped_not_completed": [], "candidates": 32, "deleted_runs": 0, "deleted_logs": 0, "deleted_artifacts": 0, "errors": [],
  "would_delete": [ { "id": 8000, "workflow": "CI", "created_at": "...", "conclusion": "success" } ], "done": true }
```

Real batch: counts filled, `remaining`, `done`; when `done` is false, follow `next` and pass `below_run_id` and `below_created_at` when returned in `logs_artifacts` or in `runs` mode with archiving.

With archiving, `already_gone` reports `count` and up to 50 run `ids` when the run or its artifact list returns 404. A log-download 404 triggers a run check: only runs that still exist go in `logs_missing`. Neither case counts as a deletion.

## Limits and refusals

- `dry_run` defaults to true; `confirm` must be `owner/repo` (upper/lower case is ignored), otherwise nothing is deleted.
- `mode`: `runs` (default) or `logs_artifacts`. `keep_latest` must be a whole number 0 or more.
- Runs that are not completed and the newest `keep_latest` (default 5) are never touched. The kept set is recomputed on each call, so new runs can move a previously protected run out of that set.
- Reads at most 3,000 runs per call (60 pages of 50); the dry run lists at most 200 in `would_delete`.
- Batches of `max_deletes` (default 40, max 150) within `time_budget_ms` (default 70000, allowed 5000-90000); GitHub rate limits stop a batch early (`stopped`).
- An unknown `workflow` is refused with the list of the repository's real workflows (file name and id).
- The token needs Actions write (a 403 stops the call and says so). Destructive class when `dry_run: false`.

## Related

[`actions_list`](actions_list.md), [`wait_for_checks`](wait_for_checks.md), [`gh_run`](gh_run.md) (`run delete`)
