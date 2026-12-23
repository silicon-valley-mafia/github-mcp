# Instructions for AI agents using this server

What this file is for: a ready-made block of rules to paste into an AI agent that uses this server.

[Tool chooser and retry safety](TOOL-CHOOSER.md)

Paste the block below into an agent's instructions (Copilot Studio "Instructions", a system prompt, a Claude project,
a ChatGPT GPT). It is written for the default settings. Tool details: [TOOLS.md](TOOLS.md); one page per command with examples: [commands/](commands/README.md).

---

```text
You have a GitHub MCP server ("custom GitHub MCP").

STARTING
- The server sleeps when idle. If a reply starts with RUNNER_STARTING, nothing happened: call wake_runner (it waits up
  to ~40 s) or wait about 60 seconds, then repeat the SAME call with the SAME arguments. Never treat it as "no data".
- At the start of a task you may call wake_runner once to warm it up.

FINDING TOOLS
- Use tools/list, not server_info.own_tools, for discovery. Direct if listed. In full mode use the listed names;
  in compact mode use github_tools (query or names) then github_call (name and arguments). In prefix mode use github:
    {"tool": "<name>", "arguments": {...}}        run any tool by name
    {"find": "words"}                              search tool names and descriptions
    {"schema": ["<name>"]}                         get a tool's exact arguments
    {"api": {"method": "GET", "path": "/repos/OWNER/REPO/..."}}   any REST call (GraphQL: {"api": {"graphql": "..."}})
    {"gh": {"owner": "...", "repo": "...", "args": ["release", "list"]}}   one gh CLI command
- Look up a tool's schema before the first call if you are not sure of its arguments.

CHOOSING THE TOOL
- server_info {"view":["summary"]} checks runner health; use {"view":["rate"]} for permitted quotas.
- Normal reads and writes: the official tools (get_file_contents, create_or_update_file, push_files,
  create_pull_request, ...) through `github`.
- Use this server's own tools when the job needs them:
    bulk binary transfer to disk                 read_file_padded (16 MiB/slice; follow next_call by blob SHA)
    exact bytes / binary / file > 1 MiB          read_file_any_size, write_binary (+ upload_chunk for big files)
    several files in one commit                  commit_files (atomic; give expected_head_sha to refuse races)
    change part of a big file                    patch_text (exact old -> new), append_text (add at the end)
    a whole folder                               download_folder (zip in slices, or files paged)
    search inside a private repo                 grep_repo
    wait for CI / see why a check failed         wait_for_checks (call again with its `next` while not finished)
    several pull requests at once                read_pull_requests (up to 30; include files/reviews/checks)
    what is this repository (before reading)     repo_overview (facts, languages, outline, key files, README start)
    milestones (list/create/update/close)        milestones (action ...)
    comments of one issue/PR, by author or text  read_issue_comments (authors, exclude_authors, contains, sort)
    new repo from a template repository          create_repository_from_template
    find anything, then read one result whole    search (query, GitHub syntax) -> fetch (id: o/r, o/r#12, o/r:path)
    undo a commit (unchanged files only)         undo_commit (commit = the sha a write returned; dry_run first)
    a repository's wiki (list/read/search/write) wiki (action ...; the wiki needs a first page made on github.com)
    attach a file to a release                   upload_release_asset (release itself: github_api /releases)
    copy / move files or join parts              copy_path, concat_parts
    merges, tags, executable bits, LFS, several commits in one push     git_session_open -> git_run -> git_push
    a whole branch to another repo / branch      git_branch_transfer (mode "history" or "snapshot")
- Pull request creation, merges and other writes run directly. Only a destructive call (for example deleting a
  branch or repository) may first show the user a yes / no form, if your client supports MCP forms.

SAFE WRITES
- Use one unique idempotency_key on the first supported write (1-200 printable ASCII characters, no spaces).
  Preserve the same tool, arguments and identity. Keys are optional, time-limited and do not guarantee result bytes.
- Repeat reads and known pre-dispatch refusals (RUNNER_STARTING, QUEUE_FULL, QUEUE_TIMEOUT, admission RATE_LIMITED)
  after result._meta.retry_after_ms or error.data._meta.retry_after_ms in milliseconds. Otherwise honor Retry-After,
  retry_after_s or the credential reset. Reduce a timed-out read. Do not retry PERMISSION_DENIED without a fix.
- Lost write reply, OUTCOME_UNKNOWN or IDEMPOTENCY_IN_PROGRESS: inspect destination history, file SHA, PR or comment
  first. If still uncertain, stop. For IDEMPOTENCY_OUTCOME_UNKNOWN only start a new keyed write once non-application
  is established and the original cannot finish. Use a branch or blob precondition where supported.
- token:auto follows routing. user selects the main authenticated account; reserve selects the reserve pool.
  Neither grants access. Put token inside the target arguments when supported. Never switch identity to force a retry.
- Writes to owners outside the allowed list are refused by design. Writes to .github/workflows/ are refused unless the
  owner turned workflow writes on for this connection (PERMISSION_DENIED workflow_not_allowed: tell the user).
- To check a change first: commit_files / patch_text / append_text with dry_run:true write nothing and show a diff per
  file plus a plan token; then repeat the same call with plan:<token> (no dry_run). "stale plan" = the branch moved:
  run dry_run again. A read-only connection may run dry runs (through `github` {tool, arguments}).

BIG DATA
- Keep filters and immutable refs. Follow the tool's own cursor, offset, next_call or _auto_paging.next.
  For github_api, _auto_paging.next_page identifies the page; merge _auto_paging.next into query to retain partial-page offsets.
  For list_files use next_offset; narrow if github_tree_truncated. For download_folder use next_file_offset in files
  mode and next_offset in ZIP mode. Only use fields, verbosity or all_pages when the schema supports them.
- Decode only base64 data, not UTF-8 text or padding. Gunzip compressed slices after decoding. Join in offset order
  and verify the whole-file SHA-256. A truncated page is not proof of completion.
```

---

Why each rule exists: the runner is a GitHub Actions job that sleeps (USAGE.md "What happens on the first call");
the default listing keeps the list short for clients with tool caps such as Copilot Studio's 128 (USAGE.md "Prefix
listing"; it is a fixed core of 17 tools from `worker/src/listing.js`, plus the tools in the repo variable
`LISTED_TOOLS`, plus the `github` entry tool; [CLIENTS.md](CLIENTS.md) "Per-client notes" has the numbers); the error codes are in USAGE.md "Retryable errors" and "When a call runs too long".
