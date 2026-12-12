// #160 follow-up (2026-12-09): the admin Usage section as a picture, not pages of numbers.
// usageView(d, names) -> HTML string. d = the runner's /usage summary (runner/usage-rollup.mjs summarise()),
// names = { connectionId: label }. Pure and self-contained: the admin page copies it into its script with
// .toString(), so every helper lives INSIDE the function. No inline style attributes (the page's CSP only allows
// the nonce'd style block): colours come from classes (.uv-*), sizes from SVG attributes.
export function usageView(d, names) {
  names = names || {};
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (n === null || n === undefined || n === "" ? "-" : Number(n).toLocaleString("en-US"));
  const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : 0);
  const ms = (v) => (v === null || v === undefined ? "-" : v < 1000 ? Math.round(v) + " ms" : v < 60000 ? (v / 1000).toFixed(1) + " s" : (v / 60000).toFixed(1) + " min");
  const srcName = (s) => {
    const base = String(s || "").split(" ")[0];
    const rest = String(s || "").slice(base.length).trim();
    const via = { mcp: " via official server", git: " via git", gh: " via gh" };
    const m = /^(.*)\/(mcp|git|gh)$/.exec(base);
    if (m) return srcName(m[1]) + via[m[2]] + (rest ? " " + rest : "");
    const nm = base === "primary" ? "your token (main)" : base === "app" ? "reserve app" : base === "unknown" || !base ? "unknown" : base.startsWith("extra:") ? "extra token " + base.slice(6) : base;
    return rest ? nm + " " + rest : nm;
  };
  const connName = (c) => (names[c] ? names[c] + " (" + c + ")" : String(c).startsWith("test:") ? "self-test " + String(c).slice(5) : c);
  const KIND = {
    not_found: ["not found", "the file, branch or repository did not exist - often normal (looking before creating)"],
    bad_args: ["wrong arguments", "the caller (an AI agent) sent arguments the tool refused"],
    refused: ["refused by a rule", "a connection setting, repository rule or safety guard said no"],
    stale_head: ["branch moved", "someone else pushed in between; the write was not applied"],
    // Every kind runner/audit.mjs ERR_KINDS can write (2026-12-09: "rate_limit" was listed as "rate_limited" and seven
    // kinds had no words at all; worker/test/usage-view.test.mjs now checks the two lists match).
    rate_limit: ["out of GitHub calls", "the token had no calls left this hour (or GitHub's short-term limit)"],
    rate_limited: ["out of GitHub calls", "the token had no calls left this hour"],
    no_access: ["no access", "the token or plan may not do this (GitHub 403, feature not on this plan)"],
    no_match: ["edit text not found", "an edit's old text / anchor was not in the file (often the file changed)"],
    ambiguous: ["edit text found twice", "an edit's old text matched more than once; the caller must say which"],
    too_large: ["too large", "the file, folder or repository was over a size limit"],
    conflict: ["conflict", "it already existed, or GitHub refused the change as conflicting"],
    not_ready: ["not ready yet", "GitHub has not published it yet (a run or job still in progress); retry later"],
    gone_session: ["session ended", "a git session or upload was on a runner that has since been replaced"],
    timeout: ["took too long", "the call was stopped before it finished"],
    upstream: ["GitHub trouble", "GitHub answered 5xx or the connection broke"],
    other: ["other", "anything else - look at the audit log"],
    unknown: ["not recorded", "errors from before error kinds were recorded"],
  };
  const t = d.totals || {};
  const errPct = pct(t.errors || 0, t.calls || 0);
  const tone = errPct >= 15 ? "bad" : errPct >= 5 ? "mid" : "good";
  const unit = (d.series && d.series.unit) || "day";
  const rg = d.range;
  const period = rg
    ? (rg.from === rg.to ? (rg.to === new Date().toISOString().slice(0, 10) ? "today" : "on " + rg.from) : "from " + rg.from + " to " + rg.to)
    : unit === "hour" ? "today" : "in the last " + ((d.days || []).length + (d.missing || []).length) + " days";

  // ---- error kinds over all tools ----
  const kinds = {};
  for (const r of d.by_tool || []) for (const [k, n] of Object.entries(r.error_kinds || {})) {
    const e = (kinds[k] ||= { n: 0, tools: {} }); e.n += n; e.tools[r.tool] = (e.tools[r.tool] || 0) + n;
  }
  const kindRows = Object.entries(kinds).sort((a, b) => b[1].n - a[1].n);
  const worstKind = kindRows[0];

  // ---- quota ----
  const rate = Object.entries(d.rate_low || {}).map(([s, v]) => ({ s, min: v.min, limit: v.limit, at: v.at, p: v.limit ? Math.round((100 * v.min) / v.limit) : null })).sort((a, b) => (a.p ?? 101) - (b.p ?? 101));
  const tight = rate.find((r) => r.p !== null && r.p < 20);

  // ---- verdict in plain words ----
  const said = [];
  if (!t.calls) said.push("No tool calls " + period + ".");
  else {
    said.push(num(t.calls) + " tool calls " + period + "; " + (t.errors ? errPct + "% of them failed" : "none failed") + ".");
    if (worstKind) said.push("Most failures were \u201c" + (KIND[worstKind[0]] || [worstKind[0]])[0] + "\u201d (" + num(worstKind[1].n) + ")" + (worstKind[0] === "not_found" ? " - usually harmless." : "."));
    said.push("Half of all calls finished within " + (t.p50 || "-") + "; the slowest 5% took " + (t.p95 || "-") + " or more.");
  }
  if (tight) said.push("Watch out: " + srcName(tight.s) + " got down to " + tight.p + "% of its hourly GitHub calls (" + tight.at + " UTC).");
  else if (rate.length) said.push("No token came close to running out of GitHub calls.");

  // ---- cards ----
  const card = (label, value, sub, cls) => '<div class="uv-card ' + (cls || "") + '"><div class="uv-l">' + esc(label) + '</div><div class="uv-v">' + value + '</div><div class="uv-s">' + sub + "</div></div>";
  const cards = '<div class="uv-cards">'
    + card("Tool calls", num(t.calls), num(t.writes) + " of them changed something", "")
    + card("Failed", num(t.errors), errPct + "% of calls" + (t.refused ? " \u00b7 " + num(t.refused) + " refused by rules" : ""), "uv-" + tone)
    + card("GitHub requests", num(t.gh), (t.calls ? (Math.round((10 * t.gh) / t.calls) / 10) : 0) + " per tool call", "")
    + card("Typical wait", esc(t.p50 || "-"), "half the calls were faster (average " + ms(t.avg_ms) + ")", "")
    + card("Slow end", esc(t.p95 || "-"), "the slowest 5% took this long or more", "")
    + "</div>";

  // ---- activity chart (SVG) ----
  const pts = (d.series && d.series.points) || [];
  let chart = "";
  if (pts.length) {
    const W = 760, H = 200, L = 40, B = 26, T = 10, R = 8;
    const max = Math.max(1, ...pts.map((p) => p.calls));
    const step = (W - L - R) / pts.length, bw = Math.max(2, step * 0.7);
    const y = (v) => T + (H - T - B) * (1 - v / max);
    const every = Math.ceil(pts.length / 12);
    let g = "";
    for (const f of [0, 0.5, 1]) { const v = Math.round(max * f); g += '<line class="uv-grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '"/><text class="uv-ax" x="' + (L - 4) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + v + "</text>"; }
    pts.forEach((p, i) => {
      const x = L + i * step + (step - bw) / 2;
      const lab = unit === "hour" ? String(p.t).slice(11) + ":00" : String(p.t).slice(5);
      g += "<g><title>" + esc((unit === "hour" ? p.t.slice(0, 10) + " " + lab + " UTC" : unit === "week" ? "week of " + p.t : p.t) + ": " + p.calls + " calls, " + p.errors + " failed" + (p.internal_gh ? ", " + p.internal_gh + " background GitHub requests" : "")) + "</title>"
        + '<rect class="uv-ok" x="' + x.toFixed(1) + '" y="' + y(p.calls).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (y(p.errors) - y(p.calls)).toFixed(1) + '"/>'
        + (p.errors ? '<rect class="uv-bad" x="' + x.toFixed(1) + '" y="' + y(p.errors).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (y(0) - y(p.errors)).toFixed(1) + '"/>' : "")
        + '<rect class="uv-hit" x="' + (L + i * step).toFixed(1) + '" y="' + T + '" width="' + step.toFixed(1) + '" height="' + (H - T - B) + '"/></g>';
      if (i % every === 0) g += '<text class="uv-ax" x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(lab) + "</text>";
    });
    chart = '<h3>Calls per ' + esc(unit) + ' <span class="uv-key"><i class="uv-ok"></i>worked <i class="uv-bad"></i>failed</span></h3>'
      + '<svg class="uv-chart" width="100%" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="calls per ' + esc(unit) + '">' + g + "</svg>"
      + '<p class="muted uv-small">Hover (or tap) a bar for its numbers. Times are UTC.</p>';
  }

  // ---- horizontal bar list ----
  const bars = (rows, opt) => {
    if (!rows.length) return '<p class="muted">nothing yet</p>';
    const max = Math.max(1, ...rows.map((r) => r.v));
    return '<div class="uv-bars">' + rows.map((r) => {
      const w = Math.max(r.v ? 1 : 0, Math.round((100 * r.v) / max));
      const e = r.e ? Math.max(1, Math.round((100 * r.e) / max)) : 0;
      return '<div class="uv-row" title="' + esc(r.tip || "") + '"><div class="uv-name">' + esc(r.name) + '</div><svg class="uv-track" viewBox="0 0 100 10" preserveAspectRatio="none"><rect class="' + (opt && opt.cls || "uv-ok") + '" x="0" y="0" width="' + w + '" height="10"/>' + (e ? '<rect class="' + (opt && opt.ecls || "uv-bad") + '" x="' + (w - Math.min(e, w)) + '" y="0" width="' + Math.min(e, w) + '" height="10"/>' : "") + '</svg><div class="uv-num">' + r.label + "</div></div>";
    }).join("") + "</div>";
  };

  // quota gauges
  let quota = "";
  if (rate.length) {
    quota = "<h3>How close each token came to its hourly limit</h3><p class=\"muted uv-small\">The fewest GitHub calls each token had left in any hour of this period. A short bar means it nearly ran out; at 0 the server switches to the other token.</p>"
      + '<div class="uv-bars">' + rate.map((r) => {
        const p = r.p ?? 0, cls = r.p === null ? "uv-mute" : p < 20 ? "uv-bad" : p < 50 ? "uv-mid" : "uv-good";
        return '<div class="uv-row"><div class="uv-name">' + esc(srcName(r.s)) + '</div><svg class="uv-track" viewBox="0 0 100 10" preserveAspectRatio="none"><rect class="' + cls + '" x="0" y="0" width="' + Math.max(1, p) + '" height="10"/></svg><div class="uv-num">' + (r.p === null ? num(r.min) + " left" : p + "% left (" + num(r.min) + " of " + num(r.limit) + ")") + "</div></div>";
      }).join("") + "</div>";
  }
  // who paid for the GitHub requests
  const gs = Object.entries(d.gh_by_source || {}).sort((a, b) => b[1] - a[1]);
  const gtot = gs.reduce((a, x) => a + x[1], 0);
  let share = "";
  if (gtot) {
    let x = 0; const cl = ["uv-c1", "uv-c2", "uv-c3", "uv-c4", "uv-c5", "uv-c6"];
    const segs = gs.map(([s, n], i) => { const w = (100 * n) / gtot; const r = '<rect class="' + cl[i % cl.length] + '" x="' + x.toFixed(2) + '" y="0" width="' + w.toFixed(2) + '" height="10"><title>' + esc(srcName(s) + ": " + n) + "</title></rect>"; x += w; return r; }).join("");
    share = "<h3>Which token paid for the GitHub requests</h3>"
      + '<svg class="uv-share" viewBox="0 0 100 10" preserveAspectRatio="none">' + segs + "</svg>"
      + '<p class="uv-legend">' + gs.map(([s, n], i) => '<span><i class="' + cl[i % cl.length] + '"></i>' + esc(srcName(s)) + " " + pct(n, gtot) + "% (" + num(n) + ")</span>").join(" ") + "</p>";
  }

  // top tools / repos / connections
  const tools = (d.by_tool || []).slice(0, 8).map((r) => ({ name: r.tool, v: r.calls, e: r.errors, label: num(r.calls) + (r.errors ? ' <span class="err">' + num(r.errors) + " failed</span>" : ""), tip: r.tool + ": " + r.calls + " calls, " + r.errors + " failed, typical " + (r.p50 || "-") }));
  const repos = (d.repos || []).slice(0, 8).map((r) => ({ name: r.repo, v: r.calls, e: r.writes, label: num(r.calls) + (r.writes ? ' <span class="muted">' + num(r.writes) + " writes</span>" : ""), tip: r.repo + ": " + r.calls + " calls, " + r.writes + " writes" }));
  const conns = (d.by_conn || []).slice(0, 8).map((r) => ({ name: connName(r.conn), v: r.calls, e: r.errors, label: num(r.calls) + (r.errors ? ' <span class="err">' + num(r.errors) + " failed</span>" : ""), tip: r.conn }));

  // what went wrong
  let wrong = "";
  if (kindRows.length) {
    wrong = "<h3>What went wrong</h3><table class=\"uv-t\"><thead><tr><th>kind</th><th>times</th><th>what it means</th><th>mostly in</th></tr></thead><tbody>"
      + kindRows.map(([k, v]) => { const top = Object.entries(v.tools).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([tl, n]) => esc(tl) + " (" + n + ")").join(", "); const m = KIND[k] || [k.replace(/_/g, " "), ""]; return "<tr><td><b>" + esc(m[0]) + "</b></td><td>" + num(v.n) + "</td><td class=\"muted\">" + esc(m[1]) + "</td><td>" + top + "</td></tr>"; }).join("")
      + "</tbody></table>";
  }

  // slowest calls in words
  const slow = (d.slowest || []).slice(0, 5);
  const slowTxt = slow.length ? "<h3>Slowest single calls</h3><ol class=\"uv-slow\">" + slow.map((s) => "<li><b>" + esc(s.tool) + "</b>" + (s.repo ? " on " + esc(s.repo) : "") + " took <b>" + ms(s.ms) + "</b> <span class=\"muted\">(" + esc(String(s.at || "").replace("T", " ").slice(0, 16)) + " UTC)</span></li>").join("") + "</ol>" : "";

  // raw tables (folded)
  const COLS = ["calls", "errors", "error_pct", "refused", "writes", "gh", "gh_per_call", "avg_ms", "p50", "p95"];
  const HEAD = ["calls", "failed", "failed %", "refused", "writes", "GitHub requests", "per call", "avg ms", "typical", "slow end"];
  const tab = (rows, key, kh, f) => '<table class="uv-t"><thead><tr><th>' + esc(kh) + "</th>" + HEAD.map((h) => "<th>" + esc(h) + "</th>").join("") + "</tr></thead><tbody>" + (rows.length ? rows.map((r) => "<tr><td>" + esc(f ? f(r[key]) : r[key]) + "</td>" + COLS.map((c) => "<td>" + esc(r[c] ?? "") + "</td>").join("") + "</tr>").join("") : '<tr><td colspan="11" class="muted">nothing yet</td></tr>') + "</tbody></table>";
  const details = '<details class="uv-det"><summary>All numbers (tables)</summary>'
    + "<h4>Per tool</h4>" + tab(d.by_tool || [], "tool", "tool")
    + "<h4>Per connection</h4>" + tab(d.by_conn || [], "conn", "connection", connName)
    + "<h4>Per token</h4><p class=\"muted uv-small\">\u201c(internal:area)\u201d rows are the server\u2019s own GitHub requests outside tool calls (audit log, settings, ...).</p>" + tab(d.by_source || [], "source", "token", srcName)
    + "</details>";

  return '<div class="uv">'
    + '<p class="uv-verdict uv-' + tone + '">' + said.map(esc).join(" ") + "</p>"
    + cards + chart
    + '<div class="uv-grid2"><div><h3>Busiest tools</h3>' + bars(tools) + '</div><div><h3>Busiest repositories</h3><p class="muted uv-small">dark part = writes</p>' + bars(repos, { cls: "uv-c2", ecls: "uv-c1" }) + "</div></div>"
    + '<div class="uv-grid2"><div>' + quota + "</div><div>" + share + "</div></div>"
    + wrong
    + '<div class="uv-grid2"><div><h3>Connections (which agent called)</h3>' + bars(conns) + "</div><div>" + slowTxt + "</div></div>"
    + details + "</div>";
}

