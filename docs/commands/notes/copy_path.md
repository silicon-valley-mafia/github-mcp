## When to use

Copying, moving or renaming files without sending their bytes: inside one repository it re-uses the existing blobs (any size, one commit); across repositories (`source_owner` / `source_repo`) the runner copies the bytes (up to 100 MB per file).

## Example call

```json
// github
{ "tool": "copy_path", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "message": "Move guide",
  "items": [ { "from": "GUIDE.md", "to": "docs/GUIDE.md" } ], "delete_source": true } }
```

## Example reply

```json
{ "written": true, "commit": "<new sha>", "parent": "<old head>", "branch": "main", "moved": true, "cross_repo": false,
  "files": [ { "from": "GUIDE.md", "to": "docs/GUIDE.md", "blob_sha": "...", "bytes": 4100 } ], "attempts": 1 }
```

## Limits and refusals

- Files only (no folders); up to 100 items per call.
- An existing destination is refused unless `overwrite: true`. A folder at the destination is always refused (it would replace the whole folder).
- Refused: the same destination twice, `from` equal to `to` (same repository and branch), a source that is not a file, a symbolic link.
- `delete_source` only inside one repository and one branch (refused with `source_owner` / `source_repo` or a `source_branch` other than `branch`), and makes the call destructive.
- With a different `source_branch`, `from` and `to` may be the same path (bring a file over from another branch).
- `expected_head_sha`: refuses if the branch moved; otherwise it retries when someone pushed meanwhile (3 tries).
- Cross-repository: `source_branch` defaults to the source repository's default branch; each file is at most 100 MB.

## Related

[`commit_files`](commit_files.md), [`git_branch_transfer`](git_branch_transfer.md), [`concat_parts`](concat_parts.md)
