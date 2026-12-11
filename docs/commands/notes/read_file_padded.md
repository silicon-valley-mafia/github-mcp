## When to use

For clients that show small tool results inline but save big ones to a file (some chat apps): padding the reply above that size makes the client store it as a file you can then decode. It is also the fastest way to pull a big binary (up to 100 MB) into such a client: up to 16 MiB per call, optionally gzip-compressed. Everyone else should use `read_file_any_size`.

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

Decode `content_base64` only and check `size` / `sha256`; ignore `padding`. A file over 16 MiB (or over `length`) comes back in slices: `next_offset` is the `offset` for the next call (null = last slice); join the slices in order and check `file_sha256`. With `compression: "gzip"` the base64 holds the gzip-compressed slice (`compressed_size`, `compressed_sha256`); `size` / `sha256` are those of the slice after gunzip.

## Limits and refusals

- Files up to 100 MB (bigger: `file is N bytes; read_file_padded takes files up to 100 MB`); up to 16 MiB (16777216 bytes) per call (`length` default and max); `offset` past the end is refused; `compression` none (default) or gzip; `min_output_bytes` default 65536, max 2097152.
- Live check 2026-12-11 (Copilot Studio connector): replies of 2,097,514 / 5,994,186 / 24,049,541 bytes (a full 16 MiB slice) arrived whole; a 30,574,382-byte .deb came through in 3 calls (4 MiB + 16 MiB + gzip rest) and matched file_sha256. gzip saves almost nothing on .deb/.whl/.zip (already compressed); use it for text, tar or uncompressed files.
- Give `path` (+ `ref`) or a full 40-character `blob_sha`.
- A folder path is refused (`<path> is a folder, not a file; use list_files (or download_folder)`).

## Related

[`read_file_any_size`](read_file_any_size.md), [`read_blob`](read_blob.md)
