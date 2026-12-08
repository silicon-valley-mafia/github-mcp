## When to use

Changing repository settings in one call: rename, description, homepage, visibility, default branch, features (issues / wiki / projects / discussions), merge options, archive, template flag, topics.

## Example call

```json
// github
{ "tool": "update_repository", "arguments": { "owner": "your-name", "repo": "your-repo", "description": "MCP server", "delete_branch_on_merge": true, "topics": ["mcp", "github"] } }
```

## Example reply

```json
{ "changed": ["description", "delete_branch_on_merge", "topics"], "full_name": "your-name/your-repo", "visibility": "public",
  "default_branch": "main", "archived": false, "description": "MCP server", "topics": ["mcp", "github"] }
```

## Limits and refusals

- Only the fields you pass change; none -> `nothing to change: pass at least one setting`.
- Needs Administration write on the token.
- Topics replace the whole list (lower-cased, max 20).

## Related

[`delete_repository`](delete_repository.md), [`create_repository`](create_repository.md), [`repo_overview`](repo_overview.md)
