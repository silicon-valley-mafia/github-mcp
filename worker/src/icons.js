// F9: icons (MCP 2025-11-25, SEP-973) for the server, every listed tool and the prompts. Clients that show icons
// (Claude, VS Code, ...) get a small picture per tool: eye = reads only, pencil = changes something, warning = can
// delete or overwrite (from the same annotations the permission tiers use), GitHub mark = the dispatcher tools.
// Served by this Worker at /icons/<name>.svg - same origin as the MCP address, as the spec asks clients to prefer -
// so tools/list stays small (one short URL per tool, no data: URIs). Worker variable ICONS=off leaves them out.
import { annotationsFor } from "./profiles.js";

const svg = (body, color) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
export const ICON_SVGS = {
  read: svg('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z"/><circle cx="12" cy="12" r="3"/>', "#1f6feb"),
  write: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', "#1a7f37"),
  destructive: svg('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>', "#cf222e"),
  github: svg('<path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.9a3.4 3.4 0 0 0-.9-2.6c3.1-.3 6.4-1.5 6.4-7A5.4 5.4 0 0 0 20 4.8 5 5 0 0 0 19.9 1S18.7.7 16 2.5a13.4 13.4 0 0 0-7 0C6.3.7 5.1 1 5.1 1A5 5 0 0 0 5 4.8a5.4 5.4 0 0 0-1.5 3.7c0 5.4 3.3 6.6 6.4 7a3.4 3.4 0 0 0-.9 2.6V22"/>', "#24292f"),
  prompt: svg('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>', "#8250df"),
};
const DISPATCH = new Set(["github", "github_call", "github_tools"]);

export const iconsOn = (env) => String((env && env.ICONS) ?? "").trim().toLowerCase() !== "off";
export const iconList = (origin, key) => [{ src: `${origin}/icons/${key}.svg`, mimeType: "image/svg+xml", sizes: ["any"] }];

export function iconKey(tool) {
  if (DISPATCH.has(tool.name)) return "github";
  const a = tool.annotations || annotationsFor(tool.name); // no profile (PROFILES=off): the same table decides
  if (a.destructiveHint) return "destructive";
  if (a.readOnlyHint) return "read";
  return "write";
}

// Adds icons to tools that have none (a server's own icons win, like titles and annotations do).
export function withIcons(tools, origin, env) {
  if (!iconsOn(env) || !origin) return tools;
  return tools.map((t) => (Array.isArray(t.icons) && t.icons.length ? t : { ...t, icons: iconList(origin, iconKey(t)) }));
}
export function promptsWithIcons(prompts, origin, env) {
  if (!iconsOn(env) || !origin) return prompts;
  return prompts.map((p) => (p.icons ? p : { ...p, icons: iconList(origin, "prompt") }));
}
export function serverInfoWithIcons(info, origin, env) {
  return iconsOn(env) && origin ? { ...info, icons: iconList(origin, "github") } : info;
}

// GET /icons/<name>.svg -> the picture, cached a day; anything else under /icons -> 404. No key needed (public art).
export function iconResponse(path) {
  const m = /^\/icons\/([a-z]+)\.svg$/.exec(path);
  const body = m && Object.hasOwn(ICON_SVGS, m[1]) ? ICON_SVGS[m[1]] : null;
  if (!body) return new Response("not found", { status: 404 });
  return new Response(body, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff" } });
}
