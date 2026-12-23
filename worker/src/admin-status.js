// Admin page: status panel, alerts and the "this save widens access" check (TODO #135, 2026-12-06).
// Pure functions (no I/O) so they can be unit-tested; wideningChanges is also injected into the page script
// (Function.prototype.toString), so the browser runs exactly the tested code. Keep it self-contained (no imports,
// no outer variables).

const DAY_MS = 86400000;
export const TOKEN_SOON_DAYS = 14;
export const CONNECTION_SOON_DAYS = 7;
export const HANDOVER_GAP_MS = 10 * 60 * 1000;
export const STALE_SIGNIN_DAYS = 14;
// Scheduled checks (2026-12-14): a backstop-started platform-e2e run failed and nothing on this page said so. The
// status endpoint passes the latest run of each scheduled workflow; these conclusions raise a warning until the next
// run passes. "cancelled" is left out on purpose: it is mostly GitHub having no free macOS runner, not our code.
export const SCHEDULED_BAD = ["failure", "timed_out", "startup_failure"];
// Jobs of one run (GET .../runs/{id}/jobs) -> number of jobs that never got a runner, when THAT is the only reason the
// run is not green (every non-success, non-skipped job was cancelled before any step ran); 0 otherwise. GitHub marks such
// a run "failure" (2026-12-14: platform-e2e 49265596337, two macOS legs had no free runner), which is not our code.
export function noRunnerOnly(jobs) {
  if (!Array.isArray(jobs) || !jobs.length) return 0;
  let n = 0;
  for (const j of jobs) {
    if (!j || j.conclusion === "success" || j.conclusion === "skipped" || j.conclusion === "neutral") continue;
    if (j.conclusion === "cancelled" && !(Array.isArray(j.steps) && j.steps.length) && !j.runner_name) { n++; continue; }
    return 0;
  }
  return n;
}

// Dropped-job re-run (#427, worker/src/rerun-dropped.js) on the admin page: rerun = { on, minutes, state } where state is
// KV "rerun_dropped" ({ checked_at, total, log: [newest re-runs], last: { reran, skipped, errors } }). Off -> nothing.
// warn: the last check had errors, or no check for 2x the interval + 10 min (Worker cron not running?).
// info: re-runs in the last 24 h (the newest named), runs it gave up on (limit), "no check yet" right after a deploy.
export function rerunAlerts(rerun, now = Date.now()) {
  const out = [];
  if (!rerun || !rerun.on) return out;
  const st = rerun.state;
  const p = "dropped-job re-run";
  if (!st || !st.checked_at) return [{ level: "info", text: `${p}: no check recorded yet (the Worker cron checks every ${rerun.minutes || 10} min)` }];
  const age = now - Date.parse(st.checked_at);
  if (age > (2 * (rerun.minutes || 10) + 10) * 60e3) out.push({ level: "warn", text: `${p}: last check ${st.checked_at} (${Math.round(age / 60e3)} min ago) - the Worker cron should check every ${rerun.minutes || 10} min` });
  const last = st.last || {};
  const errs = Array.isArray(last.errors) ? last.errors : [];
  if (errs.length) out.push({ level: "warn", text: `${p}: last check (${st.checked_at}) had ${errs.length} error(s): ${errs.slice(0, 3).join("; ")}` });
  const day = (Array.isArray(st.log) ? st.log : []).filter((r) => r && r.at && now - Date.parse(r.at) < 86400e3);
  if (day.length) {
    const r = day[0];
    out.push({ level: "info", text: `${p}: ${day.length} run(s) re-run in the last 24 h (${Number(st.total) || day.length} in all); newest ${r.repo} run ${r.run_id}${r.workflow ? ` "${r.workflow}"` : ""}${r.branch ? ` on ${r.branch}` : ""}, attempt ${r.attempt} -> ${r.attempt + 1}, ${r.jobs} job(s), at ${r.at}` });
  }
  const gaveUp = (Array.isArray(last.skipped) ? last.skipped : []).filter((s) => s && /^limit/.test(String(s.reason)));
  if (gaveUp.length) out.push({ level: "info", text: `${p}: gave up on ${gaveUp.map((s) => `${s.repo} run ${s.run_id}${s.branch ? ` (${s.branch})` : ""}`).slice(0, 3).join(", ")} after the re-run limit - GitHub still had no runner; re-run by hand later or push a commit` });
  return out;
}

