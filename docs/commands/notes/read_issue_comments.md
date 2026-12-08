## When to use

Reading the conversation of one issue or pull request filtered on the server: only some authors, without bots, containing a word, within dates, newest first - so long threads don't flood the chat.

## Example call

```json
// github
{ "tool": "read_issue_comments", "arguments": { "owner": "your-name", "repo": "your-repo", "number": 42,
  "exclude_authors": ["github-actions[bot]"], "contains": "deploy", "sort": "newest", "limit": 5, "body_chars": 300 } }
```

## Example reply

```json
{ "owner": "your-name", "repo": "your-repo", "number": 42, "scanned": 57, "matched": 3, "returned": 3, "more_matched": false,
  "comments": [ { "id": 123, "author": "octocat", "association": "OWNER", "created_at": "...", "updated_at": "...",
                  "reactions": { "+1": 1 }, "url": "https://github.com/...#issuecomment-123", "body": "Deploy is done ..." } ] }
```

## Limits and refusals

- Conversation comments only (not inline code-review comments - see `pull_request_read`).
- Reads up to 3000 comments to filter (`scan_stopped` says when it stopped earlier; narrow with `since`).
- `limit` 1-200 (default 50); `body_chars` default 500, 0 = no body. Read-only.

## Related

[`issue_read`](issue_read.md), [`add_issue_comment`](add_issue_comment.md), [`read_pull_requests`](read_pull_requests.md)
