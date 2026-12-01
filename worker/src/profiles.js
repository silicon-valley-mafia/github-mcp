// Per-connection permission profiles (TODO #76 Part B).
// A "connection" = one client key from MCP_KEY. It is identified by a short SHA-256 id of the key, never the key
// itself. A profile can only NARROW what the server's GitHub token allows; it never widens it.
// Pure functions + a tiny KV store wrapper, so the Worker and the tests share the same logic.

export const TIERS = ["read-only", "read-write", "full"];
export const DEFAULT_TIER = "read-only";

// ---------- tool classification ----------
// effect: "read" | "write" | "destructive". Explicit names win over patterns.
const EXPLICIT = {
  // custom tools (runner/*.mjs)
  read_file_any_size: "read", list_files: "read", read_blob: "read", grep_repo: "read", read_file_padded: "read",
  server_info: "read", wake_runner: "read",
  write_binary: "write", upload_chunk: "write", commit_files: "write", append_text: "write", patch_text: "write",
  copy_path: "write", concat_parts: "write", update_repository: "write", issue_dependencies: "write", sub_issues: "write",
  update_ref: "write", // force:true is upgraded to destructive by effectOf()
  delete_branch: "destructive", delete_repository: "destructive",
  actions_cleanup: "destructive", // dry_run (the default) is downgraded to read by effectOf()
  // official tools whose names don't follow the patterns below
  issue_read: "read", pull_request_read: "read", actions_get: "read", actions_list: "read", get_job_logs: "read",
  projects_get: "read", projects_list: "read", custom_properties_read: "read", repository_ruleset_read: "read",
  check_dependency_vulnerabilities: "read", semantic_issue_similarity_search: "read", github_support_docs_search: "read",
  run_secret_scanning: "read",
  merge_pull_request: "destructive", mark_all_notifications_read: "write", delete_file: "destructive",
};
const READ_RE = /^(get_|list_|search_|read_)/;
const DESTRUCTIVE_RE = /^(delete_|remove_|dismiss_)/;

export function baseEffect(tool) {
  if (Object.prototype.hasOwnProperty.call(EXPLICIT, tool)) return EXPLICIT[tool];
  if (READ_RE.test(tool)) return "read";
  if (DESTRUCTIVE_RE.test(tool)) return "destructive";
  return "write"; // unknown tools are treated as writes (safe default)
}

// Arguments can make a call more dangerous than its name.
export function effectOf(tool, args = {}) {
  const base = baseEffect(tool);
  if (tool === "update_ref" && args.force) return "destructive";
  if (tool === "actions_cleanup") return args.dry_run === false ? "destructive" : "read";
  if (tool === "copy_path" && (args.delete_source || args.move)) return "destructive";
  if (tool === "commit_files" && Array.isArray(args.files) && args.files.some((f) => f && f.delete)) return "destructive";
  if (tool === "concat_parts" && args.delete_parts) return "destructive";
  if (/^(delete|remove)/i.test(String(args.method || args.action || ""))) return "destructive";
  return base;
}

// MCP tool annotations derived from the same table (clients treat them as hints only; we still enforce).
export function annotationsFor(tool) {
  const e = baseEffect(tool);
  return { readOnlyHint: e === "read", destructiveHint: e === "destructive", openWorldHint: true };
}

const TIER_ALLOWS = {
  "read-only": new Set(["read"]),
  "read-write": new Set(["read", "write"]),
  full: new Set(["read", "write", "destructive"]),
};

