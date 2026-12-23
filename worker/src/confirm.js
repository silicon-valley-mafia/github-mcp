import {signingRoot} from './signing-key.js';
// F2: a person confirms destructive calls (MCP 2026-07-28 Multi Round-Trip Requests, SEP-2322).
// Only for modern clients that declare form elicitation in _meta io.modelcontextprotocol/clientCapabilities: the
// first tools/call of a destructive action (effectOf(...) === "destructive", the same table the permission tiers use)
// answers resultType "input_required" with one elicitation/create form ("confirm": boolean) and a signed requestState.
// The client asks the person and repeats the call with inputResponses + the same requestState; accept + confirm:true
// runs it, anything else cancels it (nothing changed). Legacy clients and clients without elicitation see no change:
// the existing safeguards (typed confirm, dry_run, expected_sha) still apply to everyone, this is an extra human step.
// requestState is attacker-controlled input (spec): HMAC-SHA256 (key derived from the Worker signing root) over
// { connection, expiry (10 min), digest of tool name + arguments }; a forged / foreign state is a JSON-RPC error,
// an expired one or one for other arguments is asked again. CONFIRM_DESTRUCTIVE=off (Worker variable) switches it off.
import { effectOf } from "./profiles.js";

export const CONFIRM_KEY = "confirm";
export const CONFIRM_TTL_MS = 10 * 60 * 1000;
const enc = new TextEncoder();

const b64u = (bytes) => {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64u = (s) => {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error("bad base64url");
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

// Key order must not matter: the retry may serialise the same arguments differently.
export function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  const s = JSON.stringify(v);
  return s === undefined ? "null" : s;
}

const hmacKey = (secret) => crypto.subtle.importKey("raw", enc.encode(`mrtr-confirm-v1:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const callDigest = async (name, args) => b64u(await crypto.subtle.digest("SHA-256", enc.encode(stable({ name, arguments: args || {} }))));

// {} = form mode (2025-11-25 rule: an empty elicitation object means form only); {url:{}} alone = no forms.
export function elicitsForms(caps) {
  const e = caps && typeof caps === "object" && !Array.isArray(caps) ? caps.elicitation : null;
  if (!e || typeof e !== "object" || Array.isArray(e)) return false;
  return !("url" in e) || "form" in e;
}

export function needsConfirm(name, args, env) {
  if (env && String(env.CONFIRM_DESTRUCTIVE || "").toLowerCase() === "off") return false;
  try { return effectOf(String(name || ""), args || {}) === "destructive"; } catch { return true; }
}

const SHOW = ["owner", "repo", "branch", "ref", "path", "method", "sha", "force", "dry_run", "workflow", "tag", "issue_number",
  "pullNumber", "args", "action", "delete_source", "delete_parts", "overwrite", "keep_latest", "mode", "files"];
export function describe(name, args = {}) {
  const bits = [];
  for (const k of SHOW) {
    if (!args || args[k] === undefined) continue;
    let v = args[k], label = k;
    if (k === "files") {
      if (!Array.isArray(v)) continue;
      v = v.filter((f) => f && f.delete).map((f) => f.path);
      if (!v.length) continue;
      label = "deletes";
    }
    let s = typeof v === "string" ? v : JSON.stringify(v);
    if (s.length > 120) s = `${s.slice(0, 117)}...`;
    bits.push(`${label}: ${s}`);
  }
  return `${name}${bits.length ? ` (${bits.join(", ")})` : ""}`;
}

export function confirmRequest(name, args, note) {
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `${note ? `${note} ` : ""}An AI agent wants to run a destructive GitHub action: ${describe(name, args)}. ` +
        "It deletes or overwrites data and may not be undoable. Allow it?",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Allow this action", description: "Tick to let it run. Untick or decline to cancel: nothing is changed.", default: false },
        },
        required: ["confirm"],
      },
    },
  };
}

export async function makeState(secret, principal, name, args, now = Date.now()) {
  const payload = b64u(enc.encode(JSON.stringify({ v: 1, p: String(principal), e: now + CONFIRM_TTL_MS, d: await callDigest(name, args) })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload));
  return `${payload}.${b64u(sig)}`;
}

// "ok" | "bad" (malformed / forged) | "other_user" | "expired" | "other_call"
export async function readState(secret, state, principal, name, args, now = Date.now()) {
  if (typeof state !== "string" || state.length > 2000) return "bad";
  const parts = state.split(".");
  if (parts.length !== 2) return "bad";
  let s;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64u(parts[1]), enc.encode(parts[0]));
    if (!ok) return "bad";
    s = JSON.parse(new TextDecoder().decode(fromB64u(parts[0])));
  } catch { return "bad"; }
  if (!s || s.v !== 1 || typeof s.e !== "number") return "bad";
  if (s.p !== String(principal)) return "other_user";
  if (now > s.e) return "expired";
  if (s.d !== (await callDigest(name, args))) return "other_call";
  return "ok";
}

// outer = the request's own params (inputResponses / requestState ride there, also for the github prefix tool).
// Returns { pass } (run it; confirmed:true after a yes), { ask: InputRequiredResult }, { cancel: text } or
// { error: { code, message } }.
export async function confirmGate({ env, name, args, outer, caps, principal, now = Date.now() }) {
  if (!needsConfirm(name, args, env)) return { pass: true };
  let secret;
  try { secret = env && signingRoot(env); }
  catch { secret = null; }
  if (typeof secret !== "string" || secret.trim().length < 16) {
    return { error: { code: -32603, message: "Confirmation unavailable: no signing root configured or the signing key is invalid. Ask the owner to check the signing key. Nothing was changed." } };
  }
  if (!elicitsForms(caps)) return { pass: true };
  const ask = async (note) => ({
    ask: { resultType: "input_required", inputRequests: { [CONFIRM_KEY]: confirmRequest(name, args, note) }, requestState: await makeState(secret, principal, name, args, now) },
  });
  const state = outer && outer.requestState;
  if (state === undefined || state === null) return ask();
  const v = await readState(secret, state, principal, name, args, now);
  if (v === "bad" || v === "other_user") {
    return { error: { code: -32602, message: "Invalid params: requestState failed verification (changed, or issued to another connection). Nothing was changed. Repeat the original call without requestState and inputResponses." } };
  }
  if (v === "expired") return ask("The earlier confirmation request expired (10 minutes).");
  if (v === "other_call") return ask("The action changed after the confirmation was asked, so it is asked again.");
  const responses = outer.inputResponses;
  const r = responses && typeof responses === "object" ? responses[CONFIRM_KEY] : null;
  if (!r || typeof r !== "object") return ask();
  if (r.action === "accept" && r.content && r.content.confirm === true) return { pass: true, confirmed: true };
  return { cancel: `CANCELLED_BY_USER: the person did not allow ${describe(name, args)} (answer: ${String(r.action || "none").slice(0, 20)}). Nothing was changed. Do not repeat it unless they ask again.` };
}