// Alerts for the top of the page: [{ level: "warn" | "info", text }]. warn first, then info.
export function adminAlerts({ health = null, live = null, extra = null, tokenStatus = null, rows = [], admin = null, scheduled = [], rerun = null, now = Date.now() } = {}) {
  const out = [];
  const add = (level, text) => out.push({ level, text });
  const left = (ms) => Math.max(1, Math.ceil(ms / DAY_MS));
  if (health) {
    if (health.runner !== "up") add("info", `runner is ${health.runner || "sleeping"}: the next MCP call (or wake_runner) starts one in about 60 s`);
    const b = health.branch_lock_open;
    if (b) add("warn", `${b.count || 1} write(s) went ahead without the cross-runner branch lock since ${b.first_at || b.at} (last ${b.at}${b.reason ? `: ${b.reason}` : ""}); see TROUBLESHOOTING "branch lock"`);
    const c = health.configured || {};
    if (c.profiles === false) add("warn", "PROFILES=off: the connection permissions below are NOT enforced");
    if (c.audit === false) add("info", "AUDIT=off: tool calls are not written to the audit log");
    if (c.admin_password === false) add("warn", "secret ADMIN_MASTER_PASSWORD is not set: login rests on the one-time passcode alone");
  }
  if(live?.log_rerouted)add('warn','Log writes: an unavailable repository was replaced after two failures. Check storage rotation and history.');
  // #162 step 1: the runner's repository size watch (GitHub advises ~1 GB per repository).
  for (const r of (live && live.storage && live.storage.repos) || []) {
    const what = `${r.repo} (${(r.roles || []).join(", ") || "log"})`;
    if (r.level === "full") add("warn", `${what} is ${r.size_mb} MB - at or past the ${live.storage.full_mb} MB rollover point: plan the next repository now (TODO #162)`);
    else if (r.level === "warn") add("warn", `${what} is ${r.size_mb} MB of ${live.storage.full_mb} MB (warning from ${live.storage.warn_mb} MB): rollover coming (TODO #162)`);
    else if (r.error) add("info", `size check of ${what} failed: ${r.error}`);
  }
  if (live && live.error) add("warn", `a runner is registered but did not answer its status check (${live.error}); a hand-over or the next wake replaces it`);
  for (const t of (extra && extra.tokens) || []) {
    const e = Date.parse(t.expires);
    if (!Number.isFinite(e)) continue;
    if (e <= now) add("warn", `extra token "${t.name}" expired ${t.expires}: ask its owner for a new one, then Remove + Add`);
    else if (e - now < TOKEN_SOON_DAYS * DAY_MS) add("warn", `extra token "${t.name}" expires ${t.expires} (in ${left(e - now)} d)`);
  }
  for (const r of (tokenStatus && tokenStatus.tokens) || []) {
    if (!r.enabled || r.reason) add("warn", `extra token "${r.name}" (${r.source === "secret" ? "secret EXTRA_GH_PATS" : "admin page"}) is ${r.enabled ? "limited" : "OFF"}: ${r.reason || "no reason given"}`);
    else if (r.warning) add("warn", `extra token "${r.name}" works, but ${r.warning} (TODO #176)`);
    if (r.source === "secret") {
      const e = Date.parse(r.token_expires_at);
      if (Number.isFinite(e) && e > now && e - now < TOKEN_SOON_DAYS * DAY_MS) add("warn", `extra token "${r.name}" (secret EXTRA_GH_PATS) expires ${r.token_expires_at} (in ${left(e - now)} d)`);
    }
  }
  for (const e of (tokenStatus && tokenStatus.env_errors) || []) add("warn", `EXTRA_GH_PATS: ${e}`);
  for (const r of rows || []) {
    const p = r.profile || {};
    if (p.enabled === false) continue;
    const e = Date.parse(p.expires_at);
    if (!Number.isFinite(e)) continue;
    const who = p.label ? `"${p.label}" (${r.id})` : r.id;
    if (e <= now) add("info", `connection ${who} expired ${p.expires_at} (its calls are refused)`);
    else if (e - now < CONNECTION_SOON_DAYS * DAY_MS) add("warn", `connection ${who} expires ${p.expires_at} (in ${left(e - now)} d)`);
  }
  // #140 tidy-up hints (B8/B11): leftovers that still hold stored settings.
  for (const r of rows || []) {
    const p = r.profile || {};
    const who = p.label ? `"${p.label}" (${r.id})` : r.id;
    if (!r.present && !r.oauth && r.stored) add("info", `connection ${who}: its key is no longer in MCP_KEY; open it and Reset to delete its stored settings`);
    if (r.oauth && r.idle && r.idle.live === false) add("info", `connection ${who}: this OAuth sign-in has ended; open it and Reset to delete it (the app can sign in again any time)`);
    if (r.oauth && r.idle && r.idle.live && r.idle.last_used) {
      const d = Math.floor((now - Date.parse(r.idle.last_used)) / DAY_MS);
      if (d >= STALE_SIGNIN_DAYS) add("info", `connection ${who}: OAuth sign-in not used for ${d} days (last ${r.idle.last_used}); switch it off if the app is gone`);
    }
  }
  for (const c of Array.isArray(scheduled) ? scheduled : []) {
    const r = c && c.last;
    if (!r || r.error || r.status !== "completed" || !SCHEDULED_BAD.includes(r.conclusion)) continue;
    if (r.no_runner > 0) {
      add("info", `scheduled check ${c.file}: last run (${r.created_at || "?"}) had ${r.no_runner} job(s) that never got a GitHub runner (GitHub capacity, not a test failure) - use "Re-run failed jobs" on ${r.url || "Actions"}`);
      continue;
    }
    add("warn", `scheduled check ${c.file}: last run ${r.conclusion} (${r.created_at || "?"}${r.sha ? ` on ${r.sha}` : ""}${r.event ? `, ${r.event}` : ""}) - open ${r.url || "Actions"}, fix or re-run it; this warning goes when a run passes`);
  }
  for (const a of rerunAlerts(rerun, now)) add(a.level, a.text);
  if (admin && admin.paused) add("warn", `EMERGENCY STOP active since ${admin.paused.at}: ${(admin.paused.ids || []).length} connection(s) switched off; "Resume" switches exactly those back on`);
  if (admin && !admin.expires_at) add("info", "auto-off timer not set: this page stays on until the workflow admin-disable runs");
  return [...out.filter((a) => a.level === "warn"), ...out.filter((a) => a.level !== "warn")];
}