// ---------- profile shape ----------
// { tier, enabled, label, expires_at (ISO|null), allow_tools[], deny_tools[], repos[], write_branches[],
//   deny_paths[], calls_per_minute (number|null) }  — every list accepts * wildcards.
export function normalizeProfile(p = {}, fallbackTier = DEFAULT_TIER) {
  const tier = TIERS.includes(p.tier) ? p.tier : fallbackTier;
  // A string is accepted as a comma list (never silently dropped: an empty list means "no restriction").
  const list = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).map((x) => String(x).trim()).filter(Boolean);
  const cpm = Number(p.calls_per_minute);
  return {
    tier,
    enabled: !(p.enabled === false || p.enabled === 0 || String(p.enabled).toLowerCase() === "false"),
    label: String(p.label || ""),
    expires_at: p.expires_at || null,
    allow_tools: list(p.allow_tools),
    deny_tools: list(p.deny_tools),
    repos: list(p.repos),
    write_branches: list(p.write_branches),
    deny_paths: list(p.deny_paths),
    calls_per_minute: Number.isFinite(cpm) && cpm > 0 ? cpm : null,
  };
}

export function glob(pattern, value) {
  const re = new RegExp("^" + String(pattern).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "is");
  return re.test(String(value));
}
const anyGlob = (patterns, v) => patterns.some((p) => glob(p, v));

