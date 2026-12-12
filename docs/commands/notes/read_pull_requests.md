## When to use

Reviewing or triaging several pull requests at once (up to 30) with compact facts, optionally with changed files, reviews and a CI summary - one call instead of many `pull_request_read` calls.

## Example call

```json
// github
{ "tool": "read_pull_requests", "arguments": { "owner": "your-name", "repo": "your-repo", "numbers": [177, 178], "include": ["checks"], "body_chars": 80 } }
```

## Example reply

```json
{ "owner": "your-name", "repo": "your-repo", "requested": 2, "read": 2, "failed": 0,
  "pull_requests": [ { "number": 177, "title": "chore: keep the public repo fork-ready", "state": "closed", "draft": false, "merged": true,
    "mergeable": null, "mergeable_state": "unknown", "author": "your-name",
    "head": { "ref": "chore/fork-ready", "sha": "b5daaa2d...", "repo": "your-name/your-repo" }, "base": { "ref": "main" },
    "labels": [], "additions": 37, "deletions": 37, "changed_files": 8, "commits": 1, "comments": 0, "review_comments": 0,
    "created_at": "...", "updated_at": "...", "closed_at": "...", "merged_at": "2026-12-06T16:49:51Z", "merged_by": "your-name",
    "url": "https://github.com/your-name/your-repo/pull/177",
    "body": "The repo can be forked at any time, so nothing deployment-specific should be in ", "body_truncated": 693,
    "checks": { "state": "success", "counts": { "total": 9, "success": 8, "failure": 0, "pending": 0, "skipped": 1 }, "failed": [] } } ] }
```

## Limits and refusals

- 1-30 numbers, whole numbers, no repeats (`numbers contains a repeat: 177 - give each pull request once`); more than 30 is refused (split into several calls).
- A PR that can't be read comes back as `{ number, error }` (e.g. `pull request #999 not found in your-name/your-repo`), the rest still returns. When every PR is missing because the repository is missing (or the token can't see it), the whole call is refused with that reason.
- `body_chars` 0-5000 (default 300; 0 = no body); a cut body gets `body_truncated` (characters left out).
- `include`: `files` (path, status, additions, deletions, previous_path; max 100 per PR, `files_truncated` counts the rest), `reviews` (latest review per reviewer + `requested_reviewers`, teams as `team:<slug>`), `checks` (state, counts, up to 20 `failed` names; `cancelled` names when some were cancelled - no result, not a failure; `warnings` when the token lacks Checks or Commit statuses read). A part that fails is reported as `files_error` / `reviews_error` / `checks_error`.
- Read-only.

## Related

[`pull_request_read`](pull_request_read.md), [`wait_for_checks`](wait_for_checks.md), [`list_pull_requests`](list_pull_requests.md), [`read_issue_comments`](read_issue_comments.md)
