## When to use

Committing ONE file with exact bytes - images, PDFs, zips - especially when the bytes come from a URL (the runner downloads them) or from pieces sent with `upload_chunk`. The official file tools can corrupt binary data; this one checks the SHA-256.

## Example call

```json
// github
{ "tool": "write_binary", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "path": "assets/logo.png",
  "message": "Add logo", "url": "https://example.com/logo.png", "expected_sha256": "<64 hex>" } }
```

## Example reply

```json
{ "written": true, "commit": "<new sha>", "branch": "main", "path": "assets/logo.png", "bytes": 5120, "sha256": "...",
  "sha256_match": true, "git_blob_sha": "...", "attempts": 1, "html_url": "https://github.com/your-name/your-repo/blob/main/assets/logo.png" }
```

Mismatch (an error reply, `isError: true`): `{ "written": false, "refused": true, "reason": "sha256 mismatch, nothing written", "expected_sha256": "...", "actual_sha256": "...", "bytes": 5120 }`.

## Limits and refusals

- Exactly one source: `content_base64`, `url` (must start with `https://`; `max_bytes` default and max 100 MB) or `upload_id` (else `give exactly one of content_base64, url, upload_id`). Files up to 100 MB.
- `expected_sha256` is optional; without it `sha256_match` is `null`.
- Never forced; retries if the branch moved.
- Writing over a folder is refused, and so are paths this server never writes (`.github/workflows`, `.git`).
- After a successful write from `upload_id` the upload is marked used (it may be deleted early when the runner needs room).

## Related

[`upload_chunk`](upload_chunk.md), [`commit_files`](commit_files.md), [`read_file_any_size`](read_file_any_size.md), [`upload_release_asset`](upload_release_asset.md)
