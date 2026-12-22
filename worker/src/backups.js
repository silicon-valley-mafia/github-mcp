// custom GitHub MCP Worker - named backups + restore from the private config repo (owner request 2026-12-11:
// "Restore from github-mcp-config sure, allow to have multiple saves too").
// The Worker does not know the config repo (CONFIG_REPO lives only in GitHub), so every step that touches it runs in
// the workflow "ops: profiles backups" (profiles-backups.yml):
//   save    = export the live state -> profiles/saves/<name>/ (profiles, settings, tokens, connect + meta.json)
//   delete  = remove profiles/saves/<name>/
//   restore = read a backup (latest snapshot, a named save or the snapshot files at a commit) -> POST /admin/control
//             { action: "restore_state", ... } (runner key) -> restoreState() below applies it
//   catalog = list of the named saves + the recent snapshot commits -> POST /admin/control backups_catalog
// The public dispatch carries only op / name or commit / parts: never profile data.
// KV "profiles_backups": { saves: [{ name, at, connections }], versions: [{ sha, at, message }], catalog_at,
//   pending: { op, arg, at }, last: { op, arg, ok, at, detail } }.
import { loadProfiles, loadForWrite, policyTxn, normalizeProfile, profileFor, seedExistingKeys } from "./profiles.js";
import { pushHistory, PRESETS_MAX, wideningChanges } from "./admin-status.js";
import { TIERS, parseWorkflowWrites, parseExtraTokens, parseTokenChoice, parseTokenAccess } from "./profiles.js";
import { BUILTIN_PRESETS, PRESET_FIELDS, presetFields } from "./admin-status.js";
import { loadExtra, extraAdmin, loadRunnerStatus } from "./extra-tokens.js";
import { CONNECT_KV, installation, loadConnectStatus, loadApprovals } from "./connect.js";

export const BACKUPS_KV = "profiles_backups";
export const BACKUP_WORKFLOW = "profiles-backups.yml";
export const PARTS = ["profiles", "settings", "tokens", "connect"];
export const SAVES_MAX = 50;
export const VERSIONS_MAX = 30;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const validSaveName = (n) => NAME_RE.test(String(n || "")) && !String(n).includes("..");

// "latest" | "save:<name>" | "commit:<40 hex>" -> the same string, or null.
export function parseFrom(v) {
  const s = String(v || "").trim();
  if (s === "latest") return s;
  if (s.startsWith("save:") && validSaveName(s.slice(5))) return s;
  if (/^commit:[a-f0-9]{40}$/.test(s)) return s;
  return null;
}
export function parseParts(v) {
  const list = (Array.isArray(v) ? v : String(v ?? "").split(",")).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return { parts: PARTS.filter((p) => list.includes(p)), bad: list.filter((p) => !PARTS.includes(p)) };
}

export async function loadBackups(env) {
  const d = env.STATE ? await env.STATE.get(BACKUPS_KV, "json").catch(() => null) : null;
  return { saves: Array.isArray(d && d.saves) ? d.saves : [], versions: Array.isArray(d && d.versions) ? d.versions : [],
    catalog_at: (d && d.catalog_at) || null, pending: (d && d.pending) || null, last: (d && d.last) || null, preview: (d && d.preview) || null };
}
async function saveBackups(env, d) { await env.STATE.put(BACKUPS_KV, JSON.stringify(d)); }
export async function backupsView(env) {
  return { ...(await loadBackups(env)), parts: PARTS, max_saves: SAVES_MAX };
}

