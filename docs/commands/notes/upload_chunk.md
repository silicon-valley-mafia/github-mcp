## When to use

Sending a file too big for one tool argument: send it in pieces (e.g. 3,600 base64 characters each), then hand the `upload_id` to `write_binary`, `commit_files` or `upload_release_asset`.

## Example call

```json
// github
{ "tool": "upload_chunk", "arguments": { "seq": 0, "data_base64": "UEsDBBQAAAgI..." } }
```

Next pieces: `{ "upload_id": "<id from the first reply>", "seq": 1, "data_base64": "..." }`, and so on.

## Example reply

```json
{ "stored": true, "upload_id": "3f2a...e9", "seq": 0, "chunk_bytes": 2700, "chunk_sha256": "...", "pieces": 1, "total_bytes": 2700 }
```

With `chunk_sha256` and a damaged piece (an error reply, `isError: true`): `{ "stored": false, "refused": true, "reason": "chunk_sha256 mismatch, piece not stored; send it again", ... }`.

## Limits and refusals

- Pieces live on the running runner only: lost when it stops (15 idle minutes) or hands over; an upload untouched for 60 minutes is deleted.
- The runner caps open uploads (default 50), total size (2000 MB) and keeps 256 MB disk free - `server_info.uploads` shows the numbers and the last refusal.
- `data_base64` may also be a `file://` path of an uploaded file (up to 4 MiB) where the client supports it.

## Related

[`write_binary`](write_binary.md), [`commit_files`](commit_files.md), [`upload_release_asset`](upload_release_asset.md), [`delete_upload`](delete_upload.md)
