## When to use

Open one result of `search` (or any repository, issue, pull request or file you can name) as readable text in one call.

## Example call

```json
// github
{ "tool": "fetch", "arguments": { "id": "your-name/your-repo#42" } }
```

Other id forms: `your-name/your-repo` (facts + README), `your-name/your-repo:docs/USAGE.md`, `your-name/your-repo@v1.0:src/` (folder listing), or a github.com link.

## Example reply

```json
{ "id": "your-name/your-repo#42", "title": "your-name/your-repo#42: Token expiry reminder",
  "text": "...issue body, then ## Comments (3) ...", "url": "https://github.com/your-name/your-repo/issues/42",
  "metadata": { "type": "issue", "owner": "your-name", "repo": "your-repo", "number": 42, "state": "open",
                "author": "octocat", "comments": 3, "created_at": "...", "updated_at": "...", "truncated": false } }
```

## Limits and refusals

- Read-only; allowed owners only. A missing or unreadable item: `... not found (or not readable with this token)`.
- Issues and pull requests: the first 100 comments; pull requests also list the first 100 changed files.
- `text` is cut at 60,000 characters (`metadata.truncated: true`); use [`read_file_any_size`](read_file_any_size.md) for big files.

## Related

[`search`](search.md), [`read_file_any_size`](read_file_any_size.md), [`read_pull_requests`](read_pull_requests.md)