// Admin API body { action: save | delete | restore | refresh, name?, from?, parts?, overwrite? }.
// dispatch(inputs) starts profiles-backups.yml and returns the HTTP status (204 = started).
export async function backupsAdmin(env, b, { dispatch, now = () => new Date() } = {}) {
  const action = String((b && b.action) || "");
  const d = await loadBackups(env);
  let inputs;
  if (action === "save") {
    const name = String((b && b.name) || "").trim();
    if (!validSaveName(name)) return { status: 400, error: "name: 1-40 of A-Z a-z 0-9 . _ - (starting with a letter or digit)" };
    const exists = d.saves.some((x) => x.name === name);
    if (exists && !(b && b.overwrite === true)) return { status: 409, error: `a save named "${name}" exists`, exists: true };
    if (!exists && d.saves.length >= SAVES_MAX) return { status: 400, error: `at most ${SAVES_MAX} named saves: delete one first` };
    inputs = { op: "save", arg: name, parts: PARTS.join(",") };
  } else if (action === "delete") {
    const name = String((b && b.name) || "").trim();
    if (!validSaveName(name)) return { status: 400, error: "name: not a valid save name" };
    if (!d.saves.some((x) => x.name === name)) return { status: 404, error: `no save named "${name}" (refresh the list?)` };
    inputs = { op: "delete", arg: name, parts: PARTS.join(",") };
  } else if (action === "restore" || action === "preview") { // G15b: preview = the same read, nothing written
    const from = parseFrom(b && b.from);
    if (!from) return { status: 400, error: "from: latest, save:<name> or commit:<40-hex sha>" };
    const p = parseParts(b && b.parts !== undefined ? b.parts : PARTS);
    if (p.bad.length) return { status: 400, error: `parts: unknown ${p.bad.join(", ")} (known: ${PARTS.join(", ")})` };
    if (!p.parts.length) return { status: 400, error: "parts: tick at least one of " + PARTS.join(", ") };
    inputs = { op: action, arg: from, parts: p.parts.join(",") };
  } else if (action === "refresh") {
    inputs = { op: "catalog", arg: "", parts: PARTS.join(",") };
  } else {
    return { status: 400, error: "action: save, delete, preview, restore or refresh" };
  }
  const st = await dispatch(inputs);
  if (st < 0) return { status: 503, error: "GH_REPO / MCP_GH_PAT not set: the workflow cannot be started" };
  if (st !== 204 && st !== 200) return { status: 502, error: `GitHub refused to start ${BACKUP_WORKFLOW} (HTTP ${st || "no response"})` };
  d.pending = { op: inputs.op, arg: inputs.arg, parts: inputs.parts, at: now().toISOString() };
  await saveBackups(env, d);
  return { ok: true, started: inputs, ...d, parts: PARTS, max_saves: SAVES_MAX,
    note: `workflow ${BACKUP_WORKFLOW} started: the list updates in about a minute` };
}

const str = (v, n) => String(v ?? "").slice(0, n);
// POST /admin/control { action: "backups_catalog", saves, versions, result? } from the workflow (runner key).
export async function storeCatalog(env, b, now = () => new Date()) {
  const d = await loadBackups(env);
  if (Array.isArray(b.saves)) {
    d.saves = b.saves.filter((x) => x && validSaveName(x.name)).slice(0, SAVES_MAX * 2)
      .map((x) => ({ name: String(x.name), at: str(x.at, 40) || null, connections: Number.isFinite(Number(x.connections)) ? Number(x.connections) : null }))
      .sort((a, c) => String(c.at || "").localeCompare(String(a.at || "")));
  }
  if (Array.isArray(b.versions)) {
    d.versions = b.versions.filter((x) => x && /^[a-f0-9]{40}$/.test(String(x.sha))).slice(0, VERSIONS_MAX)
      .map((x) => ({ sha: String(x.sha), at: str(x.at, 40) || null, message: str(x.message, 120) }));
  }
  d.catalog_at = now().toISOString();
  const r = b.result && typeof b.result === "object" ? b.result : null;
  if (r) {
    d.last = { op: str(r.op, 20), arg: str(r.arg, 60), ok: r.ok === true, at: now().toISOString(), detail: str(r.detail, 600) };
    if (d.pending && d.pending.op === d.last.op && d.pending.arg === d.last.arg) d.pending = null;
  } else if (d.pending && d.pending.op === "catalog") d.pending = null;
  await saveBackups(env, d);
  return { ok: true, saves: d.saves.length, versions: d.versions.length };
}

