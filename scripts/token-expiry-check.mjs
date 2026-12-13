// custom GitHub MCP - token expiry reminder (owner go 2026-12-03).
// Asks GitHub itself when each GitHub token of this deployment expires: every reply for a token that expires carries
// the header "github-authentication-token-expiration"; no header = the token never expires. Tokens GitHub cannot
// report (e.g. the Cloudflare API token) can be added by hand in the repository variable TOKEN_EXPIRY_DATES, one per
// line "NAME YYYY-MM-DD" ("#" starts a comment). Prints a table (also to the job summary) and exits 1 when a token
// expires within TOKEN_EXPIRY_WARN_DAYS (default 14), has expired, or is refused by GitHub - the failed run is
// GitHub's e-mail reminder to the owner. Token values are never printed, only the secret NAMES.
// Run: node scripts/token-expiry-check.mjs   (tokens from the environment: MCP_GH_PAT, MCP_GH_PAT_B, AUDIT_LOG_TOKEN,
// CONFIG_TOKEN - whichever are set). Works the same on a local machine.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { expiryFromReply, expiryInfo, expiryWarnDays } from "../runner/token-pool.mjs";

export const GITHUB_TOKEN_NAMES = ["MCP_GH_PAT", "MCP_GH_PAT_B", "AUDIT_LOG_TOKEN", "CONFIG_TOKEN"];

export function parseManualDates(text) {
  const rows = [], errors = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^([A-Za-z0-9_.-]{1,64})\s+(\d{4}-\d{2}-\d{2})$/.exec(line);
    const t = m ? Date.parse(m[2] + "T00:00:00Z") : NaN;
    if (!m || !Number.isFinite(t)) { errors.push(`TOKEN_EXPIRY_DATES: not understood: "${line.slice(0, 60)}" (want NAME YYYY-MM-DD)`); continue; }
    rows.push({ name: m[1], at: t });
  }
  return { rows, errors };
}

export async function checkTokens({ env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const warnDays = expiryWarnDays(env);
  const tokens = [];
  for (const name of GITHUB_TOKEN_NAMES) {
    const tok = env[name];
    if (!tok) continue;
    let at = null, note = "", refused = false, unchecked = false;
    try {
      const r = await fetchImpl("https://api.github.com/user", {
        headers: { authorization: "Bearer " + tok, accept: "application/vnd.github+json", "user-agent": "custom-github-mcp" },
      });
      if (r.status === 401) { refused = true; note = "GitHub refused this token (expired or revoked?)"; }
      else { at = expiryFromReply(r.status, r.headers); if (r.status !== 200) { note = "GitHub answered HTTP " + r.status; unchecked = true; } }
    } catch (e) { note = "could not ask GitHub: " + String((e && e.message) || e).slice(0, 80); unchecked = true; }
    const info = expiryInfo(at, now, warnDays);
    tokens.push({ name, source: "GitHub", ...info, expiry_warning: info.expiry_warning || refused, ...(unchecked ? { unchecked: true } : {}), note });
  }
  const manual = parseManualDates(env.TOKEN_EXPIRY_DATES);
  for (const m of manual.rows) tokens.push({ name: m.name, source: "TOKEN_EXPIRY_DATES", ...expiryInfo(m.at, now, warnDays), note: "" });
  // low list: a token that could not be checked is not "all good" - the run fails so the gap is seen
  const unchecked = tokens.filter((x) => x.unchecked).map((x) => x.name);
  return { warn_days: warnDays, tokens, errors: manual.errors, unchecked, warning: tokens.some((x) => x.expiry_warning) || manual.errors.length > 0 || unchecked.length > 0 };
}

export function statusText(t) {
  if (t.token_expires_at === "never") return "never expires";
  if (t.days_left === null || t.days_left === undefined) return "unknown";
  if (t.days_left < 0) return `EXPIRED ${-t.days_left} day(s) ago`;
  return `expires in ${t.days_left} day(s)`;
}

export function report(res) {
  const lines = [`### Token expiry (warn at ${res.warn_days} days or less)`, "", "| token | from | expires (UTC) | status | note |", "|---|---|---|---|---|"];
  for (const t of res.tokens) {
    lines.push(`| ${t.expiry_warning ? "⚠️ " : ""}${t.name} | ${t.source} | ${t.token_expires_at === "never" ? "-" : (t.token_expires_at || "?").slice(0, 16).replace("T", " ")} | ${statusText(t)} | ${t.note || ""} |`);
  }
  if (!res.tokens.length) lines.push("| (no tokens set) | | | | |");
  for (const e of res.errors) lines.push("", "- " + e);
  if (res.unchecked && res.unchecked.length) lines.push("", `**Could not check:** ${res.unchecked.join(", ")} (GitHub did not answer normally; run again later).`);
  lines.push("", res.warning ? "**Action needed:** renew the token(s) marked ⚠️ and update the secret (or the date in TOKEN_EXPIRY_DATES)." : "All good.");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await checkTokens();
  const md = report(res);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  for (const t of res.tokens) if (t.expiry_warning) console.log(`::warning::${t.name}: ${statusText(t)}${t.note ? " - " + t.note : ""}`);
  for (const e of res.errors) console.log(`::warning::${e}`);
  process.exit(res.warning ? 1 : 0);
}
