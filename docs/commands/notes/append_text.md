## When to use

Adding to the end of a log, ledger or table without sending (or reading) the old content. Safe when several agents append to the same file at once.

## Example call

```json
// github
{ "tool": "append_text", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "path": "logs/work.md",
  "message": "log: deploy done", "text": "| 2026-12-08 | deploy | ok |" } }
```

## Example reply

```json
{ "written": true, "commit": "<new sha>", "path": "logs/work.md", "bytes_before": 1200, "bytes_after": 1229, "sha256": "...", "attempts": 1 }
```

With `dry_run: true`: the same dry-run shape as [`commit_files`](commit_files.md) (diff + `plan`).

## Limits and refusals

- Creates the file if missing; adds a newline first if the file doesn't end with one.
- Refuses binary (non-UTF-8) files.
- `expected_blob_sha`: refuses if the file changed since you read it.
- Re-applied automatically when someone else pushed meanwhile (never lost, never doubled with `idempotency_key`).

## Related

[`patch_text`](patch_text.md), [`commit_files`](commit_files.md)
