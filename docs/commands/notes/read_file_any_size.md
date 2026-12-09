## When to use

Reading any file exactly: files over GitHub's 1 MiB contents-API limit (up to 100 MB), binary files, a few lines of a big file (`lines`), a checksum only (`as: "none"`), or a picture for a vision-capable client (`as: "image"`). Prefer it over `get_file_contents` whenever exact bytes or size matter.

## Example call

```json
// github
{ "tool": "read_file_any_size", "arguments": { "owner": "your-name", "repo": "your-repo", "path": "t/log.md", "lines": "1-3", "numbered": true } }
```

## Example reply

```json
{ "path": "t/log.md", "ref": "(default branch)", "size": 406,
  "sha256": "9df9af88...", "git_blob_sha": "ca2c4e28...", "github_blob_sha": "ca2c4e28...", "matches_github": true,
  "mime": "text/markdown", "is_text": true, "over_1mib": false,
  "slice": { "offset": 0, "length": 20, "sha256": "db0b5a3f..." },
  "lines": { "from": 1, "to": 3, "total": 10 },
  "text": "1\t# log\n2\tline 1\n3\tline 2", "numbered": true }
```

A slice bigger than `max_inline_bytes` (default 30000, max 200000) carries no content; it lists `read_calls` (the exact follow-up calls, max 8) and a `resource_link`.

## Limits and refusals

- 100 MB per file; Git LFS files return the pointer file.
- `as: "image"`: PNG / JPEG / GIF / WebP only, whole file, at most 1 MiB.
- `lines` and `offset`/`length` can't be combined (`give lines or offset/length, not both`).
- A folder path is refused: `docs is a folder, not a file; use list_files (or download_folder)` (before 2026-12-09 GitHub's folder listing came back as if it were the file).

## Related

[`read_blob`](read_blob.md), [`list_files`](list_files.md), [`patch_text`](patch_text.md), [`download_folder`](download_folder.md), [`get_file_contents`](get_file_contents.md)
