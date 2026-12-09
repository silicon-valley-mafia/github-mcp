## When to use

Only for clients that show small tool results inline but save big ones to a file (some chat apps): padding the reply above that size makes the client store it as a file you can then decode. Everyone else should use `read_file_any_size`.

## Example call

```json
// github
{ "tool": "read_file_padded", "arguments": { "owner": "your-name", "repo": "your-repo", "path": "assets/logo.png" } }
```

## Example reply

```json
{ "path": "assets/logo.png", "ref": null, "size": 5120, "sha256": "...", "git_blob_sha": "...", "encoding": "base64",
  "content_base64": "iVBORw0KGgo...",
  "how_to_use": "decode content_base64 only; padding is filler; check size, sha256 and git_blob_sha",
  "padding": "......(dots up to min_output_bytes)" }
```

Decode `content_base64` only and check `size` / `sha256`; ignore `padding`.

## Limits and refusals

- Files up to 1 MiB (bigger: `file is N bytes; read_file_padded takes up to 1 MiB`); `min_output_bytes` default 65536, max 2097152.
- Give `path` (+ `ref`) or a full 40-character `blob_sha`.
- A folder path is refused (`<path> is a folder, not a file; use list_files (or download_folder)`).

## Related

[`read_file_any_size`](read_file_any_size.md), [`read_blob`](read_blob.md)
