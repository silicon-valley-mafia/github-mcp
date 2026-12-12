## When to use

Reading a file by its git blob sha: an old version of a file (blob sha from a tree or a commit), a blob listed by `list_files`, or checking that bytes hash back to a known sha.

## Example call

```json
// github
{ "tool": "read_blob", "arguments": { "owner": "your-name", "repo": "your-repo", "blob_sha": "dd42bbf5062d77813c78b58b67dac91e0968201a" } }
```

## Example reply

```json
{ "blob_sha": "dd42bbf5062d77813c78b58b67dac91e0968201a", "size": 24, "sha256": "870b7c4a...", "matches_sha": true,
  "mime": null, "is_text": true, "over_1mib": false,
  "slice": { "offset": 0, "length": 24, "sha256": "870b7c4a..." },
  "text": "hello part one\npart two\n" }
```

## Limits and refusals

- The FULL 40-character sha is required (`blob_sha must be a full 40-character sha (hexadecimal: 0-9, a-f)`). An unknown sha: `blob <sha> not found in your-name/your-repo (a blob sha is a file's git_blob_sha from list_files or a tree, not a commit sha)`; a missing repository is named as such.
- Up to 100 MB. A slice over `max_inline_bytes` (default 30000, max 200000) carries no content: a `content_note` plus `read_calls` (the exact follow-up calls), like [`read_file_any_size`](read_file_any_size.md).
- `as`: `auto` (default: text if UTF-8, else `content_base64`), `text`, `base64`, `none` (facts only). No `lines`, `link` or `image` here.
- `name_hint` only sets the reported MIME type (else `mime` is null).

## Related

[`read_file_any_size`](read_file_any_size.md), [`list_files`](list_files.md), [`get_repository_tree`](get_repository_tree.md)