// The slot a hand-over run must use: the other one (runner.yml concurrency groups; slots are "" and "h").
export function handoverSlot(transport) {
  const m = /^vpc:(.+)$/.exec(String(transport || ""));
  return m && m[1] === "h" ? "" : "h";
}

// Status panel data (no secrets: ids, versions, times, counts).
// An allowlist, not a pass-through of runner status or token records.
export function rateView(rate,fullApp='') {
  if(!Array.isArray(rate?.identities))return null;
  const number=n=>Number.isSafeInteger(n)&&n>=0?n:null;
  const label=s=>typeof s==='string' && /^[a-z0-9_.:@[\] -]{1,100}$/i.test(s)?s:null;
  const id=s=>/^\d{1,20}$/.test(String(s))?String(s):null;
  const counts=x=>({limit:number(x.limit),remaining:number(x.remaining),used_this_hour:number(x.used_this_hour),
    runner_calls_last_hour:number(x.runner_calls_last_hour)});
  const identities=[];
  for(const x of rate.identities){
    if(!x || !label(x.name) || !['pat','app','extra_app','connect_app_installation','app_user','app_jwt'].includes(x.kind))continue;
    const permissions=Object.fromEntries(Object.entries(x.permissions||{}).filter(([k,v])=>
      /^[a-z][a-z0-9_]{0,80}$/.test(k)&&['read','write','admin'].includes(v)));
    const reset_at=typeof x.reset_at==='string'&&Number.isFinite(Date.parse(x.reset_at))?new Date(x.reset_at).toISOString():null;
    identities.push({name:x.name,kind:x.kind,account:label(x.account),app_id:id(x.app_id),app_name:label(x.app_name),
      installation_id:id(x.installation_id),state:label(x.state),permissions,reset_at,
      full_app:x.kind==='extra_app'&&x.name===fullApp,minutes_to_reset:number(x.minutes_to_reset),...counts(x)});
  }
  const totals=counts(rate.totals||{});
  const fmt=x=>`${x.remaining??'—'} left / ${x.limit??'—'} per hour · ${x.used_this_hour??'—'} used · ${x.runner_calls_last_hour??'—'} runner calls in 60 min`;
  const labels={pat:'PAT',app:'Reserve App',connect_app_installation:'Connect App',extra_app:'Extra App',app_user:'App user',app_jwt:'App JWT'};
  const lines=identities.map(x=>[
    x.full_app?'Full App':labels[x.kind],x.name,x.app_name&&x.app_name!==x.name?x.app_name:null,
    x.app_id&&`App ID ${x.app_id}`,x.account,x.installation_id&&`installation ${x.installation_id}`,x.state,fmt(x),
    x.reset_at&&`reset ${x.reset_at} (${x.minutes_to_reset??'—'} min)`,
    x.app_id&&`permissions: ${Object.entries(x.permissions).map(([k,v])=>k+': '+v).join(', ')||'not reported'}`
  ].filter(Boolean).join(' · '));
  return {identities,totals,lines:[`Known totals · ${fmt(totals)}`,...lines]};
}

export function statusView({ version, health = null, live = null, now = Date.now() } = {}) {
  const h = health || {};
  const since = h.runner_since ? Date.parse(h.runner_since) : NaN;
  const started = live && live.started_at ? Date.parse(live.started_at) : since;
  const maxMin = live && Number(live.max_minutes) >= 20 ? Number(live.max_minutes) : 345;
  return {
    worker_version: version,
    runner: h.runner || "unknown",
    runner_version: live && live.version ? live.version : null,
    ...(live?.rate ? {rate:rateView(live.rate)} : {}),
    runner_run_id: h.runner_run_id || (live && live.run_id) || null,
    runner_transport: h.runner_transport || null,
    runner_since: h.runner_since || null,
    runner_ends_about: Number.isFinite(started) ? new Date(started + maxMin * 60000).toISOString() : null,
    runner_minutes_left: Number.isFinite(started) ? Math.round((started + maxMin * 60000 - now) / 60000) : null,
    idle_seconds: live && Number.isFinite(live.idle_seconds) ? live.idle_seconds : null,
    requests: live && Number.isFinite(live.requests) ? live.requests : null,
    worker_in_flight: health?.in_flight ?? null,
    in_flight: live && live.in_flight !== undefined ? live.in_flight : null,
    runner_b: h.runner_b || null,
    layout: h.layout || null,
    tools_cached: h.tools_cached ?? null,
    branch_lock_open: h.branch_lock_open || null,
  };
}

