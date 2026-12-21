# custom GitHub MCP: design

## Worker admin UI build

From `worker/`, run `npm install --no-package-lock` then `npm run build:admin-ui` (esbuild 0.28.2). Edit modules and CSS in `admin-ui/src/`, commit `src/admin-next/assets.gen.js` with them. CI rebuilds and checks the diff. Run `node --test test/admin-next.test.mjs` for client and byte budgets. With Playwright and Chromium installed, `node test-browser/admin-next.mjs` uses local fixtures only. The first Home request uses `/admin/next-data/quota` behind the standard session check, never the full status fan-out.

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: how the server is built (Worker, runner, tunnel), how it wakes up, and what each workflow does.

An MCP server for GitHub that any agent or platform can use, made of:

- **everything the official GitHub MCP server does** (all toolsets of `github/github-mcp-server`, plus the tools only
  GitHub's hosted server has, bridged with the same token), and
- **its own tools** for what the official one lacks: exact binary and large files, atomic commits, in-place edits,
  real git, the raw API and the `gh` CLI (43 tools on 2026-12-12, runner 0.59.0; list: [TOOLS.md](TOOLS.md)).

It runs only when used (a GitHub Actions job reached through a Cloudflare Tunnel) and has one fixed address (a free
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
   v  named Cloudflare Tunnel through a Workers VPC binding (no public address), or a Quick Tunnel
   v  (random https://<name>.trycloudflare.com, never shown in logs); see "Tunnel" below
GitHub Actions job "ops: runner (started by the Worker)" (runner.yml + runner/run.sh)
   - runner/aggregator.mjs on 127.0.0.1:8090 (checks X-Runner-Key):
       our tools (GitHub REST API)
       + forwards to the official github-mcp-server (http mode, 127.0.0.1:8082, all toolsets)
       + bridges hosted-only tools to api.githubcopilot.com/mcp/ (same token)
   - cloudflared (named tunnel or Quick Tunnel) -> 127.0.0.1:8090 (Host header rewritten)
   - watchdog: 15 min without a request -> unregister, job ends (cap 345 min)
```

- **Why a Worker as the address:** an MCP client needs one URL that accepts POST; a static site (e.g. GitHub Pages)
  can't answer it, and the runner has no fixed public address (a Quick Tunnel's address changes every run; a named
  tunnel has none at all). The `workers.dev` address never changes.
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
   Otherwise it downloads the pinned binaries (SHA-256 checked), starts the servers and the tunnel, and registers with
   the Worker. A Quick Tunnel runner first tests itself through its public address; for a named tunnel the Worker
   tests the route (`GET /status` through the VPC binding) before it accepts the runner.
5. Every request resets the idle timer; after 15 idle minutes the runner unregisters and the job ends.

## Tunnel

The repository variable **`RUNNER_TUNNEL`** picks how the Worker reaches the runner (no redeploy; the next runner start
uses it; set-up in [OWNER-SETUP.md](OWNER-SETUP.md)):

| Value | What happens |
|---|---|
| `quick` (the code default when the variable is unset) | Cloudflare Quick Tunnel: a random public `https://<name>.trycloudflare.com` address, no set-up |
| `named` | a named Cloudflare Tunnel, reached by the Worker through a Workers VPC Service binding (`RUNNER_VPC`; `RUNNER_VPC_H` for the hand-over slot `h`); no public address; the runner stops if it does not work |
| `auto` | named first; a Quick Tunnel when the named one fails or the Worker refuses it |

The live deployment uses the named tunnel (2026-12-12). Runner B of a split layout always uses a Quick Tunnel.
Code: `runner/run.sh` (step "Tunnel mode"), `worker/src/transport.js`, `scripts/cf-vpc.sh`.

Quick Tunnel rules learned in testing: wait for `Registered tunnel connection` before using the address; resolve the
fresh hostname with DNS over HTTPS; pass `--http-host-header 127.0.0.1:<port>` or the local server answers 403
(DNS-rebinding protection). Short event-stream replies work through Quick Tunnels.

## Repo map

| Path | What |
|---|---|
| `worker/` | Worker code, `wrangler.toml`, tests |
| `runner/server.mjs`, `runner/aggregator.mjs` | runner MCP server (`server.mjs` = entry, kept running by `runner/supervise.mjs`): our tools, forwarding, hosted bridge |
| `runner/run.sh` | runner job: downloads, servers, tunnel, self-test, register, watchdog |
| `runner/e2e.sh` | end-to-end test as a real client through the public address (writes only to branch `e2e-test`) |
| `scripts/worker-url.sh` | works out the Worker address from Cloudflare |
| `scripts/cf-vpc.sh` | sets up the named tunnel and its Workers VPC services |
| `.github/workflows/` | workflows, named by category (below) |

## Workflows

The Actions list sorts by name, so the prefix groups them. **admin** and **ops** are what you use; **dev** is only
needed while changing the server. Connections can't write `.github/workflows` unless the owner turns workflow writes
on for them (admin page; [PERMISSIONS.md](PERMISSIONS.md)). Names below are the real `name:` lines of the files
(checked 2026-12-12).

| Name | File | When it runs |
|---|---|---|
| admin-browser | `admin-browser.yml` | PRs + push to `main` (worker/), by hand: real-browser test of the admin page as deployed |
| admin: turn admin page ON | `admin-enable.yml` | by hand |
| admin: turn admin page OFF | `admin-disable.yml` | by hand; by the Worker when the page's auto-off timer ends |
| ops: runner (started by the Worker) | `runner.yml` | by the Worker on the first call; by a runner near its time limit (hand-over); ends after 15 idle min |
| ops: test + deploy Worker | `deploy.yml` | push to `main` (worker/, runner/, scripts/), by hand; PRs run the tests only |
| ops: apply Worker settings | `worker-settings.yml` | by hand after changing a Worker variable (admin-page changes apply at once and also write the variable) |
| ops: profiles snapshot | `profiles-snapshot.yml` | by the Worker after every admin-page save |
| ops: profiles backups | `profiles-backups.yml` | by the admin page (section "Backups": save / delete / restore / list), by hand |
| ops: usage rollup rebuild | `usage-rebuild.yml` | by hand: rebuilds one past day's usage rollup from the raw audit log |
| ops: Actions housekeeping | `housekeeping.yml` | weekly (Sundays 02:30 UTC) + by hand |
| ops: token expiry reminder | `token-expiry.yml` | Mondays 03:30 UTC + by hand |
| setup: private repo pointers (one-time) | `repo-pointers.yml` | once, by hand |
| dev: test - end-to-end / tool matrix / protocol / write safety / OAuth sign-in / git sessions / gh CLI / upload load / runner layout | `e2e*.yml` | by hand, from `main` only (live, through the deployed Worker); the admin page can start end-to-end, tool matrix, protocol and write safety |
| dev: test - local mode (Linux / macOS / Windows) | `local-mode.yml` | PRs + push (runner/, worker/), by hand |
| dev: test - platform e2e (#149) | `platform-e2e.yml` | weekly (Mondays 02:17 UTC), PRs (its own files), by hand: local mode end to end on every platform GitHub hosts, plus RHEL-family containers (#149 = that platform test) |
| dev: test - container image | `container.yml` | PRs + push (Dockerfile, runner/, worker/src/), by hand |
| dev: regenerate docs | `docs-regen.yml` | by hand, on a feature branch (never `main`): rewrites `docs/TOOLS.md` and `docs/commands/` |
| dev: probe - named tunnel feasibility / Workers VPC end to end | `tunnel-probe.yml`, `vpc-probe.yml` | by hand (one-off checks, kept for diagnosis) |

## Known limits

- Quick Tunnel (when used): testing-grade, no uptime promise. If a tunnel dies, the Worker sees 530, forgets it and
  starts a new runner. The named tunnel does not have this problem.
- GitHub Actions terms: use it for work on GitHub repositories; logs of public repos are public (nothing sensitive is printed).
- Notifications tools need a classic token.
- Idea for later: PDF page text.
- Done since the first ideas list: repo-wide grep (`grep_repo`); workflow run / log tools (`wait_for_checks`,
  `search_job_log`, and the official `get_job_logs` through `github`); signed commits (argument `signed: true`, see
  [COMMIT-SIGNING.md](COMMIT-SIGNING.md)); split / reassemble big files (`fetch_url` splits a download of 100 MB or
  more into parts plus a `.parts.sha256` file; `concat_parts` joins parts into one file of up to 100 MB).
