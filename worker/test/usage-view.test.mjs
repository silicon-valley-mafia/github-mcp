// Usage dashboard view (2026-12-09): pictures instead of number tables; pure function copied into the admin page.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { usageView, USAGE_VIEW_CSS } from "../src/usage-view.js";

const D = {
  days: ["2026-12-07", "2026-12-08"], missing: ["2026-12-06"], test_calls: { calls: 5, errors: 2, included: false },
  totals: { calls: 412, errors: 37, refused: 3, writes: 96, gh: 1530, avg_ms: 1840, p50: "<=1000 ms", p95: "<=10000 ms" },
  by_tool: [
    { tool: "patch_text", calls: 120, errors: 9, error_kinds: { stale_head: 2, bad_args: 7 } },
    { tool: "get_file_contents", calls: 90, errors: 20, error_kinds: { not_found: 20 } },
    { tool: "<img src=x onerror=alert(1)>", calls: 3, errors: 0 },
  ],
  by_conn: [{ conn: "2f537864", calls: 300, errors: 30 }, { conn: "test:e2e", calls: 5, errors: 2 }],
  by_source: [{ source: "app", calls: 200 }, { source: "primary (internal:audit)", calls: 10 }],
  gh_by_source: { app: 900, primary: 500, "app/mcp": 100, "extra:friend": 30, "primary/git": 4 },
  repos: [{ repo: "o/TDrive", calls: 200, writes: 40 }],
  series: { unit: "day", points: [{ t: "2026-12-06", calls: 0, errors: 0, internal_gh: 0 }, { t: "2026-12-07", calls: 200, errors: 30, internal_gh: 3 }, { t: "2026-12-08", calls: 212, errors: 7, internal_gh: 0 }] },
  slowest: [{ at: "2026-12-08T10:22:01Z", tool: "git_push", repo: "o/r", ms: 65000 }],
  rate_low: { primary: { min: 600, limit: 5000, at: "2026-12-08T10" }, app: { min: 7000, limit: 7600, at: "2026-12-08T01" } },
};

