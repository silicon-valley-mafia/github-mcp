## When to use

Only when the connection uses the `compact` listing mode (then `github` is not listed). It searches the tools that are not listed directly; run one with `github_call`. In the default `prefix` mode use `github` {find} / {schema} instead.

## Example call

```json
// github_tools
{ "query": "actions logs" }
```

```json
{ "names": ["get_job_logs"] }
```

## Example reply

```json
{ "total": 1, "tools": [ { "name": "get_job_logs", "description": "Get logs for GitHub Actions workflow jobs...", "read_only": true } ],
  "next": "..." }
```

`limit` default 50, max 200 (`note` says how many more); descriptions are cut at 300 characters; an empty `query` lists all.

With `names` (up to 20): `{ "tools": [ { "name", "description", "inputSchema", "annotations" } ] }`; unknown or not-allowed names come back in `not_found`.

## Limits and refusals

- Reads only the cached tool list; nothing is read from GitHub.
- Only tools this connection may use are returned.

## Related

[`github_call`](github_call.md), [`github`](github.md)
