// #160 follow-up (2026-12-09): the admin Usage section as a picture, not pages of numbers.
// usageView(d, names) -> HTML string. d = the runner's /usage summary (runner/usage-rollup.mjs summarise()),
// names = { connectionId: label }. Pure and self-contained: the admin page copies it into its script with
// .toString(), so every helper lives INSIDE the function. No inline style attributes (the page's CSP only allows
// the nonce'd style block): colours come from classes (.uv-*), sizes from SVG attributes.
export function usageView(d, names) {
  names = names || {};
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  if (d.range?.incomplete) {
    const issues=(d.range.issues||[]).map(x=>esc(x.day)+' — '+esc(x.reason));
    const partial=d.partial_totals?.calls>0?' Verified fragments contain '+Number(d.partial_totals.calls).toLocaleString('en-US')+' tool calls.':'';
    return '<p role="alert" class="err"><b>Incomplete usage range.</b> '+
      (d.range.listing_failed?'The start or coverage of this range could not be verified. ':'Some days could not be verified. ')+
      'Totals and comparisons are unavailable.'+partial+'</p><p>Retry the read and check audit branch access. For invalid or flagged days run usage-rebuild against the original audit log.</p>'+
      (issues.length?'<ul><li>'+issues.join('</li><li>')+'</li></ul>':'');
  }
  const num = (n) => (n === null || n === undefined || n === "" ? "-" : Number(n).toLocaleString("en-US"));
  const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : 0);
  const ms = (v) => (v === null || v === undefined ? "-" : v < 1000 ? Math.round(v) + " ms" : v < 60000 ? (v / 1000).toFixed(1) + " s" : (v / 60000).toFixed(1) + " min");
  const srcName = (s) => {
    const base = String(s || "").split(" ")[0];
    const rest = String(s || "").slice(base.length).trim();
    const via = { mcp: " via official server", git: " via git", gh: " via gh" };
    const m = /^(.*)\/(mcp|git|gh)$/.exec(base);
    if (m) return srcName(m[1]) + via[m[2]] + (rest ? " " + rest : "");
    const nm = base === "primary" ? "your token (main)" : base === "app" ? "reserve app" : base === "none" ? "no GitHub request" : base === "unknown" || !base ? "unknown (old log lines)" : base.startsWith("extra:") ? "extra token " + base.slice(6) : base;
    return rest ? nm + " " + rest : nm;
  };
  const connName = (c) => (names[c] ? names[c] + " (" + c + ")" : c === "admin" ? "admin page (you)" : String(c).startsWith("test:") ? "self-test " + String(c).slice(5) : c);
  // 2026-12-15 (gaAA01 usage review B2): the runner sends bucket labels ("<=500 ms", ">30000 ms"); say them in words.
  const spd = (l, upTo) => {
    if (l === null || l === undefined || l === "") return "-";
    const m = /^(<=|>)\s*([\d.]+)\s*(ms|s)$/.exec(String(l).trim());
    if (!m) return String(l);
    const sec = m[3] === "ms" ? Number(m[2]) / 1000 : Number(m[2]);
    const v = sec < 1 ? sec + " s" : sec < 60 ? Math.round(sec * 10) / 10 + " s" : Math.round(sec / 6) / 10 + " min";
    return m[1] === ">" ? "more than " + v : "up to " + v; // buckets are inclusive (<=): "up to" (PR #410 review)
  };
  // gaAA01 B8: "2026-12-08T10" -> "2026-12-08 10:00 UTC"
  const hourText = (at) => { const s = String(at || ""); return /^\d{4}-\d\d-\d\dT\d\d$/.test(s) ? s.replace("T", " ") + ":00 UTC" : s + " UTC"; };
  const today = new Date().toISOString().slice(0, 10);
  // [short name, what it means, what to do] (gaAA01 usage review idea 1: a next step for each problem)
  const KIND = {
    not_found: ["not found", "the file, branch or repository did not exist - often normal (looking before creating)", "nothing, unless one tool shows many: then check the repository or branch names the agent uses"],
    bad_args: ["wrong arguments", "the caller (an AI agent) sent arguments the tool refused", "the reply told the agent what was wrong; if one agent keeps doing it, give it clearer instructions"],
    refused: ["refused while running", "a repository rule or safety guard on the runner said no", "check the connection's settings (repos, branches, protected paths, workflows) if the call should have worked"],
    stale_head: ["branch moved", "someone else pushed in between; the write was not applied", "usually retried by the agent; many of these = two agents writing the same branch"],
    // Every kind runner/audit.mjs ERR_KINDS can write (2026-12-09: "rate_limit" was listed as "rate_limited" and seven
    // kinds had no words at all; worker/test/usage-view.test.mjs now checks the two lists match).
    rate_limit: ["out of GitHub calls", "the token had no calls left this hour (or GitHub's short-term limit)", "wait for the hour to end, or add an extra token / GitHub App (admin page -> Tokens & routing)"],
    rate_limited: ["out of GitHub calls", "the token had no calls left this hour", "wait for the hour to end, or add an extra token / GitHub App (admin page -> Tokens & routing)"],
    no_access: ["no access", "the token or plan may not do this (GitHub 403, feature not on this plan)", "check the token's permissions or which token the connection uses"],
    no_match: ["edit text not found", "an edit's old text / anchor was not in the file (often the file changed)", "the agent should read the file again before editing"],
    ambiguous: ["edit text found twice", "an edit's old text matched more than once; the caller must say which", "the agent should give a longer piece of text or say which one (nth)"],
    too_large: ["too large", "the file, folder or repository was over a size limit", "use the big-file tools (read_file_any_size, upload_chunk) or split the file"],
    conflict: ["conflict", "it already existed, or GitHub refused the change as conflicting", "check whether the thing already exists; a merge conflict needs a person"],
    not_ready: ["not ready yet", "GitHub has not published it yet (a run or job still in progress); retry later", "nothing - try again a little later"],
    gone_session: ["session ended", "a git session or upload was on a runner that has since been replaced", "start the git session / upload again"],
    timeout: ["took too long", "the call was stopped before it finished", "if it keeps happening for one tool, ask for smaller pieces (paging, fewer files)"],
    upstream: ["GitHub trouble", "GitHub answered 5xx or the connection broke", "nothing - check githubstatus.com if it lasts"],
    other: ["other", "anything else - look at the audit log", "open the audit log for the exact message"],
    unknown: ["not recorded", "errors from before error kinds were recorded", "nothing"],
  };
  const t = d.totals || {};
  const errPct = pct(t.errors || 0, t.calls || 0);
  const unit = (d.series && d.series.unit) || "day";
  const rg = d.range;
  const period = rg
    ? (rg.from === rg.to ? (rg.to === today ? "today" : "on " + rg.from) : "from " + rg.from + " to " + rg.to)
    : unit === "hour" ? "today" : "in the last " + ((d.days || []).length + (d.missing || []).length) + " days";

  // ---- error kinds over all tools (gaAA01 B8: rate_limited and rate_limit are one row) ----
  const kinds = {};
  for (const r of d.by_tool || []) for (const [k0, n] of Object.entries(r.error_kinds || {})) {
    const k = k0 === "rate_limited" ? "rate_limit" : k0;
    const e = (kinds[k] ||= { n: 0, tools: {} }); e.n += n; e.tools[r.tool] = (e.tools[r.tool] || 0) + n;
  }
  const kindRows = Object.entries(kinds).sort((a, b) => b[1].n - a[1].n);
  const worstKind = kindRows[0];
  // gaAA01 B8: "not found" is usually harmless, so the colour follows the other failures only
  const serious = Math.max(0, (t.errors || 0) - ((kinds.not_found && kinds.not_found.n) || 0));
  const seriousPct = pct(serious, t.calls || 0);
  const tone = seriousPct >= 15 ? "bad" : seriousPct >= 5 ? "mid" : "good";

  // ---- quota ----
  const rate = Object.entries(d.rate_low || {}).map(([s, v]) => ({ s, min: v.min, limit: v.limit, at: v.at, p: v.limit ? Math.round((100 * v.min) / v.limit) : null })).sort((a, b) => (a.p ?? 101) - (b.p ?? 101));
  const tight = rate.find((r) => r.p !== null && r.p < 20);

  // ---- verdict in plain words ----
  const said = [];
  if (!t.calls) said.push("No tool calls " + period + ".");
  else {
    said.push(num(t.calls) + " tool calls " + period + "; " + (t.errors ? errPct + "% of them failed" + (serious !== t.errors ? " (" + seriousPct + "% without \u201cnot found\u201d)" : "") : "none failed") + ".");
    if (worstKind) {
      const w = KIND[worstKind[0]] || [worstKind[0].replace(/_/g, " "), "", ""];
      said.push("Most failures were \u201c" + w[0] + "\u201d (" + num(worstKind[1].n) + ")" + (worstKind[0] === "not_found" ? " - usually harmless." : "." + (w[2] ? " What to do: " + w[2] + "." : "")));
    }
    const over = (l) => /^>/.test(String(l || "").trim());
    said.push((over(t.p50) ? "Half of all calls took " + spd(t.p50) : "Half of all calls finished in " + spd(t.p50)) + "; " + (over(t.p95) ? "the slowest 5% took " + spd(t.p95) : "95% in " + spd(t.p95)) + ".");
  }
  // usage batch 2: the same number of days just before
  const pv = d.previous && d.previous.totals;
  const before = pv ? (d.previous.range && d.previous.range.days > 1 ? "the " + d.previous.range.days + " days before" : "the day before") : "";
  const delta = (now, was) => {
    if (!pv) return "";
    if (!was) return now && d.previous.days_with_data !== 0 ? "none in " + before : "";
    const p = Math.round((100 * ((now || 0) - was)) / was);
    return (p === 0 ? "same as " : (p > 0 ? "\u2191 " : "\u2193 ") + Math.abs(p) + "% vs ") + before + " (" + num(was) + ")";
  };
  if (pv) said.push(d.previous.days_with_data === 0 ? "No usage records for " + before + " to compare with." : pv.calls ? "Compared with " + before + ": " + num(pv.calls) + " calls, " + pct(pv.errors || 0, pv.calls) + "% failed." : "No calls in " + before + ".");
  if (tight) said.push("Watch out: " + srcName(tight.s) + " got down to " + tight.p + "% of its hourly GitHub calls (" + hourText(tight.at) + ").");
  else if (rate.length) said.push("No token came close to running out of GitHub calls.");

  // GitHub requests: tool calls (totals.gh) vs everything that used the quota (gh_by_source: background + test calls)
  const gs = Object.entries(d.gh_by_source || {}).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1]); // a 0 ("no GitHub request") paid nothing (PR #410 r2)
  const gtot = gs.reduce((a, x) => a + x[1], 0);
  const ghExtra = Math.max(0, gtot - (t.gh || 0));

  // ---- cards ----
  const card = (label, value, sub, cls) => '<div class="uv-card ' + (cls || "") + '"><div class="uv-l">' + esc(label) + '</div><div class="uv-v">' + value + '</div><div class="uv-s">' + sub + "</div></div>";
  // gaAA01 B5: Worker refusals never ran (not failures, not in the chart); runner refusals ARE failures ("refused while running")
  const cards = '<div class="uv-cards">'
    + card("Tool calls", num(t.calls), num(t.writes) + " of them changed something" + (delta(t.calls, pv && pv.calls) ? "<br>" + esc(delta(t.calls, pv && pv.calls)) : ""), "")
    + card("Failed", num(t.errors), errPct + "% of calls" + (t.refused ? " \u00b7 " + num(t.refused) + " more blocked before running (not counted as failed)" : ""), "uv-" + tone)
    + card("GitHub requests", num(t.gh), (t.calls ? (Math.round((10 * t.gh) / t.calls) / 10) : 0) + " per tool call" + (ghExtra ? " \u00b7 + " + num(ghExtra) + " background / test requests (" + num(gtot) + " in all)" : ""), "")
    + card("Typical wait", esc(spd(t.p50)), "half the calls were this fast (average " + ms(t.avg_ms) + ")", "")
    + card("Slow end", esc(spd(t.p95, true)), /^>/.test(String(t.p95 || "").trim()) ? "the slowest 5% of calls took this long" : "95% of calls finished within this", "")
    + "</div>";

  // ---- activity chart (SVG) ----
  // gaAA01 B7: an hourly view gets every hour from 00 (to now for today, to 23 for another day), quiet hours as 0
  let pts = (d.series && d.series.points) || [];
  if (unit === "hour" && pts.length) {
    const day = String(pts[0].t).slice(0, 10);
    const last = day === today ? new Date().getUTCHours() : 23;
    const have = Object.fromEntries(pts.map((p) => [String(p.t).slice(11, 13), p]));
    const top = Math.max(last, ...pts.map((p) => Number(String(p.t).slice(11, 13)) || 0));
    pts = [];
    for (let h = 0; h <= top; h++) { const hh = String(h).padStart(2, "0"); pts.push(have[hh] || { t: day + "T" + hh, calls: 0, errors: 0, internal_gh: 0 }); }
  }
  // gaAA01 idea 11: buckets that are not over yet (this hour, today, this week, a week cut by the period start) drawn lighter
  const nowHour = new Date().toISOString().slice(0, 13);
  const partial = (p, i) => {
    const s = String(p.t);
    if (unit === "hour") return s === nowHour;
    if (unit === "day") return s === today;
    const end = new Date(Date.parse(s + "T00:00:00Z") + 6 * 86400000).toISOString().slice(0, 10);
    return (today >= s && today <= end) || (i === 0 && rg && rg.from > s) || (i === pts.length - 1 && rg && rg.to < end);
  };
  // idea 12: hourly labels in the viewer's local time (tooltips keep UTC too)
  const localHour = (s) => { const dt = new Date(String(s).slice(0, 13) + ":00:00Z"); return isNaN(dt) ? String(s).slice(11) + ":00" : String(dt.getHours()).padStart(2, "0") + ":" + String(dt.getMinutes()).padStart(2, "0"); };
  const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "local time"; } catch { return "local time"; } })();
  let chart = "";
  if (pts.length) {
    const W = 760, H = 200, L = 44, B = 26, T = 10, R = 34;
    const max = Math.max(1, ...pts.map((p) => p.calls));
    const step = (W - L - R) / pts.length, bw = Math.max(2, step * 0.7);
    const y = (v) => T + (H - T - B) * (1 - v / max);
    const yp = (v) => T + (H - T - B) * (1 - v / 100);
    const every = Math.ceil(pts.length / 12);
    let g = "";
    // gaAA01 B8: no repeated axis numbers (max 1 printed "1" twice), thousands separators
    const ticks = [...new Set([0, Math.round(max / 2), max])].filter((v, i) => i === 0 || v > 0);
    for (const v of ticks) g += '<line class="uv-grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '"/><text class="uv-ax" x="' + (L - 4) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + num(v) + "</text>";
    // idea 5: failure rate over time (only buckets with 10+ calls: 1 of 2 failed is not "50%")
    const line = [];
    pts.forEach((p, i) => {
      const x = L + i * step + (step - bw) / 2;
      const lab = unit === "hour" ? localHour(p.t) : String(p.t).slice(5);
      const part = partial(p, i);
      const when = unit === "hour" ? p.t.slice(0, 10) + " " + String(p.t).slice(11) + ":00 UTC (" + lab + " " + tz + ")" : unit === "week" ? "week of " + p.t : p.t;
      const tip = when + (part ? " (so far)" : "") + ": " + num(p.calls) + " calls, " + num(p.errors) + " failed" + (p.calls ? " (" + pct(p.errors, p.calls) + "%)" : "") + (p.internal_gh ? ", " + num(p.internal_gh) + " background GitHub requests" : "");
      g += '<g data-tip="' + esc(tip) + '"><title>' + esc(tip) + "</title>"
        + '<rect class="uv-ok' + (part ? " uv-part" : "") + '" x="' + x.toFixed(1) + '" y="' + y(p.calls).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (y(p.errors) - y(p.calls)).toFixed(1) + '"/>'
        + (p.errors ? '<rect class="uv-bad' + (part ? " uv-part" : "") + '" x="' + x.toFixed(1) + '" y="' + y(p.errors).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (y(0) - y(p.errors)).toFixed(1) + '"/>' : "")
        + '<rect class="uv-hit" x="' + (L + i * step).toFixed(1) + '" y="' + T + '" width="' + step.toFixed(1) + '" height="' + (H - T - B) + '"/></g>';
      if (i % every === 0) g += '<text class="uv-ax" x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(lab) + "</text>";
      if (p.calls >= 10) line.push((x + bw / 2).toFixed(1) + "," + yp(pct(p.errors, p.calls)).toFixed(1));
    });
    if (line.length >= 2) {
      g += '<polyline class="uv-line" points="' + line.join(" ") + '"/>';
      for (const v of [0, 50, 100]) g += '<text class="uv-ax" x="' + (W - R + 4) + '" y="' + (yp(v) + 4) + '">' + v + "%</text>";
    }
    chart = '<h3>Calls per ' + esc(unit) + ' <span class="uv-key"><i class="uv-ok"></i>worked <i class="uv-bad"></i>failed' + (line.length >= 2 ? ' <i class="uv-lk"></i>% failed (right scale)' : "") + "</span></h3>"
      + '<svg class="uv-chart" width="100%" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="calls per ' + esc(unit) + '">' + g + "</svg>"
      + '<p class="uv-tip" id="uvtip" aria-live="polite"></p>'
      + '<p class="muted uv-small">Hover or tap a bar for its numbers. ' + (unit === "hour" ? "Hours in your time (" + esc(tz) + "); days are UTC." : "Days are UTC.") + " Lighter bars are not over yet.</p>";
  }

  // ---- horizontal bar list ----
  const bars = (rows, opt) => {
    if (!rows.length) return '<p class="muted">nothing yet</p>';
    const max = Math.max(1, ...rows.map((r) => r.v));
    return '<div class="uv-bars">' + rows.map((r) => {
      const w = Math.max(r.v ? 1 : 0, Math.round((100 * r.v) / max));
      const e = r.e ? Math.max(1, Math.round((100 * r.e) / max)) : 0;
      // gaAA01 B1: data-tip = the numbers for a tap on a phone (title only shows on hover)
      return '<div class="uv-row" title="' + esc(r.tip || "") + '" data-tip="' + esc(r.tip || "") + '"><div class="uv-name">' + esc(r.name) + '</div><svg class="uv-track" viewBox="0 0 100 10" preserveAspectRatio="none"><rect class="' + (opt && opt.cls || "uv-ok") + '" x="0" y="0" width="' + w + '" height="10"/>' + (e ? '<rect class="' + (opt && opt.ecls || "uv-bad") + '" x="' + (w - Math.min(e, w)) + '" y="0" width="' + Math.min(e, w) + '" height="10"/>' : "") + '</svg><div class="uv-num">' + r.label + "</div></div>";
    }).join("") + "</div>";
  };

  // quota gauges
  let quota = "";
  if (rate.length) {
    quota = "<h3>How close each token came to its hourly limit</h3><p class=\"muted uv-small\">The fewest GitHub calls each token had left in any hour of this period. A short bar means it nearly ran out; at 0 the server switches to the other token.</p>"
      + '<div class="uv-bars">' + rate.map((r) => {
        const p = r.p ?? 0, cls = r.p === null ? "uv-mute" : p < 20 ? "uv-bad" : p < 50 ? "uv-mid" : "uv-good";
        const tip = srcName(r.s) + ": lowest " + num(r.min) + (r.limit ? " of " + num(r.limit) : "") + " calls left, at " + hourText(r.at);
        return '<div class="uv-row" title="' + esc(tip) + '" data-tip="' + esc(tip) + '"><div class="uv-name">' + esc(srcName(r.s)) + '</div><svg class="uv-track" viewBox="0 0 100 10" preserveAspectRatio="none"><rect class="' + cls + '" x="0" y="0" width="' + Math.max(1, p) + '" height="10"/></svg><div class="uv-num">' + (r.p === null ? num(r.min) + " left" : p + "% left (" + num(r.min) + " of " + num(r.limit) + ")") + "</div></div>";
      }).join("") + "</div>";
  }
  // who paid for the GitHub requests
  let share = "";
  if (gtot) {
    let x = 0; const cl = ["uv-c1", "uv-c2", "uv-c3", "uv-c4", "uv-c5", "uv-c6"];
    const segs = gs.map(([s, n], i) => { const w = (100 * n) / gtot; const tip = srcName(s) + ": " + num(n) + " (" + pct(n, gtot) + "%)"; const r = '<rect class="' + cl[i % cl.length] + '" data-tip="' + esc(tip) + '" x="' + x.toFixed(2) + '" y="0" width="' + w.toFixed(2) + '" height="10"><title>' + esc(tip) + "</title></rect>"; x += w; return r; }).join("");
    share = "<h3>Which token paid for the GitHub requests</h3>"
      + '<svg class="uv-share" viewBox="0 0 100 10" preserveAspectRatio="none">' + segs + "</svg>"
      + '<p class="uv-legend">' + gs.map(([s, n], i) => '<span><i class="' + cl[i % cl.length] + '"></i>' + esc(srcName(s)) + " " + pct(n, gtot) + "% (" + num(n) + ")</span>").join(" ") + "</p>"
      + (ghExtra ? '<p class="muted uv-small">Includes ' + num(ghExtra) + " requests outside the counted tool calls (the server's own background work" + (d.test_calls && !d.test_calls.included && d.test_calls.calls ? ", self-test calls" : "") + ").</p>" : "");
  }

  // top tools / repos / connections
  const tools = (d.by_tool || []).slice(0, 8).map((r) => ({ name: r.tool, v: r.calls, e: r.errors, label: num(r.calls) + (r.errors ? ' <span class="err">' + num(r.errors) + " failed</span>" : ""), tip: r.tool + ": " + num(r.calls) + " calls, " + num(r.errors) + " failed, typically " + spd(r.p50) + ", " + num(r.gh) + " GitHub requests" }));
  const repos = (d.repos || []).slice(0, 8).map((r) => ({ name: r.repo, v: r.calls, e: r.writes, label: num(r.calls) + (r.writes ? ' <span class="muted">' + num(r.writes) + " writes</span>" : ""), tip: r.repo + ": " + num(r.calls) + " calls, " + num(r.writes) + " writes" }));
  const conns = (d.by_conn || []).slice(0, 8).map((r) => ({ name: connName(r.conn), v: r.calls, e: r.errors, label: num(r.calls) + (r.errors ? ' <span class="err">' + num(r.errors) + " failed</span>" : ""), tip: connName(r.conn) + ": " + num(r.calls) + " calls, " + num(r.errors) + " failed, " + num(r.gh) + " GitHub requests" }));
  // gaAA01 idea 4: which agent used the GitHub quota (gh per connection, already in by_conn)
  const quotaRows = (d.by_conn || []).filter((r) => r.gh).sort((a, b) => b.gh - a.gh).slice(0, 8)
    .map((r) => ({ name: connName(r.conn), v: r.gh, label: num(r.gh) + ' <span class="muted">' + (r.gh_per_call ?? "") + "/call</span>", tip: connName(r.conn) + ": " + num(r.gh) + " GitHub requests for " + num(r.calls) + " calls" + (t.gh ? " (" + pct(r.gh, t.gh) + "% of tool-call requests)" : "") }));
  const perAgent = quotaRows.length ? "<h3>GitHub requests per agent</h3>" + bars(quotaRows, { cls: "uv-c3" })
    + '<p class="muted uv-small">Calls through the official GitHub server, git or gh count as one request each, so their real use can be higher.</p>' : "";

  // what went wrong (+ idea 1: what to do)
  let wrong = "";
  if (kindRows.length) {
    wrong = "<h3>What went wrong</h3><table class=\"uv-t uv-kinds\"><thead><tr><th>kind</th><th>times</th><th>what it means</th><th>what to do</th><th>mostly in</th></tr></thead><tbody>"
      + kindRows.map(([k, v]) => { const top = Object.entries(v.tools).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([tl, n]) => esc(tl) + " (" + n + ")").join(", "); const m = KIND[k] || [k.replace(/_/g, " "), "", ""]; return "<tr><td><b>" + esc(m[0]) + "</b></td><td>" + num(v.n) + "</td><td class=\"muted\">" + esc(m[1]) + "</td><td>" + esc(m[2] || "") + "</td><td>" + top + "</td></tr>"; }).join("")
      + "</tbody></table>";
  }

  // usage batch 2: example error messages (cleaned by the runner; repo names allowed by the owner 2026-12-15)
  const exs = (d.error_examples || []).slice(0, 10);
  const examples = exs.length ? "<h3>Example error messages</h3><table class=\"uv-t uv-kinds\"><thead><tr><th>tool</th><th>kind</th><th>message</th><th>times</th><th>last seen</th></tr></thead><tbody>"
    + exs.map((x) => { const m = KIND[x.kind || "unknown"] || [String(x.kind).replace(/_/g, " "), "", ""]; return "<tr><td><b>" + esc(x.tool) + "</b></td><td>" + esc(m[0]) + "</td><td><code>" + esc(x.msg) + "</code></td><td>" + num(x.n) + "</td><td class=\"muted\">" + esc(String(x.last || "").replace("T", " ").slice(0, 16)) + (x.last ? " UTC" : "") + (x.repo ? " on " + esc(x.repo) : "") + "</td></tr>"; }).join("")
    + "</tbody></table><p class=\"muted uv-small\">Up to 5 different messages per tool and day; quoted values, ids and secrets are blanked by the server. Self-test calls are left out.</p>" : "";

  // usage batch 2: full_app commands by risk level per agent + writes per repository
  const fa = d.full_app && d.full_app.by_conn && d.full_app.by_conn.length ? d.full_app : null;
  const faTxt = fa ? "<h3>full_app commands by risk level</h3><table class=\"uv-t\"><thead><tr><th>agent</th><th>risk 1</th><th>2</th><th>3</th><th>4</th><th>5</th><th>all</th></tr></thead><tbody>"
    + fa.by_conn.map((x) => "<tr><td>" + esc(connName(x.conn)) + "</td>" + [1, 2, 3, 4, 5].map((k) => "<td" + (k >= 4 && x[k] ? ' class="err"' : "") + ">" + num(x[k] || 0) + "</td>").join("") + "<td><b>" + num(x.total) + "</b></td></tr>").join("")
    + "</tbody></table><p class=\"muted uv-small\">Commands that ran (dry runs not counted). 1 = reads, 5 = the most dangerous; 4 and 5 are red. Each agent's highest allowed level is set on its connection.</p>" : "";
  const rws = (d.repo_writes || []).slice(0, 10);
  const rwTxt = rws.length ? "<h3>Writes per repository</h3><table class=\"uv-t\"><thead><tr><th>repository</th><th>writes</th><th>days with writes</th><th>busiest day</th></tr></thead><tbody>"
    + rws.map((x) => "<tr><td>" + esc(x.repo) + "</td><td>" + num(x.writes) + "</td><td>" + num(x.days) + "</td><td>" + esc(x.busiest_day || "") + " (" + num(x.busiest) + ")</td></tr>").join("")
    + "</tbody></table>" : "";

  // slowest calls in words
  const slow = (d.slowest || []).slice(0, 5);
  const slowTxt = slow.length ? "<h3>Slowest single calls</h3><ol class=\"uv-slow\">" + slow.map((s) => "<li><b>" + esc(s.tool) + "</b>" + (s.repo ? " on " + esc(s.repo) : "") + " took <b>" + ms(s.ms) + "</b> <span class=\"muted\">(" + esc(String(s.at || "").replace("T", " ").slice(0, 16)) + " UTC)</span></li>").join("") + "</ol>" : "";

  // raw tables (folded)
  const COLS = ["calls", "errors", "error_pct", "refused", "writes", "gh", "gh_per_call", "avg_ms", "p50", "p95"];
  const HEAD = ["calls", "failed", "failed %", "blocked before running", "writes", "GitHub requests", "per call", "avg ms", "typical", "95th percentile"];
  const cell = (r, c) => (c === "p50" ? spd(r[c]) : c === "p95" ? spd(r[c], true) : r[c] ?? "");
  const tab = (rows, key, kh, f) => '<table class="uv-t"><thead><tr><th>' + esc(kh) + "</th>" + HEAD.map((h) => "<th>" + esc(h) + "</th>").join("") + "</tr></thead><tbody>" + (rows.length ? rows.map((r) => "<tr><td>" + esc(f ? f(r[key]) : r[key]) + "</td>" + COLS.map((c) => "<td>" + esc(cell(r, c)) + "</td>").join("") + "</tr>").join("") : '<tr><td colspan="11" class="muted">nothing yet</td></tr>') + "</tbody></table>";
  const details = '<details class="uv-det"><summary>All numbers (tables)</summary>'
    + "<h4>Per tool</h4>" + tab(d.by_tool || [], "tool", "tool")
    + "<h4>Per connection</h4>" + tab(d.by_conn || [], "conn", "connection", connName)
    + "<h4>Per token</h4><p class=\"muted uv-small\">\u201c(internal:area)\u201d rows are the server\u2019s own GitHub requests outside tool calls (audit log, settings, ...); \u201cno GitHub request\u201d = calls answered without asking GitHub (refused, dry runs, cached).</p>" + tab(d.by_source || [], "source", "token", srcName)
    + "</details>";

  return '<div class="uv">'
    + (d.filter && d.filter.conn ? '<p class="muted uv-small">Showing <b>' + esc(connName(d.filter.conn)) + "</b> only. Busiest repositories, writes per repository, slowest calls, example errors and token limits are for all agents.</p>" : "")
    + '<p class="uv-verdict uv-' + tone + '">' + said.map(esc).join(" ") + "</p>"
    + cards + chart
    + '<div class="uv-grid2"><div><h3>Busiest tools</h3>' + bars(tools) + '</div><div><h3>Busiest repositories</h3><p class="muted uv-small">dark part = writes</p>' + bars(repos, { cls: "uv-c2", ecls: "uv-c1" }) + "</div></div>"
    + '<div class="uv-grid2"><div>' + quota + "</div><div>" + share + "</div></div>"
    + wrong
    + examples
    + '<div class="uv-grid2"><div>' + rwTxt + "</div><div>" + faTxt + "</div></div>"
    + '<div class="uv-grid2"><div><h3>Connections (which agent called)</h3>' + bars(conns) + perAgent + "</div><div>" + slowTxt + "</div></div>"
    + details + "</div>";
}

