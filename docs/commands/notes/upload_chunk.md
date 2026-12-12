## When to use

Sending a file too big for one tool argument: send it in pieces (e.g. 3,600 base64 characters each), then hand the `upload_id` to `write_binary` (`upload_id`), `commit_files` (a file's `upload_id`) or `upload_release_asset` (`upload_id`). The tool description names only the first two; all three take it.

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

With `chunk_sha256` and a damaged piece (an error reply, `isError: true`): `{ "stored": false, "refused": true, "reason": "chunk_sha256 mismatch, piece not stored; send it again", "upload_id": "...", "seq": 0 }`. Sending the same `seq` again replaces that piece.

## Limits and refusals

- Pieces live on the running runner only: lost when it stops (15 idle minutes) or hands over; an upload untouched for 60 minutes is deleted.
- `seq`: a whole number 0-99999 (`seq must be an integer from 0`). Start a new upload with `seq: 0` and no `upload_id` (else `start a new upload with seq 0 and no upload_id`). An unknown or expired `upload_id`: `upload <id> not found (...); start again with seq 0 and no upload_id`.
- `data_base64` must be valid base64. One upload holds at most 100 MB (`upload would be over 100 MB`).
- The runner caps open uploads (default 50), total size (2000 MB) and keeps 256 MB disk free (owner settings) - `server_info.uploads` shows the numbers and the last refusal (`upload_chunk refused, piece not stored: ...`).
- In the last 20 minutes before the runner hands over or stops, replies carry a warning: finish the upload quickly.
- An abandoned upload can be removed at once with `delete_upload`.
- `data_base64` may also be a `file://` path of an uploaded file (up to 4 MiB) where the client supports it.

## Related

[`write_binary`](write_binary.md), [`commit_files`](commit_files.md), [`upload_release_asset`](upload_release_asset.md), [`delete_upload`](delete_upload.md)
