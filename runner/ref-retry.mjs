// Retry for official GitHub MCP writes that move a branch (push_files, create_or_update_file, delete_file).
//
// Found live 2026-12-05 (parallel-write stress test, github-mcp-config TODO #111): with the branch lock ON, all writes
// to one branch already run one at a time, yet 1 of 18 back-to-back official writes still failed with
// "failed to update reference: Update is not a fast forward". The official tool reads the branch head, builds a commit
// on it and updates the ref without force; right after the previous write GitHub can still serve the old head
// (read-after-write lag), so the update is refused. Our own tools (commit_files, append_text, ...) already retry on
// that ("attempts": 2); the official ones handed the caller a write error.
//
// A refused ref update changes nothing on the branch (the commit object it made is just left unreferenced), so the
// same call is repeated with a fresh read: up to REF_RETRY_TRIES tries in total, waiting 0.5 / 1.5 / 3 s. Only these
// three tools, and only on ref-race errors; anything else (404, 422, validation...) is returned at once, unchanged.
// It runs inside the branch lock (queue.mjs wraps the whole call), so a retry cannot race another queued write.
//   REF_RETRY_TRIES   total tries, 1-6 (default 4); 1 = off

export const REF_RETRY_TOOLS = new Set(["push_files", "create_or_update_file", "delete_file"]);

// Messages GitHub / github-mcp-server give when the branch moved under a ref update or a contents-API commit.
export const REF_RACE = /not a fast[- ]forward|non-fast-forward|is at [0-9a-f]{7,40} but expected [0-9a-f]{7,40}/i;

export const refRetryStats = { retried: 0, recovered: 0, gave_up: 0, last: null };

export function refRetryTries(env = process.env) {
  const v = String(env.REF_RETRY_TRIES ?? "").trim();
  if (v === "") return 4;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 6 ? n : 4;
}

function textOf(out) {
  const c = out && out.result && out.result.content;
  return Array.isArray(c) ? c.map((x) => (x && typeof x.text === "string" ? x.text : "")).join("\n") : "";
}

// true = an MCP tools/call reply that failed because the branch moved (safe to repeat).
import { ambiguousTransport as ambiguous } from './official-outcome.mjs';
function checked(out) {
  const text = textOf(out);
  if (!out?.result?.isError || out.result._meta?.outcome_unknown) return out;
  if (/\b(?:HTTP |GitHub API |: )?(?:401|403|404|405|422) (?:Unauthorized|Forbidden|Not Found|Pull Request|Validation Failed|Unprocessable Entity|Reference cannot be updated)\b/i.test(text) && !ambiguous.test(text)) return out;
  if (!ambiguous.test(text) && (REF_RACE.test(text) || !/failed to update reference|reference update failed|reference cannot be updated/i.test(text))) return out;
  return { ...out, result: { ...out.result, _meta: {...out.result._meta, outcome_unknown:true},
    content: [{type:'text',text:'OUTCOME_UNKNOWN: check branch history before retrying. ' + text}] } };
}
export function isRefRace(out) {
  return !!(out && out.result && out.result.isError === true && !out.result._meta?.outcome_unknown && !ambiguous.test(textOf(out)) && REF_RACE.test(textOf(out)));
}

const DELAYS = [500, 1500, 3000];
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// call(msg) -> MCP reply. Returns the first reply that is not a ref race, or the last one.
export async function callWithRefRetry(call, msg, { tries = refRetryTries(), sleep = sleepMs, stats = refRetryStats } = {}) {
  const name = msg && msg.method === "tools/call" && msg.params ? msg.params.name : null;
  let out = await call(msg);
  if (!REF_RETRY_TOOLS.has(name)) return out;
  out = checked(out);
  for (let i = 1; i < tries && isRefRace(out); i++) {
    stats.retried++;
    await sleep(DELAYS[Math.min(i - 1, DELAYS.length - 1)]);
    out = checked(await call(msg));
    if (!isRefRace(out)) {
      if (!out?.result || out.error || out.result.isError || out.result._meta?.outcome_unknown || !Array.isArray(out.result.content)) return out;
      stats.recovered++;
      stats.last = { tool: name, tries: i + 1, outcome: "recovered", at: new Date().toISOString() };
      return out;
    }
  }
  if (isRefRace(out) && tries > 1) {
    stats.gave_up++;
    stats.last = { tool: name, tries, outcome: "gave_up", at: new Date().toISOString() };
  }
  return out;
}
