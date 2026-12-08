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
  "blocked_by": [ { "number": 9, "title": "Design the schema", "state": "open" } ] }
```

`list_blocked_by` -> `{ "issue": 12, "blocked_by": [...] }`; `list_blocking` -> `{ "issue": 12, "blocking": [...] }`.

## Limits and refusals

- Actions: `list_blocked_by`, `list_blocking`, `add_blocked_by`, `remove_blocked_by`; add/remove need `blocking_issue_number` (+ `blocking_owner` / `blocking_repo` for another repository).
- Lean items only (number, title, state).

## Related

[`sub_issues`](sub_issues.md), [`issue_read`](issue_read.md), [`issue_write`](issue_write.md)
