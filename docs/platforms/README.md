# Platform guides

Step-by-step setup for each operating system. Every guide covers: installing Node, getting this repository, connecting
a desktop MCP client (local mode, [LOCAL.md](../LOCAL.md)), serving other machines (HTTP mode,
[HOSTING.md](../HOSTING.md)), keeping it running, and the known quirks of that system.

## Which guide?

| You have | Use | Runs as |
|---|---|---|
| Windows 10 / 11 (x64 or ARM) | [WINDOWS.md](WINDOWS.md) | local (stdio) for Claude Desktop, VS Code, Cursor ...; HTTP via Task Scheduler |
| macOS (Apple Silicon or Intel) | [MACOS.md](MACOS.md) | local (stdio); HTTP via launchd |
| Ubuntu, Debian, Mint, Pop!_OS ... | [LINUX-DEBIAN-UBUNTU.md](LINUX-DEBIAN-UBUNTU.md) | local (stdio); HTTP via systemd |
| RHEL, Rocky, AlmaLinux, CentOS Stream, Fedora | [LINUX-RHEL.md](LINUX-RHEL.md) | local (stdio); HTTP via systemd (+ SELinux / firewalld notes) |
| Any machine with Docker or Podman | [HOSTING.md -> Keep it running](../HOSTING.md#keep-it-running) | HTTP in a container |
| No machine at all (free cloud) | [SETUP.md](../SETUP.md) | hosted: Cloudflare Worker + GitHub Actions runner |
| A web chat app (ChatGPT, Claude.ai, Gemini ...) | [SETUP.md](../SETUP.md) + [AUTH.md](../AUTH.md), or HTTP mode behind HTTPS | needs a public `https://` address |

## Same on every system

- **Node.js 20 or newer.** No `npm install`: local mode uses only Node's built-in modules.
- **A GitHub token** (fine-grained recommended). Its rights are the upper limit of what the tools can do.
- **`git` and `gh`** only for the `git_*` tools and `gh_run`.
- Check any setup with the `server_info` tool: `"mode": "local"`, your account under `allowed_owners`.

## Testing your setup

`scripts/e2e-local.mjs` starts the server the way a client does (stdio) and the way a self-hosted server does (HTTP on
127.0.0.1, random port), then checks the replies: start-up, tool list, `server_info`, owner guard, bad input, Unicode,
HTTP key / Origin refusals, clean shutdown. Run it in the repository folder:

```sh
node scripts/e2e-local.mjs                                                   # offline checks, no token needed
MCP_GH_PAT=<token> E2E_READ_REPO=<owner>/<repo> node scripts/e2e-local.mjs   # + live read-only calls
```

It prints `PASS` / `FAIL` / `SKIP` per check and exits 1 if anything failed. It never writes to GitHub.

## Tested on

The test suite and `scripts/e2e-local.mjs` run on every change on Linux, macOS and Windows with Node 20 and 22
([`local-mode.yml`](../../.github/workflows/local-mode.yml)). A wider matrix (Windows ARM, Windows Server 2022 / 2025,
macOS Intel + Apple Silicon, Linux ARM, RHEL-family containers) is being added; its results will be listed here.
