// Owner ask 2026-12-15: a second GitHub App with EVERY permission, made from the admin page in one click (GitHub's
// "App manifest" flow), usable on Deepesh's account or a friend's, each installation approved on the admin page.
//   1. admin page -> POST /admin/api/tokens { action: "manifest_start", name, org? } -> { state, post_url, manifest }
//      (state is kept in KV for 1 hour; only a logged-in admin can start)
//   2. the page POSTs the manifest form to github.com; the owner clicks "Create GitHub App"
//   3. GitHub sends the browser back to /admin?code=...&state=... ; the page sends { action: "from_manifest", code, state }
//   4. the Worker swaps the code for the App's ID + private key (POST /app-manifests/{code}/conversions, no auth, the
//      code works once and for 1 hour) and stores the App like "Add a GitHub App" (key sealed, never shown again).
// The client secret and webhook secret GitHub also returns are not kept (not needed: no user sign-in, no webhooks).
import {appFetch} from './app-key.js';
export const MANIFEST_STATE_KV = "app_manifest_state";
export const MANIFEST_TTL_MS = 3600000;

// Every GitHub App permission at its highest level (GitHub's "app-permissions" schema, as published in
// actions/create-github-app-token scripts/generated/app-permissions.json, read 2026-12-15). metadata is read-only
// on GitHub's form; single_file is left out because it needs a path list and contents:write already covers every file.
// GitHub may add permissions later: tick them on the App's settings page -> Permissions (installations then approve).
export const FULL_PERMISSIONS = Object.freeze({
  // repository
  actions: "write", administration: "write", artifact_metadata: "write", attestations: "write", checks: "write",
  code_quality: "write", codespaces: "write", contents: "write", dependabot_secrets: "write", deployments: "write",
  discussions: "write", environments: "write", issues: "write", merge_queues: "write", metadata: "read", packages: "write",
  pages: "write", pull_requests: "write", repository_custom_properties: "write", repository_hooks: "write",
  repository_projects: "admin", secret_scanning_alerts: "write", secrets: "write", security_events: "write",
  statuses: "write", vulnerability_alerts: "write", workflows: "write",
  // organization
  custom_properties_for_organizations: "write", members: "write", organization_administration: "write",
  organization_custom_roles: "write", organization_custom_org_roles: "write", organization_custom_properties: "admin",
  organization_copilot_seat_management: "write", organization_copilot_agent_settings: "write",
  organization_external_properties_for_repos: "admin", organization_announcement_banners: "write",
  organization_events: "read", organization_hooks: "write", organization_personal_access_tokens: "write",
  organization_personal_access_token_requests: "write", organization_plan: "read", organization_projects: "admin",
  organization_packages: "write", organization_secrets: "write", organization_self_hosted_runners: "write",
  organization_user_blocking: "write",
  // account (used only when a user signs in to the App; listed so the App has them all)
  email_addresses: "write", followers: "write", git_ssh_keys: "write", gpg_keys: "write", interaction_limits: "write",
  profile: "write", starring: "write",
  // enterprise
  enterprise_custom_properties_for_organizations: "admin",
});

const PERM_KEY = /^[a-z][a-z0-9_]{1,63}$/;
const LEVELS = new Set(["read", "write", "admin"]);
const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,33}$/; // GitHub: 34 characters max
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

// The page may send an edited permission list (e.g. to drop one GitHub refuses); only known shapes pass.
export function cleanPermissions(p) {
  if (p === undefined || p === null) return { perms: { ...FULL_PERMISSIONS } };
  if (typeof p !== "object" || Array.isArray(p)) return { error: "permissions must be an object { name: read|write|admin }" };
  const out = {};
  for (const [k, v] of Object.entries(p).slice(0, 250)) {
    if (!PERM_KEY.test(k) || !LEVELS.has(v)) return { error: `permission "${String(k).slice(0, 40)}": name a-z_ and level read, write or admin` };
    out[k] = v;
  }
  if (!out.contents) return { error: "permissions must include contents (the MCP reads and writes code with it)" };
  return { perms: out };
}

export function buildManifest({ name, origin, permissions, public:listed=true }) {
  return {
    name, url: origin, public: listed,
    description: "custom GitHub MCP - full-permission App; each installation is used only after the owner approves it on the admin page",
    hook_attributes: { url: `${origin}/github-app-hook-unused`, active: false },
    redirect_url: `${origin}/admin/apps`, // 2026-12-15: the GitHub Apps page
    default_permissions: permissions, default_events: [],
  };
}

const rand = () => [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function manifestStart(env, b, { origin, now = () => Date.now() } = {}) {
  const name = String((b && b.app_name) || "").trim();
  if (!APP_NAME.test(name)) return { status: 400, error: "App name: 1-34 letters, digits, space . _ - (must be unused on GitHub)" };
  const org = String((b && b.org) || "").trim();
  if (org && !ORG.test(org)) return { status: 400, error: "organization: a GitHub organization login, or empty for your own account" };
  const cp = cleanPermissions(b && b.permissions);
  if (cp.error) return { status: 400, error: cp.error };
  if (!/^https:\/\/[^/]+$/.test(String(origin || ""))) return { status: 400, error: "the admin page must be opened over https" };
  if(b.public!==undefined && typeof b.public!=='boolean')return {status:400,error:'public must be true or false'};
  const state = rand();
  await env.STATE.put(MANIFEST_STATE_KV, JSON.stringify({ state, until: now() + MANIFEST_TTL_MS, token_name: String(b.name || ""), prefer: b.prefer || "default", use: b.use || "off" }));
  const manifest = buildManifest({ name, origin, permissions: cp.perms, public:b.public });
  const post_url = `https://github.com/${org ? `organizations/${org}/settings/apps/new` : "settings/apps/new"}?state=${state}`;
  return { ok: true, state, post_url, manifest, permissions: Object.keys(cp.perms).length };
}

// { state, name, prefer, until } when the state matches and is fresh; the stored state is used up either way.
export async function takeManifestState(env, state, now = () => Date.now()) {
  const d = env.STATE ? await env.STATE.get(MANIFEST_STATE_KV, "json") : null;
  if (!d || typeof state !== "string" || !/^[0-9a-f]{32}$/.test(state) || d.state !== state) return null;
  await env.STATE.put(MANIFEST_STATE_KV, JSON.stringify({ used: true }));
  return d.until > now() ? d : null;
}

// GitHub: POST /app-manifests/{code}/conversions -> { id, slug, pem, owner, ... } (201).
export async function convertManifest(code, fetchImpl = fetch) {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(String(code || ""))) return { error: "the code from GitHub is malformed" };
  const r = await appFetch(fetchImpl,`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST",
    headers: { accept: "application/vnd.github+json", "user-agent": "custom-github-mcp-worker", "x-github-api-version": "2022-11-28" } });
  if (r.status === 404 || r.status === 422) return { error: "GitHub did not accept the code (used already, or older than 1 hour): create the App again, or add it with App ID + key" };
  if (r.status !== 201 && r.status !== 200) return { error: `GitHub answered HTTP ${r.status} to the code exchange; try again` };
  const d = await r.json().catch(() => ({}));
  if (!d || !d.id || typeof d.pem !== "string") return { error: "GitHub's answer has no App ID / private key" };
  return { id: String(d.id), slug: d.slug ? String(d.slug) : null, pem: d.pem, owner: d.owner && d.owner.login ? String(d.owner.login) : null,
    html_url: d.html_url ? String(d.html_url) : null };
}
