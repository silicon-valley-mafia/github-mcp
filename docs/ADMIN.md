# Admin page guide

**Active incident? Start with [the first 5 minutes](INCIDENT.md), then use the [operator runbooks](runbooks/README.md).**

This file explains the admin web page (`/admin`) of the Worker: what each section shows, what each button
does, and the JSON API behind it.

The admin page is the owner's control panel for this server. It covers:
- who may do what (connections);
- other accounts' tokens;
- which tools are listed;
- runner settings;
- named backups and restore from the private config repo;
- a status panel with alerts and emergency controls;
- a separate usage statistics page (`/admin/usage`).

This guide covers every section and the common tasks. Setup details (secrets, variables) are in
[OWNER-SETUP.md](OWNER-SETUP.md). The permission rules themselves are in [PERMISSIONS.md](PERMISSIONS.md).

Contents: [Default admin page](#default-admin-page) · [New admin page](#new-admin-page-adminnext-in-progress) ·
[Turning it on](#turning-it-on-and-off) · [Logging in](#logging-in) · [Rule sources](#rule-sources-preview) · [Status](#status) ·
[Emergency stop](#emergency-stop) · [Timed access](#timed-access) · [Usage](#usage) ·
[Connections](#connections) · [Extra GitHub tokens](#extra-github-tokens) · [Other accounts via the App](#other-accounts-via-the-app) · [Backups and restore](#backups-and-restore) · [Tools listed directly](#tools-listed-directly) ·
[Runner settings](#runner-settings) · [Auto-off timer](#auto-off-timer) · [Login mode](#login-mode) ·
[Recent admin events](#recent-admin-events) · [Common tasks](#common-tasks) · [For an AI agent](#for-an-ai-agent-api) ·
[App commands](#app-commands-full_app) · [Pages](#pages) · [Repos](#repos) ·
[PC fallback](#pc-actions-fallback) · [PC inbox](#pc-inbox-preview) ·
[Limits and safety](#limits-and-safety) · [Browser checks](#checking-the-page-in-a-real-browser-maintainers) ·
[Problems](#problems) · [Config import](#config-import-and-emergency-stop) · [Policy store](#policy-store)

## Default admin page

`ADMIN_UI` starts at `classic`. To preview without changing anyone's bookmarks, choose **Try the new admin page**. To opt in, choose **Make new the default**, review the change, then **Save default**. You can also choose `new` or `classic` on classic Server or new **More → Server settings** and select **Review default**. Cancel leaves the setting unchanged.

**Back to classic** opens `/admin/classic` without changing the default. **Make classic the default** switches back after review. Neither switch restarts the runner, ends the session or asks for a password. Both pages use the same `/admin/api/*` routes.

| Bookmark | `classic` (default) | `new` (302) | Always classic |
| --- | --- | --- | --- |
| `/admin` | Overview | `/admin/next/home` | `/admin/classic` |
| `/admin/overview` | Overview | `/admin/next/home` | `/admin/classic/overview` |
| `/admin/connections` | Connections | `/admin/next/agents` | `/admin/classic/connections` |
| `/admin/tokens` | Tokens | `/admin/next/access` | `/admin/classic/tokens` |
| `/admin/apps` | Apps | `/admin/next/access/apps` | `/admin/classic/apps` |
| `/admin/commands` | Commands | `/admin/next/commands` | `/admin/classic/commands` |
| `/admin/server` | Server | `/admin/next/more/server` | `/admin/classic/server` |
| `/admin/maintenance` | Maintenance | `/admin/next/more/backups` | `/admin/classic/maintenance` |
| `/admin/usage` | Usage | `/admin/next/more/usage` | `/admin/classic/usage` |
| `/admin/all` | All sections | `/admin/next/home` | `/admin/classic/all` |

Trailing slashes work too. Query strings are preserved. The GitHub App creation callback with code and state still finishes on classic Apps. Home replaces the combined view; find Sign-in, Checks and Events under More.

The settings record includes the date you switch to `new`. After 14 days Home shows “Classic page can be retired - you decide.” This is an in-page reminder only. Nothing is removed or switched automatically. Switching back ends the trial; a later opt-in starts a fresh 14 days.

## New admin page (/admin/next, in progress)

**More → Checks** shows each health suite and latest outcome. **Run all** offers one review and submits the same single-suite request as classic for each check. The existing 10-minute cooldown still applies per suite. Refresh reads results without starting workflows.

**More → Usage** uses the same rollup and charts as classic. Select rolling periods, all recorded data, or custom UTC dates; filter by connection, include test calls or compare a previous period. Expand charts or tap their marks for details. Export CSV or JSON for complete ranges. If the runner is asleep, only an explicit **Start runner** starts it. Cloudflare quota stays on Home.

**More → Events** lists weekly files, supports older years and pages of up to 50 events, and filters loaded entries without querying GitHub. Review archive configuration or write pending events through existing routes. If a write reply is lost, check its status rather than resending.

For historical settings use **Review settings history and restore** on Server settings. It preselects only Settings in Backups; preview the target snapshot before replacing settings. Individual runner repository-variable edits have no classic per-field history, so immediate **Undo** checks the current values and re-sends only the previous values for those rows.

**More → Server settings** (`/admin/next/more/server`) groups the settings reported by the server. Open a group to see each variable's help, default, units, range and whether `off` is allowed. Blank restores the default. `QUEUE_SHARE_MAX` accepts 1–100%, default 50%, and affects new admissions only. Review shows just the changed rows. Worker rows apply immediately, runner rows at the next runner start and workflow rows at the next run. Saving does not restart the runner. **Undo** checks that the saved variables still match before offering the reverse change. For older Worker settings, preview a settings-only restore in Backups.

The page also manages directly listed tools, repository targets, rollover and recovery when available, Cloudflare saver thresholds, code protection and emergency stop scope. Rotation is an explicit operation that requests handover, not a side effect of saving settings. `HOUSEKEEPING_BACKUP_REPO` stores housekeeping records and falls back to `LOG_KEEP_REPO`; it does not select the profiles repository. `SCHEDULE_WATCH_REPOS` watches missed schedules, not snapshot frequency. Deployment-only variables (`DEFAULT_TIER`, `PROFILES`, `AUDIT`, `TOOL_LISTING`, `RUNNER_LAYOUT`, `MCP_ALLOWED_ORIGINS`, `OAUTH`) still use Worker settings in GitHub.

**More → Sign-in** (`/admin/next/more/signin`) reviews login mode, the auto-off timer (1–525600 minutes, 0 removes it) and session length (5–480 minutes). Session in the header handles renewals and logout. Review OAuth access on the linked agent pages. The GitHub Apps panel manages user sign-in, signed-in accounts and renewal secrets. A blank client secret removes it. No saved secret is shown. Existing connections do not need to sign in again to view this page.

**More → Backups** (`/admin/next/more/backups`) shows the private configuration snapshot, named saves and recent versions. **Save now** creates a named backup and asks separately before overwriting. **Refresh list** starts the catalog workflow; **Reload** only reads the current catalog. Select parts, preview changes, check widening warnings, and review the restore before applying it. The page checks pending jobs every 20 seconds for up to 2 minutes. See [Backups and restore](#backups-and-restore) for limits and recovery details. Settings changes trigger snapshots; `CONFIG_REPO` and workflow scheduling are not editable through the admin API.

Each More page loads its own hashed script on first visit. The Commands console now shows a filtered refusal reason when available. It keeps an unknown execution outcome separate from a refusal; check the target before repeating.

Select **Try the new admin page** in classic admin or open `/admin/next` while admin is enabled. Both pages share one login. Use the configured passcode/password mode at login only. Choose System, Light or Dark on this device. Navigation supports Back and Forward.

**Loading sections.** Login, navigation, appearance, Home, quota, shared controls and the review dialog load in `app.js`. Agents, Keys (GitHub access) and Commands each load one additional script on first visit. A failed download shows **Retry** for that section; a slow response cannot replace a different section after navigation. Reload the page if a deployment has retired the old hashed URL.

**Commands** (`/admin/next/commands`): choose the GitHub App, review server access or switch it off for connections. **Check installations** lists approved accounts and missing permissions. Switching the tool off for connections does not disable the owner's admin console.

Each connection shows its level (0 = off, 1–5 = maximum risk), exceptions and server-calculated command count. Edit the level and `+allow` / `-deny` patterns, then review the normalized change before saving. The same connection review and save are used as on Agents. Reload if settings changed elsewhere. A server-off count describes configured access, not active permission.

**Find** searches names and paths by permission, kind and maximum risk (default 5, up to 150 results). Select **Use** for schema-derived path, query and body fields. Additional JSON overrides individual fields. For GraphQL, enter a document and optional JSON variables. A query is risk 2; mutations and subscriptions get the risk-5 warning. Never paste credentials into command inputs.

**Dry run** is required before execution. A preview is not permission: the server still checks the real request. Edits invalidate the preview. Check the command, account and inputs before confirming. Risks 4 and 5 use a red confirmation sheet. If the outcome is unknown, check the target before repeating. Expand **View filtered JSON** for result structure and selected status metadata. Arbitrary strings, credentials, raw errors and unknown field names are deliberately hidden.

**Build:** `cd worker && npm run build:admin-ui` uses esbuild 0.28.2 with minification and one entry per section. The shell supplies shared helpers, one in-memory draft store and its CSP nonce to each section script. Keep shared state in `core/store.js` or register it in the shell and the shared build plugin. Entries are selected by name and type, not position. Signed-out pages omit section URLs. Each entry has a content-hashed immutable URL on `/admin/assets/`. The shell and each script are independently limited to 45,000 bytes raw and 15,000 bytes gzipped. All entries live in `src/admin-next/assets.gen.js`, so the existing CI staleness check and `admin-assets-built` artifact cover the whole build.
**Keys** (`/admin/next/access`, GitHub access): Tokens shows eligible connection profiles, not proof of actual use. Review additions, class, owner or repository scope, preference and removals before saving. Removing a token cannot be undone. Choose **Replace token** on a personal token, check the affected profiles, enter the new value and select **Review and save**. The server validates the same GitHub account before replacing the stored value. Name, scope, class, preference and routing stay in place. Check the new token’s GitHub permissions separately. Failed validation leaves the old token untouched. Adding a duplicate name still fails. Runner secrets are read-only here. Routing accepts one `owner/repo = name` rule per line; `owner/*` covers an owner and `only` prevents fallback. Review each editor separately and save before switching tabs. A 400 or 404 replacement refusal shows the server reason and leaves the token unchanged. Without a stored account the server cannot verify ownership, so replacement is unavailable. Use Show only in private.

**Apps** (GitHub access → Apps): add an existing App with its numeric ID and PEM file or key. The creation link opens classic for the GitHub manifest handoff. Check the App account, class, scope and preference. A class change for the App selected for App commands may require a second confirmation in the same review sheet. Refresh installations to see the latest runner report. Check the account, installation ID and repository selection before approval. The Connect list includes reported permissions; extra Apps may not report them. A new installation ID needs new approval. Revoke removes approval, not the GitHub installation.

**Device sign-in**: enable it for the intended App, select Sign in a user, open GitHub as that user and enter the temporary code. The page checks automatically at the requested interval (minimum 5 seconds). Cancel stops local polling; the code expires on its own. Removing a signed-in user stops App commands acting as that user. A saved client secret enables renewal; saving a blank value removes it. No existing OAuth connection needs to sign in again.
**Home** reads `/admin/api/home` once, with no GitHub or analytics requests. Runner shows registration, not a live probe. Select a tile or a Needs you action to open classic. Recent changes shows the latest 10 admin events. Checks shows results cached by this Worker isolate from classic checks, not a new run. Refresh and Retry reread Home without polling. Cloudflare shows UTC usage, limits, percentages, projected midnight totals and saver state. The existing cron diagnostics write now carries today's counters. Until a sample arrives, missing is not zero. Check **Edit quota settings** or wait for cron. `/admin/api/quota` reads this snapshot; `/admin/next-data/quota` remains the older memory-only view.

**Stop:** See [Emergency stop](#emergency-stop) for scope, timing and recovery.

**Session** shows time remaining. Edit session length and Save length to change the default 60 minutes (5–480 whole minutes) for future logins and renewals. Stay logged in renews from now, never beyond admin auto-off. Log out ends this login on both pages; Log out everywhere ends all admin logins, not MCP or OAuth sessions. `/admin/api/session` supports GET and POST actions `length`, `stay` and `everywhere`.

**Agents** (`/admin/next/agents`): search by name, connection ID, level or repository. Choose All, On, Off, Stopped (remembered by emergency stop) or Timed (future profile expiry). The countdown shows minutes to expiry, not a shadow grant. Open an agent by name or press Tab then Enter. **Settings** shows the profile, including routing names, never token values. **Activity** alone requests the last 7 days of usage, including refused calls. Last used comes from sign-in data or the latest usage bucket with calls. **History** shows earlier profiles, newest first. **Edit on the classic page** uses a browser text fragment to find the connection ID; if unsupported, find that ID in Connections. Use **Settings → Edit** to change the agent here.

- **Editing:** switch access on or off, choose the level and routing, add repositories with Enter or the add button, and edit comma-separated rules and limits. Empty repositories means all reachable repositories. Enter token names only, never secrets. Use an ISO timestamp with time zone for expiry; leave blank for no expiry. App commands accept `off` or a level from 1 to 5 with optional `+allow` and `-deny` patterns.
- **Review and save:** narrowing edits save immediately and show an Undo toast. For wider or risky access, compare each old and new value in the review sheet. The shared `assessChange` warnings highlight increased access; high-risk changes have a red border. Escape cancels review without losing edits. The modal blocks accidental row selection. Discard explicitly before leaving; drafts are not persisted across reloads. If another tab changed settings, choose **Use current** or **Keep mine** for each affected field and review again. If the page build changed, copy edits before reloading. After a successful edit, **Undo** restores the matching previous history entry, with review if it widens access or carries risk. Restoring settings does not revive an ended sign-in.
- **New agent:** enter the new connection’s 16-character lowercase hexadecimal ID and name, choose a level (initially read-only), repositories and token names, then review the summary. This creates a permission profile only. It does not issue a key or connect an OAuth client. Existing IDs should be edited instead.
- **Bulk:** select 1–50 enabled agents (selection survives filters), then **Review switch off**. Check every ID before **Switch off selected**. Only the enabled flag may change. Each bulk action uses one profile KV write per row out of the free plan’s 1,000 KV writes a day. Saves run one at a time with individual history. If a save fails, earlier changes remain and later agents are skipped. For an unknown outcome check the saved settings before repeating. Turn agents back on individually.

The authenticated `/admin/next-data/agent-review` reads defaults (GET) or previews one change (POST). It does not save. All writes still use `POST /admin/api/connection` with the original profile and page build.
The unlisted `/admin/next/more/components` gallery shows example inputs, chips, a review sheet, and Undo. Gallery interactions are local demos and never change server settings.

## Turning it on and off

The page is **off by default**. While it is off, `/admin` answers 404 like a missing route.

| Do | How |
|---|---|
| Turn on | Actions → **"admin: turn admin page ON"** → Run workflow. The workflow writes the admin page link and the one-time passcode to `admin/PASSCODE.md` in your private config repo, never into the public run log. Open the link from that file. |
| Turn off | Actions → **"admin: turn admin page OFF"**. Sessions end and the passcode file is deleted. Every setting you made stays. |
| Turn off automatically | Use the [Auto-off timer](#auto-off-timer) on the page. |

Each ON run makes a new passcode and ends every open admin session.

## Logging in

- **Login mode**
  - **both** (the default): you need the passcode **and** the master password (secret `ADMIN_MASTER_PASSWORD`).
  - **either**: one of the two is enough.
  - See [Login mode](#login-mode) to change it.
- 5 failed logins lock that address (IPv6 /64) for the rest of its 15-minute window. At 50 failures across addresses, admin login and OAuth approval each enforce their own global lock. Only the 20 most recent distinct addresses with a successful admin login less than 30 days ago can try during that lock. AuthGuard stores hashes of exact addresses for this list. Trust does not waive either factor in `both` mode or the 5-try rule. Other addresses get HTTP 429 before credential comparison, even with correct credentials. Success clears only the address counter, not the global lock.
- Refusals do not rewrite the admin KV document. Without an AuthGuard binding, counters and trust are local to the Worker instance and reset on restart. If a configured guard cannot answer a lock check, sign-in fails closed.
- Send a JSON object for admin POSTs, including `{}` for actions without parameters. The maximum is 2,000,000 bytes. Oversized bodies return HTTP 413; malformed JSON or a non-object returns HTTP 400. Neither is treated as an empty save.
- Admin writes reject a supplied `Origin` other than the Worker origin or a supplied `Sec-Fetch-Site` other than `same-origin` or `none`. The admin interface does not allow cross-origin access. Its forms can submit only to the same origin. GitHub App creation uses a separate authenticated manifest-only page with no password fields and a single-use, 60-second handoff in this tab’s session storage.
- A session defaults to 60 minutes (5–480 whole minutes, capped by admin auto-off). After expiry, log in again. The passcode stays the same while the page stays on.
- **Log out** ends the session at once.
- One login covers all classic routes and `/admin/next`. Use the navigation to switch pages.
- The page never shows a client key, a token, the runner address or a secret.

## Rule sources (preview)

Set `RULES_PREVIEW=on` to compare a pasted repository document with current admin profiles. This is a read-only simulation, not an import or a policy switch. See [Combining access rules](RULES.md#hosted-preview-and-machine-limits).

## Status

This is the first section. It only reads: it writes nothing to storage and never starts a runner.

**Alerts** appear in red (act on it) or grey (for information), warnings first:

| Alert | Meaning | What to do |
|---|---|---|
| runner is sleeping / starting | No runner is up right now. | Nothing. The next MCP call (or `wake_runner`) starts one in about 60 s. |
| a runner is registered but did not answer its status check | The registered runner is stuck or gone. | Click **Hand over runner now**, or wait: the next call notices and starts a new one. |
| N write(s) went ahead without the cross-runner branch lock | The lock store could not be reached, so a write ran unlocked. This is rare. | Check those writes in the audit log (`lock: "open"`). See [USAGE.md](USAGE.md), "One writer per branch". |
| PROFILES=off | Connection permissions are **not** enforced. | Set the variable `PROFILES` back to on (or unset it), then run "ops: apply Worker settings". |
| AUDIT=off | Tool calls are not logged. | If you did not mean this, set `AUDIT` back to on. |
| ADMIN_MASTER_PASSWORD is not set | Login depends on the passcode alone. | Add the secret, then redeploy. |
| extra token "x" expires … / expired | A friend's token runs out within 14 days, or already has. | Ask for a new token, then Remove the old one and Add the new one. |
| extra token "x" is OFF: reason | The runner stopped using this token, for example because GitHub refused it or it belongs to your own account. | Read the reason. Usually the fix is to replace the token. |
| EXTRA_GH_PATS: … | A line of the secret could not be used. | Fix that line in the secret. |
| connection … expires … (within 7 days) / expired | A connection's expiry date is near or has passed. | Change **expires** on its row, or let it lapse. |
| EMERGENCY STOP active | You switched connections off with the stop button. | Click **Resume** when ready. |
| connection …: its key is no longer in MCP_KEY | Settings are stored for a key you removed. | Open it → **Reset to default** (deletes them). |
| connection …: this OAuth sign-in has ended | The app's sign-in ended (idle limit, switched off, revoked). | Open it → **Reset to default**; the app can sign in again any time. |
| connection …: OAuth sign-in not used for N days | Not used for 14+ days. | Switch it off if you no longer use that app. |
| auto-off timer not set | The page stays on until you turn it off. | Optional: set a timer. |

**Status line.** It shows:
- Worker version;
- runner state and version;
- transport: `quick` = Quick Tunnel, `vpc:h` = named tunnel, slot h;
- run id and when the runner came up;
- minutes until the runner's time limit (it hands over to a fresh runner before then);
- calls served, calls in flight, idle seconds;
- the last manual hand-over;
- when this was checked.

**Refresh** reloads it.

**Hand over runner now.** This starts a new runner (workflow "ops: runner (started by the Worker)", file `runner.yml`, `reason=handover`) in the *other*
concurrency slot.
- The new runner registers in about 60 s. The old one finishes the calls it is running and then stops.
- Use it when:
  - a runner misbehaves;
  - you changed a runner setting and want it applied now;
  - a long job is coming and you want it to get a runner with a full lifetime.
- Limits: at most once per 10 minutes, and refused when no runner is up (there is nothing to replace).
- Each hand-over is logged in Recent admin events.
- It needs `MCP_GH_PAT` with **Actions: Read and write** on this repo. The token already needs that to wake the runner.

**Self-check (live tests).** A table of the four live test workflows ("dev: test - end-to-end" `e2e.yml`,
"dev: test - write safety" `e2e-safety.yml`, "dev: test - tool matrix" `e2e-tools.yml`, "dev: test - protocol"
`e2e-protocol.yml`) with the time, commit and result of the latest run (linked to GitHub) and a **Run** button for each.
- Run them after a change, as a health check. They use the throwaway repo `mcp-tool-sandbox`, never your projects.
- At most one start per test per 10 minutes; each start is logged in Recent admin events.
- Results load once when the page opens; **Refresh results** loads them again (a run takes a few minutes).
- Uses `MCP_GH_PAT` (Actions read and write on this repo), like the hand-over.

## Emergency stop

| Action | Classic | `/admin/next` |
|---|---|---|
| Stop by default | **Emergency stop** switches off enabled agent connections and remembers them. | **Home → Stop → Stop now** does the same. |
| Include App commands or code | Honors the saved scope. | Review the scope for App commands and locking workflows and guarded code; Stop now saves changed options. **Stop again** catches newly enabled agents without losing the original list. |
| Resume | Restores all remembered connections. | Restores only ticked connections. Clearing all ticks ends Stop without enabling any. |

**Default Stop leaves the server-wide App commands switch and code lock unchanged.** Restore those separately when safe. App commands are disabled in a separate write: if the reply is lost or partial, verify agent state and the App switch before retrying. Stop also closes active E2E side listeners on a best-effort basis.

An agent Stop takes effect immediately in the saving Worker isolate and within 5 seconds in other isolates when AuthGuard confirms the save; if the save is unconfirmed an old proof can survive for up to 120 seconds, KV fallback depends on propagation, and calls already dispatched are not cancelled.

OAuth connections are covered. Unknown connections cannot fall back to the default tier while Stop is active. A deliberate per-connection enable can turn one back on early. Confirmed API Stop accepts `again:true`; Resume optionally accepts an `ids` array. `/admin/api/stop-scope` accepts boolean `commands` and `code`. If the page is off, use the [incident playbook](INCIDENT.md).

## Timed access

- **Live today:** a connection's profile expiry stops new calls when the expiry is reached. Use **Agents → Timed** in `/admin/next` to see future profile expiries; this is not a list of temporary elevations. Renew the profile only after review.
- **Shadow only:** the timed model can seed and compare classic state and manage experimental shadow grants; none of those grants can authorize a real call. `TIMED_SHADOW_MIRROR=on` enables the mirror when the binding exists. `TIMED_SHADOW_RECONCILE_BATCH` controls the reconciliation window; `TIMED_SHADOW_SAMPLE` opts into comparisons (off when unset, capped at 1%), optionally limited by a `TIMED_SHADOW_COHORT` of up to 200 connection IDs.
- **Inspect:** use the authenticated timed-shadow status and [reconciliation troubleshooting](TROUBLESHOOTING.md#shadow-reconciliation-health). Review gaps, refusals and lag before trusting comparisons. `TIMED_HISTORY_DAYS` and `TIMED_FINGERPRINT_KEY` are covered under [Policy store](#policy-store).
- **Stop and restore:** a mirrored Stop ends the affected shadow grants with `emergency_stop`; Resume does not recreate them. A missed mirror can leave shadow state behind until reconciliation. Verify live state using the classic profile and Stop marker, not the shadow status alone.

## Usage

**Cloudflare daily quota** on `/admin/usage` shows saver state (off, armed or active), the Worker request threshold and both alert levels. The 8 UTC days (today plus the previous 7) show each counter as a percentage of its daily limit, independent of the runner date filter. Scroll tables sideways on phones; expand the script breakdown for counts. A dash means missing data, not zero. Without analytics, check the Account Analytics:Read setup hint.

Follow **Edit quota settings** to `/admin/server#cf-settings`. Choose **On**, **Off** or **Use repository variable** (`CF_QUOTA_SAVER`, default off). Explicit choices override the deployment. Set the Worker threshold (50–99%, default 90%) and info, warning levels (two increasing whole percentages from 1 to 100, default `50,80`). **Save quota settings** updates the existing settings document without changing repository variables or requiring a deploy.

**Own page since Worker 0.35.0:** `/admin/usage` (tab **Usage statistics** at the top of the admin page; same login,
so a logged-in browser goes straight in). Opening it loads the last 7 days once; the settings page no longer shows usage.

How much the server is used, and by what (Worker 0.28.0 / runner 0.54.0, TODO #160 "usage statistics"). The numbers come from the daily
rollup files the runner writes next to the audit log (`github-mcp-usage/<yyyy-mm>/<day>.json`, see USAGE_ROLLUP /
USAGE_DIR in OWNER-SETUP). Counts only: no arguments, paths, branches or tokens.

1. Pick a period: **today (by hour)**, the last 7 / 14 / 31 / 90 / 365 days, **everything recorded** (from the first
   day that has a rollup file), or **pick dates…** (two calendar boxes: from and/or to; an empty "from" = just that
   day, an empty "to" = up to today). One period is at most 400 days (the page says when it was shortened). Periods
   over 92 days are charted per week (Monday, UTC). Runner 0.58.0 / Worker 0.34.2; an older runner still answers
   up to 31 days.
2. Press **Load usage**. Opening the page loads the last 7 days once; after that nothing loads by itself. Each day not
   read in the last 10 minutes (today: 1 minute) costs the runner one GitHub request on the audit-log token; the runner
   keeps every day of the longest period (400 days) in memory, so a long period is read once per 10 minutes.
   "loaded at" shows when.
3. **Download CSV (per tool)** saves the per-tool table; **Download all (JSON)** saves everything on the page as loaded.
4. Runner asleep? **Wake runner and load** starts one (Actions minutes, only on a press) and loads when it is up.

**Test calls** (runner 0.54.1 / Worker 0.28.1): the e2e test workflows send the header `x-mcp-test: 1` and make
deliberate failing calls (a missing workflow, a wrong delete confirmation, ...). Their audit lines get `test:1` and the
page leaves them out unless **include test calls** is ticked; the status line says how many were left out. Their
GitHub requests still count in "GitHub requests by token source" (they did use the quota). The header is only a label:
the call is checked and run like any other.

What you see (a dashboard since 2026-12-09; before that it was text bars and long tables):

| part | meaning |
|------|---------|
| coloured sentence at the top | the period in plain words: how many calls, how many failed (and how many without "not found", which is usually harmless), the most common failure with **what to do**, how fast half / 95% of the calls were, and a **Watch out** if a token got below 20% of its hourly GitHub calls. The colour ignores "not found": green = under 5% other failures, yellow = 5-15%, red = more |
| cards | Tool calls (and how many changed something), Failed (% of calls; calls the Worker blocked before running are listed apart and are not failures), GitHub requests (tool calls, per call, plus background / test requests and the total), Typical wait (half the calls were this fast), Slow end (95% finished within this) |
| Calls per hour / day / week | bar chart: blue = worked, red = failed, purple line = % failed (right scale; only bars with 10+ calls). Hover a bar, or tap it on a phone (the numbers appear under the chart). The hourly chart shows every hour (quiet ones as 0) in your own time; days are UTC. Lighter bars are not over yet (this hour, today, this week) |
| Busiest tools / repositories | top 8 as bars; red part = failed calls; for repositories the dark part = writes |
| How close each token came to its hourly limit | per token the fewest GitHub calls it had left in any hour: green over 50%, yellow 20-50%, red under 20%. At 0 the server switches to the other token |
| Which token paid for the GitHub requests | one split bar: your token (main), reserve app, extra tokens. "via official server" = one call to the hosted official server (its inner requests are not visible); "via git" / "via gh" = one git network command / one gh_run |
| What went wrong | each failure kind with its meaning, **what to do** and where it happened most (all 16 kinds the runner records, e.g. not found, wrong arguments, refused while running, branch moved, out of GitHub calls, no access, edit text not found, took too long, GitHub trouble; "not recorded" = errors from before kinds were recorded, TODO #178) |
| Connections | which agent (connection label + id) made the calls; `self-test` = the e2e test workflows (only with **include test calls**); `admin page (you)` = App commands run from the admin page |
| GitHub requests per agent | which connection used the GitHub quota, and per call (calls through the official server, git or gh count as one each) |
| Slowest single calls | the 5 slowest, in words |
| All numbers (tables) | folded at the bottom: the full per-tool / per-connection / per-token tables, as before |

The drawing code is `worker/src/usage-view.js` (one function, tested in `worker/test/usage-view.test.mjs`).

Messages:

- **runner asleep** - the page reads through the runner; opening it never starts one. Press **Wake runner and load**.
- **this runner is older than 0.54.0** - the runner from before the update is still serving; the next hand-over brings 0.54.0.
- **usage rollups are off** - the audit log or USAGE_ROLLUP is off.
- **no file for N day(s)** - nothing was logged those days, or they were before rollups existed (runner 0.53.0). Older
  days can be rebuilt from the raw audit lines with `node scripts/usage-rollup.mjs`.
- **a day shows too few calls** - a runner hand-over during that day started its file with only the new runner's
  events. Run **Actions -> "ops: usage rollup rebuild"** (`usage-rebuild.yml`) with the day (`yyyy-mm-dd`, empty =
  yesterday UTC). It reads the day's full raw audit log in the log repo, rebuilds the file on GitHub (no download
  needed, works for multi-MB days) and commits it. Only past UTC days; it refuses to write fewer events than are
  already there unless `force` is ticked; `dry_run` only shows the counts in the run summary.
- Calls before runner 0.53.0 show the token source `unknown (old log lines)`; calls that asked GitHub nothing (blocked, dry runs) show `no GitHub request`.
- **A tool shows 100 % errors** - first tick **include test calls** off: the e2e suites make deliberate failing calls
  (missing tag, missing workflow, no wiki on the private sandbox, notifications that a fine-grained token / App may
  not read). Days before runner 0.54.1 have these mixed in as real calls. **What went wrong** tells the rest.

API: `GET /admin/api/usage?days=N` (1-400), `?days=all` or `?from=YYYY-MM-DD&to=YYYY-MM-DD` (session cookie) returns the
same data as JSON, with `range: {from, to, days, first_recorded, clamped}`.

## Connections

The list shows one short line per client key in `MCP_KEY` and per OAuth sign-in (`OAuth: <app>`): id, label,
tier, on/off and a one-line summary of what it may do.
- A key is shown by a 16-hex id: the first 16 hex characters of the key's SHA-256.
- *(default)* = nothing stored yet; *(key removed)* = the key is no longer in `MCP_KEY` (**Reset** deletes its settings).
- *Reconnected?* = an OAuth app signed in again; open it to restore its old permissions.

**Click a line** to open the **side panel** on the right. It scrolls on its own, keeps the list visible, and shows
every setting with a short explanation, grouped:

| Group | Field | Values | Notes |
|---|---|---|---|
| (top) | label | text | Your name for the connection. |
| Preset | preset | built-in or yours | See [Presets](#presets). |
| Access | tier | `read-only` < `read-write` < `full` | `full` adds delete / merge / dismiss and other destructive tools. |
| Access | on | tick | Off = every call is refused. |
| Access | repos | `owner/repo`, `owner/*`, … | Empty = every repository the server may reach. |
| Access | write branches | branch names / globs | Empty = any branch. When set, writes go only there and tags are refused. |
| Access | deny paths | path globs | Never written, e.g. `.github/**`, `secrets/**`. |
| Access | workflows | `off` (default) / `on` / `owner/repo` and `!owner/repo` | Writes under `.github/workflows/`. |
| Access | copies need workflow writes | `off` (default) / `on` | Forks, repositories made from a template and fork syncs (`fork_repository`, `create_repository_from_template`, `update_pull_request_branch`, github_api `POST .../forks`, `.../generate`, `.../merge-upstream`, `.../security-advisories/{id}/forks`, `PUT .../import`, `PUT .../pulls/{n}/update-branch`, every GraphQL mutation (they can copy, merge or migrate without naming files), `gh repo sync`) copy another repository's files in, workflow files included, without naming them. `off` = allowed as before; `on` = refused unless workflows is `on` (a repo list is not enough; "Lock code" also refuses them). Checked by the Worker and again by the runner (header `x-mcp-copy-guard`). App commands (full_app) always have this rule. |
| Access | extra tokens | `default` / `all` / `none` / names | `default` = all when it can write, none when read-only. |
| Access | GitHub identity | `auto` (default) / `user` / `reserve` | Pins who its calls run as: `user` = your token (commits show you), `reserve` = the reserve GitHub App (commits show the app's bot). `auto` = the caller's `token` argument decides. See USAGE → *Choosing the GitHub identity per call*. |
| Access | GitHub tokens it may use | `default` / list of `main`, `reserve`, extra token names | Which GitHub tokens its calls may run with. `default` = all (as before). A list is the complete allow-list: `main` = your own token, `reserve` = the reserve GitHub App, plus extra tokens by name (it replaces *extra tokens* above). A call none of the listed tokens can do is refused with `TOKEN_NOT_ALLOWED` before GitHub is asked. Example: `de-zone` alone = this connection only ever uses your friend's token. |
| Limits | calls/min | number or empty | Empty = no per-connection limit. |
| Limits | API rules | e.g. `GET /repos/**` | Empty = no extra limit on raw API calls. |
| Tools | listing | default / prefix / compact / full | How tools are listed to this client. |
| Tools | allow tools / deny tools | tool names | allow set = only these; deny = never these. |
| Lifetime | expires | date-time (your local time) | **never** clears it. After expiry, calls are refused. |
| Lifetime | sign-in idle limit | days, empty = 30, `off` | OAuth only: a sign-in unused this long ends. |

**List fields: type or pick (Worker 0.24.0).** Repos, write branches, deny paths, workflows, extra tokens, API rules
and allow / deny tools each have a text box **and** a picker under it:
- **Type** as before: values separated by commas (or new lines). The text box is what gets saved.
- The values you have are shown as **chips**; the **×** on a chip removes that value from the text box.
- **choose…** opens clickable choices; click one to add it, click a highlighted one to remove it. Type in
  *filter the choices* to narrow a long list (the first 150 are shown).
- `off` / `on` (workflows) and `default` / `all` / `none` (extra tokens) stand alone: picking one replaces the
  rest, picking a repository or token name drops them.
- Values you type that are not in the list are fine; the choices are only suggestions.

| Field | Choices offered |
|---|---|
| repos | `owner/*` for each account, then every repository your main token can see (newest pushed first, up to 300; refreshed every 5 minutes) |
| workflows | `off`, `on`, every repository, and `!owner/repo` (exclude) for each |
| write branches | `main`, `master`, `dev`, `develop`, `agent/*`, `feat/*`, `fix/*`, `release/*`, `claude/*`, `copilot/*`, `codex/*` |
| deny paths | `.github/**`, `.github/workflows/**`, `secrets/**`, `**/*.env`, `**/.env*`, `**/*.pem`, `**/*.key`, `*.lock`, `docs/**`, `README.md` |
| API rules | `GET /repos/**`, `GET /search/**`, `GET /user`, `GET /orgs/**`, `POST /repos/*/*/issues`, `POST /repos/*/*/issues/*/comments`, `POST /repos/*/*/pulls`, `PATCH /repos/*/*/pulls/*`, `POST /graphql`, `* /repos/**` |
| extra tokens | `default`, `all`, `none`, then the names under [Extra GitHub tokens](#extra-github-tokens) |
| GitHub tokens it may use | `default`, `main`, `reserve`, then the extra token names |
| allow / deny tools | every tool name from the runner's last tool list (empty until a runner has started once) |

If GitHub cannot be reached, the repos choices say why (e.g. *GitHub answered HTTP 401*); typing still works.

**Test a call** (bottom of the panel): type a tool (e.g. `create_or_update_file`), a repository, a branch and a
path, then **Test**. It answers **ALLOWED** (read / write / destructive action) or **REFUSED** with the rule that
decided it, using the values shown in the panel (saved or not) and the same check as a real call. Nothing is called
or changed. GitHub itself can still refuse (token access, branch protection).

**Edit-conflict guard:** if the connection changed after you opened it (another tab, emergency stop, a
`PROFILES_CONFIG` deploy, an OAuth restore), Save / Reset is refused with *"changed since you opened it"* and a
**Reload this connection** button, instead of silently overwriting the newer settings.

The **Save** bar stays at the bottom of the panel. **Close** (or clicking another line) asks first if you have
unsaved changes. After a save the panel stays open with the stored values.

### Presets

A preset fills the permission fields of the panel in one click: choose it, **Apply**, check, **Save**. Nothing is
stored until Save, so the warnings below still apply. A preset never changes the label, on/off, expiry or idle limit.

**This server has no second confirmation step.** Many GitHub integrations sit behind another guard: a narrow app
installation (Google Integrations: read code only), a client that asks before each write, or a cloud agent that cannot
merge or edit workflows. Here, a call the connection's permissions allow runs at once with your token or the reserve
app. Whether the client asks you first depends on the client. So pick the narrowest preset that does the job; merges,
workflow edits, deletes and admin calls stay off unless you need them.

- **Built-in (Worker 0.25.0):** a risk ladder (1 = safest) plus presets that mirror well-known GitHub connectors.
  Each sets every permission field except repos, listing and calls/min, so applying one gives a known state; none
  turns workflow-file writes on (that stays a separate switch). Choosing one shows its note under the list.
  Since Worker 0.31.0 the ladder names start with their risk number (`Risk 1: ...` to `Risk 5: ...`), the side-panel
  list is grouped (*Risk ladder*, *For AI chats*, *Like other GitHub connectors*, *your presets*), and a **Presets**
  table under *Connections* on the main page lists every built-in preset with what it allows.

  | Preset | Risk | Reads | Issues / PR comments | Writes files | Merges, deletes |
  |---|---|---|---|---|---|
  | Risk 1: Reviewer (read-only) | 1 | yes | no | no | no |
  | Risk 2: Commenter (issues and PR comments, no code) | 2 | yes | yes, also opens PRs | no (no branch writes **and** every path protected, two guards) | no |
  | Risk 3: Branch writer (agent/* only) | 3 | yes | yes | only `agent/*`, never `.github/` | no |
  | AI chat with writes (ChatGPT / Claude, no deletes) | 3-4 | yes | yes | any branch incl. main; workflow files protected | no; also no raw API writes, `gh`, Actions triggers, other accounts' tokens |
  | Risk 4: Maintainer (any branch, no deleting) | 4 | yes | yes | any branch incl. main; workflow files protected | no |
  | Risk 5: Full access | 5 | yes | yes | yes | yes (big red warning) |
  | Risk 6: Full access + workflow files | 6 | yes | yes | yes, **including `.github/workflows/`** | yes; the only presets that turn workflow writes on (big red warning) |
  | Risk 7: Everything (workflows + other accounts' tokens) | 7 | yes | yes | yes, incl. workflows, also with other accounts' extra tokens | yes; nothing limited except repos - short supervised tasks only, set an expiry |
  | Like ChatGPT's GitHub app (read code) | - | repo + search reads; raw API `GET` only | no | no | no |
  | Like Claude's GitHub integration (file contents only) | - | file names and contents only | no | no | no |
  | Like GitHub MCP server, read-only mode | - | its default toolsets (context, repos, issues, pull_requests, users) | no | no | no |
  | Like GitHub MCP server defaults (can merge and delete files) | - | same toolsets | yes | yes | merge + delete file yes (full tier); repo deletion, Actions, security, gists, raw API, git off |
  | Like Copilot cloud agent (copilot/* branch, no merge) | - | yes | yes | only `copilot/*` | no merge, no approve |
  | Like Claude Code GitHub Action (claude/* branch, no workflows) | - | yes | yes | only `claude/*`, not `.github/workflows/` | no |

  What the connector-like ones are based on (checked 2026-12-08): ChatGPT's GitHub app reads code and docs and does
  not write (Codex writes); Claude.ai's GitHub integration reads file names and contents only (no commits, issues or
  PRs); github-mcp-server's default toolsets are context, repos, issues, pull_requests and users, and `--read-only`
  removes the write tools; Copilot's cloud agent pushes only to its own `copilot/` branch and cannot merge or approve;
  the Claude Code Action works on contents, issues and pull requests and cannot edit `.github/workflows/`.
  Every combination is checked by the test `worker/test/token-access-worker.test.mjs` (14 calls per preset).
- **Your own (project presets):** set up a connection the way you like (e.g. tier read-write, repos `me/TDrive`,
  write branches `agent/*`), type a name such as `TDrive project` and click **Save these settings as a preset**. It
  keeps tier, repos, write branches, deny paths, workflows, extra tokens, GitHub identity, API rules, listing, allow / deny tools and
  calls/min. Saving under an existing name replaces it (asks first); **Delete the chosen preset** removes one of yours.
- Up to 30 presets; names 1–40 letters, digits, spaces or `_ . ( ) + -`. They are stored with the permissions, so
  they survive turning the page off and are in every permission snapshot. Your presets are also listed under the
  connection list.

**Save** stores the connection. Allow up to **5 seconds** for other guarded Worker isolates to pick up permission changes. **Reset to default** returns it to the default (the
page asks first: removing stored limits can give the connection MORE access; earlier versions stay in its history).

When a save gives **more** access, the page first lists those changes and asks you to confirm. A save counts as giving
more access when it:
- raises the tier;
- switches the connection on;
- empties or extends a limit list (repos, write branches, API rules, allow tools);
- removes deny entries;
- switches workflow writes on;
- widens extra tokens;
- removes a GitHub identity pin (back to `auto`) or changes it from `reserve` to `user`;
- removes the GitHub tokens list (back to `default`) or adds a token to it;
- raises or removes calls/min;
- removes or extends the expiry;
- switches the sign-in idle limit off.

**Risky changes get a big red warning** instead of the small question: a full-screen box lists what the connection
can now do, and the save happens only after **Yes, save anyway** (**Cancel** keeps the row unsaved). Risky means:
- tier raised to `full` (can delete branches / files / repositories, merge, dismiss alerts);
- workflow-file writes switched on (workflows run with the repository's secrets);
- a writing connection with an empty repos list (writes to every repository) or empty write branches (any branch,
  including main);
- API rules emptied (raw REST / GraphQL no longer limited).

**Every Save shows its result** next to the Save button (Worker 0.26.1, TODO #158 "show save result"): `saved at HH:MM:SS UTC` (with the stored
workflow-file setting), or `Not saved: <reason>`. `your admin login ended` means the page session ran out (or the page
was switched off): log in again and redo the change. If the line stays empty, the save did not happen.
Since Worker 0.26.2 the line shows `saving…` at once; a request with no answer is stopped after 25 s
(`no answer from the server within 25 s`), and any script error shows as `Page error: …`. Check the Worker version in the
Status line first: if it is older than the one on main, reload the page (Ctrl+F5).

No password is asked again (owner decision 2026-12-06).

Saves that only narrow access go through without a question. A replaced list entry (e.g. `feat/*` → `feat/x`) is
asked about too, because wildcards are not compared and a needless question is the safe side.

**Reconnected? box (OAuth).** When an app signs in again, the page offers the permissions of its earlier sign-in:
**Restore these permissions** or **Dismiss**. If the app returns to a different site than before, the page shows that
in red; check it before restoring.

**Earlier versions.** The side panel lists what the connection had before its last changes (newest first; the newest 5 are shown and **Show all N earlier versions** opens the rest. Since Worker 0.32.0 up to 500
are kept per connection, for up to 200 connections and 3,000 in total, so in practice every version; only past those caps
are the oldest dropped, and they stay in the private config repo's `profiles/` git history). An entry is kept on every save, reset, restore or `PROFILES_CONFIG` import
that really changes the connection; saving the same values adds nothing. **Load** fills the form with that version
(label, on/off and expiry too). Nothing changes until you press **Save**, and the warnings and the edit-conflict guard
still apply. "was the default" means nothing was stored then: saving it stores those values explicitly (use **Reset**
to go back to "nothing stored"). The versions live inside the same stored permissions, so they cost no extra write and
survive turning the admin page off and on. Emergency stop and resume do not add entries.

Every connection save, reset or restore, preset change, settings change, token-page save, connect-App approve /
revoke, emergency stop and resume also starts the workflow "ops: profiles snapshot". It commits
`profiles/profiles.json`, `settings.json`, `tokens.json` and `connect.json` to your private config repo (only files
that changed; never a token, password or sign-in), so you have a history you can diff and copy back.

## Extra GitHub tokens

These are PATs of **other** GitHub accounts, for repositories your own token cannot reach (for example a friend's
joint project).

- **Add:** enter a name, the token and a preference. The Worker checks it with GitHub at once (account, expiry) and
  stores it encrypted. The page shows only the last four characters of a token, including older saved tokens.
- **prefer:**
  - `mine` = your own token whenever it can do the call; the extra token only where needed.
  - `this` = the extra token for every repository it reaches.
  - `default` = the page-wide default (the **Set** button next to *Default preference*).
- **runner check:** what the runner found. Either `ok · account · N repos`, or `OFF: reason` (refused by GitHub,
  same account as yours, …). The runner sends this when it starts and whenever a token's state changes.
- Tokens from the secret `EXTRA_GH_PATS` are listed too, marked *secret*. Change those in the secret, not here.
- **Remove** deletes the token. Calls fall back to your own token.
- Commits made with an extra token show **that** account as the author.
- Ask for a fine-grained, repository-limited token with an expiry date.
- Which connections may use extra tokens is set by the **extra tokens** field on each row.
- **Add a GitHub App** (2026-12-13): name + App ID + private key (paste the `.pem` file or pick it with the file
  button) + preference. The Worker signs in as the App once (`GET /app`) to check the pair, then stores the key
  encrypted like a token. Every repository the App is installed on (any account) then works like an extra token under
  that name: same preference, same per-connection list, same repository rules. Writes need the installation's
  *contents: write*. The row shows the App's installations; commits show `<app>[bot]` as the author. App keys do not
  expire; delete the key on GitHub and remove the row here when done.
- **Each installation must be approved** (2026-12-15): anyone can install a public App, so an installation is used only
  after you approve exactly that installation id for that account in **Installations of extra Apps** (Approve /
  Revoke). Until then the runner mints no token for it. The runner re-reads the installations every minute; a
  re-install gets a new id and needs a new approval. Revoke stops use at the runner's next pull (about a minute).
- **Make a new GitHub App with every permission** (2026-12-15): name here + App name on GitHub (must be unused,
  34 characters max) + optional organization, then **Create on GitHub**. The page sends GitHub an *App manifest*
  (public by default, optionally private, every permission at its highest level, no webhooks); you confirm on GitHub with **Create GitHub App**;
  GitHub sends you back here and the Worker swaps the one-time code for the App's ID + private key and stores it like
  *Add a GitHub App* (key encrypted, never shown; the App's client and webhook secrets are not kept). The page then
  shows the App's install link: install it on your account or send it to a friend, then approve the installation.
  The permission list can be edited before creating (e.g. remove one GitHub refuses); permissions GitHub adds later
  can be ticked on the App's settings page. The creation link works once, for 1 hour, and only from a logged-in
  admin page.

More: [USAGE.md → Extra GitHub tokens](USAGE.md).

### Token classes, "only for" and groups (owner 2026-12-15)

Every extra token and extra App has a **class**. It decides what a connection whose "GitHub tokens it may use" is
`default` gets:

| class (page) | value | default connection gets | default for |
|---|---|---|---|
| all · full | `full` | read and write (the old behaviour) | PATs |
| all · read | `read` | reads only; an App then mints an installation token GitHub itself limits to reading | - |
| only listed | `off` | nothing; only connections that name it | Apps (added by hand or with the one-click button) |

- **Naming a token in a connection's list always allows it** (read + write), whatever its class.
- **only for**: owner or owner/repo patterns, e.g. `friend friend2/proj` or `friend/p*`. Empty = everywhere the token
  reaches. It applies everywhere, also to connections that name the token. `*` stays inside one part (`fr*` = owners
  starting with fr; `friend` alone = `friend/*`).
- **Token groups** (box under the table, one per line): `friends = de-zone, full-app:di-kun`. A connection's list can
  then say `@friends`. No groups inside groups.
- **One installation of an App**: `<App name>:<account>`, e.g. `full-app:di-kun` (only that account's installation),
  `full-app:*` = every approved installation (same as `full-app`). The pickers suggest groups and approved installations.
- **Read-only connections** (tier read-only): the Worker sends `x-mcp-read-only: 1` (a client cannot set it). On
  `default` they get no extra tokens at all (unchanged). Tokens they name are used for reads only, and Apps mint a
  read-only installation token (every permission at read; `workflows` / `profile`, which have no read level, dropped).
- A PAT can't be limited by GitHub, so "read" for a PAT is enforced by the runner; for an App GitHub enforces it too.
- Every change is in Recent admin events and in the backup snapshot (names, classes, scopes, groups; never a token).
- `server_info` -> `extra_tokens.tokens[]` shows `use` and `scope` per token.

<a id="token-rules-per-repository-worker-0260--runner-0510-todo-156-token-per-repository"></a>
### Token rules per repository

Optional, server-wide: for chosen repositories, which token their calls should use. One rule per line; the first
matching line wins; repositories without a rule keep the normal choice.

| Line | Meaning |
|---|---|
| `owner/repo = main` | prefer your own token (PAT) for this repository |
| `owner/* = reserve` | prefer the reserve GitHub App (for example `my-mcp-reserve`) for every repository of `owner`; commits show the app as author |
| `friend/game = friend` | prefer the extra token named `friend` |
| `friend/game = friend only` | **only** that token: a call it cannot do (no access, no push permission, out of calls, not allowed for the connection) is refused with `REPO_TOKEN_RULE`, nothing is sent |

- `*` matches any part of a name, never the `/` (`*/docs`, `me/web-*`). Aliases: `mine`, `pat`, `user` = main;
  `app`, `bot` = reserve. Lines starting with `#` are notes.
- The **Add a rule** helper builds a line from a repository (choices from your repositories), a token and *only*;
  **Save rules** stores the whole list. A rule naming an unknown extra token is refused.
- **A rule never widens a connection.** The connection's *GitHub tokens it may use* and *extra tokens* still apply.
  A soft rule then falls back to the normal choice; an `only` rule refuses.
- Order of precedence: the call's own `token` argument / the connection's identity pin → **internal actions** setting
  (below, for the server's own calls) → repository rule → normal choice.
- Applies to the server's own tools, `github_api`/`gh_run` REST calls and the official tools that name `owner` +
  `repo`. The runner picks up a change within about a minute (no restart). `server_info.tokens.repo_rules` shows the
  rules in force; `server_info.tokens.rules` counts uses and fallbacks.

<a id="internal-actions-todo-157-token-for-the-servers-own-calls"></a>
### Internal actions

GitHub calls the server makes for itself, not for a tool result:

| Area | What it is |
|---|---|
| `audit` | writing the audit log to `AUDIT_LOG_REPO` (not used when the secret `AUDIT_LOG_TOKEN` is set) |
| `labels` | repository look-ups for the confidentiality labels on results |
| `guards` | read-only safety checks before writes (the workflow-file guard for merges and ref moves) |
| `polling` | `wait_for_checks` polls (TODO #164 "wait_for_checks tool"; many small reads). **Default reserve.** A soft area: a repository rule or an extra token for the repository still comes first |
| `logs` | TODO #172 (b) "keep runner logs": copying finished runner job logs to `LOG_KEEP_REPO` (see OWNER-SETUP). **Default reserve** |

Each area: **auto** (default for audit / labels / guards: your token until it runs low, then the reserve), **reserve** (the reserve
GitHub App, e.g. `my-mcp-reserve`: saves your own 5,000 calls/hour, which every app you authorized shares) or **user** (always your token).
A choice that cannot run now (reserve switched off, out of calls, or not allowed for the calling connection) falls back
to auto. `labels` and `guards` keep the calling connection's token limits; `audit` does not (the log is the server's
own business). Stored with the extra tokens (no repository variable, so no workflow-file change was needed); the
runner reads it within a minute. A repository variable / local-mode setting `INTERNAL_TOKEN` (e.g.
`audit=reserve,labels=auto,guards=auto,polling=reserve,logs=reserve`) is used only while the Worker sends none. `server_info.tokens.internal_token`
shows the choice in force and `server_info.tokens.internal` counts uses (`audit:reserve`, `labels:fallback`, …).

The reserve app has read and write access to actions, actions variables, administration, artifact metadata, checks,
code, commit statuses, issues, pull requests, secrets and workflows on all your repositories (installation settings,
checked 2026-12-08), so every internal area can run on it.

## GitHub identities and hourly limits

Open **GitHub Apps** in classic or **Keys → Apps** in the new console. The inventory includes the reserve App, selected full App, other configured Apps and Connect installations. App IDs identify Apps; installation IDs identify individual account grants. The reserve is configured through the runner, not an editable extra token. Only the existing approval controls change access.

The inventory uses authenticated runner status without waking a runner or asking GitHub for new samples. When asleep, the last reported installation metadata is shown without a live balance. A dash means not observed. GitHub's core quota window is distinct from this process's rolling 60-minute call count. Totals deduplicate known shared accounts and installation IDs. See [server_info](commands/server_info.md) for counting rules.

## Other accounts via the App

Shown when the optional connect GitHub App is set up ([OWNER-SETUP.md - Connect App](OWNER-SETUP.md#connect-app-other-accounts-repositories-without-their-pat-optional-187)).
One row per installation the runner saw (it re-lists them every 5 minutes): **account** (`(org)` for an
organisation), **installation** id, **repositories** (`all` or `selected`, and how many), **permissions** they granted,
**state** and a button.

| State | Meaning | Button |
|---|---|---|
| pending | Installed, not approved: never used. Anyone can install a public App, so check the account first. | **Approve** |
| approved | Calls on that account's repositories (only the ones they selected) use the App. | **Revoke** |
| approved (suspended by them) | They suspended the installation; nothing works until they unsuspend it. | **Revoke** |
| approved, not installed any more | They uninstalled it (access ended at once on GitHub's side). | **Revoke** (tidies the list) |

- Approval is per installation id **and** account: a re-install gets a new id and is pending again.
- **Revoke** takes effect within about a minute (the runner re-reads approvals every 60 s).
- Commits made through the App show `<app-name>[bot]` as author. Name in audit lines, connection token lists and
  repository rules: `app:<account>` (`app:*` in a token list = every approved installation).
- Your own owners (the `ALLOWED_OWNERS` variable as you set it) never use the App, even if you install it on your
  own account.
- Approve / Revoke start a profiles snapshot: the private config repo gets `profiles/connect.json`.

## App commands (full_app)

- With a `-perm:` or `-cat:` restriction, GraphQL requires the exact `+graphql-query` or `+graphql-mutation` name. A wildcard is not enough. Direct denies and risk ceilings still win. Each pattern permits at most 4 `*` characters, counted before consecutive wildcards collapse. Until corrected, a stored over-limit deny matches every command and an over-limit allow matches none.
- For `update-a-repository`, `allow_forking` and `is_template` qualify for risk 3 only on a verified public repository and only alongside other risk-3 fields. Private, internal and unverified targets require risk 5. A preview may read public metadata; execution checks visibility again. Template creation checks both source and destination owners.
- App setup defaults to public so other accounts can install it. Select **Private App (owner only)** for `public: false`. Use one setup tab at a time: one pending manifest state is shared for 1 hour; another tab can replace it. The exchange code is single-use. The start route validates preference and class; the completion route checks the name again and defaults an unknown class to off.
- At most 20 signed-in users per App. Remove a user before polling at capacity. Failed storage or user lookup triggers best-effort revocation when a client secret is available. If renewal fails, the existing access token remains usable until expiry. Check **Signed-in users** and sign in again if the warning persists.

Owner 2026-12-15. Page **App commands** (`/admin/commands`). One tool, `full_app`, runs any of about 1240 GitHub REST
commands (112 repository, organization, user and enterprise permissions) with the installation token of the
full-permission App (owner guides in the config repo: `FULL-PERMISSION-APP.md`, `CREATE-FULL-APP-BY-HAND.md`).

- **On / off for the server** + **which App**: off = the tool is hidden and refused for EVERY connection from the next
  call, whatever a connection may do. Switching it ON asks first (Cancel unticks the box and changes nothing);
  switching off never asks. **Switch off now** is also on the Overview page.
- **Per connection** (table on the page, or the side panel field "App commands"): `off` (default) or the highest risk
  1-5, then optional `+pattern` (allow only these) and `-pattern` (never these). Patterns: command names with `*`,
  `perm:issues`, `kind:R|O|U|E`, `cat:repos`. Example: `3 +perm:issues +perm:pull_requests -delete-*`. Add the word
  `tokens` to let that connection see credentials some commands return (runner registration tokens ...); without it
  they are always hidden.
- Risk: 1 harmless read, 2 sensitive read, 3 normal write, 4 destructive / security write, 5 critical /
  account-wide. Rules: `scripts/full-app-risk.json` (catalog: `scripts/gen-full-app-catalog.mjs` from GitHub's own
  permission list).
- Every call is ALSO judged like the equivalent `github_api` request: level, repository list, write branches,
  protected paths, workflow files, code guard, API rules. Read-only connections get a read-only App token.
- **Find and run a command**: search by words / permission / kind / risk, **Use** fills a form (path parameters,
  account, query, body), **Dry run** shows the request, **Run** runs it as you (risk 4 and 5 ask first). Every GUI run
  is in Recent admin events with its result. The result line says **done**, **refused / failed**, **preview ready
  (nothing was sent)** for a dry run, **not run: ...** when nothing reached GitHub (e.g. runner asleep), or
  **outcome unknown - check before you run it again: ...** when the runner was asked but no clear answer came back
  (the command may have run). Risk 5 shows a red warning pop-up first (nothing to type). GUI runs work even while the server
  switch is off (the switch is for connections), and never write workflow files.
- **Warnings**: a save that WIDENS a connection's App commands (switched on, risk raised, deny removed, allow list
  widened, `tokens` added) asks first, in the table and in the side panel; risk 5 or `tokens` gets the big red
  warning. Narrowing saves without a question.
- **Switch off now** is available even if the chosen App was removed from the GitHub Apps page. This separate
  switch is read from KV per call. Allow about 60 seconds for propagation (estimate, not a deadline);
  verify it independently of the agent Stop. The optional code lock uses the agent Stop's profile timing.
- **Signed-in users** (GitHub Apps page): commands that act as a user need a user's own sign-in to the App. **Off by
  default** per App (tick **user sign-in on**, confirmed): while off nobody can sign in, and existing sign-ins are kept
  but neither used nor renewed (**Remove** deletes them). Your own account's user commands already work through your
  PAT with the ordinary tools, so this is only needed for other people's accounts. Pick the App, **Sign in a user**, open the link, type the code (signed in to GitHub as that user) and authorize; the page
  notices by itself. Needs **Enable Device Flow** ticked in the App's settings (GitHub says so if not). Sign-ins last
  8 hours unless you save the App's **client secret** (App settings -> Client secrets -> Generate; then they renew
  themselves) or switch off "Expire user authorization tokens" in the App's settings. Tokens are stored encrypted and
  never shown; **Remove** forgets one.
- **Use** on a found command builds a form: path parameters (required), then its query and body fields from GitHub's
  REST description (required ones marked *, allowed values as a list, true / false for switches, JSON for lists and
  objects). The query / body boxes below still work and win over a field with the same name.
- **Per-connection chips**: the patterns of each connection's setting show as chips (x removes one); add one with
  "never (-)" / "only (+)" + a pattern (suggestions: every `perm:` name, `kind:R/O/U/E/A`, `delete-*`, `graphql-*`).
  Next to it, a live count: how many of the commands the setting allows, by risk. Save still asks before widening.
- Each page loads only its own data (Apps page: tokens + approvals; Backups page: backups ...); **All** loads all.
- **Check installations + missing permissions**: lists the chosen App's approved installations and, for each, the
  permissions the App commands use that it does not have (fix: App settings -> Permissions; the installation owner
  then accepts the new permissions).
- **GraphQL with the App** (folded box under the command runner): query = risk 2, mutation = risk 5 (a red warning pop-up asks first);
  dry run first, every run logged.
- Creating an App here: **Permissions** has two fill buttons - the verified set (55, GitHub's published list) and
  **every permission the App commands use** (experimental: GitHub's published manifest list is shorter than its web
  form; if GitHub refuses it, use the verified set and tick the rest on the App's settings page).
- The App chosen here should keep class **only listed**: choosing an App with another class shows a warning, and
  changing its class to "all" asks first (it would give every default connection its token for ordinary tools).
- A connection's "GitHub tokens it may use" list does not limit App commands: an App commands level is its own
  permission. A connection limited to listed repositories runs repository commands only.
- The switch and the chosen App are backed up as `profiles/full-app.json` (per-connection levels are in
  `profiles.json`). The tool list of a client follows a change within 60 s; calls follow at once.
- Not covered: about 100 account commands that need a user token (marked), and endpoints that need no permission at
  all (use `github_api`).

## Pages

The admin page is split into pages (same login): Overview (`/admin`), Connections, Tokens & routing, GitHub Apps,
App commands, Server settings, Backups & security, Usage - each at `/admin/<page>`; **All** (`/admin/all`) shows
every section except Usage on one long page, as before the split. Errors of the page itself show in a bar under the
page tabs on every page. The **GitHub Apps** page shows
every App's steps (created, installed, approved, used by App commands) with Install / Settings links, the add form
(class chosen at once; new Apps default to "only listed"), the one-click full-permission App and the installation
approvals.

## Backups and restore

Every save on the page is already copied to the private config repo by "ops: profiles snapshot" (see
*Earlier versions* under [Connections](#connections)): `profiles/profiles.json` (connections + presets),
`settings.json`, `tokens.json` (token page choices, never a token) and `connect.json` (connect-App approvals). Its git
history keeps every version. The **Backups (private config repo)** section adds **named saves** and **restore**. Each
button starts the workflow "ops: profiles backups" (`profiles-backups.yml`), because only GitHub knows the config
repo. A job takes about a minute; the page re-reads the list every 20 s for 2 minutes.

- **Save the current state as** `<name>` + **Save**: writes `profiles/saves/<name>/` in the config repo. Names: 1-40
  of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. At most 50 named saves. Saving under an existing name asks
  before it replaces it.
- **Refresh list**: re-reads the named saves and the last 30 snapshot commits from the config repo.
- The table lists **latest snapshot** (the current copy in `profiles/`), every named save (time, number of
  connections, **Delete**) and recent snapshot **versions** (commit, time, message). Each row has **Restore**.
- **Restore these parts**: tick any of *connections + presets*, *settings*, *token page*, *connect-App approvals*
  (all ticked by default), then **Restore** on a row. It asks first.
  - connections: each connection in the backup replaces the live one and gets an undo entry ("before restore") in
    *Earlier versions*; connections not in the backup stay as they are. Presets are replaced using the same name and permission checks as Save. Preview and restore report skipped presets in `problems`.
  - settings: applied at once **and** written to the repo variables, so the next "ops: apply Worker settings" run
    does not undo them.
  - token page: default preference, internal actions, repository rules and per-token preference. Tokens are never in
    a backup: a token that is not on the page now is reported; add it again, then restore once more.
  - connect-App approvals: With a runner report, the backup replaces the list. Matching existing ID/account pairs stay approved even if the report is partial. New pairs require runner confirmation. Without a report, current approvals remain unchanged; restore again after the runner has reported. If current approvals cannot be read, this part is skipped. Preview and restore list problems and additions in `problems`.
- **Delete** removes a named save (it stays in the config repo's git history).
- The line under the table shows the running job and the last result (`PROBLEM - ...` if something failed).
- Needs `GH_REPO` and `MCP_GH_PAT` (Actions write), like the hand-over.

## Tools listed directly

With prefix listing (the default), the tools ticked here appear as their own tools, so a client can ask for
confirmation per tool. The rest stay reachable through the `github` tool.
- Tick tools, add other names if needed, then **Save**. **Default** and **None** are shortcuts.
- The choice applies at once and is also saved to the repo variable `LISTED_TOOLS`.
- It applies to every connection.

## Runner settings

These are repo variables the runner reads when it **starts** (upload limits, queue, …). Each row shows the value, the
default, the allowed range and what it means.
- Empty = default (the variable is deleted). `off` = no limit.
- A running runner keeps its values until it stops or is replaced. Click **Hand over runner now** to apply them at once.
- Rows marked *Worker, applies at once* are Worker settings (e.g. `MCP_MAX_BODY_MB`).
- An AI agent can change the same variables with `gh variable set NAME --body VALUE`.
- **Log rows** (help text starts with "Logs:") set how often and how big the server writes its logs:
  - audit log: `AUDIT_FLUSH_MS` (how often), `AUDIT_FLUSH_AT` (write early at N waiting lines = biggest commit),
    `AUDIT_MAX_BUFFER` (lines kept in memory), `HEARTBEAT_MIN`;
  - runner logs to `LOG_KEEP_REPO`: `LIVE_LOG_EVERY_MIN`, `LIVE_LOG_MAX_KB`, `LOG_KEEP_EVERY_MIN`, `LOG_KEEP_RECENT`,
    `LOG_KEEP_MAX_PER_SWEEP`;
  - log repo size watch: `STORAGE_EVERY_MIN`, `STORAGE_WARN_MB`, `STORAGE_FULL_MB`.

  Rows without "off" in their range refuse `off`.

## Auto-off timer

Enter N minutes and click **Set** to turn the page off after that time. **No timer** keeps the page on until you run
"admin: turn admin page OFF". **Set** with an empty box does nothing (it says so); **Set** with 0 asks before it
removes the timer.

When the timer runs out, the page is off at once. Within about 5 minutes the Worker also starts the OFF workflow
itself, which deletes the passcode file.

## Login mode

Choose `both`, `either` or `default` (= the variable `ADMIN_LOGIN_MODE`).
- The password is asked only at login. Weakening to `either` shows a warning pop-up first (no second password ask)
  and is logged in Recent admin events as `WEAKENED`.
- The next ON run applies `ADMIN_LOGIN_MODE` again.

## Recent admin events

The last 50 actions, newest first: logins (ok / refused), saves, resets, restores, presets, token adds and removes,
settings, timer, login mode, hand-overs, emergency stop / resume. The list starts empty after each
"admin: turn admin page OFF" run (the permission snapshots in your config repo keep the history of permissions).

### Weekly event files

The same events can be kept for good in a repository: one file per ISO week, `events/<year>/W<week>.jsonl` (UTC,
one JSON line per event: `at`, `text`, `seq`), append-only.

The card **Keep the events for good** sits under the event list on the Overview page:
- **Write the events to a repository** (on / off), **Repository** (pick from the list or type `owner/repo`),
  **Branch** (empty = `main`), **Written with** (always the main token in this version), then **Save**. Switching it on, or changing where the files go, asks once in a pop-up: the
  files are kept for good and everyone who can read that repository can read them, so use a private one.
- **Write now** writes the waiting events at once. The line above the fields says how many are waiting and how the
  last write went.
- **Older weeks** lists the week files, newest first. Choose one to read it, newest event first, 50 at a time
  (**Show older**).
- The card never asks for the password. It follows the light or dark setting of your device.

- **Off by default.** Settings are in KV `events_cfg`: `{on, repo, branch, identity}`. Set them with
  `POST /admin/api/events {action:"config", on, repo, branch?, identity?}`. `repo` is `owner/name`; a good choice is
  your own private config repo (the one that already holds the permission snapshots). `branch` defaults to `main` and
  must exist. `identity` is `main` (the main token; nothing else can be chosen in this version); it needs
  write access to the contents of that repo.
- Every logged event gets an id that never changes and waits in a queue until it is in its week file (at most 500
  wait; older ones are dropped and counted), also while the feature is off. Secrets are cut out of the text first
  (tokens, keys, `password=`, cookies, runner tunnel addresses …). The queue is kept in the server's own lock object
  (a Durable Object), not in KV: **an admin save costs no extra KV write**. The event is saved with the change it
  describes (a line of the admin log); if the queue cannot be reached at that moment, the next save, page load or
  "Write now" hands it over again. While the page stays on, an event of a successful save is kept until the queue
  has it. It is not kept across switching the page off (see "Switching the page off" below), and the limits named
  below (too many waiting) can drop one; drops the server knows of are counted.
- The cron trigger writes the queue to the repo when the feature is on and something is waiting, at most once per
  10 minutes (also after a failed try). Off / waiting / nothing to do costs no KV write; the only KV read is the
  look at the receipts every 15 minutes (96 a day).
  `POST /admin/api/events {action:"flush"}` does it at once (needs `repo` set; works while `on` is false).
- Only ONE write runs at a time. A second "Write now" (or the cron) during a write joins it instead of failing. A
  write is bound to the saved repository, branch and settings revision: if you change them while it runs, what it
  wrote stays where it was written (the last-write line names it) and the waiting events go to the new place.
- One write handles at most 4 week files and 20 GitHub calls; the rest waits for the next one (`more: true`).
- **The cron's calls are shared.** Cloudflare's Free plan allows 50 calls to other servers per cron run. The older
  cron jobs run first; the event files start only after them and use what is left (4 are kept spare, never more than
  20). With fewer than 4 left nothing is started in that run and the 10 minutes are not used up. The calls are
  counted by a fetch that the cron hands to each of its jobs - nothing global, and requests served at the same time
  are not counted. Every cron job takes that fetch. If a future job is added that does not, list it in
  `CRON_UNCOUNTED` in `worker/src/index.js`: then what is left is not known, the cron writes no event files, the
  events wait in the queue and "Write now" writes them.
- **Redirects.** The platform counts every hop of a redirect as a call. The event files' own requests never follow
  one: a 3xx answer is one failed call, nothing is sent to the new address, the events stay queued and the next
  run tries again. The older cron jobs send their requests exactly as before (redirects followed); if one of their
  answers was redirected, or one of their calls ended without an answer, what is left of the 50 is not known for
  that run and only the event files sit it out.
- **A week file never grows past 2,000,000 bytes.** Before a write the size of the file as it would be (UTF-8
  bytes) is worked out; over the limit nothing is sent. Reading stops at the limit too (the announced size is
  looked at first, then the body is read in pieces and given up as soon as it is too long). That week's events stay
  waiting and no file is ever deleted or shortened. A full week is set aside in the queue (`outbox.full` in GET,
  `blocked` in the answer of the write that found it). Every week that still has events waiting can be set aside
  (there is no smaller limit than the queue's own 500 events), and the mark belongs to the repository and branch
  the file was full in: choose another place and the week is an ordinary week again. Every write works in the
  order the queue gives: the weeks that can be written first, full ones only after them - so a full week never
  holds up another one, also when a cron run has only a few calls left. The cron tries a full week again after 6
  hours; "Write now" tries the full ones every time, after the others, the one tried longest ago first. To free a
  full week you can move its file away in the repository; the next write then starts a new file for it.
  Not measured yet: whether reading, merging and measuring a file close to 2,000,000 bytes fits the Free plan's
  10 ms of CPU time per run on Cloudflare itself (a local Node check of that work alone took about 20 ms). If it
  does not, such a write fails, the events stay queued, and the limit has to come down.
- **Changing the settings while a write runs.** The queue notes a permit each time it clears one file for writing.
  A permit is kept apart from the job: it stays open until its writer reports back, or 30 seconds passed (a writer
  does not use a go-ahead that took more than 10 seconds to arrive), also when the job's time ran out or another
  job took over. While one is open no other writer gets one. If you switch off or choose another place, the answer
  of your save says how many are open: `may_start: 1` and a note "at most 1 more write to the old place may still
  start", or `may_start: 0`. Nothing further is written with the old settings.
- **The card.** Save and "Write now" are off until the settings were loaded once (and while they cannot be
  confirmed). If loading fails, what you typed and what was loaded before stay; "Try again" reloads. Save sends
  the revision the card showed (`rev`); if another one was saved meanwhile the server changes nothing (400,
  `changed: true`) and a pop-up says so. "Write now" is off while the fields differ from what is saved, and asks
  in a pop-up that names the saved repository, branch, how many events wait (or "not known") and that what is
  written is kept forever; Cancel sends nothing. No password is asked. The status line also says when the number
  waiting is not known, when a write is running, when the settings are unconfirmed, how many week files are full
  and how many receipts were lost. A note about a write that may still start is shown before the card refreshes.
- **When an answer does not arrive** (network, or a reply that cannot be read): nothing is sent again by itself.
  *Write now:* every click carries an id of its own (`op`); the queue keeps what that click led to (the last 64
  clicks, no KV write) and the card asks for exactly that (`GET /admin/api/events?op=<id>`): "this write is on
  record: it wrote ... / failed (...)", "nothing was waiting" or "still running". **No record of the click is not
  an answer** (`state: "none"`, `known: false`): the click may not have arrived yet and can still write, or its
  record is no longer kept. Then, and whenever the server cannot say, the card shows **"Outcome unknown"**, asks
  you to check the week list, and keeps both buttons off. "Try again" asks once more (it does not write). "I
  have checked the week list" is the way back when asking cannot settle it: the card is read again and can be
  used again; the click is not sent again. The card never says "nothing was written" unless the server has a
  record that says so, and never concludes anything from the last write shown on the page - that may be someone
  else's. An answer about a click that is no longer the one on display (you acknowledged it, or clicked again) is
  dropped; it never clears or reports another click. *Save:* "Nothing was changed" is only said when the server
  refused the save. When the queue's answer is lost, the server reads the settings back from it (it does not
  send them again): saved -> the answer is "saved" with a note; anything else -> **"Outcome unknown"**
  (`unknown: true`). That includes a read-back that still shows the old revision: the save may still arrive, so
  the message is "reload in a moment", Save stays off, and "Try again" reloads the card (it sends nothing). If the settings can only be shown from the stored copy (not
  confirmed), it says "the saved state is unconfirmed - reload" instead, and the line under the fields says
  "Saved state unconfirmed" rather than "Saved".
- **Known limits of this version** (planned for the full-version PR): receipts are not kept when the page is
  switched off or its timer runs out (they need a place of their own, apart from the page's key, with a
  generation and an acknowledged retirement); repositories that use SHA-256 object ids are
  not supported, and GitHub's 422 answers are told apart only roughly (about the sha = try again, anything else =
  stop) (review item S10); the
  week viewer does not tie its pages to one version of the file, so a file that changes while you page through it
  can show a line twice or skip one (review item S14) - close and open the week again.
- `GET /admin/api/events` gives `cfg` (with `rev`), `outbox` (count, dropped, oldest, newest, `unqueued` = saved but
  not yet in the queue, `busy`; `null` + `outbox_error` when the numbers are not known), `last` (the last write try),
  `identities` (always `["main"]`) and `weeks` (newest first; `weeks_error` if GitHub refused). `GET /admin/api/events?path=events/2026/W51.jsonl`
  reads one week, newest first: `events`, `total`, `more`, `next`; pass `&before=<next>` for the older page and
  `&limit=N` (default 100). Times come back in one form (`2026-12-16T10:00:00.000Z`), whatever the file holds;
  `before` takes only a `next` value (anything else: 400). No answer ever holds a token value.
- **Where the settings live.** The queue object holds the settings and gives every change a revision that only
  goes up; KV `events_cfg` is a copy (read once, when the object has none yet). A save is done when the object took
  it (otherwise 503 and nothing changed). A job is made for one revision: before every write and before events are
  taken out of the queue the object checks that it is still the same job, the settings were not changed since (also
  off / another token), its time has not run out and the events are its own. A second "Write now" joins the running
  job and gets that job's result (`job` in the answer). If the object cannot be asked, the page shows the stored
  copy (`cfg_unconfirmed`) and saving / writing answer 503.
- **Written with the main token only (this version).** The event files are written and read with the Worker's
  own main token. Tokens and Apps from the token page are not used for them and cannot be chosen (the card shows no
  choice); the token page and sign-in work exactly as before this feature - nothing about the token page is kept
  anywhere else.
- The queue lives in an object instance of its own (`admin-events`), not in the one that sign-in and the save lock
  use, so queue work never makes a sign-in wait.
- **Switching the page off, or the timer running out** does exactly what it did before this feature: the `admin`
  key is deleted (DISABLE: three deletes, no read, no write - it also works when KV takes no more writes that
  day), nothing is kept in its place, and a sign-in never waits for anything the event files do. **Receipts are not
  kept across that in this version:** an event the queue had not taken yet when the page went off is not written
  to the event files. In practice that is the last save or two, and only if the queue could not be reached right
  after them. When the timer runs out, the copy of the admin doc the server has in hand is offered to the queue
  once more, in the background; what does not arrive is counted as dropped. For DISABLE the admin doc is not read,
  so such events are not counted. Switching the page on again while it is still on carries the unconfirmed
  receipts into the new admin doc.
- A timer that ran out: the page is deleted exactly as before this feature - `delete admin`, then the clean-up
  mark - and when the cron or a page load (also the load of this card) notices it, no sign-in lock is held for
  that, so a sign-in never waits for it. The card's own load checks the login against the newest page under the
  lock (that one read), gives the lock back, and only then does the delete. **Known limit, as before this
  feature:** a page that is switched on again while that delete is on its way can be deleted by it; a guard for
  that is on the list for the full version.
- A saved preset is written to the event files as tier + number of repo patterns; Recent admin events shows the
  line as before.
- "extra token: repository rules: N rule(s) saved" - the log names the operation and a count, not the text of the
  rules box (it keeps your comments). Event text is cleaned of secrets when it is logged and again when it is shown.
- **Receipts.** Every logged event is also kept in the admin doc's own list (`pending`: id, time, text), saved in
  the same write as the change - not tied to the 50 lines shown. A receipt stays until the queue confirmed it. The
  cron offers the list again every 15 minutes (one KV read, no KV write), so nothing depends on someone opening the
  page. At most 300 receipts / 150,000 characters are kept; beyond that the oldest goes and is counted
  (`receipts.dropped` in GET, next to `receipts.kept` and `outbox.unqueued`).
- The viewer's `next` is a position (`o<number>`: how many older events are left), made by the server; it holds
  nothing from the file. A credential field (`token`, `secret`, `password`, `key` ...) whose value is an object or
  a list is cut as a whole, however deep it goes. A `restore ...` label can only come from a real restore.
- The line that is written is cleaned of secrets once more at the moment of writing, so events queued by an older
  version are written with the current rules. Files already in the repository are never rewritten.
- "settings applied (…)" names who applied them with one of a few fixed labels (`admin page`, `deploy`,
  `worker-settings workflow`, `layout test`, `layout test restore`, `workflow`, `restore …`); any other `source`
  sent to `/admin/control` is recorded as `workflow (other)`.

## PC: Actions fallback

With `PC_PROVIDER=on`, open **Maintenance → PC: Actions fallback** or **All**. This control does not require the audit inbox. The default is **OFF**. Enabling would send eligible calls and data to GitHub Actions when the PC is offline and use Actions minutes. Even after confirmation, enabling is refused until eligible routing is ready.

Clear the checkbox and choose **Save** to persist OFF. **Reload** discards edits and reads the saved time and actor. If the policy cannot be read, fallback stays OFF and saving is blocked. Restore access or repair the policy, then reload. Wake and Hand over now cannot override this decision.

## PC inbox (preview)

Open **Maintenance → PC inbox** or **All** with the owner login. The section requires PC mode, inbox recording
and audit enabled. It never turns those deployment switches on. Select **Unattributed** or a PC (numbered in
sorted connection-name order). **Refresh inbox** reads just the selected object. Records, principals, file paths
and credentials are not displayed. Review waiting records and bytes, open groups, gaps by reason, failure count,
last archive time, next due time and each target's result. `pending` means no verified result on this attempt.

**Save inbox settings** overrides the deployment for this inbox only. Choose 0–3650 days (default 7; 0 disables
only the age trigger) and 1–3 distinct private repositories, with branch and PAT secret name or App authentication.
Never enter a credential value. A conflict warning indicates that the override differs from deployment settings.
**Use deployment settings** removes the override after confirmation. Neither action edits repository variables.

**Archive now** schedules work; it does not certify publication. A **BLOCKED** warning means a sealed prefix
prevents PC release and configuration changes. Check its age, destinations and results. Do not disable archiving.
Repair access first. As a last resort, confirm **Abandon sealed batch**. This cancels retries and removes only
the current seal, leaving records, counters and the release frontier intact. Recent admin events records the
action. Check for duplicate copies if one target already verified. See [recovery](TROUBLESHOOTING.md#pc-inbox-archive-preview).

## Common tasks

| Task | Steps |
|---|---|
| Let ChatGPT (or Claude.ai) write | 1. Open the admin page, click the line *OAuth: ChatGPT* (or *OAuth: Claude*). 2. Preset list → *For AI chats* → *AI chat with writes (ChatGPT / Claude, no deletes)* → Apply. 3. Optional: repos `me/that-repo` to keep it to some repositories, write branches `chatgpt/*` to keep it off main. 4. Save; the widening warning asks you to confirm. The next ChatGPT call can write. To undo: *Earlier versions* → Load → Save, or preset *Risk 1: Reviewer*. |
| Let a new agent write to one repo | 1. Give it a key: add it to `MCP_KEY` and redeploy. 2. Its line appears as read-only; click it. 3. Preset *Risk 3: Branch writer* → Apply, then repos `me/that-repo` (or apply your project preset). 4. Save, then confirm. |
| Make a project preset | Open any connection, set tier / repos / branches for the project, type a name (e.g. `TDrive project`) → **Save these settings as a preset**. Next time: open a connection → choose it → Apply → Save. |
| Approve a chat app (OAuth) | 1. Set `OAUTH=on`. 2. Sign in from the app and approve with the master password. 3. Its row appears; set tier and repos. 4. Save. |
| An app reconnected and lost its permissions | Its new row shows **Reconnected?** → **Restore these permissions**. |
| Work in a friend's repository | 1. Extra GitHub tokens → Add their fine-grained PAT. 2. After the next runner start (or Hand over runner now), check that *runner check* says ok. |
| An agent misbehaves | If you know which row: untick **on**, then Save. If you don't: 1. **Emergency stop**. 2. Investigate in the audit log. 3. **Resume**. 4. Switch off the culprit. |
| Runner seems stuck or slow | Read the alert in Status, then **Hand over runner now**. |
| Check everything still works after a change | Status → Self-check → **Run** end-to-end (and write safety / tool matrix if you changed permissions or tools); **Refresh results** after a few minutes. |
| Apply a changed runner setting now | Save it in Runner settings, then **Hand over runner now**. |
| Give a connection temporary access | Set **expires** on its row. The Status panel warns 7 days before. |
| Done for today | **Log out**. For safety, also run "admin: turn admin page OFF" or set the auto-off timer. |
| Go back to an older full state | Backups → tick the parts → **Restore** on a named save or a snapshot version (see [Backups and restore](#backups-and-restore)). |
| Undo a bad permission change | 1. Open the row → **Earlier versions** → **Load** the one before the change. 2. Check the fields, then **Save**. Click **Show all** for older ones (up to 500 kept). Older still: open the private config repo → `profiles/` history (snapshot commits) and copy the old values back on the page (or into `PROFILES_CONFIG`). |

## For an AI agent (API)

The page is a thin client over JSON endpoints under `/admin/api/`. Every request is same-origin and uses the session
cookie. Every POST also needs the header `x-admin: 1` and `content-type: application/json`.

An agent normally does **not** use these endpoints, because it has no session. Agents change the same things through
GitHub instead:
- repo variables plus the workflow "ops: apply Worker settings";
- the secret `PROFILES_CONFIG` plus a deploy (see the import note below);
- for a hand-over: `gh workflow run runner.yml -f reason=handover -f slot=<other slot>`. The live slot is in
  `server_info` → `lifecycle.slot` (`default` or `h`); use the other one (`h`, or `""` for default). A runner the
  Worker wakes after a sleep always starts on the default slot, so do not assume the slot of the last hand-over.

| Endpoint | Does |
|---|---|
| `GET /admin/api/connection?list=1` | read-only agent summaries without first-run seeding |
| `GET /admin/api/connection?id=ID` | one agent with normalized settings and history; unknown ID returns 404 |
| `GET /admin/api/state` | connections (each row with `history`: earlier versions, newest first), login mode, listed tools, events |
| `POST /admin/api/quota-settings` | Save `cf_quota_saver` (empty inherits), `cf_quota_saver_percent`, `cf_quota_alert_percents` together as strings. |
| `GET /admin/api/status` | status line data, alerts, last hand-over, emergency-stop state |
| `GET /admin/api/suggest` | choices for the list fields: `repos` (+ `repos_error`), `workflows`, `tokens`, `tools`, `branches`, `paths`, `api`; reads only (one GitHub call per 5 min) |
| `POST /admin/api/test` | `{id, tool, args:{owner, repo, branch, path}, profile?}` -> `{allowed, effect, code, reason}`; writes nothing |
| `POST /admin/api/presets` | `{action:"save", name, fields}` · `{action:"delete", name}` (state shows `presets` + `builtin_presets`) |
| `POST /admin/api/connection` | `{id, profile, base?, from_history?}` save · `{id, reset:true}` · `{id, restore:true}` · `{id, dismiss_restore:true}` |
| `POST /admin/api/stop` | `{action:"stop", confirm:"stop"}` · `{action:"resume"}` |
| `GET/POST /admin/api/tests` | latest run per suite · `{suite:"e2e"/"safety"/"tools"/"protocol"}` starts one |
| `POST /admin/api/handover` | `{confirm:"handover"}` |
| `GET/POST /admin/api/tokens` | list (with `repo_rules` and the internal-actions choice) · `{action:"add"/"remove"/"prefer"/"default"/"rules"/"internal", …}` |
| `GET/POST /admin/api/backups` | named saves + recent snapshot versions + last result · `{action:"save", name, overwrite?}` / `{action:"delete", name}` / `{action:"restore", from:"latest"\|"save:<name>"\|"commit:<sha>", parts:["profiles","settings","tokens","connect"]}` / `{action:"refresh"}` — each starts `profiles-backups.yml` |
| `GET/POST /admin/api/connect` | connect-App installations (`installations`, `gone`) · `{action:"approve"/"revoke", id}` |
| `GET /admin/api/usage` | usage numbers: `?days=N` (1-400), `?days=all` or `?from=…&to=…` (see [Usage](#usage)) |
| `POST /admin/api/listed` | `{value: ""}` (default) · `{value: "none"}` · `{value: "a,b"}` |
| `GET/POST /admin/api/runner-settings` | list · `{values:{NAME:"value"}}` |
| `GET/POST /admin/api/repos` | the server's own repositories (`settings`, `choices`, `audit_in_use`, `audit_secret`) · `{name, value, drop_secret?}` — see [Repos](#repos) |
| `POST /admin/api/timer` | `{minutes: N}` · `{minutes: null}` (no timer) |
| `GET/POST /admin/api/events` | weekly event files: settings, outbox, week list (`?path=events/YYYY/Www.jsonl` reads one week, `&before=` pages) · `?op=<id>` what one "Write now" click led to · `{action:"config", on, repo, branch?, identity?, rev?}` · `{action:"flush", rev?, op?}` — see [Weekly event files](#weekly-event-files) |
| `POST /admin/api/mode` | `{mode, passcode?, password?}` |

Required fields (2026-12-16): `value` for `listed` and `repos`, `minutes` for `timer`, `profile` for a `connection`
save (reset is `{id, reset:true}`), `action`, `on` and `repo` for an `events` config save. A request that leaves the
field out gets 400 and changes nothing (it used to mean "default" / "no timer" / "all defaults").

Admin changes never block live work: MCP tool calls never wait for the admin page. A new agent's sign-in shares a
short lock with admin saves; no save holds it while waiting on GitHub or the runner:
- `listed`, `runner-settings`, `repos`, `wake`, `events` and App command runs / searches take it only for their own KV write
  (they queue behind each other on a separate lock, and still check your login against the fresh state);
- every other save starts its backup snapshot workflow right after releasing it (answer `snapshot: "queued"`).

Other routes: `GET /admin` and `GET /admin/usage` (the two pages), `POST /admin/login` `{passcode, password}` and
`POST /admin/logout`. `POST /admin/control` is not for the browser: the admin ON/OFF, snapshot, backups and
"ops: apply Worker settings" workflows call it with the runner key.

## Repos

On Server → Repos, check audit, logs, housekeeping, fetch_url and pc_inbox. Each shows the current repository, size and level if checked, previous repositories and last recorded rollover. **Rotate now** asks for confirmation and uses the same private successor checks, shared move and runner handover as automatic rotation. It needs a connected hosted runner in auto mode. If the result is uncertain, refresh and check Status before retrying.

To pick an existing repository, save its name instead. The previous destination goes into the role's `_OLD` history and the selected repository comes out, even when switching back. Hand over to load the new settings. An empty PC inbox setting follows runner logs. In the inbox archive panel enter `role:pc_inbox` to follow that setting for new batches, or `owner/repo` to keep a fixed target.

The **🗂️ Repos** section lists the repositories the server writes on its own, all repo variables:
`AUDIT_LOG_REPO` (audit log + usage rollups), `LOG_KEEP_REPO` (runner job logs, `off` = none), `FETCH_URL_REPO`
(fetch_url's default), `HOUSEKEEPING_BACKUP_REPO` and `AUDIT_LOG_REPOS_OLD` (older audit logs, read only).

To change one: pick a repository in its box (your repositories are offered) and press **Save** — 2 clicks, plus a
confirm for the audit log. The page checks that the repository exists and the main token can write it. Switching the
audit log adds the old one to `AUDIT_LOG_REPOS_OLD`, so the Usage page still reads its days. If `AUDIT_LOG_REPO` is
also a **secret** (it wins over the variable), the page says where and offers "also delete the secret".
A runner reads these at start: press **Hand over now** after a save to use the new repository at once.

## Limits and safety

- The Cloudflare Free plan allows 1,000 KV writes, 1,000 deletes and 1,000 lists per UTC day, counted separately. See the [quota runbook](runbooks/platform.md#cloudflare-quota-reached).
  - Reading the page and the Status panel writes nothing.
  - Each save, stop, resume or token change is one or two writes.
  - Do not script hundreds of saves.
- Every POST needs the custom header and a JSON body, which blocks cross-site form posts. This comes on top of a
  SameSite=Strict, HttpOnly cookie.
- The page runs under a strict Content-Security-Policy: no outside scripts, no framing.
- The Worker keeps only a salted hash of the passcode.

## Checking the page in a real browser (maintainers)

`worker/test-browser/admin-page.mjs` serves the Worker locally (in-memory storage, GitHub stubbed) and drives
Chromium through the owner's clicks: log in, side panel, preset, Test a call, saves, Earlier versions + Load, the big
red warning, the edit-conflict guard, emergency stop/resume and the self-check table. Any page or console error fails
it. It is not part of `node --test` because it needs a browser:

```sh
mkdir /tmp/pw && cd /tmp/pw && npm init -y && npm i playwright@1 && npx playwright install --with-deps chromium
cd <repo>/worker && PW_DIR=/tmp/pw SHOT_DIR=/tmp/shots node test-browser/admin-page.mjs
```

Run it after changing the page script or its HTML. The page's Content-Security-Policy allows only the nonce'd
`<style>` block, so `style="..."` attributes are blocked by browsers: use a class instead (a unit test checks this).

## Problems

| Symptom | Cause | Fix |
|---|---|---|
| `/admin` answers 404 | The page is off, or the timer ran out. | Run "admin: turn admin page ON". |
| "too many failed logins" | 5 failures at this address or 50 overall in 15 minutes. | Respect the retry time for a locked address. During a global lock, use a recently trusted, unlocked address or wait for the remaining window. |
| The page shows the login again | The session expired (default 60 minutes, configurable 5–480 and capped by auto-off) or another ON run ended it. | Log in again. |
| Hand-over: "GitHub answered 403/404" | `MCP_GH_PAT` lacks Actions write, or `GH_REPO` is wrong. | Fix the token permission. Meanwhile, run the hand-over by hand; the error shows the command. |
| Hand-over: "one per 10 minutes" | One was started recently. | Wait. Check the Actions tab for the new run. |
| A save is not in effect yet | KV propagation or an unconfirmed guard write. | Check the save warning and reread. For urgent restrictions follow [Emergency stop](#emergency-stop). |
| Save says "changed since you opened it" | Another tab, an emergency stop, a deploy or a restore changed the connection. | **Reload this connection**, then make your change again. |
| An agent is refused and you don't know why | | Open its connection → **Test a call** with the same tool / repo / branch / path; the answer names the rule. |
| runner check stays "not seen yet" | No runner has started since the token was added. | Click **Hand over runner now**, or wait for the next start. |
| runner check shows yellow "works · ... · only 60/h" (alert: "extra token X works, but GitHub allows this account only N calls/hour") | GitHub accepted the token but limits that **account** below the normal 5,000 calls/hour (60 is GitHub's number for unauthenticated calls). A new token of the same account does not help. | Logged in as that account: verify an e-mail (github.com/settings/emails), look for a restriction / verification banner, and check `curl -s -H "Authorization: Bearer <token>" https://api.github.com/rate_limit` (`resources.core.limit`). If it stays low, only GitHub Support can lift it. The token keeps working at the lower limit meanwhile. |

## Config import and emergency stop

A deploy with `PROFILES_CONFIG` replaces only listed profiles. Like backup restore, it keeps Emergency stop active. A listed connection requested on stays off and joins the Resume list once. Importing the same settings again does not lift the stop. Only use Resume when ready to restore access.

The authenticated import response reports the number listed (`imported`), the number changed (`changed`), IDs held off (`held_off_by_emergency_stop`) and any wider access by ID (`widened`). The admin event log summarizes widenings, such as a higher tier or a removed limit. The deploy log does not print the full profile details. After initial key seeding, identical normalized rows and unchanged Resume membership cause no profile write, history entry, event or snapshot request. Invalid connection IDs, non-object profiles and invalid tiers reject the import before applying any row.

## Policy store

**Clear Stop intent.** In classic, choose **Compare copies → Clear Stop intent**. In `/admin/next`, open **More → Server settings → Emergency stop scope → Clear Stop intent**. Verify that no Stop is running. Clearing an abandoned intent does not resume agents.

Two optional fields support recovery. `GET /admin/api/home` includes `policyFollow: true` when policy following is enabled. `GET /admin/api/policy/digests` includes `stop_intent` (the ISO timestamp) only for an unconfirmed dated intent in Book mode. The clear request confirms that timestamp and both digests. If the comparison is stale, compare again.

**Retention and comparison.** Status and digest comparisons report current drift without saving flags or changing Stop leases. Each reviewed reconciliation keeps the current live/pending pair and the 19 most recently inserted other pairs. Retries with different live digests count separately. At most 2 older pairs are removed per transaction, including all their parts. Download older comparisons before they rotate out.

**Timed shadow retention.** Set `TIMED_HISTORY_DAYS` as a deployment variable (1–365 whole days, default 30, never shorter than `receipt_days`). Each existing maintenance transaction handles at most 20 ended grants, 20 command tombstones and 20 old events toward the newest 1,024. Ended grants age from the later of ending and recording. Active grants and their protected receipts are excluded. The retry window is 7 days by default (1–30 days); command tombstone bodies expire one history window after that retry window (37 days from issuance by default). Deletion is incremental, not a scheduled purge. The ID alone stays in a separate indexed table: opaque IDs have no verifiable creation time and must never run twice. This index grows by one key per retired ID; admission does not read it or historical bodies. Seed tombstones retain their existing two-window rule (14 days by default). Weekly event files are unchanged.

**Timed fingerprints.** Provision `TIMED_FINGERPRINT_KEY` as an optional Worker or deployment secret, never a public variable. Use at least 32 independent random bytes encoded as hex or base64. A configured blank value or fewer than 32 characters after trimming triggers an admin status warning and uses the same shadow-only checksum as an absent key. With a valid secret, HMAC-SHA-256 binds canonical requests and grant terms in separate domains (`h1:` plus 64 hex digits). Keys are not sent to browsers or stored in SQLite. Synchronization checksums are not authority. Require a key and migrate outstanding records before live admission. End existing shadow grants and drain retries before rotation; unverifiable grants cannot elevate and old fingerprints are not silently re-signed. Omitting the deployment secret does not remove a previously provisioned Worker secret.

**Concurrent edits.** A model `permanent_edit` needs `expected_row_rev` or `base_rev`; if both are supplied both must match. Classic and `/admin/next` use the live connection API, not the shadow as a source of authority. They submit the opaque per-connection `row_rev` as `expected_row_rev` alongside the original profile and page build. A 409 means reload or resolve the differences before saving. Legacy callers still need the existing full baseline and deployed build. No timed permission is made live by these changes.

The deployment starts with KV as writer. Under **Overview → Policy store**, `POLICY_COPY=on` enables comparison with the private store and a check every 5 minutes. `POLICY_FOLLOW=on` also enables following classic writes and the owner controls. Both variables are optional, unset by default, and require `POLICY_BOOK`. Turn on follow only after the canary is clean. Neither variable flips the writer. **Turning on follow makes saves depend on the Book even while KV is the writer.** Saves wait for the mode check, a start marker before the KV write and a finish call afterward. If the Book is unreachable, ordinary saves return 503 and profile lists may fail to load. Sign-ins can continue with registration queued. Emergency Stop falls back to a marked KV write.

1. **Compare copies** checks the full document and each stored connection. It shows the count, differing IDs, writer, revision and last seed time. A configured key without a stored row inherits defaults. Only digests and status are returned, never rule values.
2. **Re-seed copy** shows the comparison first. In KV mode it refreshes the comparison store from live KV. In Book mode use it only after investigating an unfamiliar live document and verifying that KV should replace the stored version. A pending change or a known older copy cannot be re-seeded over the store.
3. **Flip to new store** is for the owner only. Wait for all gaps to be repaired and every scheduled check to match for 72 hours. After “All connections identical: yes”, confirm the change. The server checks the displayed digest against both copies again. If a save is in progress or either copy changed, compare again. Deployment never presses this button.
4. **Retry publication** sends the latest stored text to KV if publication is pending or KV has fallen behind. “saved, not yet in force (publishing)” means calls can still use the previous permissions. Wait for publication and compare again.
5. **Flip back to KV** requires matching copies and no pending publication. Confirm, check that the mode is `kv`, and only then disable follow or copy. Never remove the binding or use the variables to switch writers.

**Clear stuck markers** is for the owner when classic saves have finished but the outstanding count stays above zero. Markers block switching, not ordinary saves, even at 32. Compare copies shows the oldest outstanding marker’s age in seconds at the time of the check. An older marker without a recorded start time shows **unknown**. Age alone does not mean a write has stopped. Wait for writes and sign-ins to finish. Compare copies, re-seed the comparison copy if needed, then compare again. Only confirm clearing when the copies match and no write is running. The panel reports how many markers were cleared. A changed marker set requires a new comparison. Markers do not expire automatically: a slow write may still be active.

`followed` counts matching observations. `gap` counts base mismatches. `would_conflict` flags reuse of a recent base (previous 32 observations), not a refused save. `seed_equal` shows the last completed follow check before repair. See [recovery guidance](TROUBLESHOOTING.md#policy-store-comparison).
