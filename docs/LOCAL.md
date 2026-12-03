# Local mode: run the server on your own computer

Local mode runs the same tools as the hosted runner, on your own Windows, macOS or Linux machine. It talks to your
MCP client over **stdin / stdout** (the "stdio" transport), so it needs **no Cloudflare Worker, no GitHub Actions runner,
no tunnel and no client key**. Use it with any client that can start a local MCP server: Claude Desktop (also on the
free plan), VS Code + GitHub Copilot, Cursor, Windsurf, Zed, Cline, Continue, Gemini CLI, LM Studio and others.

For web chat apps (ChatGPT, Claude.ai, Gemini, Grok, Le Chat, Perplexity, Copilot Studio) use the hosted server
instead: they can only reach a public HTTPS address ([SETUP.md](SETUP.md), [AUTH.md](AUTH.md)).

## What you need

- **Node.js 20 or newer** (`node --version`). No `npm install`: local mode uses Node's built-in modules only.
- **This repository** on your disk: `git clone https://github.com/<owner>/github-mcp` or "Code -> Download ZIP".
- **A GitHub token** (fine-grained or classic) with the rights you want the tools to have. The token's own rights are
  the only limit in local mode, so give it only the repositories and permissions you need.
- `git` and `gh` on your PATH **only** if you want the `git_*` tools and `gh_run`.

## Client settings

Replace the path with where you put the repository, and the token with yours. On Windows write the path with `\\`
(for example `C:\\Users\\me\\github-mcp\\runner\\local.mjs`).

**Claude Desktop**: Settings -> Developer -> Edit Config (`claude_desktop_config.json`), then restart Claude:

```json
{
  "mcpServers": {
    "github-custom": {
      "command": "node",
      "args": ["/path/to/github-mcp/runner/local.mjs"],
      "env": { "MCP_GH_PAT": "github_pat_..." }
    }
  }
}
```

**Cursor**: `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project): the same `mcpServers` block.

**VS Code**: `.vscode/mcp.json` (asks for the token once instead of storing it in the file):

```json
{
  "inputs": [{ "type": "promptString", "id": "gh_pat", "description": "GitHub token", "password": true }],
  "servers": {
    "github-custom": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/github-mcp/runner/local.mjs"],
      "env": { "MCP_GH_PAT": "${input:gh_pat}" }
    }
  }
}
```

**Other clients** (Gemini CLI, Windsurf, Zed, Cline, Continue, LM Studio ...): add a stdio server with command
`node`, argument `/path/to/github-mcp/runner/local.mjs` and the environment variable `MCP_GH_PAT`. Each client's
MCP settings page shows where that goes.

Check it works: ask the client to call **`server_info`**. You should see `"mode": "local"`, your account under
`allowed_owners`, and where files are kept under `storage`.

## Settings (environment variables, all optional)

| Variable | Default | What it does |
|---|---|---|
| `MCP_GH_PAT` | - | The GitHub token. `GITHUB_PERSONAL_ACCESS_TOKEN`, `GITHUB_TOKEN` and `GH_TOKEN` also work (first one set wins, in that order). |
| `ALLOWED_OWNERS` | the token's own account | Accounts / organisations the custom tools may touch, comma separated. |
| `REMOTE_MCP_URL` | GitHub's hosted MCP server | Where the **official** GitHub tools come from (same token). `off` = custom tools only. |
| `REMOTE_TOOLSETS` | `all,copilot,copilot_spaces,github_support_docs_search` | Which official toolsets to load, e.g. `repos,issues,pull_requests`. Fewer tools helps clients with a tool limit. |
| `GMS_URL` | - | Use a `github-mcp-server` you run yourself (http mode) for the official tools instead of the hosted one. |
| `AUDIT_SINK` | `off` (`repo` when `AUDIT_LOG_REPO` is set) | `off` = no audit log; `file` = JSON lines on this computer; `repo` = append to the private repo in `AUDIT_LOG_REPO`. |
| `AUDIT_FILE_DIR` | `<MCP_DATA_DIR>/audit` | Folder for `AUDIT_SINK=file` (one file per day). |
| `MCP_SCRATCH_DIR` | `/tmp` (Linux, macOS), `%TEMP%` (Windows) | Git sessions and other scratch files. |
| `UPLOAD_DIR` | `<scratch>/custom-mcp-uploads` | Where `upload_chunk` pieces wait. |
| `MCP_DATA_DIR` | `%LOCALAPPDATA%\github-mcp` (Windows), `~/Library/Application Support/github-mcp` (macOS), `$XDG_STATE_HOME/github-mcp` or `~/.local/state/github-mcp` (Linux) | Files that should survive a restart (the file audit log). |
| `QUEUE`, `OUTPUT_MAX_CHARS`, ... | as on the runner | The runner's other settings work the same ([OWNER-SETUP.md](OWNER-SETUP.md)). |

The audit log records who / what / where (tool, repository, branch, path, result, duration), never file contents.
Each line has `"conn": "local"`.

## How it differs from the hosted server

- **No Worker in front.** The Worker's per-connection profiles, read-only connections, write confirmations and
  the `github` / `github_call` entry tools do not exist locally. The custom tools still check `ALLOWED_OWNERS`;
  the official tools can do whatever the token allows.
- **No time limit.** The server runs until the client closes it; no hand-overs. Uploads and git sessions are kept
  until then (`server_info.lifecycle.mode` is `local`).
- **Logs go to stderr.** Most clients show them in their MCP log view. stdout carries only MCP messages.
- **Official tools unreachable?** (offline, proxy) The custom tools are still listed; the next tool list tries
  again.

## Tested on

Every change to `runner/` runs [`.github/workflows/local-mode.yml`](../.github/workflows/local-mode.yml) on Linux,
macOS and Windows with Node 20 and 22: the whole test suite (including the real-git tests), a start-up smoke test, and
a check that git accepts the runner's isolation settings (`GIT_CONFIG_GLOBAL=/dev/null`, `core.hooksPath=/dev/null`) on
that system. On Windows, `git_session_write` with `executable: true` records the mode in git's index (the Windows file
system has no executable bit), so scripts keep mode 100755 on GitHub.