// #139 self-check: the live test workflows the owner runs after a change. All use the throwaway sandbox repo.
export const TEST_SUITES = {
  e2e: { file: "e2e.yml", name: "end-to-end", inputs: null },
  safety: { file: "e2e-safety.yml", name: "write safety", inputs: { repo: "mcp-tool-sandbox" } },
  tools: { file: "e2e-tools.yml", name: "tool matrix", inputs: { repo: "mcp-tool-sandbox" } },
  protocol: { file: "e2e-protocol.yml", name: "protocol", inputs: null },
};
export const TEST_GAP_MS = 10 * 60 * 1000;
// One run from GET .../actions/workflows/{file}/runs -> what the page shows (no logs, no secrets).
export function runView(run) {
  if (!run) return null;
  return { ...(run.id ? { id: run.id } : {}), status: run.status || null, conclusion: run.conclusion || null, url: run.html_url || null,
    created_at: run.created_at || null, sha: run.head_sha ? String(run.head_sha).slice(0, 8) : null, event: run.event || null };
}

// Presets (#137, owner request 2026-12-06: project presets). A preset fills the
// permission fields of the side panel; nothing is saved until Save (so the risky / widening checks still run).
// Label, on/off, expiry and the OAuth idle limit are never part of a preset.
export const PRESET_FIELDS = ["tier", "repos", "write_branches", "deny_paths", "workflow_writes", "api_rules", "extra_tokens",
  "token_choice", "token_access", "listing", "allow_tools", "deny_tools", "calls_per_minute", "copy_needs_workflows"];
