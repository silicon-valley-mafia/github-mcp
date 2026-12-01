# Owner setup — steps only the owner can do

These steps set values that no agent should choose or ever see. Do them in your own copy (fork / template) of this
repo. Nothing here contains real names, addresses or secrets.

**Where:** your repo → Settings → **Environments → `custom-github-mcp`** for secrets (next to `MCP_KEY`,
`RUNNER_KEY`, `MCP_GH_PAT`, …), and Settings → Secrets and variables → Actions → **Variables** for variables.
After changing a secret or variable, re-run **"custom GitHub MCP - test and deploy Worker"** (Actions → Run workflow)
so the Worker picks it up.

## 1. Admin page master password — secret `ADMIN_MASTER_PASSWORD`
- Choose a strong password (5+ random words) and keep it in a password manager.
- The deploy workflow stores it as an encrypted Worker secret; it is never printed or returned by any route.
- Change: update the secret, re-run deploy. Remove the secret to remove it from the Worker.

## 2. Private repo for the passcode and the audit log — secret `AUDIT_LOG_REPO`
- Value: `owner/repo` of a **private** repository. The name is never written in any file or log, so you can switch
  repos by changing the secret.
- Two uses:
  1. **"admin page - ENABLE"** writes the one-time passcode to `admin/PASSCODE.md` there (this repo is public: run
     logs and summaries are readable by others, so the passcode is never shown in the run). **"admin page - DISABLE"**
     deletes the file.
  2. The **audit log**: one JSON line per tool call, appended every 30 s while the runner is up, to
     `github-mcp-audit/<YYYY-MM>/<YYYY-MM-DD>.jsonl` (folder: variable `AUDIT_LOG_DIR`; branch: default branch, or
     variable `AUDIT_LOG_BRANCH`).
- **Same account as the server token:** `MCP_GH_PAT` needs **Contents: Read and write** on that repo. Nothing else to do.
- **Another account (or an organization):** also add the secret **`AUDIT_LOG_TOKEN`** — a fine-grained token created
  *by that account*, resource owner = that account, **Only select repositories → the log repo**, permission
  **Contents: Read and write** (nothing else). The passcode file and the audit log are then written with this token
  only; `MCP_GH_PAT` never touches the log repo, and `ALLOWED_OWNERS` does not need to include that account (agents
  still cannot reach it through the tools).
  Why a separate token: a fine-grained token can only reach repos of its own resource owner, so `MCP_GH_PAT` cannot
  write to another person's repo even if you are a collaborator there.

## 3. Optional variables
| Variable | Values | Effect |
|---|---|---|
| `ADMIN_LOGIN_MODE` | `both` (default) / `either` | `both`: passcode **and** master password. `either`: one of them. Also changeable on the admin page (weakening asks for both once). |
| `DEFAULT_TIER` | `read-only` (default) / `read-write` / `full` | Level of a client key that has no settings yet. |
| `PROFILES` | `on` (default) / `off` | `off` = emergency switch: no per-connection limits at all (every key acts as full). |
| `AUDIT` | `on` (default) / `off` | `off` = the Worker sends no audit events. |

Runner defaults (change them by adding env entries to the "Serve" step of `.github/workflows/runner.yml`):
`AUDIT_LOG_DIR` = `github-mcp-audit`, `AUDIT_LOG_BRANCH` = the repo's default branch, `AUDIT_FLUSH_MS` = `30000`.

## 4. Turning the admin page on and off
- **On:** Actions → **"admin page - ENABLE"** → Run workflow. Read the passcode from `admin/PASSCODE.md` in your
  private repo, then open `<your worker address>/admin` (address: Cloudflare dashboard → Workers & Pages).
  Each ENABLE run makes a new passcode and ends all open admin sessions.
- **Off:** Actions → **"admin page - DISABLE"**. `/admin` answers 404, sessions end, the passcode file is deleted.
  Permissions you set stay as they are.
- **Auto-off timer:** set on the admin page; default is none (on until DISABLE runs).
- Safety: 5 wrong logins lock the login for 15 minutes; a session lasts 60 minutes.

## 5. Connection permissions
- Each client key in `MCP_KEY` is one **connection**, shown by a 16-character id (first 16 hex characters of the
  SHA-256 of the key; compute it yourself with `printf %s "<key>" | sha256sum | cut -c1-16`). The key itself is never shown.
- Keys that existed when this feature shipped were set to **full** once, so nothing broke. **Keys added later start at
  `DEFAULT_TIER` (read-only).**
- Per connection: level (`read-only` / `read-write` / `full` — full adds delete, merge and other destructive actions),
  on/off, calls per minute, repositories (`owner/repo`, `*` wildcards), write branches, protected paths, allowed tools,
  denied tools, expiry date, label.
- Two ways to set them (same store):
  - **Admin page** (section 4) — changes apply on the next call.
  - **Config secret `PROFILES_CONFIG`** — JSON applied on every deploy; listed connections are replaced, others are
    left alone. Example:
    ```json
    { "connections": {
        "0123456789abcdef": { "label": "chat agent", "tier": "read-write", "repos": ["my-org/*"], "deny_paths": [".github/*"] },
        "fedcba9876543210": { "label": "ci bot", "tier": "read-only", "calls_per_minute": 30 } } }
    ```
- A refused call answers `PERMISSION_DENIED (<code>, connection <id>): <reason>. Nothing was read or changed.` and
  names the setting to change. Too many calls answer `RATE_LIMITED`.
