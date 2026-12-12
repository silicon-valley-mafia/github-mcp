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
  "milestones": [ { "number": 3, "title": "v1.1", "state": "open", "description": "", "due_on": "2026-12-31T08:00:00Z",
                    "open_issues": 4, "closed_issues": 6, "percent_done": 60, "created_at": "...", "updated_at": "...",
                    "closed_at": null, "url": "https://github.com/your-name/your-repo/milestone/3" } ] }
```

`create` / `update` / `close` / `reopen` -> `{ "action": "create", "milestone": { ...same compact form... } }`; `delete` -> `{ "action": "delete", "number": 3, "deleted": true }`.

## Limits and refusals

- `list`: `state` default `open`, `sort` default `due_on`, `direction` default `asc`; at most 100 milestones. `title` / `description` / `due_on` / `number` are refused with `list`; `sort` / `direction` are refused with other actions.
- `due_on` as a date (`2026-12-31`, kept as that day: sent as 12:00 UTC because GitHub stores only the date in US Pacific time) or a time (passed on unchanged); `null` / `""` in `update` clears it. A bad value: `due_on must be a date like 2026-12-31 or 2026-12-31T18:00:00Z`. GitHub returns `due_on` as a time.
- `create` needs `title` and takes no `number`. `update` needs at least one of title, description, due_on, state. `close` / `reopen` take only `number`.
- `update` / `close` / `reopen` / `delete` need `number`; `delete` is destructive (issues stay, they just lose the milestone).
- A wrong number: `milestone #99 not found in your-name/your-repo (see the numbers with action: list, state: all); nothing changed`.
- Permission is judged per action (list = read).

## Related

[`issue_write`](issue_write.md), [`list_issues`](list_issues.md), [`github_api`](github_api.md)
