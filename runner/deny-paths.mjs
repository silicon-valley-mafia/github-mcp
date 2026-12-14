// TODO 376b step 1 (hardening, Deepesh "you may fix them" 2026-12-14): a SECOND check of a connection's protected
// paths (admin page -> protected paths, profile deny_paths) on the runner itself. Until now only the Worker checked
// them (worker/src/profiles.js checkCall), from the call's arguments. The runner sees the paths a tool REALLY writes
// (after expanding folders, parts, moves...), so a gap in the Worker's argument reading can no longer write a
// protected file.
//
// The Worker sends the list per call in header x-mcp-deny-paths (encodeURIComponent of a JSON array of globs); it
// is built from the connection's profile only, never copied from the client (call-context.mjs). No header = no list
// (local mode, older Workers). A header that can't be read fails CLOSED: every write is refused with the reason.
// Off switch: clear the connection's protected paths on the admin page - the runner only enforces what the Worker
// sends, so that takes effect on the next call.
//
// Matching is the Worker's (profiles.js glob / canonPath / pathForms), copied here so the two agree exactly:
// "*" matches anything including "/", case-insensitive; "./", "//", "." and ".." parts resolved; %xx decoded too.

export const DENY_PATHS_HEADER = "x-mcp-deny-paths";
export const DENY_ALL = "\u0000deny-all"; // marker: the header was present but unreadable
const MAX_ITEMS = 200;
const MAX_ITEM = 500;

// Header value -> array of globs ([] when absent / empty), or [DENY_ALL] when it can't be read.
export function parseDenyPaths(v) {
  if (v === undefined || v === null) return [];
  const t = String(v).trim();
  if (!t) return [];
  let list;
  try { list = JSON.parse(decodeURIComponent(t)); } catch { return [DENY_ALL]; }
  if (!Array.isArray(list) || list.length > MAX_ITEMS || list.some((x) => typeof x !== "string" || x.length > MAX_ITEM)) return [DENY_ALL];
  return list.map((x) => x.trim()).filter(Boolean);
}

// Header value for a list (the Worker's side; exported for tests and the Worker copy).
export function denyPathsHeader(list) {
  return encodeURIComponent(JSON.stringify(list));
}

export function glob(pattern, value) {
  const re = new RegExp("^" + String(pattern).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "is");
  return re.test(String(value));
}

export function canonPath(v) {
  let x = String(v).replace(/\\/g, "/");
  x = x.replace(/\/{2,}/g, "/");
  while (/^\.?\//.test(x)) x = x.replace(/^\.?\//, "");
  const parts = [];
  for (const s of x.replace(/\/+$/, "").split("/")) {
    if (s === ".") continue;
    if (s === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(s);
  }
  return parts.join("/");
}

export function pathForms(v) {
  const out = [canonPath(v)];
  if (/%[0-9a-f]{2}/i.test(v)) {
    let d = v;
    for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(d); i++) { try { d = decodeURIComponent(d); } catch { break; } }
    out.push(canonPath(d));
  }
  return out;
}

// The pattern that protects path p in `list`, or null. DENY_ALL protects everything.
export function deniedBy(list, p) {
  if (!Array.isArray(list) || !list.length) return null;
  if (list.includes(DENY_ALL)) return "(protected-path list could not be read - every write refused)";
  const forms = pathForms(String(p ?? ""));
  return list.find((g) => forms.some((f) => glob(g, f))) || null;
}

export function deniedText(p, by) {
  return `refused path "${p}" (protected for this connection: ${by}; admin page -> protected paths)`;
}
