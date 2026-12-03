import test from "node:test";
import assert from "node:assert/strict";
import { parseTokenExpiry, expiryInfo, expiryWarnDays, expiryFromReply, makeTokenPool } from "../token-pool.mjs";
import { checkTokens, parseManualDates, report, statusText } from "../../scripts/token-expiry-check.mjs";

// Token expiry reminder (owner go 2026-12-03): GitHub's "github-authentication-token-expiration" header.
const DAY = 86400000;
const NOW = Date.parse("2026-12-03T00:00:00Z");
const H = (h) => new Headers(h);

test("helpers: parseTokenExpiry reads GitHub's formats", () => {
  assert.equal(parseTokenExpiry("2026-03-01 12:00:00 UTC"), Date.parse("2026-03-01T12:00:00Z"));
  assert.equal(parseTokenExpiry("2026-03-01 12:00:00 +0100"), Date.parse("2026-03-01T11:00:00Z"));
  assert.equal(parseTokenExpiry("2026-03-01 12:00:00 -05:30"), Date.parse("2026-03-01T17:30:00Z"));
  assert.equal(parseTokenExpiry("2026-03-01T12:00:00Z"), Date.parse("2026-03-01T12:00:00Z"));
  assert.ok(Number.isNaN(parseTokenExpiry("soon")));
  assert.ok(Number.isNaN(parseTokenExpiry("")));
  assert.ok(Number.isNaN(parseTokenExpiry(null)));
});

test("helpers: expiryFromReply - header = time, ok reply without header = never, failed reply = unknown", () => {
  assert.equal(expiryFromReply(200, H({ "github-authentication-token-expiration": "2026-12-20 00:00:00 UTC" })), Date.parse("2026-12-20T00:00:00Z"));
  assert.equal(expiryFromReply(200, H({})), "never");
  assert.equal(expiryFromReply(401, H({})), null);
  assert.equal(expiryFromReply(200, H({ "github-authentication-token-expiration": "garbage" })), null);
  assert.equal(expiryFromReply(200, { "github-authentication-token-expiration": "2026-12-20 00:00:00 UTC" }), Date.parse("2026-12-20T00:00:00Z"), "plain object headers too");
});

test("helpers: expiryInfo and the warn window (TOKEN_EXPIRY_WARN_DAYS, default 14)", () => {
  assert.deepEqual(expiryInfo("never", NOW, 14), { token_expires_at: "never", days_left: null, expiry_warning: false });
  assert.deepEqual(expiryInfo(null, NOW, 14), { token_expires_at: null, days_left: null, expiry_warning: false });
  assert.equal(expiryInfo(NOW + 30 * DAY, NOW, 14).expiry_warning, false);
  assert.equal(expiryInfo(NOW + 14 * DAY, NOW, 14).expiry_warning, true, "exactly on the edge warns");
  assert.equal(expiryInfo(NOW + 15 * DAY, NOW, 14).expiry_warning, false);
  const gone = expiryInfo(NOW - 2 * DAY, NOW, 14);
  assert.equal(gone.days_left, -2);
  assert.equal(gone.expiry_warning, true);
  assert.equal(expiryWarnDays({}), 14);
  assert.equal(expiryWarnDays({ TOKEN_EXPIRY_WARN_DAYS: "30" }), 30);
  assert.equal(expiryWarnDays({ TOKEN_EXPIRY_WARN_DAYS: "0" }), 0);
  assert.equal(expiryWarnDays({ TOKEN_EXPIRY_WARN_DAYS: "400" }), 14);
  assert.equal(expiryWarnDays({ TOKEN_EXPIRY_WARN_DAYS: "abc" }), 14);
  assert.equal(expiryWarnDays({ TOKEN_EXPIRY_WARN_DAYS: "7.5" }), 14);
});

// Fake GitHub for the pool: /user and /rate_limit, optional expiry header per token.
function fakeGitHub(expiry = {}) {
  return async (url, init = {}) => {
    const tok = String((init.headers || {}).authorization || "").replace(/^Bearer /, "");
    const u = String(url).replace("https://api.github.com", "");
    const h = expiry[tok] ? { "github-authentication-token-expiration": expiry[tok] } : {};
    if (u === "/user") return new Response(JSON.stringify({ login: tok === "B" ? "other" : "deepesh" }), { status: 200, headers: h });
    if (u === "/rate_limit") return new Response(JSON.stringify({ resources: { core: { limit: 5000, remaining: 4000, reset: Math.floor(NOW / 1000) + 1800 } } }), { status: 200, headers: h });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...h, "x-ratelimit-remaining": "3999" } });
  };
}

