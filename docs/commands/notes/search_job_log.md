## When to use

`wait_for_checks` says a job failed but its `error_lines` / `tail` don't show the failing test, or `get_job_logs` comes back with `...[N characters cut by the reply budget]...` in the middle. This tool searches the whole job log on the server and returns only the matching lines (with line numbers and context), so a failure buried in the middle of a long log is found in one call.

## Example call

```json
// github
{ "tool": "search_job_log", "arguments": { "owner": "your-name", "repo": "your-repo", "job_id": 147462679743 } }
```

```json
// github - own pattern, wider context
{ "tool": "search_job_log", "arguments": { "owner": "your-name", "repo": "your-repo", "job_id": 147462679743, "pattern": "--- FAIL|_test\\.go:\\d+:", "context": 6 } }
```

## Example reply

```json
{ "job_id": 147462679743, "log_lines_total": 6313, "searched_from": 1, "pattern": "(failure markers)", "matches": 2,
  "blocks": [ { "from": 4120, "to": 4126, "lines": [
    "4120: === RUN   TestMemoryLimitAppliedAtStartup",
    "4123> --- FAIL: TestMemoryLimitAppliedAtStartup (0.01s)",
    "4124>     startup_test.go:88: limit = 0, want 805306368", "..." ] } ],
  "next_offset": null }
```

`>` marks a matching line, `:` a context line; touching context blocks are merged. Timestamps and ANSI colours are removed. `next_offset` (a line number) is set when more matches follow (with a `note` saying so): call again with `offset` = `next_offset`.

## Limits and refusals

- Without `pattern`: failure markers of common tools - GitHub `##[error]`, Go `--- FAIL:` / `x_test.go:12:` / `file.go:3:4:` compile errors / `FAIL`, `panic:`, node:test `not ok`, Jest/Vitest `✖`, pytest `E   ` lines and tracebacks, cargo `error[E0308]`, `SomethingError:` lines.
- `pattern`: a JavaScript regular expression, 1-300 characters (`bad pattern: ...` when it does not compile); `ignore_case` (default false) for case-insensitive.
- `context` 0-10 lines (default 3); `max_matches` 1-200 (default 30); `offset` is a 1-based log line (default 1). A reply shows at most 600 lines, the rest via `next_offset`. Lines over 300 characters are cut.
- One job per call (`job_id`, a positive integer, from `wait_for_checks` or `actions_list`). When GitHub has no log, the error says why instead of a bare 404: `job N not found in your-name/your-repo`, `job N is still in_progress: GitHub publishes a job's log only when the job finishes`, `job N finished (failure) without ever running: no runner picked it up` (quoting GitHub's failure annotations, e.g. environment protection rules), or `... GitHub has no log for it: logs expire after the repository's retention period or were deleted` (e.g. by `actions_cleanup`).
- Read-only; counted under the internal `polling` area (reserve App by default), like `wait_for_checks`.

## Related

[`wait_for_checks`](wait_for_checks.md), [`get_job_logs`](get_job_logs.md), [`actions_get`](actions_get.md)