// POST /admin/control { action: "restore_state", from, parts, profiles?, settings?, tokens?, connect? } (runner key).
// deps: { applySettings(env, values, source), setRepoVariable(env, name, value), settingRules, clientKeys? }.
// profiles: each connection in the backup replaces the live one (an undo entry "before restore" is kept); connections
//   not in the backup stay as they are; the presets are replaced. History and the emergency stop are not touched.
// settings: applied now AND written to the repo variables (the variables are the source of truth: otherwise the next
//   "Worker settings" run would undo the restore).
// tokens: default preference, internal choice, repository rules, per-token preference. Tokens themselves are never
//   backed up: a name that is not on the page now is reported (paste it again, then restore once more).
// connect: the approval list is replaced.
// G15b (owner yes 2026-12-14): { dry_run: true } = preview. The same backup is read and compared with the live state,
// connection by connection; NOTHING is written except the preview itself (KV profiles_backups.preview), which the admin
// page shows before "Restore". Widening changes are marked like on a real restore.
const short = (v) => { const t = v === undefined ? "(none)" : JSON.stringify(v); return t.length > 80 ? t.slice(0, 77) + "..." : t; };
export function profileDiff(before, next) {
  const keys = [...new Set([...Object.keys(before || {}), ...Object.keys(next || {})])].sort();
  return keys.filter((k) => JSON.stringify((before || {})[k]) !== JSON.stringify((next || {})[k])).slice(0, 40)
    .map((k) => `${k}: ${short((before || {})[k])} -> ${short((next || {})[k])}`);
}
export function presetNameError(name) {
  if (!/^[A-Za-z0-9 _.()+-]{1,40}$/.test(name)) return "preset name: 1-40 letters, digits, spaces or _ . ( ) + -";
  if (name === 'prototype' || Object.hasOwn(Object.prototype, name)) return 'reserved preset name';
  if (Object.hasOwn(BUILTIN_PRESETS, name)) return `"${name}" is a built-in preset; choose another name`;
}
export function checkedPreset(f) {
  if (f.tier !== undefined && !TIERS.includes(f.tier)) return { error: `tier must be one of ${TIERS.join(", ")}` };
  if (parseWorkflowWrites(f.workflow_writes) === undefined) return { error: "workflow_writes must be off, on, or a list of owner/repo / !owner/repo" };
  if (parseExtraTokens(f.extra_tokens) === undefined) return { error: "extra_tokens must be default, all, none, or a list of extra token names" };
  if (parseTokenChoice(f.token_choice) === undefined) return { error: "token_choice must be auto, user or reserve" };
  if (parseTokenAccess(f.token_access) === undefined) return { error: "GitHub tokens it may use: default, or a list of main, reserve and extra token names" };
  return { fields:presetFields(normalizeProfile(f,'read-only')) };
}
function restorePresets(rows, problems, at) {
  if (rows == null) return null;
  if (typeof rows !== 'object' || Array.isArray(rows)) {
    problems.push('profiles: invalid preset collection; kept current presets');
    return null;
  }
  const out = Object.create(null);
  const dropped = [];
  let count = 0;
  for (const [i,[key,row]] of Object.entries(rows).entries()) {
    const name = key.trim();
    try {
      // Older backups used flat permission fields instead of {fields,saved_at}.
      const wrapped = row && Object.hasOwn(row,'fields');
      const f = wrapped ? row.fields : row;
      if (presetNameError(name) || Object.hasOwn(out,name) || count >= PRESETS_MAX ||
          !f || typeof f !== 'object' || Array.isArray(f) ||
          (!wrapped && !PRESET_FIELDS.some(k=>Object.hasOwn(f,k)))) { dropped.push(i+1); continue; }
      const {fields} = checkedPreset(f);
      if (!fields) { dropped.push(i+1); continue; }
      out[name] = {fields, saved_at:typeof row.saved_at === 'string' && Number.isFinite(Date.parse(row.saved_at))
        ? new Date(row.saved_at).toISOString() : at};
      count++;
    } catch { dropped.push(i+1); }
  }
  // Identify bad entries without copying arbitrary backup text to logs.
  if (dropped.length) problems.push(`profiles: skipped ${dropped.length} invalid, duplicate or excess presets (entries ${dropped.join(', ')})`);
  return out;
}
async function restoreApprovals(env, rows, problems, at) {
  const [old,status] = await Promise.all([
    loadApprovals(env).catch(() => null), loadConnectStatus(env).catch(() => null)
  ]);
  if (!old) {
    problems.push('connect: cannot read current approvals; left unchanged. Retry restore later.');
    return {old:null,added:[],removed:[]};
  }
  const reported = new Map();
  for (const row of status?.installations || []) {
    const pair = installation(row);
    if (pair) reported.set(pair.id,pair.account);
  }
  // Without a report, never replace the live list with an unverifiable backup.
  const approved = status ? {} : {...old.approved}, added = [], removed = [];
  for (const [i,row] of rows.entries()) {
    const pair = installation(row);
    if (pair && String(old.approved[pair.id]?.account ?? '').toLowerCase() === pair.account) {
      if (status) approved[pair.id] = {...old.approved[pair.id],account:pair.account};
      continue;
    }
    if (pair && !status) {
      problems.push(`connect: skipped installation ${pair.id}; restore again after the runner has reported`);
      continue;
    }
    if (!pair || reported.get(pair.id) !== pair.account) {
      problems.push(`connect: skipped ${pair ? 'installation '+pair.id+' (not reported for this account)' : 'invalid entry '+(i+1)}`);
      continue;
    }
    const {id,account} = pair;
    if (!approved[id] && old.approved[id]?.account !== account) {
      added.push(account);
      problems.push(`connect: restore adds approval for installation ${id} (${account})`);
    }
    approved[id] = {account,at:row.at ? str(row.at,40) : at};
  }
  for (const [id,row] of Object.entries(old.approved))
    if (approved[id]?.account !== row.account) removed.push(row.account);
  return {old,approved,added,removed,replace:!!status};
}
export async function previewState(env, b, deps, from, parts) {
  const diff = {}, problems = [];
  if (parts.includes("profiles")) {
    const pr = b.profiles;
    if (!pr || typeof pr !== "object" || !pr.connections || typeof pr.connections !== "object") problems.push("profiles: not in this backup");
    else {
      const ids = Object.keys(pr.connections).filter((id) => /^[a-f0-9]{16}$/.test(id));
      const data = await loadProfiles(env);
      const paused = data.paused && Array.isArray(data.paused.ids);
      const connections = {};
      for (const id of ids) {
        const before = profileFor(data, id, env);
        let next = normalizeProfile(pr.connections[id] || {}, before.tier);
        if (paused && next.enabled) next = normalizeProfile({ ...next, enabled: false }, next.tier);
        const changes = profileDiff(before, next);
        const widened = wideningChanges(before, next, TIERS);
        if (changes.length || !data.connections[id]) connections[id] = { label: next.label || before.label || "", new: !data.connections[id], changes, ...(widened.length ? { widens: widened } : {}) };
      }
      const live = Object.keys(data.connections);
      const presets = restorePresets(pr.presets,problems);
      diff.profiles = { in_backup: ids.length, changed: Object.keys(connections).length, unchanged: ids.length - Object.keys(connections).length,
        kept_not_in_backup: live.filter((id) => !ids.includes(id)).length, connections,
        presets: presets ? { now: Object.keys(data.presets || {}).length, backup: Object.keys(presets).length } : null,
        ...(paused ? { note: "an emergency stop is active: restored connections would stay off" } : {}) };
    }
  }
  if (parts.includes("settings")) {
    const v = b.settings && typeof b.settings === "object" && !Array.isArray(b.settings) ? b.settings : null;
    if (!v) problems.push("settings: not in this backup");
    else {
      const prevDoc = await env.STATE.get("settings", "json").catch(() => null);
      const prev = prevDoc && prevDoc.values && typeof prevDoc.values === "object" ? prevDoc.values : {};
      const changes = Object.keys(v).filter((k) => deps.settingRules && deps.settingRules[k]).filter((k) => String(prev[k] ?? "") !== String(v[k] ?? ""))
        .map((k) => `${k}: ${k === "MCP_ALLOWED_ORIGINS" ? "[changed]" : short(prev[k] ?? "") + " -> " + short(v[k] ?? "")}`);
      diff.settings = { changes };
    }
  }
  if (parts.includes("tokens")) {
    const t = b.tokens && typeof b.tokens === "object" && !Array.isArray(b.tokens) ? b.tokens : null;
    if (!t) problems.push("tokens: not in this backup");
    else {
      const cur = await loadExtra(env);
      const names = new Set(cur.tokens.map((x) => x.name));
      const list = Array.isArray(t.tokens) ? t.tokens.filter((x) => x && x.name) : [];
      diff.tokens = { default_preference: t.prefer_default || null, internal_token: t.internal_token ?? null, repository_rules: typeof t.repo_rules_text === "string",
        preferences: list.filter((x) => names.has(x.name) && x.prefer).map((x) => `${x.name}: ${x.prefer}`),
        missing: list.filter((x) => !names.has(x.name)).map((x) => String(x.name)) };
    }
  }
  if (parts.includes("connect")) {
    const c = b.connect && Array.isArray(b.connect.approved) ? b.connect.approved : null;
    if (!c) problems.push("connect: not in this backup");
    else {
      const {added,removed} = await restoreApprovals(env,c,problems);
      diff.connect = {added,removed};
    }
  }
  const d = await loadBackups(env);
  d.preview = { from, parts, at: new Date().toISOString(), diff, problems };
  if (d.pending && d.pending.op === "preview") d.pending = null;
  await saveBackups(env, d);
  return { ok: true, dry_run: true, from, parts, diff, problems };
}

