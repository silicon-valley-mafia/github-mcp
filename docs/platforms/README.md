# Platform guides

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this folder is for: one setup guide per operating system, plus what CI tests on each.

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

Two workflows test local mode:

- [`local-mode.yml`](../../.github/workflows/local-mode.yml) ("dev: test - local mode (Linux / macOS / Windows)"): on
  every pull request and push to `main` that touches `runner/`, `worker/`, `scripts/git-devnull-probe.mjs`,
  `.gitattributes` or the workflow itself, and by hand. On `ubuntu-latest`, `macos-latest` (Apple Silicon) and
  `windows-latest`, Node 20 and 22, it runs the local-mode tests, the git `/dev/null` probe, a start-up smoke test
  (`server_info` over stdio, no real token) and the full test suite. It does **not** run `scripts/e2e-local.mjs`.
- [`platform-e2e.yml`](../../.github/workflows/platform-e2e.yml) ("dev: test - platform e2e (#149)"; #149 = the
  platform test TODO): weekly (Monday 02:17 UTC), on pull requests that touch the workflow, `scripts/e2e-local.mjs` or
  `scripts/cf-vpc.sh`, and by hand. Every job runs the full test suite (978 tests on 2026-12-08) and
  `scripts/e2e-local.mjs` (28 checks on 2026-12-08: stdio + localhost HTTP, live read-only calls with the job's own
  token). Platforms:

| Platform | Arch | Node | Last result |
|---|---|---|---|
| Ubuntu 24.04 | x64, arm64 | 20, 22 | PASS 2026-12-08 |
| Windows Server 2025, 2022 | x64 | 20, 22 | PASS 2026-12-08 |
| Windows 11 | arm64 | 20, 22 | PASS 2026-12-08 |
| macOS 15, 26 | Apple Silicon | 20, 22 | PASS 2026-12-08 |
| macOS 15, 26 | Intel x64 | 20, 22 | PASS 2026-12-08 |
| RHEL 9 / 8 (UBI), Rocky 9, Alma 9, Fedora, CentOS Stream 9 / 10 | x64 container on Ubuntu 24.04 | from `dnf` (stream 22; 20 on RHEL 8; distribution default on Fedora and CentOS Stream 10) | PASS 2026-12-08 |

Host jobs also re-run the local/path tests from a folder whose path has spaces and Unicode in it. Full report:
[`docs/research/PLATFORM-E2E-2026-12-08.md`](../research/PLATFORM-E2E-2026-12-08.md).

**Not tested by CI:** Task Scheduler / launchd / systemd units, SELinux and firewalld, and the MS Store build of a client.
The steps for those in each guide are guidance, not tested steps. The hosted mode (Worker + Actions runner) is tested on
Ubuntu runners only - by design: its runner is a GitHub-hosted job (`runner.yml`, `ubuntu-latest`), so your own
computer's system never matters there, and macOS / Windows runners would cost 10x / 2x the Actions minutes. The
runner's code itself (`runner/*.mjs`) is the same code the local mode runs, and that is tested on Windows, macOS and
Ubuntu (Node 20 and 22) by "dev: test - local mode (Linux / macOS / Windows)" (`local-mode.yml`). The container images (`Dockerfile`, `FROM node:22-slim`, and `Dockerfile.ubi9`, `FROM ubi9/nodejs-22-minimal`) are
tested by "dev: test - container image" (`container.yml`, both images, same checks), not on these platforms.
