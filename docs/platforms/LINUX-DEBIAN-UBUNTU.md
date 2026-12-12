# Linux: Ubuntu, Debian and derivatives (x64 and ARM64)

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: install, connect and keep running the server on Ubuntu / Debian. All systems: [README.md](README.md).

## 1. Install

```sh
sudo apt update && sudo apt install -y git
node --version
```

The distribution's own `nodejs` package is often **older than 20** (check with `apt-cache policy nodejs`). If it is,
install Node 20+ another way: the official binaries from nodejs.org, a version manager (nvm, fnm), or a vendor apt
repository. `gh`: cli.github.com lists its apt repository (only for `gh_run`).

Get the repository: `git clone https://github.com/<owner>/github-mcp ~/github-mcp`.

## 2. Connect a desktop client (local mode)

Use the full path from `which node` (desktop apps may not see your shell's PATH, especially with nvm):

```json
{
  "mcpServers": {
    "github-custom": {
      "command": "/usr/bin/node",
      "args": ["/home/<you>/github-mcp/runner/local.mjs"],
      "env": { "MCP_GH_PAT": "github_pat_..." }
    }
  }
}
```

Where it goes: VS Code `.vscode/mcp.json` (its own format, see [LOCAL.md](../LOCAL.md#client-settings)), Cursor
`~/.cursor/mcp.json`, Claude Desktop for Linux (beta) via Settings -> Developer -> Edit Config.

Check: ask the client to call `server_info`.

## 3. Serve other machines (HTTP mode, optional)

```sh
export MCP_GH_PAT=github_pat_...
export MCP_KEY=$(openssl rand -hex 24)
export MCP_HTTP_PORT=8080
node runner/local.mjs
```

**Keep it running:** the systemd unit in [HOSTING.md](../HOSTING.md#keep-it-running). In short:

```sh
sudo useradd --system --home /opt/github-mcp --shell /usr/sbin/nologin github-mcp
sudo git clone https://github.com/<owner>/github-mcp /opt/github-mcp && sudo chown -R github-mcp: /opt/github-mcp
sudo install -m 600 /dev/null /etc/github-mcp.env    # then add MCP_GH_PAT=, MCP_KEY=, MCP_HTTP_PORT=8080
# write /etc/systemd/system/github-mcp.service as in HOSTING.md, then:
sudo systemctl daemon-reload && sudo systemctl enable --now github-mcp
journalctl -u github-mcp -f
```

`ExecStart` must point at a Node the service user can run: nvm installs live in a home folder, so use a system-wide
Node for the service.

HTTPS in front: Caddy or nginx, [HOSTING.md](../HOSTING.md#put-https-in-front). With `ufw`, open only 443
(`sudo ufw allow 443/tcp`), never 8080.

## Known quirks

- **Old Node from apt** is the most common start-up failure.
- **Scratch space:** uploads and git sessions live under the system temp folder by default. If `/tmp` is a small
  tmpfs, set `MCP_SCRATCH_DIR` / `UPLOAD_DIR` to a folder on disk ([LOCAL.md](../LOCAL.md)).
- **ARM64** (Raspberry Pi 4/5 with a 64-bit OS, cloud ARM servers): same steps; Node publishes ARM64 builds.

## Tested on

Full test suite + local-mode end-to-end check (stdio + HTTP), Node 20 and 22, weekly in `platform-e2e.yml`. Last
result PASS on 2026-12-08:

- Ubuntu 24.04 x64 (`ubuntu-24.04`);
- Ubuntu 24.04 ARM64 (`ubuntu-24.04-arm`).

Also on every runner / Worker change: `local-mode.yml` on `ubuntu-latest` (full test suite + local-mode tests and a
start-up smoke test; not the end-to-end check).

The hosted mode (Worker + Actions runner) also runs on Ubuntu. Not tested by CI: the systemd unit. See
[the platform report](../research/PLATFORM-E2E-2026-12-08.md).
