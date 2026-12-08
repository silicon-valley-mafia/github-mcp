## When to use

Managing a repository's milestones (list, create, update, close / reopen, delete) with compact replies. To put an issue into a milestone use `issue_write` with `milestone: <number>`.

## Example call

```json
// github
{ "tool": "milestones", "arguments": { "owner": "your-name", "repo": "your-repo", "action": "create", "title": "v1.1", "due_on": "2026-12-31" } }
```

## Example reply

`list`:

```json
{ "owner": "your-name", "repo": "your-repo", "state": "all", "count": 1,
  "milestones": [ { "number": 3, "title": "v1.1", "state": "open", "due_on": "2026-12-31", "open_issues": 4, "closed_issues": 6,
                    "percent_done": 60, "created_at": "...", "updated_at": "...", "url": "https://github.com/your-name/your-repo/milestone/3" } ] }
```

`create` / `update` / `close` / `reopen` return the milestone in the same compact form; `delete` -> `{ "action": "delete", "number": 3, "deleted": true }`.

## Limits and refusals

- `due_on` as a date (`2026-12-31`, kept as that day) or a time; `null` / `""` in `update` clears it.
- `update` / `close` / `reopen` / `delete` need `number`; `delete` is destructive (issues stay, they just lose the milestone).
- Permission is judged per action (list = read).

## Related

[`issue_write`](issue_write.md), [`list_issues`](list_issues.md), [`github_api`](github_api.md)
