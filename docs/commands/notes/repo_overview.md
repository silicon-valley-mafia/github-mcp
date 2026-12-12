## When to use

The first call on an unfamiliar repository: facts, languages, folder outline, key files and the start of the README in one reply, so you know what to read next.

## Example call

```json
// github
{ "tool": "repo_overview", "arguments": { "owner": "your-name", "repo": "your-repo", "depth": 1, "max_entries": 5, "readme_chars": 120 } }
```

```json
// github - also list the documentation files with their titles
{ "tool": "repo_overview", "arguments": { "owner": "your-name", "repo": "your-repo", "docs": true, "doc_titles": 5, "docs_max": 20 } }
```

## Example reply

```json
{ "repository": { "full_name": "your-name/your-repo", "description": "...", "url": "https://github.com/your-name/your-repo",
                  "private": true, "visibility": "private", "default_branch": "main", "ref": "main", "fork": false,
                  "archived": false, "is_template": false, "homepage": null, "topics": [], "license": null, "size_kb": 364,
                  "stars": 0, "forks": 0, "open_issues_and_prs": 2,
                  "has": { "issues": true, "wiki": false, "discussions": false, "pages": false }, "created_at": "...", "pushed_at": "..." },
  "languages": { "JavaScript": 92.5, "Shell": 7.5 },
  "last_commit": { "sha": "dc988e58...", "message": "...", "author": "your-name", "date": "..." },
  "latest_release": null,
  "tree": { "files": 3, "bytes": 1460, "by_extension": { "dat": 1, "md": 1, "txt": 1 },
            "entries": [ { "path": "t/", "type": "dir", "files": 3, "bytes": 1460 } ] },
  "key_files": { "readme": ["README.md"] }, "readme": "# your-repo ...", "readme_truncated": 900,
  "package_json": { "name": "your-repo", "version": "1.0.0", "type": "module", "private": true, "scripts": ["test"], "dependencies": [], "dev_dependencies": 0 } }
```

`languages` are percentages. Outline `entries` have `type` `dir` (with file count and bytes), `file` (bytes) or `submodule`. With `docs: true` the reply also has `docs: { files, bytes, titles_read, entries: [{ path, bytes, title }] }` and `entries_truncated` when `docs_max` left some out. `package_json` appears only when the repository has one at the top.

## Limits and refusals

- `depth` 1-3 (default 1); `max_entries` 1-300 (default 100; `entries_truncated` counts the rest); `readme_chars` 0-8000 (default 1500; 0 = no README). `by_extension` shows the top 15 extensions; `key_files` lists at most 60 files.
- `docs` (true/false) lists documentation files from the same tree: Markdown / reStructuredText / AsciiDoc in `docs/`, `doc/`, `documentation/`, `wiki/`, `guides/`, top-level `*.md`, and `llms.txt` - top level and shallow folders first. `docs_max` 1-300 (default 60). `doc_titles` 0-30 (default 10) reads that many of the listed files (each up to 200,000 bytes, one call each) for their title (front-matter title or first heading). `doc_titles` / `docs_max` without `docs: true` are refused (`doc_titles works with docs: true; nothing read`).
- A `ref` that does not exist is refused (`branch, tag or commit "x" not found in your-name/your-repo (default branch: main); nothing read`). A missing repository fails the call.
- A part that fails (e.g. languages) is listed in `errors`; the rest still comes back. `tree.github_truncated: true` means GitHub cut the tree (counts are partial).
- Read-only.

## Related

[`list_files`](list_files.md), [`fetch`](fetch.md), [`download_folder`](download_folder.md)