export const PRESETS_MAX = 30;
// #155 (owner request 2026-12-08): built-ins on a risk ladder (1 safest .. 5) plus ones that mirror well-known GitHub
// connectors (researched 2026-12-08: OpenAI GitHub app, Claude.ai GitHub integration, github-mcp-server default
// toolsets / read-only mode, Copilot cloud agent, Claude Code GitHub Action). Each sets every permission field except
// repos, listing and calls/min, so applying one gives a known state. PRESET_NOTES says what each allows.
export const BUILTIN_PRESETS = {
  "Risk 1: Reviewer (read-only)": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "none",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [],
    "tier": "read-only"
  },
  "Risk 2: Commenter (issues and PR comments, no code)": {
    "write_branches": [
      "~no-branch-writes"
    ],
    "deny_paths": [
      "**"
    ],
    "workflow_writes": "off",
    "api_rules": [
      "GET *"
    ],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [
      "create_repository*",
      "fork_repository",
      "update_repository",
      "gh_run",
      "git_*",
      "actions_run_trigger"
    ],
    "tier": "read-write"
  },
  "Risk 3: Branch writer (agent/* only)": {
    "write_branches": [
      "agent/*"
    ],
    "deny_paths": [
      ".github/**"
    ],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [],
    "tier": "read-write"
  },
  "Risk 4: Maintainer (any branch, no deleting)": {
    "write_branches": [],
    "deny_paths": [
      ".github/workflows/**"
    ],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [],
    "tier": "read-write"
  },
  "Risk 5: Full access": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [],
    "tier": "full"
  },
  // Owner request 2026-12-09 15:53 IST: higher tiers above Full access. These are the ONLY presets that turn
  // workflow-file writes on (workflows run with the repository secrets); saving one shows the big red warning.
  "Risk 6: Full access + workflow files": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "on",
    "api_rules": [],
    "extra_tokens": "none",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [],
    "tier": "full"
  },
  "Risk 7: Everything (workflows + other accounts' tokens)": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "on",
    "api_rules": [],
    "extra_tokens": "all",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [],
    "tier": "full"
  },
  // Owner request 2026-12-09: a ChatGPT / Claude chat connection that can write like the bridge does, but with this
  // server's missing second confirmation in mind: no deletes, merges, workflow files, raw API writes, gh or Actions
  // triggers, and only the main token / reserve app (no other accounts' tokens).
  "AI chat with writes (ChatGPT / Claude, no deletes)": {
    "write_branches": [],
    "deny_paths": [
      ".github/workflows/**"
    ],
    "workflow_writes": "off",
    "api_rules": [
      "GET *"
    ],
    "extra_tokens": "none",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [
      "gh_run",
      "actions_run_trigger",
      "actions_cleanup",
      "update_repository",
      "*automation*"
    ],
    "tier": "read-write"
  },
  "Like ChatGPT's GitHub app (read code)": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "off",
    "api_rules": [
      "GET /repos/**",
      "GET /search/**"
    ],
    "extra_tokens": "none",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [
      "*notification*",
      "*gist*",
      "get_me",
      "get_teams",
      "get_team_members",
      "search_users",
      "search_orgs"
    ],
    "tier": "read-only"
  },
  "Like Claude's GitHub integration (file contents only)": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "none",
    "token_access": "default",
    "allow_tools": [
      "get_file_contents",
      "read_file_any_size",
      "read_file_padded",
      "read_blob",
      "list_files",
      "get_repository_tree",
      "grep_repo",
      "download_folder",
      "search_code",
      "search_repositories",
      "search",
      "fetch",
      "server_info",
      "wake_runner"
    ],
    "deny_tools": [],
    "tier": "read-only"
  },
  "Like GitHub MCP server, read-only mode": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [
      "github_api",
      "gh_run",
      "git_*",
      "actions_*",
      "*dependabot*",
      "*code_scanning*",
      "*secret_scanning*",
      "*security_advis*",
      "*code_quality*",
      "*notification*",
      "*gist*",
      "*discussion*",
      "projects_*",
      "*automation*",
      "label_write",
      "milestones",
      "wiki",
      "delete_repository",
      "update_repository",
      "update_ref",
      "undo_commit",
      "issue_dependencies"
    ],
    "tier": "read-only"
  },
  "Like GitHub MCP server defaults (can merge and delete files)": {
    "write_branches": [],
    "deny_paths": [],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [
      "github_api",
      "gh_run",
      "git_*",
      "actions_*",
      "*dependabot*",
      "*code_scanning*",
      "*secret_scanning*",
      "*security_advis*",
      "*code_quality*",
      "*notification*",
      "*gist*",
      "*discussion*",
      "projects_*",
      "*automation*",
      "label_write",
      "milestones",
      "wiki",
      "delete_repository",
      "update_repository",
      "update_ref",
      "undo_commit",
      "issue_dependencies"
    ],
    "tier": "full"
  },
  "Like Copilot cloud agent (copilot/* branch, no merge)": {
    "write_branches": [
      "copilot/*"
    ],
    "deny_paths": [],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [
      "merge_pull_request",
      "pull_request_review_write"
    ],
    "tier": "read-write"
  },
  "Like Claude Code GitHub Action (claude/* branch, no workflows)": {
    "write_branches": [
      "claude/*"
    ],
    "deny_paths": [
      ".github/workflows/**"
    ],
    "workflow_writes": "off",
    "api_rules": [],
    "extra_tokens": "default",
    "token_access": "default",
    "allow_tools": [],
    "deny_tools": [
      "merge_pull_request"
    ],
    "tier": "read-write"
  }
};
export const PRESET_NOTES = {
  "Risk 1: Reviewer (read-only)": "Risk 1 of 7. Reads only; no extra tokens. Same reach as GitHub's own MCP server in read-only mode.",
  "Risk 2: Commenter (issues and PR comments, no code)": "Risk 2 of 7. Can open and comment on issues and pull requests, but cannot change any file or branch, merge, or make raw API writes.",
  "Risk 3: Branch writer (agent/* only)": "Risk 3 of 7. Writes only to agent/* branches, never to .github/; cannot merge (merging writes the base branch).",
  "Risk 4: Maintainer (any branch, no deleting)": "Risk 4 of 7. Writes to any branch including main, opens PRs; no deletes, merges or other destructive actions; workflow files protected.",
  "Risk 5: Full access": "Risk 5 of 7. Everything, including deleting files, branches and repositories and merging. Workflow files stay off (Risk 6 turns them on).",
  "Risk 6: Full access + workflow files": "Risk 6 of 7. Full access AND writes to .github/workflows/ in every repository it can write. A workflow runs with the repository's secrets, so a bad edit can leak them or run anything on push. Only your own token and the reserve app.",
  "Risk 7: Everything (workflows + other accounts' tokens)": "Risk 7 of 7. Risk 6 plus the extra tokens of other GitHub accounts (e.g. de-zone) on their repositories. Nothing is limited except the repository list. Use only for a short, supervised task, ideally with an expiry.",
  "AI chat with writes (ChatGPT / Claude, no deletes)": "Between risk 3 and 4. For a chat app (ChatGPT, Claude) that should write like this bridge: files, branches (main too), issues, pull requests and comments. No deleting, merging, workflow files, raw API writes, gh, Actions triggers or other accounts' tokens. This server does not ask before a write; whether the chat app asks depends on the app.",
  "Like ChatGPT's GitHub app (read code)": "Like OpenAI's GitHub app in ChatGPT: reads code, READMEs and docs; never writes (writing is Codex's job there).",
  "Like Claude's GitHub integration (file contents only)": "Like Claude.ai's GitHub integration: file names and contents only - no commits, issues or pull requests.",
  "Like GitHub MCP server, read-only mode": "Like github-mcp-server with its default toolsets (context, repos, issues, pull_requests, users) and --read-only.",
  "Like GitHub MCP server defaults (can merge and delete files)": "Like github-mcp-server with its default toolsets and writes on: it can merge pull requests and delete files, so this needs the full tier. Actions, security, gists, raw API and git are off as in its defaults; repository deletion is left off.",
  "Like Copilot cloud agent (copilot/* branch, no merge)": "Like GitHub Copilot's cloud agent: pushes only to copilot/* branches, opens pull requests, cannot merge or approve; workflow files off.",
  "Like Claude Code GitHub Action (claude/* branch, no workflows)": "Like the Claude Code GitHub Action: contents, issues and pull requests; pushes to claude/* branches; cannot edit .github/workflows/ or merge."
};
export function presetFields(p) {
  const out = {};
  for (const k of PRESET_FIELDS) if (p && Object.prototype.hasOwnProperty.call(p, k)) out[k] = p[k];
  return out;
}
// Runs in the page too (injected): the current panel values with the preset's fields laid over them.
export function applyPreset(current, fields) {
  const keys = ["tier", "repos", "write_branches", "deny_paths", "workflow_writes", "api_rules", "extra_tokens", "token_choice", "token_access", "listing", "allow_tools", "deny_tools", "calls_per_minute", "copy_needs_workflows"];
  const out = { ...current };
  for (const k of keys) if (fields && Object.prototype.hasOwnProperty.call(fields, k)) out[k] = fields[k];
  return out;
}

