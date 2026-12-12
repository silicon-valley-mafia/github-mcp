## When to use

Any change to one or more files that should land as ONE commit: new files, edits sent as full text, binary files (`content_base64`, or a `file://` path of an uploaded file), big files sent with `upload_chunk` (`upload_id`), deletions, and file<->folder restructures. Use `dry_run` first to see the diff.

## Example call

```json
// github
{ "tool": "commit_files", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "message": "Add notes, drop old file",
  "files": [ { "path": "t/new.txt", "text": "hello\n" }, { "path": "t/chunked.txt", "delete": true } ], "dry_run": true } }
```

Then the same call without `dry_run`, plus `"plan": "<plan from the dry run>"`.

## Example reply

Dry run:

```json
{ "dry_run": true, "written": false, "owner": "your-name", "repo": "your-repo", "branch": "main", "head": "dc988e58...", "message": "Add notes, drop old file",
  "summary": { "create": 1, "modify": 0, "delete": 1, "unchanged": 0, "not_found": 0 },
  "files": [ { "path": "t/new.txt", "change": "create", "bytes_after": 6, "blob_after": "ce013625...", "diff": "--- a/t/new.txt\n+++ b/t/new.txt\n@@ -0,0 +1,1 @@\n+hello\n" },
             { "path": "t/chunked.txt", "change": "delete", "bytes_before": 24, "blob_before": "dd42bbf5..." } ],
  "plan": "p2.dc988e58....0f4d70c3d5eff9c21e6f0f29.1f3a9c0e.7b2d4e61", "next": "Nothing was written. To write exactly this, call the same tool again ..." }
```

Real write: `{ "written": true, "commit": "<new sha>", "parent": "<old head>", "branch": "main", "files": { "<path>": { "bytes", "sha256", "blob_sha" } }, "deleted": [...], "not_found": [], "attempts": 1 }`; when every file already had that content: `"written": false, "unchanged": true, "note": "nothing to commit: every file already has this content"`.

## Limits and refusals

- Up to 200 files per call; each file gives exactly one of `text`, `content_base64` or `upload_id`, or `delete: true` with no content. The same path twice in one call is refused.
- `content_base64` must be valid base64 (checked strictly). An `upload_id` stays usable after a dry run; after a real write it is marked spent and cleared when the runner needs room.
- Only deletions of paths that are already gone: `"written": false` with `"note": "nothing to commit: every path to delete was already absent"`.
- Commits are unsigned by default; add `signed: true` to the call to ask GitHub to sign the bot commit.
- Retries by itself if someone else pushed meanwhile; with `expected_head_sha` it refuses instead.
- `plan` must be the token a dry run returned. A `plan` whose branch moved or whose changes differ is refused (the error names what differs: message, file list or content) - run the dry run again.
- Writing a file where a folder is (or the reverse) is refused unless the same call deletes the old entries.
- `.github/workflows/*` only if the connection may write workflows (admin page setting).
- Deleting files makes the call destructive (needs that permission).

## Related

[`patch_text`](patch_text.md), [`append_text`](append_text.md), [`write_binary`](write_binary.md), [`upload_chunk`](upload_chunk.md), [`copy_path`](copy_path.md), [`undo_commit`](undo_commit.md), [`push_files`](push_files.md)
