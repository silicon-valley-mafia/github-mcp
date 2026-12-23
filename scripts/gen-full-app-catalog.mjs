#!/usr/bin/env node
// Builds worker/src/full-app-catalog.js: every GitHub REST command a GitHub App with ALL permissions can call (owner
// 2026-12-15, tool full_app). Source: github/docs src/github-apps/data/ghec-2022-11-28/server-to-server-permissions.json
// (permission -> endpoints, with access level and whether installation / user tokens work), plus the risk rules in
// scripts/full-app-risk.json (per-permission defaults + per-command overrides; written with the class A agent baAA01).
// Usage: node scripts/gen-full-app-catalog.mjs <server-to-server-permissions.json> [source label]
import {createHash} from 'node:crypto';
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [src, label = "github/docs ghec-2022-11-28 server-to-server-permissions.json"] = process.argv.slice(2);
if (!src) { console.error("usage: gen-full-app-catalog.mjs <server-to-server-permissions.json>"); process.exit(2); }
const bytes=fs.readFileSync(src);
const digest=createHash('sha256').update(bytes).digest('hex');
const data=JSON.parse(bytes.toString('utf8'));
const rules = JSON.parse(fs.readFileSync(path.join(here, "full-app-risk.json"), "utf8"));
const pure_post = new Set(rules.pure_post || []);
const overrides = rules.slug_overrides.map((o) => ({ re: new RegExp(o.pattern), risk: o.risk }));

const KIND = { Repository: "R", Organization: "O", User: "U", Enterprise: "E" };
const byKey = new Map(); // method path -> entry
for (const [perm, v] of Object.entries(data)) {
  if(!Object.hasOwn(rules.permission_defaults,perm))throw Error('Unknown permission: '+perm);
  const d=rules.permission_defaults[perm];
  for(const key of ['get','write','delete'])if(!Number.isInteger(d?.[key])||d[key]<1||d[key]>5)
    throw Error(`Missing explicit risk for ${perm}.${key}`);
  const kind = KIND[String(v.displayTitle || "").split(" permissions")[0]] || "R";
  for (const p of v.permissions || []) {
    const method = String(p.verb).toUpperCase();
    const k = `${method} ${p.requestPath}`;
    let e = byKey.get(k);
    if (!e) {
      e = { slug: p.slug, method, path: p.requestPath, category: p.category, sub: p.subcategory || p.category, perms: [], s2s: false, u2s: false, kinds: new Set(), read: true };
      byKey.set(k, e);
    }
    e.perms.push(`${perm}:${p.access}`);
    e.kinds.add(kind);
    e.s2s = e.s2s || !!p["server-to-server"];
    e.u2s = e.u2s || !!p["user-to-server"];
    if (p.access !== "read") e.read = false;
    // risk from this permission's defaults
    const base = p.access === "read" || method === "GET" || method === "HEAD" ? d.get : method === "DELETE" ? d.delete : d.write;
    // "workflows" is listed next to contents for files under .github/workflows (guarded separately by the workflow
    // rule), so it raises the risk only of commands that need nothing else
    if (perm === "workflows") e.wfRisk = Math.max(e.wfRisk || 1, base);
    else e.risk = Math.max(e.risk || 1, base);
  }
}
// unique command names: the docs slug; a slug used by several endpoints (Actions / Dependabot / Codespaces secrets...)
// gets its category in front
const slugCount = new Map();
for (const e of byKey.values()) slugCount.set(e.slug, (slugCount.get(e.slug) || 0) + 1);
const out = [];
const names = new Set();
for (const e of byKey.values()) {
  let name = slugCount.get(e.slug) > 1 ? `${e.category}/${e.slug}` : e.slug;
  if (names.has(name)) name = `${e.category}/${e.sub}/${e.slug}`;
  if (names.has(name)) throw new Error("duplicate command name " + name);
  names.add(name);
  const o = overrides.find((x) => x.re.test(e.slug));
  let risk = o ? o.risk : (e.risk || e.wfRisk);
  if(!Number.isInteger(risk)||risk<1||risk>5)throw Error("Invalid risk: "+name);
  // second-pass review (gaAA01 #5): the effect follows the METHOD, not the permission's access word - a POST/DELETE
  // listed under a "read" permission (commit comments, dismissal requests...) still changes something, so it is a
  // write with risk 3 or more; only the listed pure computations (pure_post) stay reads
  const get = e.method === "GET" || e.method === "HEAD";
  const pure = !get && pure_post.has(e.slug);
  if (!get && !pure) risk = Math.max(risk, 3);
  const effect = get || pure ? "r" : (e.method === "DELETE" || risk >= 5 || /^delete-/.test(e.slug) ? "d" : "w");
  out.push([name, e.method, e.path, risk, effect, e.s2s ? 1 : 0, e.perms.join("|"), [...e.kinds].sort().join(""), e.category, e.sub]);
}
out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
// App-level commands (signed with the App key): the same overrides and effect rule as everything else
const jwtRows = (rules.app_level || []).map(([name, method, p, def, cat, sub]) => {
  if (names.has(name)) throw new Error("duplicate command name " + name);
  names.add(name);
  const o = overrides.find((x) => x.re.test(name));
  let risk = o ? o.risk : def;
  if(!Number.isInteger(risk)||risk<1||risk>5)throw Error("Invalid App risk: "+name);
  if (method !== "GET" && method !== "HEAD") risk = Math.max(risk, 3);
  const effect = method === "GET" || method === "HEAD" ? "r" : (method === "DELETE" || risk >= 5 || /^delete-/.test(name) ? "d" : "w");
  return [name, method, p, risk, effect, cat, sub];
});
const perms = {};
for (const [perm, v] of Object.entries(data)) perms[perm] = [KIND[String(v.displayTitle || "").split(" permissions")[0]] || "R", v.title];
const body = `// GENERATED by scripts/gen-full-app-catalog.mjs - do not edit by hand.
// Source: ${label}; risk rules: scripts/full-app-risk.json.
// Source SHA-256: ${digest}
// Row: [command, method, path, risk 1-5, effect r|w|d, works with an installation token 1|0, "permission:access|...",
//       kinds (R repository, O organization, U user, E enterprise), docs category, docs subcategory]
export const FULL_APP_SOURCE = ${JSON.stringify(label)};
export const FULL_APP_PERMISSIONS = ${JSON.stringify(perms)};
export const FULL_APP_ROWS = ${JSON.stringify(out)};
// App-level commands: [command, method, path, risk, effect, docs category, docs subcategory]
export const FULL_APP_JWT_ROWS = ${JSON.stringify(jwtRows)};
`;
const dst = path.join(here, "..", "worker", "src", "full-app-catalog.js");
fs.writeFileSync(dst, body.replace(/\],\[/g, "],\n["));
console.log(`${out.length} commands, ${Object.keys(perms).length} permissions -> ${dst}`);
