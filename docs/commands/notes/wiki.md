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

`list` -> `{ "count": 3, "pages": [ { "name", "file", "bytes", "url" } ], "head": "..." }`; `read` -> `{ "page", "file", "url", "bytes", "text" }`; `search` -> `{ "pages_searched", "total_matches", "returned", "matches": [...] }`. Writing the same text again: `"changed": false` with a note, nothing committed.

## Limits and refusals

- The wiki must exist: GitHub creates it when its first page is saved on github.com (Wiki tab); on GitHub Free only public repositories have wikis.
- `search` limit 1-500 (default 50); long pages are cut on `read`.
- Permission per action: list/read/search = read, write = write, delete = destructive.

## Related

[`fetch`](fetch.md), [`git_session_open`](git_session_open.md)
