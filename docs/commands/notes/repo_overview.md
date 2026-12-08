## When to use

The first call on an unfamiliar repository: facts, languages, folder outline, key files and the start of the README in one reply, so you know what to read next.

## Example call

```json
// github
{ "tool": "repo_overview", "arguments": { "owner": "your-name", "repo": "your-repo", "depth": 1, "max_entries": 5, "readme_chars": 120 } }
```

## Example reply

```json
{ "repository": { "full_name": "your-name/your-repo", "description": "...", "private": true, "default_branch": "main",
                  "topics": [], "license": null, "size_kb": 364, "has": { "issues": true, "wiki": false }, "pushed_at": "..." },
  "languages": {}, "last_commit": { "sha": "dc988e58...", "message": "...", "author": "your-name", "date": "..." },
  "latest_release": null,
  "tree": { "files": 3, "bytes": 1460, "by_extension": { "dat": 1, "md": 1, "txt": 1 },
            "entries": [ { "path": "t/", "type": "dir", "files": 3, "bytes": 1460 } ] },
  "key_files": {}, "readme": null }
```

## Limits and refusals

- `depth` 1-3; `max_entries` caps the outline; `readme_chars` caps the README excerpt.
- A part that fails (e.g. languages) is listed in `errors`; the rest still comes back.
- Read-only.

## Related

[`list_files`](list_files.md), [`fetch`](fetch.md), [`download_folder`](download_folder.md)
