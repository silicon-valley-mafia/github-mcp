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
