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
    "mergeable_state": "unknown", "author": "your-name", "head": { "ref": "chore/fork-ready", "sha": "b5daaa2d..." }, "base": { "ref": "main" },
    "labels": [], "additions": 37, "deletions": 37, "changed_files": 8, "commits": 1, "comments": 0,
    "merged_at": "2026-12-06T16:49:51Z", "url": "https://github.com/your-name/your-repo/pull/177",
    "body": "The repo can be forked at any time, so nothing deployment-specific should be in ", "body_truncated": 693,
    "checks": { "state": "success", "counts": { "total": 9, "success": 8, "failure": 0, "pending": 0, "skipped": 1 }, "failed": [] } } ] }
```

## Limits and refusals

- Up to 30 numbers; a PR that can't be read comes back as `{ number, error }`, the rest still returns.
- `include`: `files` (max 100 per PR), `reviews`, `checks`.
- Read-only.

## Related

[`pull_request_read`](pull_request_read.md), [`wait_for_checks`](wait_for_checks.md), [`list_pull_requests`](list_pull_requests.md), [`read_issue_comments`](read_issue_comments.md)
