## When to use

Reading any file exactly: files above 1 MiB (up to 100 MiB), binary files, a few lines of a big file (`lines`), a checksum only (`as: "none"`), or a picture for a vision-capable client (`as: "image"`). Prefer it over `get_file_contents` whenever exact bytes or size matter.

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

A slice bigger than `max_inline_bytes` (default 30000, max 200000) carries no content; it has a `content_note`, `read_calls` (the exact follow-up calls, max 8) and `resource_links` (a `github://` link MCP clients can read with resources/read).

Follow pinned `read_calls`, continuing at `read_calls_next_offset` when present. For bytes request `as:"base64"`, decode each slice separately and verify the assembled file against the original SHA-256. Do not decode a `text` field.

`as` values: `auto` (default: `text` if UTF-8, else `content_base64`), `text`, `base64`, `none` (facts only), `link` (facts + `resource_links` + `read_calls`, no content), `image` (an `image` field plus the picture as an MCP image content item).

## Limits and refusals

- 100 MiB (104,857,600 bytes) per file; Git LFS files return the pointer file.
- `as: "image"`: PNG / JPEG / GIF / WebP only (judged by the bytes, not the extension), whole file (no offset/length), at most 1 MiB; otherwise a `content_note` says why (a bigger image also gets `read_calls` for base64).
- `lines` and `offset`/`length` can't be combined (`give lines or offset/length, not both`); `numbered` only with `lines`. `lines` start at 1; an end past the last line is cut to it; a start past it is refused (`lines start at 12 but the file has 10 line(s)`).
- A missing repository, ref or path is named in the error instead of a bare 404.
- A folder path is refused: `docs is a folder, not a file; use list_files (or download_folder)` (before 2026-12-09 GitHub's folder listing came back as if it were the file).

## Related

[`read_blob`](read_blob.md), [`list_files`](list_files.md), [`patch_text`](patch_text.md), [`download_folder`](download_folder.md), [`get_file_contents`](get_file_contents.md)
