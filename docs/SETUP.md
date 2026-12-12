# Setting up your own copy

> Last reviewed: 2026-12-12 (full re-check against the live system).

**What this file is for:** the required steps to run your own copy (about 20 minutes, no command line). Optional
extras come after, in [OWNER-SETUP.md](OWNER-SETUP.md).

Everything deployment-specific comes from your own GitHub repository, secrets and Cloudflare account. Nothing in the
code names a particular user, repository or Worker address, so a copy works unchanged.

You need: a GitHub account, a free Cloudflare account (no domain needed).

## 1. Copy the repository

Use **"Use this template"** (or fork / clone and push) to create your own repository. Any name works.
Keep it public if you want free GitHub Actions minutes without limits; private works too (uses your Actions minutes).

## 2. Create the five secrets

Your repo -> Settings -> Environments -> **New environment** -> name it exactly **`custom-github-mcp`** ->
Deployment branches: `main` only. Add these secrets to that environment:

| Secret | How to make it |
|---|---|
| `MCP_KEY` | a long random string (40+ characters, e.g. a password generator). Clients send it as `Authorization: Bearer <MCP_KEY>`. Several keys: separate them with commas (each 16+ characters). |
| `RUNNER_KEY` | another long random string (only the Worker and the runner use it) |
| `MCP_GH_PAT` | a fine-grained GitHub token, see [PERMISSIONS.md](PERMISSIONS.md). It must include this repository (Actions: read and write). |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard -> Ctrl+K (or Cmd+K) -> "Copy account ID" |
| `CLOUDFLARE_API_TOKEN` | Cloudflare -> My Profile -> API Tokens -> Create Token -> template **"Edit Cloudflare Workers"** -> Account Resources: your account, Zone Resources: All zones -> Create |

GitHub refuses secret names starting with `GITHUB_`, which is why the token is `MCP_GH_PAT`.

## 3. Optional repository variables

Settings -> Secrets and variables -> Actions -> Variables:

| Variable | Default when not set |
|---|---|
| `ALLOWED_OWNERS` | the owner of this repository. Users / organizations (comma separated) whose repos the custom binary tools may write to. |

All other optional variables and secrets are listed in [OWNER-SETUP.md](OWNER-SETUP.md) section 3.

Optional secret (same environment `custom-github-mcp`): `WORKER_URL`, only if you put the Worker on your own
domain; otherwise the address is looked up from Cloudflare. It is a secret, not a variable, so it never shows in
the public run logs.

## 4. Deploy

Actions -> **"ops: test + deploy Worker"** -> Run workflow. It runs the tests, creates the KV
namespace `custom-github-mcp-state`, deploys the Worker and uploads its secrets. It stops early and names any of the five
secrets that is missing. It also runs by itself on every push to `main` that changes `worker/`, `runner/`, `scripts/`
or the deploy workflow itself.

## 5. Your server address

`https://github-mcp.<your-account-subdomain>.workers.dev/mcp`
(Cloudflare dashboard -> Workers & Pages -> `github-mcp` shows it.) Connect clients as in [USAGE.md](USAGE.md).

## 6. Check it end to end (optional)

Actions -> **"dev: test - end-to-end"** -> Run workflow. It acts as a real client: wakes the runner,
writes and reads binary files on branch `e2e-test` only, checks the guards and a hosted-only tool. The result is in the
run summary (and in `e2e/result.json` on branch `e2e-test`). Expect `"result": "PASS"`.

## If a step fails

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) ("Deploying" and "Waking up"). Optional extras (admin page, audit log,
per-connection permissions, settings): [OWNER-SETUP.md](OWNER-SETUP.md). Rules for the agents that will use it:
[AGENT-INSTRUCTIONS.md](AGENT-INSTRUCTIONS.md).

## Updating

Pull the newest code from the original repository into yours; the deploy workflow redeploys by itself.
