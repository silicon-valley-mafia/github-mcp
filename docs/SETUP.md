# Setting up your own copy

Deploy a hosted server in your GitHub repository and Cloudflare account. Allow about 20 minutes; no command line or custom domain is required. Review [Costs & limits](COSTS.md) and the [glossary](GLOSSARY.md) before starting.

## 1. Copy the repository

Choose **Fork → Create fork** on GitHub. Open **your fork**, check that `main` contains the expected code and review the workflows before granting them credentials. Open **Actions** and enable workflows in the fork when prompted. Check scheduled workflows individually before enabling them: some perform writes or cleanup.

## 2. Create the five secrets

**Start with one private setup key.** Every initial `MCP_KEY` entry will be seeded as `full` on first profile load. [Choose a read-only client key in step 6](#6-check-access-before-sharing-a-key) before sharing access.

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

### GitHub token checklist

Go to **GitHub account settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**. Select the resource owner and only the repositories needed, including the fork. Set an expiry and record the renewal date. Choose permissions for the work you intend to allow:

- [ ] **Metadata: Read** and **Actions: Read and write** on the fork for runner dispatch.
- [ ] **Contents: Read** to read files; **Read and write** for commits, branch changes and the optional write test.
- [ ] For collaboration, **Issues**, **Pull requests** and **Discussions**: Read and write only for the features that need writes.
- [ ] For security work, **Code scanning alerts**, **Dependabot alerts** and **Secret scanning alerts**: Read and write if needed; **Repository security advisories**: Read.
- [ ] Optional account permissions: **Gists**, **Starring**, **Projects**: Read and write as needed.
- [ ] Leave **Administration** and **Workflows** write access off unless specifically required. Workflow edits also need explicit connection permission.

Store the token only as `MCP_GH_PAT`. The [permission matrix](PERMISSIONS.md) explains individual tools. A client profile cannot extend the token's GitHub rights.

## 3. Optional repository variables

Settings -> Secrets and variables -> Actions -> Variables:

| Variable | Default when not set |
|---|---|
| `ALLOWED_OWNERS` | the owner of this repository. Users / organizations (comma separated) whose repos the custom binary tools may write to. |

Keep `PROFILES=on` and `DEFAULT_TIER=read-only` while setting up. See the [generated settings reference](ENV.md) and [optional setup](OWNER-SETUP.md).

Optional secret (same environment `custom-github-mcp`): `WORKER_URL`, only if you put the Worker on your own
domain; otherwise the address is looked up from Cloudflare. It is a secret, not a variable, so it never shows in
the public run logs.

## 4. Deploy

For the default address, open Cloudflare **Workers & Pages → Your subdomain** and confirm your account's [workers.dev subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). If the new account prompts you to register one, do so before deploying.

Actions -> **"ops: test + deploy Worker"** -> Run workflow. It runs the tests, creates the KV
namespace `custom-github-mcp-state`, deploys the Worker and uploads its secrets. It stops early and names any of the five
secrets that is missing. It also runs by itself on every push to `main` that changes `worker/`, `runner/`, `scripts/`
or the deploy workflow itself.

## 5. Your server address

`https://github-mcp.<your-account-subdomain>.workers.dev/mcp`
(Cloudflare dashboard → Workers & Pages → `github-mcp` shows the hostname.) Open `https://github-mcp.<your-account-subdomain>.workers.dev/health` without credentials. A sleeping runner is normal. Use `/mcp`, not `/health`, in your client.

## 6. Check access before sharing a key

**On a fresh deployment, every key in `MCP_KEY` when the Worker first loads profiles will be saved as `full`**, labelled `existing key (seeded)`. `DEFAULT_TIER=read-only` does not lower a saved tier. Keep the setup key private and choose one of these paths before connecting an agent:

- **With admin:** configure [the master password](OWNER-SETUP.md#1-admin-page-master-password--secret-admin_master_password) and [private passcode repository](OWNER-SETUP.md#2-private-repos-for-the-passcode-and-the-audit-log--secrets-audit_log_repo-and-config_repo). Run **ops: test + deploy Worker**, then **admin: turn admin page ON**. Open `admin/PASSCODE.md` in that private repository and sign in. In [Connections](ADMIN.md#connections), set the intended key to `read-only`, restrict its repositories, save and verify the saved profile.
- **Without admin:** keep `PROFILES=on` and `DEFAULT_TIER=read-only`. Use the setup key yourself in a trusted client to complete an authenticated `server_info` call. Visiting `/health` is not sufficient. **Only then** append a fresh second key to the `MCP_KEY` secret, separated by a comma, and run **ops: test + deploy Worker** again. The new key has no saved profile and inherits `DEFAULT_TIER`. Give the client only this second key, never the setup key or the full list.

Follow [Connect a client](CONNECT.md) with the restricted key and try a harmless read. If that read-only connection later needs writes, choose the appropriate scope:

- **One connection (preferred):** in Admin → Connections, set only that connection to `read-write`, restrict it to the intended repositories and save. This also handles a stored tier or an OAuth sign-in.
- **Default for all unconfigured keys:** set the repository variable `DEFAULT_TIER` to `read-write` and run **Actions → ops: apply Worker settings → Run workflow** on `main`. This does not replace explicit saved tiers. Set it back to `read-only` and run the same workflow to restore the narrower default.

Verify the intended operation with **Test a call** in admin. If a write is needed, use a disposable branch in an allowed repository. Do not give the client your GitHub PAT.

<a id="6-check-it-end-to-end-optional"></a>
## 7. Check it end to end (optional)

Actions -> **"dev: test - end-to-end"** -> Run workflow. It acts as a real client: wakes the runner,
writes and reads binary files on branch `e2e-test` only, checks the guards and a hosted-only tool. The result is in the
run summary (and in `e2e/result.json` on branch `e2e-test`). Expect `"result": "PASS"`.

## If a step fails

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) ("Deploying" and "Waking up"). Optional extras (admin page, audit log,
per-connection permissions, settings): [OWNER-SETUP.md](OWNER-SETUP.md). Rules for the agents that will use it:
[AGENT-INSTRUCTIONS.md](AGENT-INSTRUCTIONS.md).

## Updating

Open your fork on GitHub, select `main`, and choose **Sync fork → Update branch**. Review upstream changes before syncing, especially workflows. If GitHub reports conflicts, resolve them in a pull request rather than discarding local changes. Check **Actions** for a deployment when the paths in step 4 changed; otherwise run **ops: test + deploy Worker** manually if a deployment is needed. Verify `/health` and the commit returned by `server_info` on a fresh runner.
