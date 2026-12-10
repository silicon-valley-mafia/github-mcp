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

## Limits and refusals

- Exactly one source: `content_base64`, `url`, `upload_id` or `from_path`; up to 100 MB per call.
- Same asset name already there -> refused (`pass overwrite: true to replace it`); with `overwrite` the new file is uploaded under a temporary name (`upload-<8 hex>.tmp`) first; only then is the old asset deleted and the new one renamed (still destructive). A failed upload leaves the old asset untouched; a failed rename says which asset to rename with `github_api`.
- `expected_sha256` mismatch -> nothing uploaded.
- The release is found by `tag` (drafts too, with a short retry for just-created ones) or `release_id`.

## Related

[`gh_run`](gh_run.md) (`release create`), [`github_api`](github_api.md), [`upload_chunk`](upload_chunk.md), [`get_latest_release`](get_latest_release.md)
