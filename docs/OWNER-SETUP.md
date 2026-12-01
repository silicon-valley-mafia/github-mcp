# Owner setup — steps only the owner can do

These steps set values that no agent should choose or ever see. Do them in your own copy (fork / template) of this repo. Nothing here contains real names, addresses or secrets.

All secrets go in: **your repo → Settings → Secrets and variables → Actions**.

## 1. Admin page master password — secret `ADMIN_MASTER_PASSWORD`
- Choose a strong password (5+ random words) and store it in a password manager.
- Add it as a repository secret named `ADMIN_MASTER_PASSWORD`.
- The deploy workflow copies it to the Worker, which keeps only a hash. To change it: update the secret and re-run the deploy workflow.

## 2. Audit log destination — secret `AUDIT_LOG_REPO`
- Use a **private** repository for the per-call log (format `owner/repo`).
- Add it as a repository secret named `AUDIT_LOG_REPO`. The name is deliberately never written in any file, so you can switch repos by changing the secret and re-running the deploy workflow.
- The GitHub token the server uses (`MCP_GH_PAT`) must include that repo with **Contents: Read and write**.

## 3. Admin login mode — variable `ADMIN_LOGIN_MODE` (optional)
- `both` (default): the one-time passcode from the enable run **and** the master password are required.
- `either`: the passcode alone or the master password alone is enough.
- Set it as a repository **variable** (not a secret). It can also be changed on the admin page; weakening `both` → `either` asks for both once.

## 4. Turning the admin page on and off
- **On:** Actions → `admin-enable` → Run workflow. A one-time passcode is created (masked in logs, shown in the run summary). Open `<your worker address>/admin`.
- **Off:** Actions → `admin-disable` → Run workflow. `/admin` returns 404 and the passcode is revoked.
- **Auto-off timer:** set on the admin page; default is none (stays on until `admin-disable` runs).

## 5. Connection permissions (what the admin page manages)
- Every client key gets a permission level: `read-only`, `read-write` (create/update, no delete/merge/force) or `full`.
- **New keys start read-only.** Raise or lower any key at any time on the admin page or in the profiles config file.
- Limits per key: tool allow/deny, repositories, branches and paths it may write, calls per minute, expiry date, on/off.

> Status: sections 1–5 describe TODO #76 Part B, which is being built. Setting the secrets early is safe; they are unused until the feature ships.
