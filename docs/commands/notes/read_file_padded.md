## When to use

For clients that can save large tool results to disk. Padding is not a delivery guarantee. For routine text, checksums or an image use [read_file_any_size](read_file_any_size.md).

## Example call

```json
// github
{ "tool": "read_file_padded", "arguments": { "owner": "your-name", "repo": "your-repo", "path": "assets/logo.png" } }
```

## Example reply

```json
{ "path": "assets/logo.png", "ref": null, "size": 5120, "sha256": "...", "git_blob_sha": "...",
  "file_size": 5120, "file_sha256": "...", "offset": 0, "next_offset": null, "encoding": "base64", "compression": "none",
  "content_base64": "iVBORw0KGgo...",
  "how_to_use": "decode content_base64 only; padding is filler; check size and sha256 of this slice",
  "padding": "......(dots up to min_output_bytes)" }
```

Ignore padding. Base64-decode `content_base64`, then gunzip each compressed slice. Verify its uncompressed `size` and `sha256`. Use the returned `next_call` with `blob_sha` instead of a moving path/ref; preserve any explicit `token` yourself. Stop at `next_offset:null`, join in offset order and verify `file_sha256`.

## Limits and refusals

- Files up to 100 MiB (104,857,600 bytes; bigger: `file is N bytes; read_file_padded takes files up to 100 MB`). Up to 16 MiB (16,777,216 bytes) per call: `length` default and max (a bigger `length` is quietly cut to 16 MiB).
- `offset`: default 0; must be a whole number 0 or more (`offset must be a whole number, 0 or more`); past the end: `offset N is past the end of the file (M bytes)`.
- `length` below 1 or not a whole number: `length must be a whole number, 1 or more`.
- `compression` none (default) or gzip (anything else: `compression must be none or gzip (got ...)`). `min_output_bytes` default 65536, max 2097152 (bigger values are cut to the max).
- Give `path` (+ `ref`) or a full 40-character `blob_sha` (neither: `give path or blob_sha`; both: `blob_sha` wins). A short or non-hex sha: `blob_sha must be a full 40-character sha (hexadecimal: 0-9, a-f)`.
- A folder path is refused (`<path> is a folder, not a file; use list_files (or download_folder)`). A missing file gets the same explanation as `read_file_any_size` (which of repository, ref or path is missing).
- Live check 2026-12-11 (Copilot Studio connector): replies of 2,097,514 / 5,994,186 / 24,049,541 bytes (a full 16 MiB slice) arrived whole; a 30,574,382-byte .deb came through in 3 calls (4 MiB + 16 MiB + gzip rest) and matched file_sha256. gzip saves almost nothing on .deb/.whl/.zip (already compressed); use it for text, tar or uncompressed files.

## Related

[`read_file_any_size`](read_file_any_size.md), [`read_blob`](read_blob.md)
