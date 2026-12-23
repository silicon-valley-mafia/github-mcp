import { tokenStatusGate } from './cron-state.js';
import { scrubEvent } from './admin-events.js';
// TODO #187: approval list for the "connect" GitHub App (runner/connect-app.mjs). Anyone can install a public App, so an
// installation is used only after the owner approves exactly that installation id for that account on the admin page.
//   POST /runner/connect/status  (runner key)  the runner's list of installations (no tokens) -> KV, for the admin page
//   GET  /runner/connect         (runner key)  the approved list -> { approved: [{ id, account }] }
//   admin: GET/POST /admin/api/connect  { action: approve | revoke, id }
export const CONNECT_KV = "connect_app";
export const CONNECT_STATUS_KV = "connect_app_status";
const ID_RE = /^\d{1,20}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export function installation(row) {
  if (!row || !['number','string'].includes(typeof row.id) || !ID_RE.test(String(row.id)) ||
      typeof row.account !== 'string' || !LOGIN_RE.test(row.account)) return null;
  return {id:String(row.id),account:row.account.toLowerCase()};
}
const str = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));

export async function loadApprovals(env) {
  const d = env.STATE ? await env.STATE.get(CONNECT_KV, "json") : null;
  return d && d.approved && typeof d.approved === "object" ? d : { approved: {} };
}
export async function loadConnectStatus(env) {
  const d = env.STATE ? await env.STATE.get(CONNECT_STATUS_KV, "json") : null;
  return d && Array.isArray(d.installations) ? d : null;
}

export async function saveConnectStatus(env, b, now = () => new Date()) {
  const arr = Array.isArray(b && b.installations) ? b.installations.slice(0, 200) : null;
  if (!arr) return { status: 400, error: "installations must be a list" };
  const perms = (p) => {
    const o = {};
    if (p && typeof p === "object") for (const [k, v] of Object.entries(p).slice(0, 200)) if (/^[a-z][a-z0-9_]{0,80}$/.test(k) && (v === "read" || v === "write" || v === "admin")) o[k] = v;
    return o;
  };
  const installations = arr.filter(installation).map((x) => ({
    ...installation(x), type: x.type === "Organization" ? "Organization" : "User",
    repository_selection: x.repository_selection === "all" ? "all" : "selected",
    repos: Number.isFinite(Number(x.repos)) && x.repos !== null ? Math.max(0, Math.round(Number(x.repos))) : null,
    permissions: perms(x.permissions), suspended: !!x.suspended, created_at: str(x.created_at, 40), reason: x.reason == null ? null : scrubEvent(x.reason).slice(0, 200),
  }));
  const date = now();
  const report={installations,...(/^\d{1,20}$/.test(String(b.app_id))?{app_id:String(b.app_id)}:{})};
  const gate = await tokenStatusGate(env, JSON.stringify(report), date.getTime(), 'connect');
  if (gate.decision === 'defer') return { ok: true, saved: 0, deferred: true };
  if (gate.decision === 'write') {
    await env.STATE.put(CONNECT_STATUS_KV, JSON.stringify({ at: date.toISOString(), ...report }));
    await gate.confirm();
  }
  return { ok: true, saved: installations.length };
}

export async function runnerConnect(env) {
  const d = await loadApprovals(env);
  return { approved: Object.entries(d.approved).map(([id, a]) => ({ id, account: a.account })) };
}

// Admin page view: every installation the runner saw, with its approval state; approvals whose installation is gone.
export async function connectView(env) {
  const d = await loadApprovals(env);
  const st = await loadConnectStatus(env);
  const seen = st ? st.installations : [];
  const rows = seen.map((x) => {
    const a = d.approved[x.id];
    return { ...x, state: a && a.account === x.account ? (x.suspended ? "approved (suspended by them)" : "approved") : "pending", approved_at: a ? a.at : null };
  });
  const gone = Object.entries(d.approved).filter(([id]) => !seen.some((x) => x.id === id)).map(([id, a]) => ({ id, account: a.account, approved_at: a.at, state: "approved, not installed any more" }));
  return { runner_at: st ? st.at : null, installations: rows, gone, ...(st?.app_id?{app_id:st.app_id}:{}) };
}

export async function connectAdmin(env, b, now = () => new Date()) {
  const id = String((b && b.id) || "");
  if (!ID_RE.test(id)) return { status: 400, error: "id must be an installation id (digits)" };
  const d = await loadApprovals(env);
  if (b.action === "approve") {
    const st = await loadConnectStatus(env);
    const x = st && st.installations.find((i) => i.id === id);
    if (!x) return { status: 404, error: "the runner has not reported this installation (wait a minute, or the App was uninstalled)" };
    d.approved[id] = { account: x.account, at: now().toISOString() };
    await env.STATE.put(CONNECT_KV, JSON.stringify(d));
    return { ok: true, approved: { id, account: x.account } };
  }
  if (b.action === "revoke") {
    const a = d.approved[id];
    if (!a) return { status: 404, error: "not approved" };
    delete d.approved[id];
    await env.STATE.put(CONNECT_KV, JSON.stringify(d));
    return { ok: true, revoked: { id, account: a.account } };
  }
  return { status: 400, error: "action: approve or revoke" };
}
