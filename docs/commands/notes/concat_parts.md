## When to use

Joining part files already in the repository (`x.zip.001`, `x.zip.002`, ...) into one file on the server - e.g. after committing a big file in pieces - without the bytes passing through the chat.

## Example call

```json
// github
{ "tool": "concat_parts", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "message": "Join archive",
  "parts": ["dist/app.zip.001", "dist/app.zip.002"], "target": "dist/app.zip", "expected_sha256": "<64 hex>", "delete_parts": true } }
```

## Example reply

```json
{ "written": true, "commit": "<new sha>", "target": "dist/app.zip", "bytes": 41943040, "sha256": "...", "git_blob_sha": "...",
  "parts": [ { "path": "dist/app.zip.001", "bytes": 20971520, "blob_sha": "..." }, { "path": "dist/app.zip.002", "bytes": 20971520, "blob_sha": "..." } ],
  "parts_deleted": true, "attempts": 1 }
```

## Limits and refusals

- 1 to 1000 parts, joined in the order given; the result is at most 100 MB.
- All parts are read from `branch`. A missing part is refused (after two short re-reads, because GitHub can lag just after a write).
- `expected_sha256` must be 64 hex characters; a mismatch -> nothing written.
- An existing target is refused unless `overwrite: true`; the target can't be one of the parts unless `delete_parts: true`.
- `delete_parts` makes the call destructive (needs that permission).

## Related

[`upload_chunk`](upload_chunk.md), [`commit_files`](commit_files.md), [`copy_path`](copy_path.md)