export const USAGE_VIEW_CSS = ".uv{max-width:100%;min-width:0;overflow-wrap:anywhere}.uv svg{display:block;max-width:100%}.uv-grid2>div,.uv-row>*,.uv-cards>*{min-width:0}.uv-verdict{font-size:15px;padding:.6rem .8rem;border-radius:6px;border:1px solid #d0d7de;background:#f6f8fa}.uv-verdict.uv-good{border-color:#1a7f37;background:#dafbe1}.uv-verdict.uv-mid{border-color:#bf8700;background:#fff8c5}.uv-verdict.uv-bad{border-color:#cf222e;background:#ffebe9}"
  + ".uv-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:.6rem;margin:.8rem 0}.uv-card{border:1px solid #d0d7de;border-radius:8px;padding:.5rem .7rem}.uv-card.uv-mid{border-color:#bf8700}.uv-card.uv-bad{border-color:#cf222e}.uv-l{font-size:12px;color:#656d76;text-transform:uppercase;letter-spacing:.03em}.uv-v{font-size:1.6rem;font-weight:600}.uv-s{font-size:12px;color:#656d76}"
  + ".uv-chart{width:100%;height:auto;max-height:260px}.uv-grid{stroke:#d0d7de;stroke-width:1}.uv-ax{font-size:11px;fill:#656d76}.uv-hit{fill:transparent}.uv-hit:hover{fill:rgba(9,105,218,.08)}"
  + ".uv-ok{fill:#54aeff;background:#54aeff}.uv-bad{fill:#cf222e;background:#cf222e}.uv-mid{fill:#d4a72c;background:#d4a72c}.uv-good{fill:#2da44e;background:#2da44e}.uv-mute{fill:#8c959f}.uv-c1{fill:#0969da;background:#0969da}.uv-c2{fill:#8bc4ff;background:#8bc4ff}.uv-c3{fill:#8250df;background:#8250df}.uv-c4{fill:#2da44e;background:#2da44e}.uv-c5{fill:#d4a72c;background:#d4a72c}.uv-c6{fill:#8c959f;background:#8c959f}"
  + ".uv-key{font-weight:normal;font-size:12px;color:#656d76;margin-left:.6rem}.uv-key i,.uv-legend i{display:inline-block;width:10px;height:10px;margin:0 .25rem 0 .5rem;border-radius:2px}.uv-legend{font-size:13px}.uv-legend span{white-space:nowrap}.uv-small{font-size:12px;margin:.2rem 0 .4rem}"
  + ".uv-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:1.2rem}.uv-bars{display:flex;flex-direction:column;gap:.3rem}.uv-row{display:grid;grid-template-columns:minmax(90px,38%) 1fr auto;gap:.5rem;align-items:center;font-size:13px}.uv-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.uv-track{width:100%;height:14px;background:#f6f8fa;border-radius:3px}.uv-num{white-space:nowrap;text-align:right}"
  + ".uv-share{width:100%;height:22px;border-radius:4px}.uv-t td,.uv-t th{font-size:13px}.uv-slow li{margin:.2rem 0}.uv-det{margin-top:1rem}.uv-det summary{cursor:pointer;font-weight:600}.uv-det table{margin-bottom:.8rem}"
  + ".uv-part{opacity:.45}.uv-line{fill:none;stroke:#8250df;stroke-width:2;stroke-linejoin:round}.uv-key i.uv-lk{height:3px;background:#8250df;vertical-align:middle}.uv-tip{min-height:1.2em;font-size:13px;margin:.2rem 0}.uv-tip:empty{display:none}[data-tip]{cursor:pointer}"
  + "@media (max-width:600px){.uv-kinds thead{display:none}.uv-kinds tr{display:block;border-bottom:1px solid #d0d7de;padding:.3rem 0}.uv-kinds td{display:block;border:0;padding:.1rem 0}.uv-row{grid-template-columns:1fr auto}.uv-row .uv-track{grid-column:1/3;grid-row:2}.uv-v{font-size:1.3rem}.uv-det{overflow-x:auto}}";
