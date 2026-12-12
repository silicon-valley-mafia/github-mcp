# macOS (Apple Silicon and Intel)

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: install, connect and keep running the server on a Mac. All systems: [README.md](README.md).

## 1. Install

With [Homebrew](https://brew.sh):

```sh
brew install node git gh      # git / gh only for the git_* tools and gh_run
node --version                # v20 or newer
```

Or the LTS installer from nodejs.org. Get the repository:
`git clone https://github.com/<owner>/github-mcp ~/github-mcp`.

## 2. Find the full path of node

Apps started from the Dock or Finder do **not** see your shell's PATH, so `"command": "node"` often fails with
"spawn node ENOENT". Use the full path:

```sh
which node     # Apple Silicon + Homebrew: /opt/homebrew/bin/node
               # Intel + Homebrew, or the nodejs.org installer: /usr/local/bin/node
```

With a version manager (nvm, fnm, asdf) the path contains the version and changes when you upgrade; point the client at
it again after an upgrade.

## 3. Connect a desktop client (local mode)

**Claude Desktop**: menu bar Claude -> Settings -> Developer -> Edit Config. The file is
`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "github-custom": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/<you>/github-mcp/runner/local.mjs"],
      "env": { "MCP_GH_PAT": "github_pat_..." }
    }
  }
}
```

Quit with Cmd+Q (closing the window is not enough) and open it again. Logs: `~/Library/Logs/Claude/mcp*.log`.

**VS Code, Cursor and others:** the same `command` / `args` / `env`, see [LOCAL.md](../LOCAL.md#client-settings).

Check: ask the client to call `server_info`.

## 4. Serve other machines (HTTP mode, optional)

```sh
export MCP_GH_PAT=github_pat_...
export MCP_KEY=$(openssl rand -hex 24)
export MCP_HTTP_PORT=8080
node runner/local.mjs
```

HTTPS in front: [HOSTING.md](../HOSTING.md#put-https-in-front) (`brew install caddy` or `cloudflared`, or Tailscale).

**Keep it running (launchd):** save as `~/Library/LaunchAgents/local.github-mcp.plist` and `chmod 600` it (it holds
the token). Replace `you` with your user name:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.github-mcp</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string><string>runner/local.mjs</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/you/github-mcp</string>
  <key>EnvironmentVariables</key><dict>
    <key>MCP_GH_PAT</key><string>github_pat_...</string>
    <key>MCP_KEY</key><string>your-key</string>
    <key>MCP_HTTP_PORT</key><string>8080</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/Users/you/github-mcp/mcp.log</string>
</dict></plist>
```

Start: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.github-mcp.plist`;
stop: `launchctl bootout gui/$(id -u)/local.github-mcp`.

## Known quirks

- **Full path to node** (above) is the most common cause of a server that never appears.
- **File names:** APFS is case-insensitive by default, GitHub is not. Two files whose names differ only in case
  (`README.md` / `readme.md`) cannot both exist in one folder on your disk; the API tools still handle them.
- **Unicode file names** may be stored in decomposed form (NFD) on macOS. Keep names ASCII if a repository is also
  used on Linux / Windows.
- **First HTTP start:** macOS may ask whether "node" may accept incoming connections. With the default
  `MCP_HTTP_HOST=127.0.0.1` nothing outside the machine can connect anyway.

## Tested on

Full test suite + local-mode end-to-end check (stdio + HTTP), Node 20 and 22, weekly in `platform-e2e.yml`. Last
result PASS on 2026-12-08:

- macOS 15 and 26 on Apple Silicon (`macos-15`, `macos-26`);
- macOS 15 and 26 on Intel x64 (`macos-15-intel`, `macos-26-intel`).

Also on every runner / Worker change: `local-mode.yml` on `macos-latest` (Apple Silicon; full test suite + local-mode
tests and a start-up smoke test; not the end-to-end check).

Also run from a folder path with spaces and Unicode characters. Not tested by CI: the launchd agent. See
[the platform report](../research/PLATFORM-E2E-2026-12-08.md).
