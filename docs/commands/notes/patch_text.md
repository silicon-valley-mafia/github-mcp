## When to use

Small edits to big text files: only the edits travel, never the whole file. Good for docs/code changes, inserting a row, replacing a block between two anchors, or editing several files in one commit (`files`).

## Example call

```json
// github
{ "tool": "patch_text", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "path": "t/log.md",
  "message": "Add a heading", "edits": [ { "at_line": 1, "new": "# Example heading" } ], "dry_run": true } }
```

Other edit targets: `{ "old": "exact text", "new": "..." }`, `{ "regex": "v\\d+", "new": "v2", "count": 0 }`, `{ "after": "## Notes\n", "new": "- item\n" }`, `{ "between": ["<!-- a -->", "<!-- b -->"], "new": "..." }`, `{ "lines": "12-14", "expect": "old text", "new": "" }`.

## Example reply

Dry run (nothing is written; `next` says how to write it):

```json
{ "dry_run": true, "written": false, "owner": "your-name", "repo": "your-repo", "branch": "main", "head": "dc988e58...",
  "message": "Add a heading",
  "summary": { "create": 0, "modify": 1, "delete": 0, "unchanged": 0, "not_found": 0 },
  "files": [ { "path": "t/log.md", "change": "modify", "bytes_before": 406, "bytes_after": 424, "blob_after": "93491b22...",
               "diff": "--- a/t/log.md\n+++ b/t/log.md\n@@ -1,3 +1,4 @@\n+# Example heading\n # log\n line 1\n line 2\n" } ],
  "plan": "p2.dc988e58....76e40aadafcf02a79722c695.1f3a9c0e.7b2d4e61",
  "next": "Nothing was written. To write exactly this, call the same tool again with the same arguments plus plan (and without dry_run). ...",
  "edits": [ { "edit": 1, "kind": "at_line", "at_line": 1, "at": { "line": 1, "before": [], "text": ["# Example heading"], "after": ["# log", "line 1"] } } ] }
```

The same call with `"plan": "<token>"` instead of `dry_run` writes exactly that. A real write (one file) answers `{ "written": true, "commit": "...", "path": "t/log.md", "edits": [...], "bytes_before": 406, "bytes_after": 424, "git_blob_sha": "...", "sha256": "...", "attempts": 1 }`; with `files` the reply has `files: [{ path, edits, bytes_before, bytes_after, git_blob_sha, sha256 }]` (a dry run then gives `edits` per path).

## Limits and refusals

- Each edit names exactly ONE target; `old` / `regex` / `after` / `before` / `between` must match exactly once unless `count` (0 = all) or `nth` is set.
- Not found -> nothing written, and the reply names the closest line (often a whitespace difference: try `ignore_whitespace: true`).
- `lines` edits refer to the file BEFORE the call, may not overlap; add `expect` so a stale line number fails.
- Up to 50 edits per file, 20 files / 200 edits per call; all land in one commit or none. Give `path` + `edits` OR `files`, not both; a path may appear only once in `files`.
- An unknown field in an edit is refused (`edit 1: unknown field(s) ...`). A regex may be at most 2000 characters and must finish within 2 s; a regex that matches empty text is refused (use `after` / `before` / `at_line`).
- Edits that change nothing: `the edits change nothing; nothing written`. `expected_blob_sha` (per file) refuses if the file changed.
- Text (UTF-8) files only (`... is not UTF-8 text; use write_binary`); a file whose line breaks are all CRLF keeps CRLF.
- `dry_run` and `plan` can't be combined. A plan is refused when the branch moved (`stale plan: branch main moved to ... after the plan was made at ...; nothing written - run dry_run again`) or when the call differs from the dry run (`these changes differ from the plan: the commit message is not the one in the dry run; ...`).

## Related

[`read_file_any_size`](read_file_any_size.md) (`lines` + `numbered` before a lines edit), [`commit_files`](commit_files.md), [`append_text`](append_text.md)