// #154 pick-or-type list fields (owner request 2026-12-08). The text box stays the source of truth (what you type is
// what is saved); the picker only edits that text. Each field: src = which suggestion list fills its choices,
// fixed = always offered, exclusive = values that stand alone (picking one replaces the rest; picking anything else
// drops them).
export const PICK_FIELDS = {
  repos: { src: "repos", fixed: [] },
  write_branches: { src: "branches", fixed: [] },
  deny_paths: { src: "paths", fixed: [] },
  workflow_writes: { src: "workflows", fixed: ["off", "on"], exclusive: ["off", "on"] },
  extra_tokens: { src: "tokens", fixed: ["default", "all", "none"], exclusive: ["default", "all", "none"] },
  token_access: { src: "tokens", fixed: ["default", "main", "reserve"], exclusive: ["default"] },
  api_rules: { src: "api", fixed: [] },
  allow_tools: { src: "tools", fixed: [] },
  deny_tools: { src: "tools", fixed: [] },
};
// Runs in the page too (injected): "a, b,,c" / new lines -> ["a","b","c"] (trimmed, no duplicates, order kept).
export function pickList(text) {
  const out = [];
  for (const x of String(text ?? "").split(/[,\n]/)) { const v = x.trim(); if (v && !out.includes(v)) out.push(v); }
  return out;
}
// Runs in the page too (injected): add item if absent, remove it if present; exclusive values stand alone.
export function pickToggle(text, item, exclusive) {
  const ex = Array.isArray(exclusive) ? exclusive : [];
  const v = String(item ?? "").trim();
  let cur = [];
  for (const x of String(text ?? "").split(/[,\n]/)) { const y = x.trim(); if (y && !cur.includes(y)) cur.push(y); }
  if (!v) return cur.join(", ");
  if (cur.includes(v)) return cur.filter((x) => x !== v).join(", ");
  if (ex.includes(v)) return v;
  cur = cur.filter((x) => !ex.includes(x));
  cur.push(v);
  return cur.join(", ");
}
// Choices that need no GitHub call (the page adds the repositories, tool names and extra-token names it is sent).
export const PICK_STATIC = {
  branches: ["main", "master", "dev", "develop", "agent/*", "feat/*", "fix/*", "release/*", "claude/*", "copilot/*", "codex/*"],
  paths: [".github/**", ".github/workflows/**", "secrets/**", "**/*.env", "**/.env*", "**/*.pem", "**/*.key", "*.lock", "docs/**", "README.md"],
  api: ["GET /repos/**", "GET /search/**", "GET /user", "GET /orgs/**", "POST /repos/*/*/issues", "POST /repos/*/*/issues/*/comments",
    "POST /repos/*/*/pulls", "PATCH /repos/*/*/pulls/*", "POST /graphql", "* /repos/**"],
};

// Earlier versions per connection (#141, backlog B4 lite: undo without the private config repo). Kept INSIDE the
// profiles KV object (data.history), so it costs no extra KV write: each save / reset / restore / import that really
// changes a connection pushes the version it replaced (the effective profile, stored or default). The page can load
// one back into the side panel; it is then saved like any edit (warnings + edit-conflict guard still apply).
// Owner request 2026-12-09: keep ALL older versions, not just 5. Caps exist only to keep the KV value far below its
// 25 MiB limit (~600 B per entry -> 3000 entries ~ 2 MB); anything older is still in the config repo's git history.
export const HISTORY_MAX = 500;
export const HISTORY_IDS_MAX = 200;
export const HISTORY_TOTAL_MAX = 3000;
export const HISTORY_SHOWN = 5;
export function pushHistory(data, id, prev, next, { reason = "", stored = true, at = new Date().toISOString() } = {}) {
  if (!data || !prev || JSON.stringify(prev) === JSON.stringify(next)) return false;
  const h = data.history && typeof data.history === "object" && !Array.isArray(data.history) ? data.history : {};
  const old = Array.isArray(h[id]) ? h[id] : [];
  h[id] = [{ at, reason: String(reason).slice(0, 80), stored: !!stored, profile: prev }, ...old].slice(0, HISTORY_MAX);
  const ids = Object.keys(h);
  if (ids.length > HISTORY_IDS_MAX) {
    const latest = (k) => (h[k] && h[k][0] ? String(h[k][0].at) : "");
    ids.filter((k) => k !== id).sort((x, y) => latest(x).localeCompare(latest(y)))
      .slice(0, ids.length - HISTORY_IDS_MAX).forEach((k) => delete h[k]);
  }
  let total = Object.values(h).reduce((n, a) => n + (Array.isArray(a) ? a.length : 0), 0);
  while (total > HISTORY_TOTAL_MAX) {
    let worst = null, worstAt = null;
    for (const [k, a] of Object.entries(h)) {
      if (!Array.isArray(a) || !a.length) continue;
      const at = String(a[a.length - 1].at);
      if (worstAt === null || at < worstAt) { worst = k; worstAt = at; }
    }
    if (worst === null) break;
    h[worst].pop();
    if (!h[worst].length) delete h[worst];
    total--;
  }
  data.history = h;
  return true;
}
export function historyFor(data, id) {
  const h = data && data.history && Array.isArray(data.history[id]) ? data.history[id] : [];
  return h.filter((e) => e && e.profile && typeof e.profile === "object");
}

