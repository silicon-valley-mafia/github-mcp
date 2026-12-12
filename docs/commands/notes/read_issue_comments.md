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
                  "reactions": 1, "url": "https://github.com/...#issuecomment-123", "body": "Deploy is done ..." } ] }
```

`reactions` is the total count. A body longer than `body_chars` is cut and the item gets `body_truncated` (characters left out). `more_matched: true` means more comments matched than `limit` returned.

## Limits and refusals

- Conversation comments only (not inline code-review comments - see `pull_request_read`).
- `number` or `issue_number` (the name the official issue tools use) - give one; both with different values are refused (`number and issue_number differ; give one`).
- `since` keeps comments UPDATED at or after that time (GitHub filters it); `until` keeps comments CREATED before that time (filtered here). Dates like `2026-12-31` or `2026-12-31T18:00:00Z`; anything else is refused.
- `authors` / `exclude_authors` are logins (case-insensitive, a leading `@` is dropped); `contains` is case-insensitive text.
- Reads up to 3000 comments (30 pages of 100) to filter; `scan_stopped` says when it stopped there - narrow with `since`.
- `sort` `oldest` (default) or `newest`; `limit` 1-200 (default 50); `body_chars` 0-20000 (default 500, 0 = no body).
- A missing issue or repository is named in the error (`issue or pull request #42 not found in your-name/your-repo`). Read-only.

## Related

[`issue_read`](issue_read.md), [`add_issue_comment`](add_issue_comment.md), [`read_pull_requests`](read_pull_requests.md)
