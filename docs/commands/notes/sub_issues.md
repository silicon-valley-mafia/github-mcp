## When to use

Working with sub-issues by issue NUMBER (the official `sub_issue_write` needs internal ids): list, add, remove, reorder, with lean output.

## Example call

```json
// github
{ "tool": "sub_issues", "arguments": { "owner": "your-name", "repo": "your-repo", "issue_number": 10, "action": "add", "sub_issue_number": 14 } }
```

## Example reply

```json
{ "parent": 10, "action": "add", "sub_issue": 14,
  "sub_issues": [ { "number": 11, "id": 2345678, "title": "Part 1", "state": "closed" }, { "number": 14, "id": 2345999, "title": "Part 2", "state": "open" } ] }
```

`list` -> `{ "parent": 10, "sub_issues": [...] }`.

## Limits and refusals

- Actions: `list`, `add`, `remove`, `reprioritize` (give `after_number` or `before_number`, a sibling sub-issue).
- `replace_parent: true` moves an issue that already has another parent (`add` only).
- `sub_owner` / `sub_repo` for a sub-issue in another repository (default: `owner` / `repo`); `after_number` / `before_number` are looked up in that same repository.
- An issue can't be its own sub-issue (`issue #N can't be its own sub-issue; nothing changed`). `reprioritize` without a sibling: `reprioritize needs after_number or before_number`.
- `list` shows up to 100 sub-issues. If GitHub answers 5xx on `add` / `remove`, the tool checks the list and sends once more only if the change did not land.

## Related

[`sub_issue_write`](sub_issue_write.md), [`issue_dependencies`](issue_dependencies.md), [`issue_read`](issue_read.md) (`get_sub_issues`)