export const USAGE_VIEW_CSS = ".uv{max-width:100%;min-width:0;overflow-wrap:anywhere}.uv svg{display:block;max-width:100%}.uv-grid2>div,.uv-row>*,.uv-cards>*{min-width:0}.uv-verdict{font-size:15px;padding:.6rem .8rem;border-radius:6px;border:1px solid #d0d7de;background:#f6f8fa}.uv-verdict.uv-good{border-color:#1a7f37;background:#dafbe1}.uv-verdict.uv-mid{border-color:#bf8700;background:#fff8c5}.uv-verdict.uv-bad{border-color:#cf222e;background:#ffebe9}"
  + ".uv-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:.6rem;margin:.8rem 0}.uv-card{border:1px solid #d0d7de;border-radius:8px;padding:.5rem .7rem}.uv-card.uv-mid{border-color:#bf8700}.uv-card.uv-bad{border-color:#cf222e}.uv-l{font-size:12px;color:#656d76;text-transform:uppercase;letter-spacing:.03em}.uv-v{font-size:1.6rem;font-weight:600}.uv-s{font-size:12px;color:#656d76}"
  + ".uv-chart{width:100%;height:auto;max-height:260px}.uv-grid{stroke:#d0d7de;stroke-width:1}.uv-ax{font-size:11px;fill:#656d76}.uv-hit{fill:transparent}.uv-hit:hover{fill:rgba(9,105,218,.08)}"
  + ".uv-ok{fill:#54aeff;background:#54aeff}.uv-bad{fill:#cf222e;background:#cf222e}.uv-mid{fill:#d4a72c;background:#d4a72c}.uv-good{fill:#2da44e;background:#2da44e}.uv-mute{fill:#8c959f}.uv-c1{fill:#0969da;background:#0969da}.uv-c2{fill:#8bc4ff;background:#8bc4ff}.uv-c3{fill:#8250df;background:#8250df}.uv-c4{fill:#2da44e;background:#2da44e}.uv-c5{fill:#d4a72c;background:#d4a72c}.uv-c6{fill:#8c959f;background:#8c959f}"
  + ".uv-key{font-weight:normal;font-size:12px;color:#656d76;margin-left:.6rem}.uv-key i,.uv-legend i{display:inline-block;width:10px;height:10px;margin:0 .25rem 0 .5rem;border-radius:2px}.uv-legend{font-size:13px}.uv-legend span{white-space:nowrap}.uv-small{font-size:12px;margin:.2rem 0 .4rem}"
  + ".uv-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:1.2rem}.uv-bars{display:flex;flex-direction:column;gap:.3rem}.uv-row{display:grid;grid-template-columns:minmax(90px,38%) 1fr auto;gap:.5rem;align-items:center;font-size:13px}.uv-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.uv-track{width:100%;height:14px;background:#f6f8fa;border-radius:3px}.uv-num{white-space:nowrap;text-align:right}"
  + ".uv-share{width:100%;height:22px;border-radius:4px}.uv-t td,.uv-t th{font-size:13px}.uv-slow li{margin:.2rem 0}.uv-det{margin-top:1rem}.uv-det summary{cursor:pointer;font-weight:600}.uv-det table{margin-bottom:.8rem}"
  + "@media (max-width:600px){.uv-row{grid-template-columns:1fr auto}.uv-row .uv-track{grid-column:1/3;grid-row:2}.uv-v{font-size:1.3rem}.uv-det{overflow-x:auto}}";