// The HIGH-RISK subset (owner ruling 2026-12-06: no password re-ask, but a big warning). Plain-language consequences;
// the page shows them in a large red overlay that needs an explicit "Yes, save anyway". Self-contained (injected).
export function riskyChanges(a, b, tiers) {
  const out = [];
  const L = (v) => (Array.isArray(v) ? v.map(String) : v === null || v === undefined || v === "" ? [] : [String(v)]);
  const ti = (t) => (tiers || []).indexOf(t);
  const writes = ti(b.tier) >= 1;
  if (b.tier === "full" && a.tier !== "full") out.push("FULL tier: it can delete branches, files and repositories, merge pull requests and dismiss security alerts");
  const wa = L(a.workflow_writes).join(", ") || "off", wb = L(b.workflow_writes).join(", ") || "off";
  if (wb !== "off" && wb !== wa) out.push("workflow-file writes ON: it can change GitHub Actions workflows, which run with the repository's secrets");
  if (writes) {
    const wider = (k) => (L(a[k]).length && !L(b[k]).length) || (ti(a.tier) < 1 && !L(b[k]).length);
    if (wider("repos")) out.push("can WRITE to EVERY repository the server reaches (repos list empty)");
    if (wider("write_branches")) out.push("can write to ANY branch, including main (write branches empty)");
    if (L(a.api_rules).length && !L(b.api_rules).length) out.push("raw REST / GraphQL calls no longer limited (API rules emptied)");
  }
  // 2026-12-15 second pass: App commands up to risk 5 (critical / account-wide), or credentials shown
  // Phase 1 D3 (2026-12-16): the policy parser splits on spaces AND commas (full-app.js), so "5,-delete-*" is risk 5 too.
  const fr = (v) => (v && typeof v === "object" ? Number(v.max_risk) || 0 : /(^|[\s,])(5|on|yes|all|risk[:=]?5)([\s,]|$)/i.test(String(v || "")) ? 5 : 0);
  const ft = (v) => (v && typeof v === "object" ? v.tokens === true : /(^|[\s,])tokens([\s,]|$)/i.test(String(v || "")));
  if (fr(b.full_app) === 5 && fr(a.full_app) !== 5) out.push("App commands up to risk 5: it can run critical, account-wide commands of the full-permission App (delete repositories, change organization / enterprise settings)");
  if (ft(b.full_app) && !ft(a.full_app)) out.push("App commands may return credentials (tokens) in replies");
  return out;
}

