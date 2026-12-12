# Windows (10 / 11, x64 and ARM)

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: install, connect and keep running the server on Windows. All systems: [README.md](README.md).

## 1. Install

PowerShell (winget is built into current Windows 10 and 11):

```powershell
winget install OpenJS.NodeJS.LTS      # Node 20+ (x64 and ARM64 builds)
winget install Git.Git                # only for the git_* tools
winget install GitHub.cli             # only for gh_run
```

Open a **new** terminal afterwards, then check: `node --version` (v20 or newer).

Get the repository: `git clone https://github.com/<owner>/github-mcp C:\Users\<you>\github-mcp`, or "Code -> Download
ZIP" and extract it. Avoid folders synced by OneDrive if you can: sync can lock files the server writes.

## 2. Find the full path of node

Desktop apps do not always see the PATH of your terminal. Use the full path in client settings:

```powershell
where.exe node        # usually C:\Program Files\nodejs\node.exe
```

## 3. Connect a desktop client (local mode)

**Claude Desktop**: Settings -> Developer -> Edit Config. The file is `%APPDATA%\Claude\claude_desktop_config.json`.
Write every `\` in a path as `\\`:

```json
{
  "mcpServers": {
    "github-custom": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\<you>\\github-mcp\\runner\\local.mjs"],
      "env": { "MCP_GH_PAT": "github_pat_..." }
    }
  }
}
```

Quit Claude completely (tray icon -> Quit; closing the window is not enough) and open it again.

**Microsoft Store install of Claude Desktop:** it may read a second copy of the file under
`%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\Claude\`. If your edit seems to do nothing, check whether that
folder exists and put the `mcpServers` block there.

**VS Code, Cursor and others:** the same `command` / `args` / `env`, see [LOCAL.md](../LOCAL.md#client-settings).

Check: ask the client to call `server_info`.

## 4. Serve other machines (HTTP mode, optional)

PowerShell, for a test:

```powershell
$env:MCP_GH_PAT = "github_pat_..."
$env:MCP_KEY = -join ((1..48) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) })
$env:MCP_HTTP_PORT = "8080"
node runner\local.mjs
```

Then put HTTPS in front ([HOSTING.md](../HOSTING.md#put-https-in-front)); `cloudflared` and Tailscale both have
Windows builds.

**Keep it running:** create `C:\Users\<you>\github-mcp\start-mcp.cmd` (only your account should be able to read it):

```bat
@echo off
set MCP_GH_PAT=github_pat_...
set MCP_KEY=<your key>
set MCP_HTTP_PORT=8080
cd /d C:\Users\<you>\github-mcp
"C:\Program Files\nodejs\node.exe" runner\local.mjs >> mcp.log 2>&1
```

Task Scheduler -> Create Task -> Triggers: "At log on" (or "At startup" with "Run whether user is logged on or not")
-> Actions: start `start-mcp.cmd`. A service wrapper such as NSSM works too.

## Known quirks

- **Paths:** JSON needs `\\`; PowerShell and cmd take a single `\`. Forward slashes (`C:/Users/...`) also work in the
  `args` path.
- **Line endings:** the tools send and receive exact bytes, so Git's `core.autocrlf` setting does not change what they
  write. Files in your own checkout may have CRLF line endings.
- **Executable scripts:** Windows has no executable bit. `git_session_write` with `executable: true` records mode 100755
  in git's index, so scripts keep it on GitHub.
- **Stop signals:** Windows has no SIGTERM; stopping the task ends the process at once. Buffered audit lines (only with
  `AUDIT_SINK`) may be lost on a hard stop.
- **Windows on ARM:** use Node's ARM64 build (winget picks it); nothing else changes.

## Tested on

Full test suite + local-mode end-to-end check (stdio + HTTP), Node 20 and 22, weekly in `platform-e2e.yml`. Last
result PASS on 2026-12-08:

- Windows Server 2025 and 2022 (x64; `windows-2025`, `windows-2022`);
- Windows 11 ARM64 (`windows-11-arm`).

Also on every runner / Worker change: `local-mode.yml` on `windows-latest` (full test suite + local-mode tests and a
start-up smoke test; not the end-to-end check).

Also run from a folder path with spaces and Unicode characters. Not tested by CI: the Task Scheduler entry and the
MS Store client config path. See [the platform report](../research/PLATFORM-E2E-2026-12-08.md).
