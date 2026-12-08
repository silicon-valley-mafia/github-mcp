## When to use

Always, for any command that isn't listed directly in your client. It is the single door to the official GitHub tools, this server's extra tools, raw REST/GraphQL (`api`), the gh CLI (`gh`), and tool discovery (`find`, `schema`).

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

`schema`: `{ "tools": [ { "name", "description", "inputSchema", "annotations" } ] }` (up to 20 names per call).

## Limits and refusals

- Exactly one of `tool` / `api` / `gh` / `find` / `schema`; none or two -> refused, nothing runs.
- `arguments` only together with `tool`.
- The permission check, audit log and limits are those of the command it runs - wrapping never widens access.
- `schema` takes at most 20 names.

## Related

[`github_api`](github_api.md), [`gh_run`](gh_run.md), [`github_tools`](github_tools.md), [`github_call`](github_call.md), [`server_info`](server_info.md)