// Only the listed profiles participate. The live stop, never a supplied
// stop record, decides which rows must wait for an explicit Resume.
export function applyProfileRows(data, rows, ids, env, reason, skipUnchanged = false) {
  const paused = data.paused && Array.isArray(data.paused.ids) ? data.paused : null;
  const widened = {}, heldOff = [];
  let changed = 0;
  for (const id of ids) {
    const before = profileFor(data, id, env);
    const stored = !!data.connections[id];
    let next = normalizeProfile(rows[id] || {}, before.tier);
    let enrolled = false;
    if (paused && next.enabled) {
      next = normalizeProfile({ ...next, enabled: false }, next.tier);
      if (!paused.ids.includes(id)) { paused.ids.push(id); enrolled = true; }
      heldOff.push(id);
    }
    if (skipUnchanged && stored && JSON.stringify(before) === JSON.stringify(next)) {
      if (enrolled) changed++;
      continue; // preserve the stored row, including any server-owned fields
    }
    data.connections[id] = next;
    changed++;
    const w = wideningChanges(before, next, TIERS);
    if (w.length) widened[id] = w;
    pushHistory(data, id, before, profileFor(data, id, env), { reason, stored });
  }
  return { widened, heldOff, changed };
}

export async function restoreState(env, b, deps) {
  const from = parseFrom(b && b.from);
  if (!from) return { status: 400, error: "from: latest, save:<name> or commit:<40-hex sha>" };
  const p = parseParts(b.parts !== undefined ? b.parts : PARTS);
  if (p.bad.length || !p.parts.length) return { status: 400, error: `parts: give some of ${PARTS.join(", ")}` };
  if (b.dry_run === true) return previewState(env, b, deps, from, p.parts); // G15b
  const parts = p.parts, done = {}, problems = [];
  const at = new Date().toISOString();

  if (parts.includes("profiles")) {
    const pr = b.profiles;
    if (!pr || typeof pr !== "object" || !pr.connections || typeof pr.connections !== "object") problems.push("profiles: not in this backup");
    else {
      const ids = Object.keys(pr.connections).filter((id) => /^[a-f0-9]{16}$/.test(id));
      const data = deps.clientKeys ? (await seedExistingKeys(env, deps.clientKeys(env))).data : await loadForWrite(env);
      const { widened, heldOff } = applyProfileRows(data, pr.connections, ids, env, `before restore (${from})`.slice(0, 80));
      let presets = null;
      const restored = restorePresets(pr.presets,problems,at);
      if (restored) {
        data.presets = restored;
        presets = Object.keys(restored).length;
      }
      data.restored_at = at;
      await policyTxn(env, "backup", data);
      await deps.checkE2eSave?.(env,data,ids);
      const kept = Object.keys(data.connections).filter((id) => !ids.includes(id)).length;
      done.profiles = { connections: ids.length, presets, kept_not_in_backup: kept,
        ...(Object.keys(widened).length ? { widened } : {}),
        ...(heldOff.length ? { held_off_by_emergency_stop: heldOff } : {}) };
      if (Object.keys(widened).length) problems.push(`profiles: the restore WIDENED ${Object.keys(widened).length} connection(s) - check them on the admin page: ` +
        Object.entries(widened).map(([id, w]) => `${id} (${w.join("; ")})`).join(", ").slice(0, 600));
    }
  }

  if (parts.includes("settings")) {
    const v = b.settings && typeof b.settings === "object" && !Array.isArray(b.settings) ? b.settings : null;
    if (!v) problems.push("settings: not in this backup");
    else {
      const known = Object.fromEntries(Object.entries(v).filter(([k]) => deps.settingRules && deps.settingRules[k]));
      const prevDoc = await env.STATE.get("settings", "json").catch(() => null);
      const prev = prevDoc && prevDoc.values && typeof prevDoc.values === "object" ? prevDoc.values : {};
      const r = await deps.applySettings(env, known, `restore ${from}`);
      if (r.error) problems.push(`settings: ${r.error}`);
      else {
        const variables = {};
        for (const k of Object.keys(known)) {
          if (String(prev[k] ?? "") === String(r.applied[k] ?? "")) continue;
          variables[k] = await deps.setRepoVariable(env, k, String(r.applied[k] ?? ""));
          if (String(variables[k]).startsWith("error")) problems.push(`settings: repo variable ${k} not written (${variables[k]}); the next "Worker settings" run would undo it`);
        }
        done.settings = { values: Object.keys(known).length, changed: Object.keys(variables).length, variables };
      }
    }
  }

  if (parts.includes("tokens")) {
    const t = b.tokens && typeof b.tokens === "object" && !Array.isArray(b.tokens) ? b.tokens : null;
    if (!t) problems.push("tokens: not in this backup");
    else {
      const cur = await loadExtra(env);
      const names = new Set(cur.tokens.map((x) => x.name));
      const out = { applied: [], missing: [] };
      const step = async (body, label) => {
        const r = await extraAdmin(env, body);
        if (r.error) problems.push(`tokens ${label}: ${r.error}`); else out.applied.push(label);
      };
      if (t.prefer_default) await step({ action: "default", prefer: t.prefer_default }, "default preference");
      if (t.internal_token !== undefined) await step({ action: "internal", value: t.internal_token || "" }, "internal actions");
      if (typeof t.repo_rules_text === "string") {
        let known = [];
        try { const rs = await loadRunnerStatus(env); known = ((rs && rs.tokens) || []).filter((x) => x.source === "secret").map((x) => x.name); } catch {}
        await step({ action: "rules", rules: t.repo_rules_text, known }, "repository rules");
      }
      for (const x of Array.isArray(t.tokens) ? t.tokens : []) {
        if (!x || !x.name) continue;
        if (!names.has(x.name)) { out.missing.push(String(x.name)); continue; }
        if (x.prefer) await step({ action: "prefer", name: x.name, prefer: x.prefer }, `${x.name} preference`);
      }
      done.tokens = out;
      if (out.missing.length) problems.push(`tokens not on the page now (tokens are never backed up: paste them again, then restore once more for their preference): ${out.missing.join(", ")}`);
    }
  }

  if (parts.includes("connect")) {
    const c = b.connect && Array.isArray(b.connect.approved) ? b.connect.approved : null;
    if (!c) problems.push("connect: not in this backup");
    else {
      const {old,approved,replace} = await restoreApprovals(env,c,problems,at);
      if (old) {
        if (replace) await env.STATE.put(CONNECT_KV, JSON.stringify({ ...old, approved }));
        done.connect = { approved: Object.keys(approved).length };
      }
    }
  }

  const d = await loadBackups(env);
  const summary = Object.entries(done).map(([k, v]) => k + (v && v.connections !== undefined ? ` (${v.connections} connection(s))` : "")).join(", ");
  d.last = { op: "restore", arg: from, ok: problems.length === 0, at, detail: (problems.length ? problems.join("; ") : `restored: ${summary || "nothing"}`).slice(0, 600) };
  if (d.pending && d.pending.op === "restore") d.pending = null;
  await saveBackups(env, d);
  return { ok: true, from, parts, done, problems };
}
