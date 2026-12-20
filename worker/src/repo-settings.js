// Owner 2026-12-13: "changing of repos (if ever needed) be 1-3 clicks away". The repositories the server writes on its
// own are repo variables; the admin page's 🗂️ Repos section shows them, offers your repositories in a list and saves
// one with a click. Pure rules here (tested in worker/test/admin-repos.test.mjs); I/O lives in admin.js.
//
// A runner reads these when it STARTS: a saved change applies after the next hand-over (the page offers one).
// AUDIT_LOG_REPO can also be a secret (environment or repository); a secret wins over the variable, so the page says
// where one is and can delete it in the same save (its value is never shown or needed).
import {parseHistory,formatHistory,historyBranch} from './storage-roles.js';

export const REPO_SETTINGS = {
  AUDIT_LOG_REPO: {
    label: "Audit log", rollover: "AUDIT_LOG_REPOS_OLD", private: true,
    help: "Private repository for the audit log and the daily usage rollups. Switching keeps the old one readable for the Usage page (it is added to AUDIT_LOG_REPOS_OLD). Without CONFIG_REPO the admin passcode file lives here too.",
  },
  LOG_KEEP_REPO: { label: "Runner job logs", off: true, private: true, help: "Copies of finished runner job logs and the live log tail (runner-logs/<yyyy-mm>/). off = no copies." },
  PC_INBOX_REPO: { label: "PC inbox", private: true, help: "Private archive for role:pc_inbox. Empty follows runner logs. Sealed batches stay pinned." },
  FETCH_URL_REPO: { label: "fetch_url default", help: "Where fetch_url saves a download when the call names no repository (downloads/<date>/)." },
  HOUSEKEEPING_BACKUP_REPO: { label: "Housekeeping backups", private: true, help: "Records of workflow runs before housekeeping deletes them (empty = LOG_KEEP_REPO)." },
  SCHEDULE_WATCH_REPOS: { label: "Schedule watch", list: true, help: "Repositories whose scheduled workflows the Worker starts itself when GitHub misses a slot (max 5). Only workflows that declare a workflow_dispatch input as_schedule are started (with as_schedule=true), 30 min after a missed slot, as the main token's account. Empty = off. The Worker reads it within ~10 min (no runner restart)." },
  AUDIT_LOG_REPOS_OLD: { label: "Old audit logs", list: true, help: "Older audit logs: owner/repo@branch or legacy owner/repo, newest first, max 5. Read only (Usage page). Filled by an audit log switch." },
};
export const REPO_SETTING_NAMES = Object.keys(REPO_SETTINGS);
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** Pure: owner/repo list from "a/b, c/d" or an array (no repeats, valid names only). -> {list} | {error} */
export function parseRepoList(raw) {
  const parts = Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,]+/);
  const out = [];
  for (const p of parts) {
    const t = String(p || "").trim();
    if (!t) continue;
    if (!REPO_RE.test(t)) return { error: `"${t.slice(0, 80)}" is not owner/repo` };
    if (!out.includes(t)) out.push(t);
  }
  return out.length > 5 ? { error: "at most 5 repositories" } : { list: out };
}

/** Pure: the text to store for a setting: "" (= delete the variable), "off" where allowed, owner/repo or a list. */
export function canonicalRepoSetting(name, raw) {
  const r = REPO_SETTINGS[name];
  if (!r) return { error: `${name}: not a repo setting (known: ${REPO_SETTING_NAMES.join(", ")})` };
  const s = String(raw ?? "").trim();
  if (!s) return { value: "" };
  if (name === 'AUDIT_LOG_REPOS_OLD') return rolledOver(s);
  if (r.list) { const l = parseRepoList(s); return l.error ? { error: `${name}: ${l.error}` } : { value: l.list.join(",") }; }
  if (r.off && /^off$/i.test(s)) return { value: "off" };
  if (!REPO_RE.test(s)) return { error: `${name}: "${s.slice(0, 80)}" is not owner/repo${r.off ? " (or off)" : ""}` };
  return { value: s };
}

/** Pure: after switching from `prev` to `next`, the old-list: prev first, next taken out, max 5. -> {value} | {error} */
export function rolledOver(oldRaw, prev, next, branch = '') {
  const parts = String(oldRaw || '').split(/[\s,]+/).filter(Boolean);
  if ((branch && !historyBranch(branch)) || parts.some(entry => {
    const [repo] = entry.split('@', 1);
    return !REPO_RE.test(repo) || !parseHistory('audit', entry).old.length;
  })) return { error: 'AUDIT_LOG_REPOS_OLD: expected owner/repo or owner/repo@branch' };
  if (prev) parts.unshift(branch ? `${prev}@${branch}` : prev);
  const history = parseHistory('audit', parts.join(','), next);
  if (history.old.length > 5) return { error: `AUDIT_LOG_REPOS_OLD would hold ${history.old.length} repositories (max 5): remove one there first` };
  return { value: formatHistory(history) };
}

// Match runner/audit.mjs auditSettings: invalid overrides use the repository default.
export function configuredAuditBranch(raw) {
  const b = String(raw ?? '').trim();
  return /^[A-Za-z0-9._\/-]{1,200}$/.test(b) && !b.includes('..') && !b.startsWith('/') && !b.endsWith('/') && !b.endsWith('.lock') ? b : '';
}

/** Pure: the repositories offered in the list: writable ones you own or collaborate on, newest push first. */
export function repoOptions(names, used) {
  const u = new Set((used || []).filter(Boolean));
  return (names || []).filter((n) => typeof n === "string" && REPO_RE.test(n) && !u.has(n));
}
