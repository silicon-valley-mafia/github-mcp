# custom GitHub MCP: design

An MCP server for GitHub that any agent or platform can use, made of:

- **everything the official GitHub MCP server does** (all toolsets of `github/github-mcp-server`, plus the tools only
  GitHub's hosted server has, bridged with the same token), and
- **exact binary and large-file tools** that the official one lacks.

It runs only when used (a GitHub Actions job behind a Cloudflare Quick Tunnel) and has one fixed address (a free
Cloudflare Worker). No server to rent, no domain needed. Set-up: [SETUP.md](SETUP.md). Clients: [USAGE.md](USAGE.md).
Keys: [AUTH.md](AUTH.md). Token: [PERMISSIONS.md](PERMISSIONS.md).

## Why the extra tools

Limits of the official server with files (github-mcp-server, seen in practice):

| Limit | Our tool |
|---|---|
| Reads stop at 1 MiB per file; binary reads come back as base64 that MIME sniffing can corrupt | `read_file_any_size` (up to 100 MB, slices, SHA-256 and blob sha always) |
| Writes take text: a PNG / PDF / zip lands as base64 text; NUL and control bytes can't be written | `write_binary` (exact bytes, SHA-256 check) |
| Long base64 in one tool argument drifts or is cut by the client's output budget | `upload_chunk` (small pieces, per-piece check) |
| No append: every edit rewrites the whole file | `append_text` (server side) |
| One file per commit, "not a fast forward" races, failed calls not rolled back | `commit_files` (atomic, retries, reports the real outcome) |
| No size / hash listing | `list_files` |

## Picture

```
any MCP client
   |  https://github-mcp.<account>.workers.dev/mcp     Authorization: Bearer <MCP_KEY>
   v
Cloudflare Worker "github-mcp" (worker/src/index.js, free plan, KV namespace custom-github-mcp-state)
   |  initialize / ping / tools/list: answered here (tool list cached from the last runner)
   |  tools/call: runner registered? yes -> forward with X-Runner-Key; no / dead -> start it, answer "starting"
   v  (Quick Tunnel, random https://<name>.trycloudflare.com, never shown in logs)
GitHub Actions job "ops: runner (started by the Worker)" (runner.yml + runner/run.sh)
   - runner/aggregator.mjs on 127.0.0.1:8090 (checks X-Runner-Key):
       our tools (GitHub REST API)
       + forwards to the official github-mcp-server (http mode, 127.0.0.1:8082, all toolsets)
       + bridges hosted-only tools to api.githubcopilot.com/mcp/ (same token)
   - cloudflared Quick Tunnel -> 127.0.0.1:8090 (Host header rewritten)
   - watchdog: 15 min without a request -> unregister, job ends (cap 345 min)
```

- **Why a Worker as the address:** an MCP client needs one URL that accepts POST; a static site (e.g. GitHub Pages)
  can't answer it, and a Quick Tunnel's address changes every run. The `workers.dev` address never changes.
- **Why our tools run on the runner, not in the Worker:** the Worker free plan allows 10 ms CPU per request; hashing
  and base64 of multi-MB files needs more. The Worker only checks keys and forwards.
- **Nothing deployment-specific in the code:** the Worker gets `GH_REPO` from the deploy workflow; the runner gets the
  Worker address from Cloudflare (or the optional `WORKER_URL` secret) and `ALLOWED_OWNERS` from a
  repository variable or the repo owner.

## Wake-up

1. A tool call reaches the Worker and no runner is registered (or it answers 502/503/504/52x/530).
2. The Worker starts `runner.yml` on `main` through the GitHub API (`reason=wake` only). At
   most once per 180 s: an in-memory mark (calls arriving together) plus a KV mark `waking` (10 min).
3. It waits up to 40 s for the runner; otherwise the tool answers "starting, call again in ~60 s".
4. The runner job checks out the latest `main`; if started by a wake-up that another run already served, it exits.
   Otherwise it downloads the pinned binaries (SHA-256 checked), starts the servers and the tunnel, self-tests through
   the tunnel, and registers with the Worker.
5. Every request resets the idle timer; after 15 idle minutes the runner unregisters and the job ends.

Quick Tunnel rules learned in testing: wait for `Registered tunnel connection` before using the address; resolve the
fresh hostname with DNS over HTTPS; pass `--http-host-header 127.0.0.1:<port>` or the local server answers 403
(DNS-rebinding protection). Short event-stream replies work through Quick Tunnels.

## Repo map

| Path | What |
|---|---|
| `worker/` | Worker code, `wrangler.toml`, tests |
| `runner/aggregator.mjs` | runner MCP server: our tools, forwarding, hosted bridge |
| `runner/run.sh` | runner job: downloads, servers, tunnel, self-test, register, watchdog |
| `runner/e2e.sh` | end-to-end test as a real client through the public address (writes only to branch `e2e-test`) |
| `scripts/worker-url.sh` | works out the Worker address from Cloudflare |
| `.github/workflows/` | workflows, named by category (below) |

## Workflows

The Actions list sorts by name, so the prefix groups them. **admin** and **ops** are what you use; **dev** is only
needed while changing the server. Connections can't write `.github/workflows` unless the owner turns workflow writes
on for them (admin page; [PERMISSIONS.md](PERMISSIONS.md)).

| Name | File | When it runs |
|---|---|---|
| admin: turn admin page ON | `admin-enable.yml` | by hand |
| admin: turn admin page OFF | `admin-disable.yml` | by hand; by the Worker when the page's auto-off timer ends |
| ops: runner (started by the Worker) | `runner.yml` | by the Worker on the first call; ends after 15 idle min |
| ops: test + deploy Worker | `deploy.yml` | push to `main` (worker/), by hand |
| ops: apply Worker settings | `worker-settings.yml` | by hand after changing a Worker variable; by the admin page |
| ops: profiles snapshot | `profiles-snapshot.yml` | by the Worker after every admin-page save |
| ops: Actions housekeeping | `housekeeping.yml` | weekly + by hand |
| ops: token expiry reminder | `token-expiry.yml` | Mondays 03:30 UTC + by hand |
| setup: private repo pointers (one-time) | `repo-pointers.yml` | once, by hand |
| dev: test - end-to-end / tool matrix / protocol / write safety / OAuth sign-in / git sessions / gh CLI / upload load / runner layout | `e2e*.yml` | by hand (live, through the deployed Worker) |
| dev: test - local mode (Linux / macOS / Windows) | `local-mode.yml` | PRs + push (runner/, worker/) |
| dev: test - container image | `container.yml` | PRs + push (Dockerfile, runner/, worker/src/) |
| dev: probe - named tunnel feasibility / Workers VPC end to end | `tunnel-probe.yml`, `vpc-probe.yml` | by hand (one-off checks, kept for diagnosis) |

## Known limits

- Quick Tunnel: testing-grade, no uptime promise. If a tunnel dies, the Worker sees 530, forgets it and starts a new runner.
- GitHub Actions terms: use it for work on GitHub repositories; logs of public repos are public (nothing sensitive is printed).
- Notifications tools need a classic token.
- Ideas for later: split / reassemble files over 100 MB with a manifest, PDF page text, repo-wide grep, workflow
  run / log tools, signed commits.
