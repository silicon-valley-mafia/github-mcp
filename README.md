# custom GitHub MCP

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: a short overview of the server, where to start reading, and a map of this repository.

One MCP server for GitHub that any agent or platform can use (Copilot Studio, Claude, ChatGPT connectors, VS Code,
scripts). It serves **every tool of GitHub's official MCP server** (all toolsets, writes run directly; only
destructive calls from clients that support MCP forms get a yes / no question, see [PROTOCOL.md](docs/PROTOCOL.md); plus the tools only GitHub's hosted server has) **and 43 tools of its own** (count on 2026-12-12, runner 0.59.0; [TOOLS.md](docs/TOOLS.md) has the current list) for what the
official one can't do: exact binary files, files over 1 MiB, atomic multi-file commits, in-place edits, whole-folder
downloads, real git (merges, tags, executable bits, LFS, moving branches between repos), the raw REST / GraphQL API
and the `gh` CLI.

It costs nothing to run: the tools run on a **GitHub Actions job that starts only when called** (and stops after
15 idle minutes), behind a **free Cloudflare Worker** that gives it one fixed address. No server to rent, no domain.

```
any MCP client --HTTPS + key--> Cloudflare Worker (fixed address, checks the key and the connection's permissions)
                                    | tools/call                     ^ registers itself
                                    v                                |
                               GitHub Actions job "runner" (started on demand; reached through a named
                               Cloudflare Tunnel via Workers VPC, or a Quick Tunnel)
                                    official github-mcp-server + hosted-only tools + this repo's tools
```

## Start here

| You want to | Read |
|---|---|
| **respond to an incident or stop an agent** | **[First 5 minutes](docs/INCIDENT.md)** · [Operator runbooks](docs/runbooks/README.md) |
| **clone, set up and run - pick a way (local / self-hosted / hosted) and a level (just run it / recommended / full customisation)** | **[docs/QUICKSTART.md](docs/QUICKSTART.md)** |
| run your own copy (about 20 minutes, no command line) | [docs/SETUP.md](docs/SETUP.md), then [docs/OWNER-SETUP.md](docs/OWNER-SETUP.md) for the optional extras |
| connect a client and use the tools | [docs/USAGE.md](docs/USAGE.md) |
| run it on your own computer (Claude Desktop, VS Code, Cursor ... over stdio; no Worker, no runner) | [docs/LOCAL.md](docs/LOCAL.md) |
| host it yourself over HTTP (VPS, home server, container; no GitHub Actions, no Cloudflare) | [docs/HOSTING.md](docs/HOSTING.md) |
| step-by-step setup for your operating system (Windows, macOS, Ubuntu / Debian, RHEL / Rocky / Alma / Fedora) | [docs/platforms/](docs/platforms/README.md) |
| check which AI tool can connect (Grok, Gemini, Le Chat, Perplexity, Claude, ChatGPT, Copilot ...) and how | [docs/CLIENTS.md](docs/CLIENTS.md) |
| look up one tool (arguments, permission class) | [docs/TOOLS.md](docs/TOOLS.md) (generated from the code) |
| every command explained one by one (this server's and the official GitHub tools): when to use, example call and reply, limits | [docs/commands/](docs/commands/README.md) |
| give an AI agent the rules for using this server | [docs/AGENT-INSTRUCTIONS.md](docs/AGENT-INSTRUCTIONS.md) |
| use the admin page (permissions, extra tokens, status, hand-over, emergency stop) | [docs/ADMIN.md](docs/ADMIN.md) |
| look up an environment setting, schedule, workflow timeout or required credential | [Environment and settings](docs/ENV.md) · [GitHub Actions workflows](docs/WORKFLOWS.md) |
| keep the local audit log across crashes (durable journal, preview) | [docs/JOURNAL.md](docs/JOURNAL.md) |
| fix something that does not work | [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) |
| understand keys and tokens | [docs/AUTH.md](docs/AUTH.md), [docs/PERMISSIONS.md](docs/PERMISSIONS.md) |
| understand how it is built | [docs/DESIGN.md](docs/DESIGN.md), [docs/PROTOCOL.md](docs/PROTOCOL.md) |
| (an LLM) find everything quickly | [llms.txt](llms.txt) |

## In five steps

1. Fork or copy this repository into your account.
2. Create the environment `custom-github-mcp` with five secrets: `MCP_KEY`, `RUNNER_KEY`, `MCP_GH_PAT`,
   `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` ([SETUP.md](docs/SETUP.md) step 2 says how to make each).
3. Actions → **"ops: test + deploy Worker"** → Run workflow.
4. Your server is `https://github-mcp.<your-cloudflare-subdomain>.workers.dev/mcp`. Clients send the header
   `Authorization` with the value `Bearer`, one space, and one of your `MCP_KEY` keys.
5. Call `wake_runner`, then any tool. The first call after a sleep takes 1–2 minutes; an answer starting with
   `RUNNER_STARTING` means "repeat the same call in about a minute".

## What keeps it safe

- Clients use your own random keys, never the GitHub token. Each key is one **connection** with its own level
  (`read-only` / `read-write` / `full`), repositories, branches, protected paths and calls-per-minute limit; new keys
  start read-only. An optional admin page (off by default) edits them.
- This repo's tools only touch owners listed in `ALLOWED_OWNERS` (default: you) and never write `.git/` or paths with
  `..`. Workflow files (`.github/workflows/`) are off for every connection unless you turn them on for it on the admin
  page (all repositories it may write, or a list) - for our tools and for the official ones called through this server.
- Every call can be written to an audit log in a private repository you name.
- Nothing deployment-specific is in the code; no address, name or secret is printed in the public run logs.

## Limits worth knowing

- GitHub: 100 MB per file; 5,000 API calls per hour **per GitHub account** (all tokens of one account share it).
- Cloudflare free plan: 100,000 Worker requests per day.
- A runner job lives at most 345 minutes; uploads in progress (`upload_chunk`) are lost when it stops.
- More: [USAGE.md](docs/USAGE.md) "Limits", [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Repository map

| Path | What |
|---|---|
| `worker/` | the Cloudflare Worker (front door: keys, permissions, wake-up, listing) and its tests |
| `runner/` | the runner: `server.mjs` (entry), `aggregator.mjs` (official server + hosted bridge), one module per tool group, tests, live end-to-end suites (`e2e-*.mjs`) |
| `scripts/` | small helpers used by the workflows; `gen-tools-doc.mjs` writes `docs/TOOLS.md`; `gen-commands-doc.mjs` writes `docs/commands/` (per-command reference) and `snapshot-official-tools.mjs` refreshes its official-tool snapshot |
| `.github/workflows/` | deploy, the on-demand runner, live tests, admin page on/off, settings, backups, housekeeping (full list: [WORKFLOWS.md](docs/WORKFLOWS.md)) |
| `docs/` | everything above |

## License

[MIT](LICENSE). The official GitHub MCP server that the runner starts is a separate project under its own license.
Third-party material and attributions: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
