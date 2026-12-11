// "owner/name" in a repo argument (audit 2026-12-09: one connection sent repo: "silicon-valley-mafia/TDrive" with
// owner: "silicon-valley-mafia" 30+ times in a day; every call failed with a bare "bad repo" and the audit line showed
// "silicon-valley-mafia/silicon-valley-mafia/TDrive"). The Worker splits that form BEFORE the permission check, the audit
// line and forwarding, so every tool (custom and official) gets owner + name and per-repo rules see the real repo.
// Only when it is unambiguous: the part before "/" must equal owner (or owner must be missing). A different owner is
// left as it is (the tool then refuses with a clear message) - never guess which of two owners was meant.
const PAIRS = [["owner", "repo"], ["source_owner", "source_repo"], ["sub_owner", "sub_repo"], ["blocking_owner", "blocking_repo"], ["parent_owner", "parent_repo"]];
const FULL = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;

const blank = (v) => v === undefined || v === null || v === "";

// Returns a fixed copy of args, or null when nothing needed fixing.
export function fixRepoArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  let out = null;
  for (const [ok, rk] of PAIRS) {
    const r = args[rk];
    if (typeof r !== "string" || !r.includes("/")) continue;
    const s = r.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    const m = FULL.exec(s);
    if (!m || m[2] === "." || m[2] === "..") continue;
    const o = args[ok];
    if (!blank(o) && (typeof o !== "string" || o.toLowerCase() !== m[1].toLowerCase())) continue;
    out = out || { ...args };
    if (blank(o)) out[ok] = m[1];
    out[rk] = m[2];
  }
  return out;
}

// github_api path without the leading "/" ("repos/o/r/...") or as a full API link ("https://api.github.com/repos/...",
// which GitHub's own replies hand out as url / jobs_url / ...): bug hunt 2026-12-09, both were refused with "path must
// start with /". Fixed here, before the permission check, so the check and the audit see the real path. Anything
// else (another host, "..", a non-string) is left alone and still refused by the normal check.
const API_HOST = /^https:\/\/api\.github\.com(?=\/)/i;
export function fixApiPath(tool, args) {
  if (tool !== "github_api" || !args || typeof args !== "object" || Array.isArray(args)) return null;
  const p = args.path;
  if (typeof p !== "string" || !p || p.startsWith("/")) return null;
  let fixed = null;
  if (API_HOST.test(p)) fixed = p.replace(API_HOST, "");
  else if (/^(repos|orgs|users|user|search|gists|notifications|rate_limit|meta|licenses|emojis|graphql|repositories|app|installation|enterprises|teams|markdown)(\/|\?|$)/.test(p)) fixed = "/" + p;
  if (!fixed || fixed.split(/[?#]/)[0].split("/").includes("..")) return null;
  return { ...args, path: fixed };
}

// OWNER_ALIASES (Worker variable, repo variable via deploy.yml): "old=new" pairs, comma / space separated, for an
// account that was RENAMED. GitHub still redirects the old name, but ALLOWED_OWNERS and per-repo rules only know the
// new one, so an agent with an old note ("old/My-Repo") was refused: "owner old is not allowed" (live 2026-12-11, web
// chat CONDUCTOR -> Coach could not read a private repo). The old owner is replaced by the new one BEFORE permissions,
// audit and forwarding: owner-type arguments, "old/name" repo values, github_api /repos|/orgs|/users/OLD/... paths and
// GraphQL variables.owner.
export function parseAliases(raw) {
  const map = new Map();
  for (const part of String(raw || "").split(/[\s,]+/)) {
    const m = /^([A-Za-z0-9-]{1,39})=([A-Za-z0-9-]{1,39})$/.exec(part.trim());
    if (m && m[1].toLowerCase() !== m[2].toLowerCase()) map.set(m[1].toLowerCase(), m[2]);
  }
  return map;
}
const OWNER_KEYS = ["owner", "source_owner", "sub_owner", "blocking_owner", "parent_owner"];
export function fixOwnerAliases(tool, args, env) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const map = parseAliases(env && env.OWNER_ALIASES);
  if (!map.size) return null;
  const to = (o) => (typeof o === "string" ? map.get(o.trim().toLowerCase()) : undefined);
  let out = null;
  const set = (k, v) => { out = out || { ...args }; out[k] = v; };
  for (const k of OWNER_KEYS) { const n = to(args[k]); if (n) set(k, n); }
  for (const [, k] of PAIRS) {
    const r = args[k];
    const m = typeof r === "string" ? FULL.exec(r.trim()) : null;
    if (m && to(m[1])) set(k, `${to(m[1])}/${m[2]}`);
  }
  if (tool === "github_api" && typeof args.path === "string") {
    const m = /^\/(repos|orgs|users)\/([^/?#]+)(.*)$/.exec(args.path);
    if (m && to(m[2])) set("path", `/${m[1]}/${to(m[2])}${m[3]}`);
  }
  if (tool === "github_api" && args.variables && typeof args.variables === "object" && to(args.variables.owner)) {
    set("variables", { ...args.variables, owner: to(args.variables.owner) });
  }
  return out;
}
