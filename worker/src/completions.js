// MCP completions (#83 P2, spec "completion/complete"): owner / repo suggestions while a person fills in a prompt
// (review_pr, triage_ci, repo_tour, safe_edit) or the github:// resource template, in clients that offer it
// (Claude, VS Code, Cursor). Copilot Studio / ChatGPT never ask.
//
// Source: ONE github_api call (GET /user/repos?affiliation=owner, fields full_name, all pages) that the Worker routes
// through the normal tools/call path (permission check, rate limit, audit), so a connection that may not call
// github_api simply gets no suggestions. The list is cached in the isolate for CACHE_MS and filtered PER CONNECTION
// with the same check a real read would get, so no connection ever sees a repo name it could not read.
// Anything that goes wrong = an empty list (completions are a convenience; never an error for the person typing).
import { PROMPTS_ARGS } from "./prompts.js";
import { RESOURCE_TEMPLATES } from "./resources.js";

export const CACHE_MS = 600000; // 10 min
export const MAX_VALUES = 100; // spec maximum per reply
export const EMPTY = { completion: { values: [], total: 0, hasMore: false } };
export const LIST_CALL = {
  name: "github_api",
  arguments: { method: "GET", path: "/user/repos", query: { affiliation: "owner", per_page: 100, sort: "pushed" }, fields: ["full_name"], all_pages: true, max_items: 1000 },
};
const NAME = /^[A-Za-z0-9._-]{0,100}$/;

let mem = { list: null, at: 0 };
export function _resetCompletions() { mem = { list: null, at: 0 }; }
export function cachedList(now = Date.now()) { return mem.list && now - mem.at < CACHE_MS ? mem.list : null; }
export function storeList(list, now = Date.now()) { mem = { list, at: now }; }

const bad = (message) => ({ error: { code: -32602, message: `completion/complete: ${message}` } });

// What is being completed. {error} = invalid params (spec: -32602); {empty:true} = valid but nothing we suggest;
// {kind:"owner"|"repo", value, owner} = needs the repo list.
export function completionPlan(params) {
  const p = params && typeof params === "object" ? params : {};
  const ref = p.ref && typeof p.ref === "object" ? p.ref : null;
  const arg = p.argument && typeof p.argument === "object" ? p.argument : null;
  if (!ref || !arg || typeof arg.name !== "string") return bad("ref and argument {name, value} are required");
  let names;
  if (ref.type === "ref/prompt") {
    names = PROMPTS_ARGS[String(ref.name || "")];
    if (!names) return bad(`unknown prompt ${JSON.stringify(String(ref.name || ""))}`);
  } else if (ref.type === "ref/resource") {
    if (!RESOURCE_TEMPLATES.some((t) => t.uriTemplate === ref.uri)) return bad(`unknown resource template ${JSON.stringify(String(ref.uri || ""))}`);
    names = ["owner", "repo", "path"];
  } else return bad(`unknown ref type ${JSON.stringify(String(ref.type || ""))}`);
  if (!names.includes(arg.name)) return bad(`argument ${JSON.stringify(arg.name)} is not an argument of this ${ref.type === "ref/prompt" ? "prompt" : "template"}`);
  const value = arg.value === undefined || arg.value === null ? "" : String(arg.value);
  if (arg.name !== "owner" && arg.name !== "repo") return { empty: true };
  if (!NAME.test(value)) return { empty: true }; // nothing valid can start like that
  const ctxArgs = p.context && typeof p.context === "object" && p.context.arguments && typeof p.context.arguments === "object" ? p.context.arguments : {};
  const owner = typeof ctxArgs.owner === "string" && ctxArgs.owner ? ctxArgs.owner : null;
  return { kind: arg.name, value, owner };
}

// The tool result of LIST_CALL -> ["owner/repo", ...] or null when it is not a usable answer.
export function parseList(toolResult) {
  if (!toolResult || toolResult.isError) return null;
  const item = Array.isArray(toolResult.content) ? toolResult.content.find((c) => c && c.type === "text") : null;
  if (!item) return null;
  let j;
  try { j = JSON.parse(item.text); } catch { return null; }
  if (!j || j.status !== 200 || !Array.isArray(j.data)) return null;
  const out = [];
  for (const r of j.data) {
    const f = r && typeof r.full_name === "string" ? r.full_name : "";
    if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(f)) out.push(f);
  }
  return out;
}

// Suggestions for one plan from the full list. allowed(owner, repo) = may this connection read it?
// Order: names starting with the typed text first (list order = most recently pushed first), then names containing it.
export function suggest(plan, list, allowed = () => true) {
  const v = plan.value.toLowerCase();
  const seen = new Set();
  const pool = [];
  for (const full of list || []) {
    const [o, r] = full.split("/");
    if (!allowed(o, r)) continue;
    let cand;
    if (plan.kind === "owner") cand = o;
    else {
      if (plan.owner && plan.owner.toLowerCase() !== o.toLowerCase()) continue;
      cand = r;
    }
    if (seen.has(cand)) continue;
    seen.add(cand);
    pool.push(cand);
  }
  const starts = pool.filter((c) => c.toLowerCase().startsWith(v));
  const contains = v ? pool.filter((c) => !c.toLowerCase().startsWith(v) && c.toLowerCase().includes(v)) : [];
  const all = [...starts, ...contains];
  return { completion: { values: all.slice(0, MAX_VALUES), total: all.length, hasMore: all.length > MAX_VALUES } };
}
