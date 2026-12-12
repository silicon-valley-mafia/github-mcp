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
  "files": [ { "path": "t/bin.dat", "size": 1030, "git_blob_sha": "790c272f..." },
             { "path": "t/log.md", "size": 406, "git_blob_sha": "ca2c4e28..." },
             { "path": "t/sub" } ],
  "fields": ["path", "size", "git_blob_sha"] }
```

Without `fields` every file item has `path`, `type` (`file` or `symlink`), `size`, `git_blob_sha`, `mime`, `over_1mib`; a folder item has only `path` and `type: "folder"` (a submodule: `type: "commit"`). A `path` that names a file returns just that file's entry with `path_is_file: true` and a `note` (its `type` is `file`, `symlink` or `submodule`).

## Limits and refusals

- `limit` default 500, max 2000 per call (a bigger value is cut to 2000; `limit` below 1 and a negative `offset` are refused, e.g. `limit 0: give 1 or more (at most 2000)`); continue with `offset` = `next_offset` until it is null. An `offset` past the end returns nothing plus an `offset_note`.
- `fields` takes only `path`, `type`, `size`, `git_blob_sha`, `mime`, `over_1mib` (`path` is always kept; a comma string also works); other names are refused before anything is read: `list_files: unknown field(s) x; allowed: ...`.
- A missing folder: `folder t/x not found at main`; a file in the middle of the path: `t/log.md is a file, not a folder; use read_file_any_size`.
- `recursive` defaults to true; `recursive: false` lists one level.
- `github_tree_truncated: true` means GitHub cut the tree (very large repositories): list a smaller folder.
- No SHA-256 here (that needs the bytes): use [`read_file_any_size`](read_file_any_size.md) with `as: "none"`.

## Related

[`read_file_any_size`](read_file_any_size.md), [`get_repository_tree`](get_repository_tree.md), [`repo_overview`](repo_overview.md), [`download_folder`](download_folder.md)
