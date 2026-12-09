## When to use

Getting a whole folder (or the whole repository, `path: ""`) in one go - as a zip sliced into base64 parts, as file contents (`format: "files"`), or committed as a zip into another repository (`save_to`) when the client can't hold big replies.

## Example call

```json
// github
{ "tool": "download_folder", "arguments": { "owner": "your-name", "repo": "your-repo", "path": "docs", "manifest_limit": 0, "max_inline_bytes": 200000 } }
```

Next slices: same call plus `offset` = `next_offset`, `ref` = the returned `commit` and `expected_sha256` = `zip.sha256`.

## Example reply

```json
{ "owner": "your-name", "repo": "your-repo", "path": "docs", "commit": "7a21eb17...", "format": "zip",
  "file_count": 224, "total_bytes": 2336544,
  "zip": { "name": "your-repo.zip", "bytes": 813649, "sha256": "47dae3b1..." },
  "slice": { "offset": 0, "length": 200000, "sha256": "92960734..." },
  "content_base64": "UEsDBBQAAAgI...", "next_offset": 200000,
  "how_to_use": "call again with offset 200000, ref 7a21eb17... and expected_sha256 47dae3b1..." }
```

## Limits and refusals

- Folder at most 200 MB and 20,000 files; Git LFS files come back as pointer files.
- Big repositories (over 150 MB, e.g. the artifacts shards): a folder is read file by file from its git tree instead
  of the whole archive - at most 2,000 files (narrow with `include` / `exclude`); the reply says `route`. The whole
  repository (`path: ""`) of one over the 500 MB archive limit is refused at once.
- `include` / `exclude`: up to 50 globs each, relative to the folder.
- A later slice whose zip differs (`expected_sha256`) is refused - always pin `ref` to the first reply's commit.
- `save_to` writes a commit (write permission on the target).

## Related

[`list_files`](list_files.md), [`read_file_any_size`](read_file_any_size.md), [`git_session_open`](git_session_open.md), [`repo_overview`](repo_overview.md)
