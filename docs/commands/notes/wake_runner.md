## When to use

Before a burst of work, or when a call answered `RUNNER_STARTING`. The runner sleeps after 15 idle minutes and needs about a minute (~60 s) to start; this starts it early so the next real call doesn't wait. `wake_runner` itself waits up to 40 seconds (checking every 3 s) for the runner to register, then answers. Calling it when the runner is up costs nothing.

## Example call

```json
// wake_runner
{}
```

## Example reply

```text
custom GitHub MCP runner is up (named tunnel via Workers VPC, slot default).
```

On a Quick Tunnel the bracket says `(Quick Tunnel)`. If the runner is not up within the 40-second wait: `Runner is starting; it should be up within about 60 seconds.` - call again a little later. A start that fails is an error reply: `Could not start the runner: <reason>`.

## Limits and refusals

- A runner that is already registered is called "up" only after it really answered a health check (two tries), not just because "a run exists"; a dead registration is dropped and a new runner is started.
- Starting needs the Worker's dispatch token; a failed start is reported with the reason (e.g. the tunnel service refused).
- Don't call it in a tight loop: each cold start is a new GitHub Actions run.

## Related

[`server_info`](server_info.md) (what is running), [`github`](github.md)