// Changes in a connection save that GIVE more access (old profile a -> new profile b). The page asks for a
// confirmation listing them; narrowing changes save without a question. Lists: an empty list means "no limit"
// (repos, write_branches, api_rules, allow_tools), so emptying one widens; for deny lists removing entries widens.
export function wideningChanges(a, b, tiers) {
  const out = [];
  const L = (v) => (Array.isArray(v) ? v.map(String) : v === null || v === undefined || v === "" ? [] : [String(v)]);
  const limits = [["repos", "repos"], ["write_branches", "write branches"], ["api_rules", "API rules"], ["allow_tools", "allow tools"]];
  const ti = (t) => (tiers || []).indexOf(t);
  if (ti(b.tier) > ti(a.tier)) out.push(`tier ${a.tier} -> ${b.tier}`);
  if (a.enabled === false && b.enabled !== false) out.push("connection switched on");
  for (const [k, name] of limits) {
    const x = L(a[k]), y = L(b[k]);
    if (x.length && !y.length) out.push(`${name} emptied (= no limit)`);
    else if (x.length) { const plus = y.filter((v) => !x.includes(v)); if (plus.length) out.push(`${name} added: ${plus.join(", ")}`); }
  }
  for (const [k, name] of [["deny_paths", "deny paths"], ["deny_tools", "deny tools"]]) {
    const gone = L(a[k]).filter((v) => !L(b[k]).includes(v));
    if (gone.length) out.push(`${name} removed: ${gone.join(", ")}`);
  }
  const wa = L(a.workflow_writes).join(", ") || "off", wb = L(b.workflow_writes).join(", ") || "off";
  if (wb !== wa && wb !== "off") out.push(`workflow-file writes: ${wa} -> ${wb}`);
  // 2026-12-15: "copies need workflow writes" switched off lets forks / template copies / fork syncs through again
  const on = (v) => v === true || ["true", "on", "yes", "1"].includes(String(v ?? "").trim().toLowerCase());
  if (on(a.copy_needs_workflows) && !on(b.copy_needs_workflows)) out.push("copies need workflow writes: on -> off");
  // The page sends token lists as typed text ("a, b"), the store keeps arrays: compare the normalised names.
  const N = (v) => [...new Set((Array.isArray(v) ? v : String(v === null || v === undefined ? "" : v).split(/[\s,]+/)).map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
  const one = (v, d) => { const n = N(v); return !n.length ? d : n.length === 1 && ["default", "all", "none"].includes(n[0]) ? n[0] : n.length === 1 && ["*", "on", "yes"].includes(n[0]) ? "all" : n.length === 1 && ["-", "off", "no"].includes(n[0]) ? "none" : n.sort().join(", "); };
  const ea = one(a.extra_tokens, "default"), eb = one(b.extra_tokens, "default");
  if (eb !== ea && eb !== "none" && !(eb === "default" && ea === "all")) out.push(`extra tokens: ${ea} -> ${eb}`);
  // #152: removing a pin lets callers choose again; reserve -> user reaches every repository the owner's PAT can.
  const tca = String(a.token_choice || "auto"), tcb = String(b.token_choice || "auto");
  if ((tcb === "auto" && tca !== "auto") || (tca === "reserve" && tcb === "user")) out.push(`GitHub identity: ${tca} -> ${tcb}`);
  // #155: a token allow-list removed (back to all) or a token added to it.
  const TA = (v) => { const n = N(v); return !n.length || (n.length === 1 && ["default", "all", "*", "on"].includes(n[0])) ? null : n; };
  const taa = TA(a.token_access), tab = TA(b.token_access);
  if (taa && !tab) out.push(`GitHub tokens: ${taa.join(", ")} -> all (default)`);
  else if (taa && tab) { const plus = tab.filter((x) => !taa.includes(x)); if (plus.length) out.push(`GitHub tokens added: ${plus.join(", ")}`); }
  const ca = Number(a.calls_per_minute) || 0, cb = Number(b.calls_per_minute) || 0;
  if (ca && (!cb || cb > ca)) out.push(`calls/min ${ca} -> ${cb || "no limit"}`);
  const xa = a.expires_at ? Date.parse(a.expires_at) : null, xb = b.expires_at ? Date.parse(b.expires_at) : null;
  if (xa !== null && xb === null) out.push("expiry removed (never expires)");
  else if (xa !== null && xb !== null && xb > xa) out.push(`expiry extended to ${b.expires_at}`);
  const ia = a.oauth_idle_days, ib = b.oauth_idle_days;
  if (ia !== 0 && (ib === 0 || ib === "off")) out.push("sign-in idle limit switched off");
  // 2026-12-15 second pass (gaAA01 #9): App commands (full_app) widened - text ("3 +perm:x -delete-* tokens") or object
  const FA = (v) => {
    if (!v || v === "off") return null;
    if (typeof v === "object") return { r: Number(v.max_risk) || 1, a: (v.allow || []).map(String), d: (v.deny || []).map(String), t: v.tokens === true };
    const it = String(v).trim().split(/[\s,]+/).filter(Boolean);
    if (!it.length || (it.length === 1 && /^(off|no|none|-)$/i.test(it[0]))) return null;
    let r = null, t = false; const al = [], dl = [];
    for (const x of it) {
      if (/^tokens$/i.test(x)) { t = true; continue; }
      if (/^(on|yes|all)$/i.test(x) && r === null) { r = 5; continue; }
      const m = /^(?:risk[:=]?)?([1-5])$/i.exec(x);
      if (m && r === null) { r = Number(m[1]); continue; }
      (x[0] === "-" || x[0] === "!" ? dl : al).push(x.replace(/^[-+!]/, "").toLowerCase());
    }
    return { r: r === null ? 1 : r, a: al, d: dl, t };
  };
  const fa = FA(a.full_app), fb = FA(b.full_app);
  if (fb && !fa) out.push(`App commands (full-permission App) switched on, up to risk ${fb.r}`);
  else if (fb && fa) {
    if (fb.r > fa.r) out.push(`App commands risk ${fa.r} -> ${fb.r}`);
    const gone = fa.d.filter((x) => !fb.d.includes(x));
    if (gone.length) out.push(`App commands deny removed: ${gone.join(" ")}`);
    if (fa.a.length && (!fb.a.length || fb.a.some((x) => !fa.a.includes(x)))) out.push("App commands allow list widened");
    if (fb.t && !fa.t) out.push("App commands may show credentials (tokens)");
  }
  return out;
}