// Canonical form for matching: no leading "./" or "/", no "//", no trailing "/".
export function canonPath(v) {
  let x = String(v).replace(/\\/g, "/");
  x = x.replace(/\/{2,}/g, "/");
  while (/^\.?\//.test(x)) x = x.replace(/^\.?\//, "");
  return x.replace(/\/+$/, "");
}
const PATH_KEYS = ["path", "dest_path", "source_path", "target_path", "target", "file_path", "filename"];
export function pathsOf(args) {
  const out = [];
  const add = (v) => { if (typeof v === "string" && v) out.push(canonPath(v)); };
  for (const k of PATH_KEYS) add(args[k]);
  if (Array.isArray(args.files)) for (const f of args.files) if (f && typeof f === "object") add(f.path);
  if (Array.isArray(args.parts)) for (const f of args.parts) add(f);
  if (Array.isArray(args.items)) for (const it of args.items) if (it && typeof it === "object") { add(it.from); add(it.to); add(it.path); }
  return out;
}

// Every repository a call touches (reads included): owner/repo, a copy source, a new repository's name.
export function reposOf(tool, args) {
  const out = [];
  const add = (o, r) => { if (o || r) out.push(`${o || "*"}/${r || "*"}`); };
  add(args.owner, args.repo);
  if (args.source_owner || args.source_repo) add(args.source_owner || args.owner, args.source_repo || args.repo);
  if (tool === "create_repository" || tool === "create_repository_using_template") add(args.organization || args.owner, args.name);
  return out;
}

// Tools that write git content to a branch; with write_branches set they must name the branch.
const BRANCH_WRITERS = new Set(["create_or_update_file", "push_files", "delete_file", "commit_files", "write_binary",
  "append_text", "patch_text", "copy_path", "concat_parts", "update_ref", "delete_branch", "create_branch"]);

// Which tools this connection may SEE (tools/list). Hidden tools are also refused at call time.
export function toolVisible(profile, tool) {
  const p = profile;
  if (anyGlob(p.deny_tools, tool)) return false;
  if (p.allow_tools.length && !anyGlob(p.allow_tools, tool)) return false;
  return TIER_ALLOWS[p.tier].has(baseEffect(tool));
}

export function filterTools(profile, tools, now = Date.now()) {
  if (!profile.enabled || (profile.expires_at && !(Date.parse(profile.expires_at) > now))) return [];
  return (tools || []).filter((t) => toolVisible(profile, t.name)).map((t) => ({
    ...t,
    annotations: { ...annotationsFor(t.name), ...(t.annotations || {}) },
  }));
}

// Decide one tools/call. Returns { ok:true, effect } or { ok:false, code, reason } — reason names the setting to change.
export function checkCall(profile, tool, args = {}, now = Date.now()) {
  const p = profile;
  const no = (code, reason) => ({ ok: false, code, reason });
  if (!p.enabled) return no("connection_disabled", "This connection is switched off. An admin can switch it on (admin page → connection → enabled).");
  if (p.expires_at && !(Date.parse(p.expires_at) > now)) return no("connection_expired", `This connection expired at ${p.expires_at}. An admin can extend it (admin page → expires).`);
  if (anyGlob(p.deny_tools, tool)) return no("tool_denied", `Tool "${tool}" is in this connection's deny list (admin page → deny tools).`);
  if (p.allow_tools.length && !anyGlob(p.allow_tools, tool)) return no("tool_not_allowed", `Tool "${tool}" is not in this connection's allow list (admin page → allow tools).`);
  const effect = effectOf(tool, args);
  if (!TIER_ALLOWS[p.tier].has(effect)) {
    return no("tier_too_low", `This connection is "${p.tier}"; "${tool}" with these arguments is a ${effect} action. An admin can raise the level (admin page → level: ${effect === "destructive" ? "full" : "read-write"}).`);
  }
  if (p.repos.length) {
    const bad = reposOf(tool, args).find((full) => !anyGlob(p.repos, full) || /\.\.|[\x00-\x1f]/.test(full));
    if (bad) return no("repo_not_allowed", `Repository ${bad} is not in this connection's repo list (admin page → repos).`);
  }
  if (effect !== "read") {
    if (p.write_branches.length) {
      const names = ["branch", "ref"].map((k) => args[k]).filter((v) => typeof v === "string" && v)
        .map((v) => v.replace(/^(refs\/)?heads\//, ""));
      if (tool === "merge_pull_request") return no("branch_not_allowed", "This connection may write only to listed branches, and merging a pull request writes to its base branch (admin page → write branches).");
      if (!names.length && BRANCH_WRITERS.has(tool)) return no("branch_not_allowed", `This connection may write only to listed branches; give "branch" explicitly (admin page → write branches).`);
      const badB = names.find((b) => !anyGlob(p.write_branches, b));
      if (badB) return no("branch_not_allowed", `Writing to branch "${badB}" is not allowed for this connection (admin page → write branches).`);
    }
    const bad = pathsOf(args).find((x) => anyGlob(p.deny_paths, x));
    if (bad) return no("path_denied", `Path "${bad}" is protected for this connection (admin page → protected paths).`);
  }
  return { ok: true, effect };
}

// ---------- connection id ----------
export async function keyId(key) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(key)));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- store (KV key "profiles": { version, seeded, connections: { [id]: profile } }) ----------
export async function loadProfiles(env) {
  const raw = env.STATE ? await env.STATE.get("profiles", "json") : null;
  return raw && raw.connections ? raw : { version: 1, connections: {} };
}
export async function saveProfiles(env, data) {
  data.updated_at = new Date().toISOString();
  await env.STATE.put("profiles", JSON.stringify(data));
}

// Profile for a connection id: stored profile, else the default tier (env DEFAULT_TIER, else read-only).
export function profileFor(data, id, env = {}) {
  const fallback = TIERS.includes(env.DEFAULT_TIER) ? env.DEFAULT_TIER : DEFAULT_TIER;
  return normalizeProfile(data.connections[id] || {}, fallback);
}

// One-time seed so keys that existed before profiles shipped keep full access (owner ruling 2026-12-01).
export async function seedExistingKeys(env, keys) {
  const data = await loadProfiles(env);
  if (data.seeded) return { seeded: false, data };
  for (const k of keys) {
    const id = await keyId(k);
    if (!data.connections[id]) data.connections[id] = normalizeProfile({ tier: "full", label: "existing key (seeded)" });
  }
  data.seeded = new Date().toISOString();
  await saveProfiles(env, data);
  return { seeded: true, data };
}

// Per-connection calls-per-minute limit (in-memory per Worker instance; best effort abuse damping).
const hits = new Map();
export function rateOk(id, limit, now = Date.now()) {
  if (!limit) return true;
  const arr = (hits.get(id) || []).filter((t) => now - t < 60000);
  if (arr.length >= limit) { hits.set(id, arr); return false; }
  arr.push(now); hits.set(id, arr);
  return true;
}
export function _resetRate() { hits.clear(); }
