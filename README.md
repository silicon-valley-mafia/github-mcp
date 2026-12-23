# custom GitHub MCP

Connect an MCP client to GitHub for repository reads, issues, pull requests, exact file transfers and git operations. The [generated tool reference](docs/TOOLS.md) lists the server's own tools alongside its Worker tools. Availability depends on your connection and GitHub permissions.

Choose [local stdio](docs/LOCAL.md), [self-hosted HTTP](docs/HOSTING.md) or [hosted setup](docs/SETUP.md). The hosted option uses an on-demand GitHub Actions runner behind a Cloudflare Worker. It stops after 15 idle minutes by default. Check [costs and limits](docs/COSTS.md), especially for private repositories.

The hosted request path ([glossary](docs/GLOSSARY.md)):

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
| choose a tool, retry safely or finish a large transfer | [Tool chooser](docs/TOOL-CHOOSER.md) · [Retry safety](docs/TOOL-CHOOSER.md#retry-safety) |
| choose local, self-hosted or hosted mode | **[docs/QUICKSTART.md](docs/QUICKSTART.md)** |
| run your own copy (about 20 minutes, no command line) | [docs/SETUP.md](docs/SETUP.md), then [docs/OWNER-SETUP.md](docs/OWNER-SETUP.md) for the optional extras |
| connect a client and use the tools | [Connect a client](docs/CONNECT.md) · [Usage](docs/USAGE.md) |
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

<a id="in-five-steps"></a>
## Getting started

Follow [Hosted setup](docs/SETUP.md) for the fork, credentials, deployment and first permission check. Then [connect a client](docs/CONNECT.md). For other deployment options, see [Quick start](docs/QUICKSTART.md).

## What keeps it safe

- **On a fresh deployment, every key in `MCP_KEY` at the first profile load is saved as `full`.** Keep those keys private. [Lower the seeded profile or add a second key after initialization](docs/SETUP.md#6-check-access-before-sharing-a-key). Only keys without a saved tier inherit `DEFAULT_TIER` (`read-only` by default).
- Clients use separate random keys, never the GitHub token. Each connection has its own tier, repositories, branches, protected paths and calls-per-minute limit. The optional admin page is off by default.
- This repo's tools only touch owners listed in `ALLOWED_OWNERS` (default: you) and never write `.git/` or paths with
  `..`. Workflow files (`.github/workflows/`) are off for every connection unless you turn them on for it on the admin
  page (all repositories it may write, or a list) - for our tools and for the official ones called through this server.
- Every call can be written to an audit log in a private repository you name.
- Nothing deployment-specific is in the code; no address, name or secret is printed in the public run logs.

## Limits worth knowing

- GitHub: 100 MB per file; 5,000 API calls per hour **per GitHub account** (all tokens of one account share it).
- [Costs and limits](docs/COSTS.md) covers Cloudflare quotas and Actions billing.
- A runner serves for at most 345 minutes (355-minute job timeout); uploads in progress (`upload_chunk`) are lost when it stops.
- More: [USAGE.md](docs/USAGE.md) "Limits", [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Repository map

| Path | What |
|---|---|
| `worker/` | the Cloudflare Worker (front door: keys, permissions, wake-up, listing) and its tests |
| `runner/` | the runner: `server.mjs` (entry), `aggregator.mjs` (official server + hosted bridge), one module per tool group, tests, live end-to-end suites (`e2e-*.mjs`) |
| `scripts/` | small helpers used by the workflows; `gen-tools-doc.mjs` writes `docs/TOOLS.md`; `gen-commands-doc.mjs` writes `docs/commands/` (per-command reference) and `snapshot-official-tools.mjs` refreshes its official-tool snapshot |
| `.github/workflows/` | deploy, the on-demand runner, live tests, admin page on/off, settings, backups, housekeeping (full list: [WORKFLOWS.md](docs/WORKFLOWS.md)) |
| `docs/` | everything above |

See the [changelog](CHANGELOG.md) for historical version notes and former section titles.

## License

[MIT](LICENSE). The official GitHub MCP server that the runner starts is a separate project under its own license.
Third-party material and attributions: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
