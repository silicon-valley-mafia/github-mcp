# Bot commits and the "Verified" badge

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: why commits made by this server are unsigned by default, and how to ask for a signed
("Verified") commit when you want one.

GitHub signs a commit with its own key - and shows a green **Verified** badge - whenever a **GitHub App** creates it
through the API without naming an author or committer (GitHub docs: *Signature verification for bots*). Before
runner 0.57.0 every commit this server made with the reserve app (the `...[bot]` account) therefore looked verified,
which reads like a deliberate, checked signature even though nobody asked for one.

## What happens now (runner 0.57.0+)

Which token a write uses is decided per call, in the same order everywhere (0.57.1 made the official write tools follow it too): **a repository rule** (admin page -> Token rules per repository, e.g. `my-repo = reserve`) -> **an extra token** for that repository -> the normal choice (your token until it runs low, then the reserve app; or the call's own `token` argument). Only when that answer is the reserve app is the commit made unsigned by this server; your own token and extra tokens never produce a signed commit in the first place. Inside one write every GitHub request still picks its token freshly, so if the app runs out of calls half-way the rest of the write continues with your token - no error, no badge.

| Commit made by | Default | With `signed: true` (or `BOT_COMMIT_SIGNING=on`) |
|---|---|---|
| the GitHub App (bot), own tools (`commit_files`, `patch_text`, `append_text`, `copy_path`, `undo_commit`, `write_binary`, ...) | **unsigned** - the bot is named as committer + author, so GitHub does not sign; same bot name and avatar, no badge | signed by GitHub, **Verified** |
| the GitHub App, official `push_files` / `create_or_update_file` / `delete_file` | **unsigned** - the runner writes them itself (same checks: folder guard, workflow permission, branch lock, retries) | the official tool runs unchanged, GitHub signs |
| your personal token (PAT) | unsigned (GitHub never signs PAT API commits) | unchanged - a PAT cannot get GitHub's signature |
| `git_session` pushes | unsigned (plain git) | unchanged |
| merges GitHub makes itself (`merge_pull_request`, update branch) | GitHub signs these for every token type (web-flow) | same |

## How to ask for a signed commit

- One call: add `"signed": true` to the tool's arguments (any tool; it is taken off before the tool runs). Combine with
  `"token": "reserve"` so the bot makes the commit - only the bot's commits can get GitHub's signature.
- Whole server: repository variable / runner env `BOT_COMMIT_SIGNING=on` (old behaviour).

Optional `GH_APP_SLUG` (the App's URL name, e.g. `my-mcp-reserve`) saves one lookup when the runner works out the bot's name.

`server_info.tokens.commit_signing` counts unsigned / signed-on-request commits and rerouted official writes. Replies
of rerouted official writes carry `"unsigned_bot_commit": true`.
