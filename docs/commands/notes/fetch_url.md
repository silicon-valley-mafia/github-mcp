## When to use

Getting a file from the web (any https link: a release asset, a PDF, an installer, a dataset) into a repository
without it passing through the chat (`mode: "save"`, the default), straight back to you in base64 slices
(`mode: "send"`), or both (`mode: "save_and_send"`). Files of `split_over` bytes or more (default 100,000,000) are
saved as `<name>.part01`, `.part02` ... (`part_bytes` each, default 95,000,000) plus `<name>.parts.sha256` - the same
layout as the public-toolbox `size_guard.py`, so every file stays under GitHub's 100 MB limit.

## Example call

```json
// github
{ "tool": "fetch_url", "arguments": { "url": "https://example.org/files/big-dataset.tar.gz" } }
```

Saved to the artifacts repository (`FETCH_URL_REPO`, default `github-mcp-artifacts-1`) at
`downloads/<yyyy-mm-dd>/big-dataset.tar.gz`. Choose the place with `owner` / `repo` / `branch` / `path`. To get the
bytes back: `"mode": "send"`, then call again with `download_id` and `offset` = `next_offset` until it is null.

## Example reply

```json
{ "download_id": "3f9c0a1b2c3d4e5f60718293", "status": "done", "mode": "save", "url": "https://example.org/files/big-dataset.tar.gz",
  "file_name": "big-dataset.tar.gz", "bytes": 230000000, "sha256": "9b2e...",
  "saved": { "owner": "your-name", "repo": "github-mcp-artifacts-1", "branch": "main", "path": "downloads/2026-12-12/big-dataset.tar.gz",
    "split": true, "commits": ["a1b2...", "c3d4...", "e5f6..."],
    "files": [{ "path": "downloads/2026-12-12/big-dataset.tar.gz.part01", "bytes": 95000000, "sha256": "..." }, "..."],
    "rebuild": "cat big-dataset.tar.gz.part01 big-dataset.tar.gz.part02 big-dataset.tar.gz.part03 > big-dataset.tar.gz && sha256sum -c big-dataset.tar.gz.parts.sha256" },
  "how_to_use": "saved in 3 parts; cat big-dataset.tar.gz.part01 big-dataset.tar.gz.part02 big-dataset.tar.gz.part03 > ..." }
```

A long download first answers `"status": "running"` with `bytes_so_far`: poll with `download_id`, not `url`. On a repository-limited connection, include `owner` and `repo` on the initial request (even in `send` mode) and repeat both on every poll and slice request.

## Limits and refusals

- https only, on every redirect (at most 5); local / private addresses are refused.
- At most `max_bytes` (default 1,000,000,000, max 2,000,000,000); at most 99 parts; `part_bytes` 1,000,000 to 99,000,000; `split_over` at most 100,000,000.
- 3 downloads running at a time and 20 jobs kept on the server; one download may take at most 30 minutes.
- `wait_s` default 50, max 80. `max_inline_bytes` (send) default 30,000, max 200,000.
- Give `url` (new download) or `download_id` (follow-up), not both. An unknown or expired `download_id` is refused.
- Use `saved.rebuild`, never a wildcard. The checksum file records part numbers and Git blob IDs in comments. Overwrite removes higher parts even across gaps only if the previous manifest matches them. Rename or explicitly remove ambiguous leftovers (including older checksum-only sets) after verifying them.
- Existing target files are refused unless `overwrite: true`; `expected_sha256` (64 hex characters) mismatch saves nothing. A failed job answers `status: "failed"` with `error`. If `save_and_send` saves the file but cannot read a requested slice, `partly_saved` identifies the completed save.
- The runner verifies the staged length and SHA-256, then stages one part at a time. All parts, `.parts.sha256` and stale part removals land in one target commit. Terminal failures return `failed: true`, including polls. Check `partly_saved` or `outcome_unknown` before retrying.
- `mode: "send"` writes nothing (it is a read for permissions) and refuses `owner` / `repo` / `branch` / `path`.
- Jobs and their bytes stay on the server for 60 minutes and end when the server stops - a saved file is then read
  from its repository (`read_file_any_size`).

## Related

[`write_binary`](write_binary.md), [`concat_parts`](concat_parts.md), [`download_folder`](download_folder.md), [`read_file_any_size`](read_file_any_size.md)
