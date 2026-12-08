## When to use

Before a burst of work, or when a call answered "runner not available". The runner sleeps after 15 idle minutes and needs about a minute to start; this starts it early so the next real call doesn't wait. Calling it when the runner is up costs nothing.

## Example call

```json
// wake_runner
{}
```

## Example reply

```text
custom GitHub MCP runner is up (named tunnel via Workers VPC, slot default).
```

On a Quick Tunnel the bracket says `(Quick Tunnel)`. If the runner is not up within the wait: `Runner is starting; it should be up within about 60 seconds.` - call again a little later. A start that fails says `Runner unreachable and could not be restarted: <reason>`.

## Limits and refusals

- Answers "up" only after the runner really answered a health check (not just "a run exists").
- Starting needs the Worker's dispatch token; a failed start is reported with the reason (e.g. the tunnel service refused).
- Don't call it in a tight loop: each cold start is a new GitHub Actions run.

## Related

[`server_info`](server_info.md) (what is running), [`github`](github.md)
