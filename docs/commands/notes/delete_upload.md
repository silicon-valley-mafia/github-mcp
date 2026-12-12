## When to use

Clearing uploads you abandoned (e.g. after a failed run) so they stop counting toward the runner's upload limits (default: 50 open uploads, 2000 MB in all, and a piece is refused if it would leave under 256 MB free disk). Uploads already used by a commit are cleared automatically when room is needed; you don't have to delete those.

## Example call

```json
// github
{ "tool": "delete_upload", "arguments": { "upload_ids": ["3f2a...e9", "77b1...04"] } }
```

One upload: `{ "upload_id": "3f2a...e9" }`. Or `{ "idle_minutes": 30 }` to delete every upload not touched for 30 minutes or more.

## Example reply

```json
{ "deleted": [ { "upload_id": "3f2a...e9", "bytes": 2700, "pieces": 1, "spent": false, "idle_minutes": 12 } ],
  "not_found": ["77b1...04"], "freed_bytes": 2700,
  "uploads_now": { "open": 3, "spent": 1, "bytes": 81920, "max_open": 50, "max_total_mb": 2000 } }
```

## Limits and refusals

- Give `upload_id` and/or `upload_ids` (up to 100 ids in all), OR `idle_minutes` (a number, 1 or more) - not both, and not neither.
- An id in the wrong format is refused; an unknown id is listed in `not_found`, so repeating the call is safe.
- Deletes finished, spent and unfinished uploads alike.
- Touches only the runner's temporary storage - nothing on GitHub changes. Without this call, an upload idle for 60 minutes is deleted anyway, and all uploads are lost when the runner stops.

## Related

[`upload_chunk`](upload_chunk.md), [`write_binary`](write_binary.md), [`commit_files`](commit_files.md), [`server_info`](server_info.md)
