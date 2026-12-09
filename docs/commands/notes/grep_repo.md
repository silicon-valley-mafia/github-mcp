## When to use

Finding text in a repository - especially a PRIVATE one, where GitHub code search often returns nothing. One archive download per call, so it is cheap on the rate limit even for many files.

## Example call

```json
// github
{ "tool": "grep_repo", "arguments": { "owner": "your-name", "repo": "your-repo", "pattern": "^\\| (14[5-7]|15\\d) ", "regex": true,
  "path_regex": "docs/.*\\.md$", "fields": ["path", "line", "text"] } }
```

## Example reply

```json
{ "ref": "main", "pattern": "^\\| (14[5-7]|15\\d) ", "regex": true, "files_scanned": 24, "files_with_matches": 1, "match_count": 2,
  "truncated": false, "skipped_binary": 18, "skipped_large": 0, "archive_bytes": 1118011,
  "matches": [ { "path": "docs/TODO.md", "line": 109, "text": "| 150 | 2026-12-06 | ..." } ] }
```

## Limits and refusals

- `max_matches` default 200, max 2000; `context` 0-3 lines.
- Binary files and files over `max_file_bytes` (default 2,000,000) are skipped and counted.
- Regex = JavaScript syntax; an invalid regex is refused.
- Big repositories (over 150 MB, e.g. the artifacts shards): give `path_prefix`. Then only that folder's files are
  read one by one (at most 2,000 after `path_regex` / `max_file_bytes`; the reply says `route` and `commit`).
  Without `path_prefix` such a repository is refused at once if it is over the 300 MB archive limit.

## Related

[`search`](search.md), [`search_code`](search_code.md), [`read_file_any_size`](read_file_any_size.md)
