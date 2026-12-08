## When to use

Deleting a throw-away repository (test or scratch repos). There is no undo from this server.

## Example call

```json
// github
{ "tool": "delete_repository", "arguments": { "owner": "your-name", "repo": "scratch-1", "confirm": "your-name/scratch-1" } }
```

## Example reply

```json
{ "deleted": true, "full_name": "your-name/scratch-1", "was_private": true, "size_kb": 12, "default_branch": "main" }
```

## Limits and refusals

- `confirm` must be exactly `owner/repo`.
- Destructive class; the token needs Administration write (fine-grained) or `delete_repo` (classic).
- Owners outside this server's allowed list are refused.

## Related

[`update_repository`](update_repository.md) (`archived: true` is the reversible alternative), [`create_repository`](create_repository.md)
