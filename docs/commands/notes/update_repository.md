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

- Same as `github_api` `PATCH /repos/{owner}/{repo}` (+ `PUT .../topics`); prefer that for new work.
- Only the fields you pass change; none -> `nothing to change: pass at least one setting`.
- Needs Administration write on the token.
- `name`: letters, digits, `.`, `_`, `-`, 1-100 characters (else `bad new name`). `default_branch` must be an existing branch.
- Topics replace the whole list (max 20; upper case is lowered). Each topic: lowercase letters, digits and hyphens, starts with a letter or digit, at most 50 characters - a bad one is refused before anything changes (`bad topic(s) ...; nothing changed`).
- Settings: `name`, `description`, `homepage`, `visibility` (public / private), `default_branch`, `has_issues`, `has_projects`, `has_wiki`, `has_discussions`, `is_template`, `archived`, `allow_squash_merge`, `allow_merge_commit`, `allow_rebase_merge`, `allow_auto_merge`, `delete_branch_on_merge`, `allow_update_branch`, `web_commit_signoff_required`, `topics`.

## Related

[`delete_repository`](delete_repository.md), [`create_repository`](create_repository.md), [`repo_overview`](repo_overview.md)
