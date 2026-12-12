## When to use

Reading and editing a repository's wiki - GitHub has no API for wikis, so this works through git: list pages, read one, search all, write (create or replace) or delete a page.

## Example call

```json
// github
{ "tool": "wiki", "arguments": { "owner": "your-name", "repo": "your-repo", "action": "write", "page": "Getting Started", "text": "# Getting Started\n..." } }
```

## Example reply

`write`:

```json
{ "action": "write", "changed": true, "created": true, "page": "Getting Started", "file": "Getting-Started.md",
  "url": "https://github.com/your-name/your-repo/wiki/Getting-Started", "commit": "...", "branch": "master", "attempts": 1 }
```

`list` -> `{ "owner", "repo", "head", "count": 3, "pages": [ { "name", "file", "bytes", "url" } ] }`; `read` -> `{ "page", "file", "url", "head", "bytes", "text" }` (+ `truncated: true` and a note when cut); `search` -> `{ "query", "pages_searched", "total_matches", "returned", "more", "matches": [ { "page", "file", "line", "text" } ] }` (`line: 0` = the page name matches; `more` only when matches were left out); `delete` -> same shape as `write` with `"action": "delete"`. Writing the same text again: `"changed": false` with the note `the page already has exactly this text; nothing was committed`.

## Limits and refusals

- The wiki must exist: GitHub creates it when its first page is saved on github.com (Wiki tab); on GitHub Free only public repositories have wikis.
- `search` (case-insensitive) `limit` 1-500 matching lines (default 50); each line is cut at 300 characters. `read` returns at most 200,000 characters of a page.
- `page`: a page name (`Getting Started`) or file name (`Getting-Started.md`), 1-200 characters, no `/ \ : * ? " < > |`. `write` needs `text` (the full new text, up to 1 MB; new pages are Markdown). `message` 1-5000 characters (default `Update <page>` / `Delete <page>`).
- A missing page: `no page "<page>" in the wiki (...)`. A repository that does not exist (or the token can't see) is named as such, not as "no wiki".
- A write that loses a race with another push is retried (up to 3 tries).
- Permission per action: list/read/search = read, write = write, delete = destructive.

## Related

[`fetch`](fetch.md), [`git_session_open`](git_session_open.md)