test("usage view: plain-words verdict, cards, chart, gauges, kinds; escaped; no inline styles", () => {
  const h = usageView(D, { "2f537864": "bridge" });
  assert.match(h, /412 tool calls in the last 3 days; 9% of them failed \(4\.1% without \u201cnot found\u201d\)\./);
  assert.match(h, /uv-verdict uv-good/, "not found failures do not colour the verdict (gaAA01 B8)");
  assert.match(h, /Half of all calls finished in up to 1 s; 95% in up to 10 s\./, "speeds in words (gaAA01 B2)");
  assert.match(h, /\(2026-12-08 10:00 UTC\)/, "watch-out hour readable (B8)");
  assert.match(h, /3 more blocked before running \(not counted as failed\)/, "B5");
  assert.match(h, /\+ 4 background \/ test requests \(1,534 in all\)/, "B4");
  assert.match(h, /<th>what to do<\/th>/, "idea 1");
  assert.match(h, /data-tip="2026-12-07: 200 calls, 30 failed \(15%\)/, "B1: tap data");
  assert.match(h, /<polyline class="uv-line"/, "idea 5: failure line (buckets with 10+ calls)");
  assert.match(h, /Most failures were \u201cnot found\u201d \(20\) - usually harmless\./);
  assert.match(h, /Watch out: your token \(main\) got down to 12% of its hourly GitHub calls/);
  assert.match(h, /<svg class="uv-chart"/);
  assert.match(h, /reserve app via official server/);
  assert.match(h, /extra token friend/);
  assert.match(h, /your token \(main\) via git/);
  assert.match(h, /bridge \(2f537864\)/);
  assert.match(h, /self-test e2e/);
  assert.match(h, /branch moved/);
  assert.match(h, /git_push<\/b> on o\/r took <b>1\.1 min/);
  assert.match(h, /<details class="uv-det">/);
  assert.doesNotMatch(h, /<img/);
  assert.doesNotMatch(h, / style=/, "CSP: no inline style attributes");
  assert.doesNotMatch(h, /<\/script/i);
});

test("usage view: empty / one-day hourly / no rate data do not throw", () => {
  const h = usageView({ totals: { calls: 0 }, series: { unit: "hour", points: [] }, by_tool: [], by_conn: [], repos: [], days: [], missing: [] }, {});
  assert.match(h, /No tool calls today\./);
  const one = usageView({ ...D, rate_low: undefined, series: { unit: "hour", points: [{ t: "2026-12-08T10", calls: 3, errors: 1, internal_gh: 0 }] } });
  assert.match(one, /10:00/);
  assert.match(one, /Calls per hour/);
});

test("gaAA01 review: quiet hours filled, unfinished bars lighter, rate_limit kinds merged, per-agent quota, admin name", () => {
  const today = new Date().toISOString().slice(0, 10);
  const nowH = new Date().getUTCHours();
  const h = usageView({ ...D, range: { from: today, to: today }, by_conn: [{ conn: "admin", calls: 4, errors: 0, gh: 9, gh_per_call: 2.3 }],
    by_tool: [{ tool: "t", calls: 5, errors: 3, error_kinds: { rate_limit: 1, rate_limited: 2 } }],
    series: { unit: "hour", points: [{ t: today + "T" + String(nowH).padStart(2, "0"), calls: 3, errors: 0, internal_gh: 0 }] } }, {});
  assert.equal((h.match(/<g data-tip=/g) || []).length, nowH + 1, "every hour from 00 to now");
  assert.match(h, /class="uv-ok uv-part"/, "this hour is not over");
  assert.equal((h.match(/<b>out of GitHub calls<\/b>/g) || []).length, 1, "one row for rate_limit + rate_limited");
  assert.match(h, /<td>3<\/td>/);
  assert.match(h, /GitHub requests per agent/);
  assert.match(h, /admin page \(you\)/);
  assert.match(h, /Hours in your time/);
  // a past day gets all 24 hours, none lighter
  const p = usageView({ ...D, series: { unit: "hour", points: [{ t: "2026-12-08T05", calls: 1, errors: 0, internal_gh: 0 }] } }, {});
  assert.equal((p.match(/<g data-tip=/g) || []).length, 24);
  assert.doesNotMatch(p, /uv-part/);
  // max 1: axis prints 0 and 1 once each (B8)
  assert.equal((p.match(/text-anchor="end">1</g) || []).length, 1);
});

test("usage view is self-contained (the admin page copies it with .toString())", () => {
  const ctx = vm.createContext({ D });
  vm.runInContext("var __name=(f)=>f;" + usageView.toString() + ";globalThis.out=usageView(D,{})", ctx);
  assert.match(ctx.out, /uv-verdict/);
  assert.match(USAGE_VIEW_CSS, /\.uv-cards/);
  assert.doesNotMatch(USAGE_VIEW_CSS, /<\//);
});

test("usage view: every error kind the runner can record has plain words (lists kept in sync)", async () => {
  const { ERR_KINDS } = await import("../../runner/audit.mjs");
  for (const k of [...ERR_KINDS.map(([kind]) => kind), "other"]) {
    const h = usageView({ ...D, by_tool: [{ tool: "t", calls: 1, errors: 1, error_kinds: { [k]: 1 } }] }, {});
    const row = h.split("<tr>").find((r) => r.includes("<td>t (1)</td>"));
    assert.ok(row, `no row for ${k}`);
    assert.doesNotMatch(row, /<td class="muted"><\/td>/, `kind ${k} has no explanation in usage-view.js KIND`);
  }
});

test("PR #410 r2: zero sources are no payers; an overflow p95 is worded as the slowest 5%", () => {
  const d = { totals: { calls: 10, errors: 0, refused: 0, writes: 0, gh: 4, p50: "<=1000 ms", p95: ">30000 ms", avg_ms: 900 },
    gh_by_source: { app: 4, none: 0 }, series: [], by_tool: [], by_conn: [], by_source: [], by_kind: [], days: ["2026-12-14"], missing: [] };
  const h = usageView(d, {});
  assert.doesNotMatch(h, /no GitHub request 0%/, "0-count source left out of the share legend");
  assert.match(h, /the slowest 5% took more than 30 s/);
  assert.match(h, /the slowest 5% of calls took this long/);
  assert.doesNotMatch(h, /95% in more than/);
});

test("usage batch 2: example error messages are shown escaped", () => {
  const d = { totals: { calls: 3, errors: 2, refused: 0, writes: 0, gh: 0 }, series: { unit: "hour", points: [] }, by_tool: [], by_conn: [], repos: [], days: ["2026-12-14"], missing: [],
    error_examples: [{ tool: "git_run", msg: "git push <b>not</b> allowed", kind: "refused", n: 2, last: "2026-12-14T10:01:00Z", repo: "o/r" }] };
  const h = usageView(d, {});
  assert.match(h, /Example error messages/);
  assert.match(h, /git push &lt;b&gt;not&lt;\/b&gt; allowed/);
  assert.match(h, /2026-12-14 10:01 UTC on o\/r/);
  assert.doesNotMatch(usageView({ ...d, error_examples: undefined }, {}), /Example error messages/);
});

test("PR #411 r1: an example without kind says not recorded", () => {
  const h = usageView({ totals: { calls: 1, errors: 1 }, series: { unit: "hour", points: [] }, by_tool: [], by_conn: [], repos: [], days: [], missing: [], error_examples: [{ tool: "t", msg: "m", n: 1 }] }, {});
  assert.match(h, /<td>not recorded<\/td><td><code>m<\/code>/);
});

test("usage batch 2: compare line + filter note", () => {
  const base = { totals: { calls: 120, errors: 0, writes: 0, gh: 0 }, series: { unit: "hour", points: [] }, by_tool: [], by_conn: [], repos: [], days: ["2026-12-15"], missing: [] };
  const h = usageView({ ...base, previous: { range: { from: "2026-12-08", to: "2026-12-14", days: 7 }, totals: { calls: 100, errors: 5 } }, filter: { conn: "abc" } }, { abc: "bridge" });
  assert.match(h, /Compared with the 7 days before: 100 calls, 5% failed\./);
  assert.match(h, /\u2191 20% vs the 7 days before \(100\)/);
  assert.match(h, /Showing <b>bridge \(abc\)<\/b> only/);
  const z = usageView({ ...base, previous: { range: { days: 1 }, totals: { calls: 0 }, days_with_data: 1 } }, {});
  assert.match(z, /No calls in the day before\./);
  const nz = usageView({ ...base, previous: { range: { days: 1 }, totals: { calls: 0 }, days_with_data: 0 } }, {});
  assert.match(nz, /No usage records for the day before to compare with\./);
  assert.doesNotMatch(nz, /none in the day before/);
  assert.doesNotMatch(usageView(base, {}), /Compared with|Showing/);
});

test("usage batch 2: full_app risk table + writes per repository", () => {
  const h = usageView({ totals: { calls: 1 }, series: { unit: "hour", points: [] }, by_tool: [], by_conn: [], repos: [], days: [], missing: [],
    full_app: { by_risk: { 5: 1 }, by_conn: [{ conn: "abc", total: 1, 5: 1 }] }, repo_writes: [{ repo: "o/<r>", writes: 3, days: 2, busiest_day: "2026-12-15", busiest: 2 }] }, { abc: "bridge" });
  assert.match(h, /full_app commands by risk level/);
  assert.match(h, /<td>bridge \(abc\)<\/td><td>0<\/td><td>0<\/td><td>0<\/td><td>0<\/td><td class="err">1<\/td>/);
  assert.match(h, /<td>o\/&lt;r&gt;<\/td><td>3<\/td><td>2<\/td><td>2026-12-15 \(2\)<\/td>/);
  assert.doesNotMatch(usageView({ totals: { calls: 0 }, series: { unit: "hour", points: [] }, by_tool: [], by_conn: [], repos: [], days: [], missing: [] }, {}), /full_app commands|Writes per repository/);
});
