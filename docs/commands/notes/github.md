## When to use

In prefix mode, discover a permitted tool with `find` or `schema` (Worker metadata). Execution uses the target route. Pass `token` and `idempotency_key` inside the target arguments when supported. In compact mode use `github_tools` and `github_call` instead.

## Example call

Run a tool:

```json
// github
{ "tool": "list_issues", "arguments": { "owner": "your-name", "repo": "your-repo", "state": "OPEN" } }
```

Find tools, then get exact arguments:

```json
{ "find": "release asset" }
{ "schema": ["upload_release_asset"] }
```

REST call / gh CLI:

```json
{ "api": { "method": "GET", "path": "/repos/your-name/your-repo/releases" } }
{ "gh": { "owner": "your-name", "repo": "your-repo", "args": ["run", "list", "--limit", "5"] } }
```

## Example reply

`tool` / `api` / `gh`: exactly the reply of that command. `find`:

```json
{ "total": 2, "tools": [ { "name": "upload_release_asset", "description": "Upload a file as an asset...", "read_only": false } ],
  "next": "get full argument schemas with github {schema:[...]}, then run github {tool, arguments}" }
```

`find` shows up to `limit` tools (default 50, max 200; `note` says how many more); descriptions are cut at 300 characters.

`schema`: `{ "tools": [ { "name", "description", "inputSchema", "annotations" } ] }` (up to 20 names per call); names that are not tools of this server, or not allowed for this connection, come back in `not_found`.

## Limits and refusals

- Exactly one of `tool` / `api` / `gh` / `find` / `schema`; none or two -> refused, nothing runs.
- `arguments` only together with `tool`; `limit` only together with `find`. `schema` must be a non-empty list.
- `github`, `github_call` and `github_tools` can't be run through `{tool}` - call them directly.
- A refusal reads `github: <reason>. Nothing was read or changed.`
- The permission check, audit log and limits are those of the command it runs - wrapping never widens access.
- `schema` takes at most 20 names; `find` and `schema` only show tools this connection may use.

## Related

[`github_api`](github_api.md), [`gh_run`](gh_run.md), [`github_tools`](github_tools.md), [`github_call`](github_call.md), [`server_info`](server_info.md)
