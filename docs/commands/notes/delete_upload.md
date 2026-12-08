## When to use

Clearing uploads you abandoned (e.g. a failed run) so they stop counting toward the runner's upload limits. Uploads already used by a commit are cleared automatically when room is needed.

## Example call

```json
// github
{ "tool": "delete_upload", "arguments": { "upload_ids": ["3f2a...e9", "77b1...04"] } }
```

or `{ "idle_minutes": 30 }` to delete every upload untouched for 30 minutes.

## Example reply

```json
{ "deleted": ["3f2a...e9"], "not_found": ["77b1...04"], "freed_bytes": 2700 }
```

## Limits and refusals

- Up to 100 ids per call; unknown ids are listed in `not_found`, so repeating is safe.
- Touches only the runner's temporary storage - nothing on GitHub changes.

## Related

[`upload_chunk`](upload_chunk.md), [`server_info`](server_info.md)