test("pool: a token without expiry shows never; server_info has no warning", async () => {
  const pool = makeTokenPool({ primary: "P", env: {}, fetchImpl: fakeGitHub(), now: () => NOW });
  await pool.init();
  const st = pool.stats();
  assert.equal(st.sources[0].token_expires_at, "never");
  assert.equal(st.sources[0].expiry_warning, false);
  assert.equal(st.expiry_warning, false);
  assert.equal(st.expiry_warn_days, 14);
});

test("pool: an expiring token shows date + days left; warning inside the window; reserve PAT too", async () => {
  const pool = makeTokenPool({ primary: "P", reservePat: "B", env: { TOKEN_EXPIRY_WARN_DAYS: "10" }, now: () => NOW,
    fetchImpl: fakeGitHub({ P: "2027-01-02 00:00:00 UTC", B: "2026-12-08 00:00:00 UTC" }) });
  await pool.init();
  const st = pool.stats();
  const p = st.sources.find((s) => s.name === "primary"), b = st.sources.find((s) => s.name === "reserve_pat");
  assert.equal(p.token_expires_at, "2027-01-02T00:00:00.000Z");
  assert.equal(p.days_left, 30);
  assert.equal(p.expiry_warning, false);
  assert.equal(b.days_left, 5);
  assert.equal(b.expiry_warning, true);
  assert.equal(st.expiry_warning, true);
  assert.equal(JSON.stringify(st).includes("\"P\""), false, "token values never appear");
});

test("pool: a later reply's header updates the expiry (token replaced while running)", async () => {
  const exp = {};
  const pool = makeTokenPool({ primary: "P", env: {}, fetchImpl: fakeGitHub(exp), now: () => NOW });
  await pool.init();
  assert.equal(pool.stats().sources[0].token_expires_at, "never");
  exp.P = "2026-12-10 00:00:00 UTC";
  await pool.fetch("https://api.github.com/repos/o/r", { headers: {} });
  assert.equal(pool.stats().sources[0].days_left, 7);
  assert.equal(pool.stats().expiry_warning, true);
});

test("check script: GitHub tokens + hand-entered dates, warning only when due; values never printed", async () => {
  const fetchImpl = async (url, init) => {
    const tok = init.headers.authorization.replace("Bearer ", "");
    if (tok === "bad") return new Response("{}", { status: 401 });
    const h = tok === "soon" ? { "github-authentication-token-expiration": "2026-12-09 00:00:00 UTC" } : {};
    return new Response(JSON.stringify({ login: "x" }), { status: 200, headers: h });
  };
  const ok = await checkTokens({ env: { MCP_GH_PAT: "forever", TOKEN_EXPIRY_DATES: "# cloudflare\nCLOUDFLARE_API_TOKEN 2027-06-01\n" }, fetchImpl, now: NOW });
  assert.equal(ok.warning, false);
  assert.deepEqual(ok.tokens.map((t) => [t.name, t.source, statusText(t)]), [
    ["MCP_GH_PAT", "GitHub", "never expires"],
    ["CLOUDFLARE_API_TOKEN", "TOKEN_EXPIRY_DATES", "expires in 180 day(s)"],
  ]);
  const due = await checkTokens({ env: { MCP_GH_PAT: "soon", MCP_GH_PAT_B: "bad", TOKEN_EXPIRY_DATES: "OLD 2026-11-01" }, fetchImpl, now: NOW });
  assert.equal(due.warning, true);
  const by = Object.fromEntries(due.tokens.map((t) => [t.name, t]));
  assert.equal(statusText(by.MCP_GH_PAT), "expires in 6 day(s)");
  assert.equal(by.MCP_GH_PAT.expiry_warning, true);
  assert.equal(by.MCP_GH_PAT_B.expiry_warning, true, "refused token = warning");
  assert.match(by.MCP_GH_PAT_B.note, /refused/);
  assert.equal(statusText(by.OLD), "EXPIRED 32 day(s) ago");
  const md = report(due);
  assert.match(md, /Action needed/);
  for (const v of ["soon", "bad"]) assert.equal(md.includes("| " + v), false);
  assert.equal(md.includes("Bearer"), false);
});

test("check script: bad TOKEN_EXPIRY_DATES lines are reported (and fail the run), comments/blank lines ignored", () => {
  const r = parseManualDates("A 2027-01-01\n\n# note\nB tomorrow\nC 2027-02-30x\r\nD 2027-02-01 # trailing note");
  assert.deepEqual(r.rows.map((x) => x.name), ["A", "D"]);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /B tomorrow/);
});

test("check script: nothing set = all good", async () => {
  const r = await checkTokens({ env: {}, fetchImpl: async () => { throw new Error("must not call"); }, now: NOW });
  assert.equal(r.warning, false);
  assert.match(report(r), /no tokens set/);
});
