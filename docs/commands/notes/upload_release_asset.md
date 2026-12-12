## When to use

Attaching a file to a GitHub release (draft or published) with exact bytes: from base64, a URL, pieces sent with `upload_chunk`, or a file already in the repository (`from_path`). Create / edit / publish the release itself with `github_api` or `gh_run`.

## Example call

```json
// github
{ "tool": "upload_release_asset", "arguments": { "owner": "your-name", "repo": "your-repo", "tag": "v1.0.0",
  "from_path": "dist/app.zip", "from_ref": "main", "name": "app.zip" } }
```

## Example reply

```json
{ "uploaded": true,
  "asset": { "id": 123456, "name": "app.zip", "label": null, "size": 41943040, "content_type": "application/zip", "state": "uploaded",
             "download_url": "https://github.com/your-name/your-repo/releases/download/v1.0.0/app.zip" },
  "sha256": "...", "bytes": 41943040,
  "release": { "id": 98765, "tag": "v1.0.0", "draft": false, "prerelease": false, "url": "https://github.com/your-name/your-repo/releases/tag/v1.0.0" } }
```

With `overwrite: true` replacing an asset, the reply also has `"replaced": { "id": <old asset id>, "size": <old size> }`.

## Limits and refusals

- Exactly one source: `content_base64`, `url` (https; `max_bytes` default and max 100 MB), `upload_id` or `from_path` (+ `from_ref`, only with `from_path`); up to 100 MB per call.
- `name` is required unless `from_path` gives it; a plain file name (no `/` or `\`, at most 255 characters). `label` at most 255 characters. `content_type` like `type/subtype` (default: guessed from the name, else `application/octet-stream`).
- Same asset name already there -> refused (an error reply, `isError: true`: `release <tag> already has an asset named "<name>" (id N, M bytes); pass overwrite: true to replace it`, with `existing_asset_id`). With `overwrite: true` (destructive) the order is: the new file is uploaded first under a temporary name (`upload-<8 hex>.tmp`); only after that worked is the old asset deleted, then the new one is renamed to `name`. A failed upload leaves the old asset untouched; a failed rename says which asset to rename with `github_api`.
- The size GitHub stored is checked against the bytes sent; a difference is reported as an error.
- `expected_sha256` (64 hex characters) mismatch -> nothing uploaded (`sha256 mismatch, nothing uploaded`).
- The release is found by `tag` (drafts too, with a short retry for just-created ones) or `release_id` - exactly one of them. No such tag: `no release with tag "<tag>" in <owner>/<repo> (create it first: github_api POST /repos/<owner>/<repo>/releases ...)`.

## Related

[`gh_run`](gh_run.md) (`release create`), [`github_api`](github_api.md), [`upload_chunk`](upload_chunk.md), [`get_latest_release`](get_latest_release.md)
