## When to use

Listing a folder (recursively by default) with sizes and blob shas, without reading contents - e.g. before reading or copying files, to find big files (`over_1mib`), or to verify a write by its blob sha.

## Example call

```json
// github
{ "tool": "list_files", "arguments": { "owner": "your-name", "repo": "your-repo", "path": "t", "fields": ["path", "size", "git_blob_sha"] } }
```

## Example reply

```json
{ "ref": "main", "path": "t", "count": 3, "offset": 0, "returned": 3, "next_offset": null,
  "truncated_by_limit": false, "github_tree_truncated": false,
  "files": [ { "path": "t/bin.dat", "type": "file", "size": 1030, "git_blob_sha": "790c272f...", "mime": "application/octet-stream", "over_1mib": false },
             { "path": "t/log.md", "type": "file", "size": 406, "git_blob_sha": "ca2c4e28...", "mime": "text/markdown", "over_1mib": false } ] }
```

## Limits and refusals

- `limit` default 500, max 2000 per call; continue with `offset` = `next_offset` until it is null.
- `github_tree_truncated: true` means GitHub cut the tree (very large repositories): list a smaller folder.
- No SHA-256 here (that needs the bytes): use [`read_file_any_size`](read_file_any_size.md) with `as: "none"`.

## Related

[`read_file_any_size`](read_file_any_size.md), [`get_repository_tree`](get_repository_tree.md), [`repo_overview`](repo_overview.md), [`download_folder`](download_folder.md)
