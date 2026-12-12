## When to use

In `compact` listing mode, to run a tool found with `github_tools`. In the default `prefix` mode `github` {tool, arguments} does the same.

## Example call

```json
// github_call
{ "name": "get_job_logs", "arguments": { "owner": "your-name", "repo": "your-repo", "run_id": 123, "failed_only": true } }
```

## Example reply

Exactly the reply of the tool it ran.

## Limits and refusals

- Same permission check, audit and limits as calling the tool itself.
- `name` is required; `arguments` must be an object. `github`, `github_call` and `github_tools` can't be run through it - call them directly.
- An unknown tool name fails like any unknown tool; find real names with `github_tools`.
- A refusal reads `github_call: <reason>. Nothing was read or changed.`

## Related

[`github_tools`](github_tools.md), [`github`](github.md)
