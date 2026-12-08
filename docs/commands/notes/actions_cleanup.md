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

Real batch: counts filled, `remaining`, `done`; when `done` is false, `next` says how to continue (`logs_artifacts` mode: with `below_run_id`).

## Limits and refusals

- `dry_run` defaults to true; `confirm` must be exactly `owner/repo`.
- Runs that are not completed and the newest `keep_latest` (default 5) are never touched.
- Batches of `max_deletes` (default 40, max 150) within `time_budget_ms` (default 70 s); GitHub rate limits stop a batch early (`stopped`).
- The token needs Actions write. Destructive class when `dry_run: false`.

## Related

[`actions_list`](actions_list.md), [`wait_for_checks`](wait_for_checks.md), [`gh_run`](gh_run.md) (`run delete`)
