# Quick start: clone, set up and run

When admin is enabled, `/admin` opens classic by default. Try `/admin/next` with the same login. To opt in, review and save `ADMIN_UI=new` in Server settings. `/admin/classic` stays available. See [bookmarks and switching back](ADMIN.md#default-admin-page).

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: the shortest way from "I just cloned this" to "my AI client calls GitHub through it", sorted
by how much you want to set up. Each level links to the full guide; nothing here replaces them.

## 1. Pick a way to run it

| Way | Good for | You need | Time | Full guide |
|---|---|---|---|---|
| **A. Local (stdio)** | one desktop client: Claude Desktop, VS Code + Copilot, Cursor, Windsurf, Zed, Cline, Gemini CLI ... | Node.js 20+, a GitHub token | ~5 min | [LOCAL.md](LOCAL.md) |
| **B. Self-hosted (HTTP)** | your own VPS / home server / container, several clients | Node.js 20+, a GitHub token, an HTTPS proxy | ~15 min | [HOSTING.md](HOSTING.md) |
| **C. Hosted (free: Cloudflare Worker + GitHub Actions)** | web chat apps (ChatGPT, Claude.ai, Copilot Studio, Gemini, Grok, Le Chat, Perplexity), many agents, no machine to keep on | a GitHub account, a free Cloudflare account | ~20 min, no command line | [SETUP.md](SETUP.md) |

Not sure? Web chat apps can only reach a public HTTPS address, so they need **C** (or **B** behind HTTPS). A desktop
client on your own computer is fastest with **A**. Which client works with which way: [CLIENTS.md](CLIENTS.md).
Per-OS steps (installing Node, where config files live): [platforms/](platforms/README.md).

## 2. Level 1 - just run it

### A. Local

```sh
git clone https://github.com/<owner>/github-mcp     # or Code -> Download ZIP; no npm install needed
```

Add a stdio server to your client: command `node`, argument `/path/to/github-mcp/runner/local.mjs`, environment
variable `MCP_GH_PAT` = your GitHub token (ready-made JSON for Claude Desktop, Cursor and VS Code in
[LOCAL.md](LOCAL.md#client-settings)). Restart the client and ask it to call **`server_info`**: you should see
`"mode": "local"`.

### B. Self-hosted HTTP

```sh
export MCP_GH_PAT=github_pat_...
export MCP_KEY=$(openssl rand -hex 24)     # the key your clients will send
export MCP_HTTP_PORT=8080
node runner/local.mjs                      # -> ready on http://127.0.0.1:8080/mcp
```

Check `curl http://127.0.0.1:8080/health`, put HTTPS in front and keep it running as a service:
[HOSTING.md](HOSTING.md).

### C. Hosted

1. **Use this template** (or fork) to get your own copy.
2. Settings -> Environments -> new environment **`custom-github-mcp`** with five secrets: `MCP_KEY`, `RUNNER_KEY`,
   `MCP_GH_PAT`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (how to make each: [SETUP.md](SETUP.md#2-create-the-five-secrets)).
3. Actions -> **"ops: test + deploy Worker"** -> Run workflow.
4. Your address: `https://github-mcp.<your-cloudflare-subdomain>.workers.dev/mcp`; clients send
   `Authorization: Bearer <MCP_KEY>`.
5. Call `wake_runner`, then any tool. The first call after a sleep takes 1-2 minutes; `RUNNER_STARTING` means "repeat
   the same call in about a minute".

That is a complete, working server. Everything below is optional.

## 3. Level 2 - recommended extras (hosted, ~15 more minutes)

| Extra | Why | Where |
|---|---|---|
| `ALLOWED_OWNERS` variable | let the custom tools write to more accounts / organisations than yours | [SETUP.md](SETUP.md#3-optional-repository-variables) |
| One key per client + permission levels | each key is its own connection: `read-only` / `read-write` / `full`, repos, branches, protected paths, calls per minute (new keys start read-only) | [PERMISSIONS.md](PERMISSIONS.md), [OWNER-SETUP.md](OWNER-SETUP.md#5-connection-permissions) |
| Admin page | edit connections, tokens and settings in a browser; status, hand-over, emergency stop (off by default) | [OWNER-SETUP.md](OWNER-SETUP.md#1-admin-page-master-password--secret-admin_master_password), [ADMIN.md](ADMIN.md) |
| Audit log | one line per call in a private repo you name (never file contents) + a Usage page | [OWNER-SETUP.md](OWNER-SETUP.md#2-private-repos-for-the-passcode-and-the-audit-log--secrets-audit_log_repo-and-config_repo) |
| Reserve GitHub App | its own API budget when your token's 5,000 calls/hour run low (~5 min) | [OWNER-SETUP.md](OWNER-SETUP.md#github-app-as-reserve-token-about-5-minutes-one-account-is-enough) |
| Sign-in for web chat apps (OAuth) | ChatGPT / Claude.ai connectors that can't send a header | [AUTH.md](AUTH.md) |
| Agent rules | paste-ready instructions so agents use the tools well | [AGENT-INSTRUCTIONS.md](AGENT-INSTRUCTIONS.md) |
| End-to-end check | Actions -> **"dev: test - end-to-end"** expects `"result": "PASS"` (writes only to branch `e2e-test`) | [SETUP.md](SETUP.md#6-check-it-end-to-end-optional) |

Local / self-hosted: the same settings exist as environment variables (audit log to a file or repo, allowed owners,
toolsets) - [LOCAL.md](LOCAL.md#settings-environment-variables-all-optional).

## 4. Level 3 - full customisation

Everything is a GitHub secret or variable (hosted) or an environment variable (local / HTTP); nothing
deployment-specific is in the code, so a copy works unchanged and you never need to edit code to configure it.

| Area | What you can change | Where |
|---|---|---|
| Which tools clients see | listing modes (short core list + one `github` tool for everything else, or everything), official toolsets (`REMOTE_TOOLSETS`) | [USAGE.md](USAGE.md), [LOCAL.md](LOCAL.md) |
| Limits and safety | call queue, one write per branch at a time, reply size, unknown-argument check, GraphQL writes, force pushes, workflow-file writes per connection | [OWNER-SETUP.md](OWNER-SETUP.md#3-optional-variables), [ADMIN.md](ADMIN.md) |
| Runner | lifetime and hand-over, memory guard, Quick Tunnel or named tunnel | [OWNER-SETUP.md](OWNER-SETUP.md#runner-tunnel-quick-tunnel-or-named-tunnel-optional-104) |
| Tokens | extra tokens from other accounts chosen per repo; a public "connect" App for other people's repos | [OWNER-SETUP.md](OWNER-SETUP.md#extra-github-tokens-optional-131), [OWNER-SETUP.md](OWNER-SETUP.md#connect-app-other-accounts-repositories-without-their-pat-optional-187) |
| Where files go | audit log, usage summaries, kept job logs, download target - each one setting, switchable any time | [OWNER-SETUP.md](OWNER-SETUP.md#audit-log-github-repo-local-file-or-off--and-where-files-go) |
| Commit signing | bot commits unsigned by default; opt in per call | [COMMIT-SIGNING.md](COMMIT-SIGNING.md) |
| Running programs | `run_command` on your own machine only (off by default) | [LOCAL.md](LOCAL.md#running-programs-run_command-off-by-default) |
| Protocol details | MCP versions, forms, resources, prompts | [PROTOCOL.md](PROTOCOL.md), [DESIGN.md](DESIGN.md) |

## 5. Keeping it up to date

- **Hosted:** pull the newest code from the original repository into your copy; the deploy workflow redeploys by
  itself, and the runner always starts from the latest `main`.
- **Local / HTTP:** `git pull`, then restart the client (stdio) or the service (HTTP).
- Something wrong? [TROUBLESHOOTING.md](TROUBLESHOOTING.md) (symptom -> cause -> fix).
