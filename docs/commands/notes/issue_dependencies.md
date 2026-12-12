## When to use

Reading and setting "blocked by" links between issues (GitHub issue dependencies), also across repositories.

## Example call

```json
// github
{ "tool": "issue_dependencies", "arguments": { "owner": "your-name", "repo": "your-repo", "issue_number": 12, "action": "add_blocked_by", "blocking_issue_number": 9 } }
```

## Example reply

```json
{ "issue": 12, "action": "add_blocked_by", "blocking_issue": 9,
  "blocked_by": [ { "number": 9, "id": 2650012345, "title": "Design the schema", "state": "open",
                   "repo": "your-name/your-repo", "html_url": "https://github.com/your-name/your-repo/issues/9" } ] }
```

`list_blocked_by` -> `{ "issue": 12, "blocked_by": [...] }`; `list_blocking` -> `{ "issue": 12, "blocking": [...] }`.

## Limits and refusals

- Actions: `list_blocked_by`, `list_blocking`, `add_blocked_by`, `remove_blocked_by`; add/remove need `blocking_issue_number` (+ `blocking_owner` / `blocking_repo` for another repository).
- Lean items only: number, id, title, state, repo (`owner/name`), html_url. Each list shows the first 100 links.
- `issue_number` and `blocking_issue_number` must be positive integers (`issue number must be a positive integer` when the blocking issue is missing on add/remove).
- An issue can't block itself: `issue #12 can't block itself; nothing changed` (checked before any GitHub call).
- A missing issue or repository is named in the error (`issue #9 not found in your-name/your-repo; nothing changed`, `repository your-name/your-repo not found (or the token cannot see it)`) instead of a bare GitHub 404. When both exist but GitHub still answers 404: `GitHub has no dependencies for issue #12 in your-name/your-repo (404: the feature may not be available for this repository)`.
- The same works with [`github_api`](github_api.md) on `/repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by` (the tool description says to prefer that).

## Related

[`sub_issues`](sub_issues.md), [`issue_read`](issue_read.md), [`issue_write`](issue_write.md), [`github_api`](github_api.md)
