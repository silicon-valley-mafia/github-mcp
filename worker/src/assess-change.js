// assessChange(): ONE shared change assessment for every admin save (admin rebuild Phase 2, 2026-12-16).
// Spec: agent-webchat-logs handoff/agents/gaAA01/2026-12-16-assesschange-spec.md (sections 1-5, test table section 7).
//
//   assessChange(kind, before, after, ctx) -> { level, items: [{ field, text, why, level }] }
//   level: "none" | "info" | "warn" | "danger" (the highest item level; "none" when items is empty)
//
// It only DESCRIBES a change. It never validates and never refuses: a value the server would answer 400 for gives no
// item for that field, and no level asks for a password, a typed word or a hold.
//
// PURITY RULES (the text of this function is also pasted into the admin page with .toString()):
//   * one function declaration; every helper is a const INSIDE it; nothing from outside is used;
//   * no clock, no random numbers, no network, no logging: time comes only from ctx.now (ms or an ISO string);
//   * never throws (missing before / after / ctx count as {});
//   * the text holds no closing script tag and no HTML comment opener; plain ES2020.
//
// This pass: connection.save, connection.preset, connection.reset, fullapp.policy, fullapp.switch, timer and the
// unknown-kind rule. The other kinds of the spec are known names that answer "none" until a later pass.
export function assessChange(kind, before, after, ctx) {
  const RANK = { none: 0, info: 1, warn: 2, danger: 3 };
  const RISK_TEXT = { 1: "harmless read", 2: "sensitive read", 3: "normal write", 4: "destructive / security write", 5: "critical / account-wide" };
  // kinds of spec sections 4.2, 4.3, 4.5 and 5.2 - 5.11: later pass (they answer "none" for now)
  const LATER = ["preset.save", "preset.delete", "connection.restore", "connection.dismiss_restore", "bulk", "backup.restore", "backup.delete", "backup.save",
    "import_profiles", "fullapp.run", "login.mode", "repos.setting", "runner.settings", "listed.tools", "stop", "stop.resume", "codeguard", "handover", "server.settings"];
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const obj = (v) => (isObj(v) ? v : {});
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const mk = (field, level, text, why) => ({ field, text, why, level });
  const done = (items) => {
    let level = "none";
    for (const it of items) if (RANK[it.level] > RANK[level]) level = it.level;
    return { level, items };
  };
  try {
    const c = obj(ctx);
    const k = typeof kind === "string" ? kind : "";
    const tiers = Array.isArray(c.tiers) && c.tiers.length ? c.tiers.map((t) => String(t)) : ["read-only", "read-write", "full"];
    const defTi = typeof c.defaultTier === "string" && tiers.indexOf(c.defaultTier) >= 0 ? tiers.indexOf(c.defaultTier) : 0;
    // A point in time, read the way the Worker reads a stored expires_at. profiles.js keeps the text as it came
    // ("expires_at: p.expires_at || null") and checkCall does "Date.parse(p.expires_at) > now". The Worker's own time
    // zone is UTC, so there a date-time WITHOUT a zone means UTC. A browser would read the same text in the admin's
    // zone, so a zone-less text is read as UTC here by hand (review R7); the page and the Worker then agree.
    // Whether a text is a date at all is asked of Date.parse, exactly like admin.js does before it answers 400.
    // Nothing here reads the local zone of the page for a text the parser accepts with a zone word: a zone-less ISO
    // date-time gets "Z", any other zone-less spelling ("Mar 08 2026 02:30") is parsed again with " UTC" behind it,
    // which is what the Worker (UTC) makes of it. Local wall-clock parts are never read back for those, because an
    // hour that a summer-time change skips (02:30 on 2026-03-08 in New York) comes back as another hour (re-review 5).
    const when = (v) => {
      const s = String(v);
      const ms = Date.parse(s);
      if (!Number.isFinite(ms)) return NaN;
      const t = s.trim().replace(/\s*\([^)]*\)\s*$/, "");
      if (/^([+-]\d{6}|\d{4})-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(:\d{2}([.,]\d+)?)?$/.test(t)) { // ISO date-time, no zone
        const u = Date.parse(t.replace(" ", "T") + "Z");
        if (Number.isFinite(u)) return u;
      }
      if (/^([+-]\d{6}|\d{4})(-\d{2}(-\d{2})?)?$/.test(t)) return ms; // ISO date only: UTC everywhere
      if (/(Z|GMT|UTC?|[ECMP][SD]T)$/i.test(t) || /(\d:\d\d(:\d\d(\.\d+)?)?\s*([ap]m)?|GMT|UTC?)\s*[+-]\d{1,2}(:?\d{2})?$/i.test(t)) return ms; // names its zone
      // any other spelling without a zone ("Dec 16 2026 10:00"): the same text with the zone UTC named
      const u = Date.parse(t + " UTC");
      if (Number.isFinite(u)) return u;
      // last resort (a parser that refuses the added word): the wall-clock parts of the local reading, taken as UTC;
      // right everywhere except inside an hour that a summer-time change skips
      const d = new Date(ms);
      return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
    };
    const nowMs = typeof c.now === "number" ? c.now : c.now === null || c.now === undefined || c.now === "" ? NaN : when(c.now);
    const now = Number.isFinite(nowMs) ? nowMs : null;

    // ---------- section 2: normalising (ports of the server parsers) ----------
    // repos, write_branches, deny_paths, api_rules, allow_tools, deny_tools: exactly profiles.js normalizeProfile
    //   const list = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).map((x) => String(x).trim()).filter(Boolean);
    // Text is split on commas ONLY (review R3): "a\nb" is ONE stored pattern, and that is what gets assessed.
    // Doubles are dropped here (they change nothing for a matcher); the order stays.
    const uniq = (l) => Array.from(new Set(l));
    const list = (v) => uniq((Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).map((x) => String(x).trim()).filter(Boolean));
    const words = (v) => (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
    const lower = (v) => words(v).map((x) => x.toLowerCase());
    // entries of y that x has not, by spelling; a Set, so two long lists are not compared entry by entry (review R9)
    const plus = (x, y) => { const s = new Set(x); return y.filter((v) => !s.has(v)); };
    const same = (x, y) => x.length === y.length && !plus(x, y).length;
    // ---------- pattern matching, as enforced ----------
    // profiles.js: export function glob(pattern, value) {
    //   const re = new RegExp("^" + String(pattern).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "is");
    // Only * is special, letter case does not count, and * also matches "/".
    const globRe = (p) => {
      if (p.length > 200 || p.split("*").length > 8) return null; // too long / too many stars to try: counts as "covers nothing"
      try { return new RegExp("^" + p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "is"); } catch (e) { return null; }
    };
    // Pattern p covers pattern q (everything q matches, p matches too) when p, used as a glob, matches the TEXT of q:
    // a star of q can only fall inside a star of p. Without a proof the answer is false, which leads to a warning.
    const coverer = (pats) => {
      const res = pats.map(globRe).filter(Boolean);
      return (q) => q.length <= 200 && res.some((re) => re.test(q));
    };
    // entries of y that x has not AND that no entry of x covers: the patterns that can match something new.
    // The pattern test is skipped for very large lists (then every new spelling counts as new): bounded work (R9).
    const fresh = (x, y) => {
      const cand = plus(x, y);
      if (!cand.length || !x.length || cand.length * x.length > 20000) return cand;
      const cov = coverer(x);
      return cand.filter((q) => !cov(q));
    };
    const allStar = (s) => /^\*+$/.test(s);
    // A list is "empty", "all" (an entry that matches every name) or "some". "empty" and "all" are NOT the same thing
    // (review R1): checkCall tests the list's PRESENCE too. profiles.js checkCall:
    //   if (p.repos.length && (api.graphql || (api.scope === "global" && api.write))) return no("repo_not_allowed", ...
    //   if (p.repos.length && /^\/(repositories|gists|notifications)(\/|$)/i.test(api.path)) return no("repo_not_allowed", ...
    //   if (effect !== "read" && p.write_branches.length) return no("branch_not_allowed", ... a github_api write ...
    //   if (ghc && effect !== "read" && p.write_branches.length) return no("branch_not_allowed", ... a gh_run write ...
    //   if (tool === "merge_pull_request" || tool === "enable_pull_request_auto_merge") return no("branch_not_allowed", ...
    // and checkFullApp: if (p.repos.length && !/^\/repos\/[^/]+\/[^/]+(\/|$)/.test(req.path)) return no("repo_not_allowed", ...
    // repos are matched as "owner/repo" (anyGlob(p.repos, full)): "*" and "*/*" match every one, "*/*/*" matches none.
    const repoState = (l) => (!l.length ? "empty" : l.some((s) => /^\*+(\/\*+)?$/.test(s)) ? "all" : "some");
    // branch names may hold "/" (anyGlob(p.write_branches, b)): only a pattern of stars matches every one; "*/*" misses main.
    const branchState = (l) => (!l.length ? "empty" : l.some(allStar) ? "all" : "some");
    // api_rules: "METHOD path-glob". profiles.js apiRuleMatches:
    //   const m = /^\s*(\S+)\s+(\S.*?)\s*$/.exec(String(r)); if (!m) return false; return glob(m[1], call.method) && glob(m[2], call.path);
    // call.path is "/..." for REST, but for GraphQL parseApiCall gives { method: "GRAPHQL", path: write ? "mutation" : "query" }:
    // "* /*" does NOT reach GraphQL, only a path of stars does. A rule that does not parse matches nothing.
    const apiParse = (l) => {
      const out = [];
      for (const r of l) {
        const m = /^\s*(\S+)\s+(\S.*?)\s*$/.exec(r);
        if (m) out.push({ m: m[1], p: m[2], text: r });
      }
      return out;
    };
    // The presence of the list is tested once only: "if (p.api_rules.length && !apiRuleMatches(p.api_rules, api))".
    // So here a rule "* *" really is the same as an empty list.
    const apiState = (l) => (!l.length ? "empty" : apiParse(l).some((r) => allStar(r.m) && allStar(r.p)) ? "all" : "some");
    // rules of y that can allow a call no rule of x allows (method and path both covered = nothing new)
    const apiFresh = (x, y) => {
      const cand = apiParse(plus(x, y));
      const old = apiParse(x);
      if (!cand.length || !old.length || cand.length * old.length > 20000) return cand.map((r) => r.text);
      const olds = old.map((r) => ({ m: globRe(r.m), p: globRe(r.p) })).filter((r) => r.m && r.p);
      return cand.filter((q) => !(q.m.length <= 200 && q.p.length <= 200 && olds.some((r) => r.m.test(q.m) && r.p.test(q.p)))).map((r) => r.text);
    };
    // oauth_idle_days -> 0 (never), 1..3650, undefined = invalid; missing / "" / default = 30
    const parseIdle = (v) => {
      if (v === null || v === undefined) return 30;
      const s = String(v).trim().toLowerCase();
      if (s === "" || s === "default") return 30;
      if (s === "off" || s === "never" || s === "0" || v === false) return 0;
      if (!/^\d+$/.test(s)) return undefined;
      const n = Number(s);
      return n >= 1 && n <= 3650 ? n : undefined;
    };
    // workflow_writes -> { k: "off" | "on" | "list", inc, exc }; undefined = invalid
    const parseWW = (v) => {
      const mkW = (kk, inc, exc) => ({ k: kk, inc, exc });
      if (v === null || v === undefined || v === false) return mkW("off", [], []);
      if (v === true) return mkW("on", [], []);
      const items = words(v);
      if (!items.length) return mkW("off", [], []);
      if (items.length === 1 && /^(off|no|false|none)$/i.test(items[0])) return mkW("off", [], []);
      if (items.length > 100) return undefined;
      const inc = [], exc = [];
      let all = false;
      for (const raw of items) {
        if (/^(on|yes|true|all|\*|\*\/\*)$/i.test(raw)) { all = true; continue; }
        const x = raw.replace(/^[!-]\s*/, "");
        if (!/^[A-Za-z0-9_.*-]+\/[A-Za-z0-9_.*-]+$/.test(x) || x.includes("..")) return undefined;
        if (x !== raw) exc.push(x); else inc.push(x);
      }
      if (!inc.length && !exc.length) return mkW("on", [], []);
      if (all && inc.length) return undefined; // "on" + an inclusion is contradictory
      return mkW("list", uniq(inc), uniq(exc));
    };
    const wwSame = (x, y) => x.k === y.k && same(x.inc, y.inc) && same(x.exc, y.exc);
    // wider = a repository may get workflow writes that could not before. Judged by what is enforced, not by
    // spelling (review R4). profiles.js workflowsAllowedFor:
    //   if (w === "on") return true; ...
    //   return repos.length > 0 && repos.every((r) => !r.includes("*") && (!include.length || anyGlob(include, r)) && !anyGlob(exclude, r));
    // (anyGlob = the glob above: letter case does not count.) NOT wider only when both hold:
    //   1. every new inclusion is covered by an old one (no old inclusion = every repository was included already);
    //   2. every old exclusion is still covered by a new one, or cannot meet any new inclusion.
    const wwWider = (x, y) => {
      if (y.k === "off" || x.k === "on") return false;
      if (x.k === "off") return true;
      if (x.inc.length && (!y.inc.length || fresh(x.inc, y.inc).length)) return true;
      const lost = fresh(y.exc, x.exc); // old exclusions no new exclusion covers
      if (!lost.length) return false;
      if (!y.inc.length || lost.length * y.inc.length > 20000) return true;
      // an old exclusion e and a new inclusion i surely never meet when one has no star and the other does not match it
      const apart = (e, i) => {
        const es = e.includes("*"), si = i.includes("*");
        if (es && si) return false;
        if (e.length > 200 || i.length > 200) return false; // too long to try: they may meet (never silent)
        const re = globRe(es ? e : i);
        return !!re && !re.test(es ? i : e);
      };
      return lost.some((e) => !y.inc.every((i) => apart(e, i)));
    };
    const wwScope = (w) => (w.k === "on" ? "every repository" : !w.inc.length ? "all except " + w.exc.join(", ") : w.inc.join(", "));
    const wwText = (w) => (w.k !== "list" ? w.k : (w.inc.length ? w.inc : ["on"]).concat(w.exc.map((x) => "!" + x)).join(", "));
    const tokName = (x) => /^(?:[a-z0-9][a-z0-9_-]{0,31}(?::(?:\*|[a-z0-9][a-z0-9-]{0,38}))?|app:(?:\*|[a-z0-9][a-z0-9-]{0,38})|@[a-z0-9][a-z0-9_-]{0,31})$/.test(x);
    // extra_tokens -> "default" | "all" | "none" | sorted names; undefined = invalid
    const parseET = (v) => {
      if (v === null || v === undefined || v === "") return "default";
      if (v === true) return "all";
      if (v === false) return "none";
      const items = lower(v);
      if (!items.length) return "default";
      if (items.length === 1 && ["default", "all", "none"].includes(items[0])) return items[0];
      if (items.length === 1 && ["*", "on", "yes"].includes(items[0])) return "all";
      if (items.length === 1 && ["-", "off", "no"].includes(items[0])) return "none";
      if (items.length > 20 || items.some((x) => !tokName(x))) return undefined;
      // What is stored is read again on every call (profiles.js profileFor -> normalizeProfile -> parseExtraTokens),
      // and "return [...new Set(items)]" can leave ONE word: "all, all" is stored as ["all"], which the next read
      // takes as the mode "all" (header "*"), not as a token named all. The value read back is assessed (re-review 2).
      const names = uniq(items);
      if (names.length === 1 && ["default", "all", "none"].includes(names[0])) return names[0];
      if (names.length === 1 && ["on", "yes"].includes(names[0])) return "all";
      if (names.length === 1 && ["off", "no"].includes(names[0])) return "none";
      return names.sort();
    };
    // token_access -> "default" | names (main / reserve aliases mapped); undefined = invalid
    const parseTA = (v) => {
      if (v === null || v === undefined || v === "" || v === true) return "default";
      const items = lower(v);
      if (!items.length) return "default";
      if (items.length === 1 && ["default", "all", "*", "on"].includes(items[0])) return "default";
      if (items.length > 22) return undefined;
      const out = [];
      for (const x of items) {
        const n = ["main", "mine", "me", "pat", "user", "primary"].includes(x) ? "main" : ["reserve", "app", "bot"].includes(x) ? "reserve" : x;
        if (["default", "all", "*", "on", "none", "-", "off"].includes(n)) return undefined;
        if (!tokName(n)) return undefined;
        out.push(n);
      }
      return uniq(out);
    };
    // token_choice -> "auto" | "user" | "reserve"; undefined = invalid
    const parseTC = (v) => {
      if (v === null || v === undefined) return "auto";
      const s = String(v).trim().toLowerCase();
      if (s === "" || s === "auto" || s === "default") return "auto";
      if (s === "user" || s === "pat" || s === "me") return "user";
      if (s === "reserve" || s === "app" || s === "bot") return "reserve";
      return undefined;
    };
    // full_app -> "off" | { r, allow, deny, tokens }; undefined = invalid
    const patOk = (q) => /^(perm:[a-z0-9_]{1,80}|kind:[ROUEAG]|cat:[a-z0-9-]{1,60}|[a-z0-9*\/-]{1,120})$/.test(q);
    const patNorm = (p) => (p.startsWith("kind:") ? "kind:" + p.slice(5).toUpperCase() : p.toLowerCase());
    const patList = (v) => {
      if (v === undefined || v === null) return [];
      const arr = words(v).map(patNorm);
      if (arr.length > 100 || arr.some((p) => !patOk(p))) return undefined;
      return uniq(arr);
    };
    const parseFA = (v) => {
      if (v === null || v === undefined || v === "" || v === false) return "off";
      if (isObj(v)) {
        const r = Number(v.max_risk);
        if (!Number.isInteger(r) || r < 1 || r > 5) return undefined;
        const allow = patList(v.allow), deny = patList(v.deny);
        if (allow === undefined || deny === undefined) return undefined;
        return { r, allow, deny, tokens: v.tokens === true };
      }
      const items = String(v).trim().split(/[\s,]+/).filter(Boolean);
      if (!items.length || (items.length === 1 && /^(off|no|none|-)$/i.test(items[0]))) return "off";
      let max = null, tokens = false;
      const allow = [], deny = [];
      for (const raw of items) {
        if (/^tokens$/i.test(raw)) { tokens = true; continue; }
        if (/^(on|yes|all)$/i.test(raw) && max === null) { max = 5; continue; }
        if (/^[1-5]$/.test(raw) && max === null) { max = Number(raw); continue; }
        if (/^risk[:=]?[1-5]$/i.test(raw) && max === null) { max = Number(raw.slice(-1)); continue; }
        if (/^\d+$/.test(raw)) return undefined; // a level other than 1-5, or a second level
        const neg = raw.startsWith("-") || raw.startsWith("!");
        const q = patNorm(raw.replace(/^[-+!]/, ""));
        if (!patOk(q)) return undefined;
        (neg ? deny : allow).push(q);
      }
      if (allow.length > 100 || deny.length > 100) return undefined;
      return { r: max === null ? 1 : max, allow: uniq(allow), deny: uniq(deny), tokens };
    };
    const onOff = (v) => v === true || v === 1 || ["true", "on", "yes", "1"].includes(String(v === null || v === undefined ? "" : v).trim().toLowerCase());
    // One profile in normal form. fb = the normal form to fall back on for a value the server would refuse (the
    // save then fails there, so that field gives no item); without fb the default is used. A missing key = default;
    // only the tier falls back to the tier before.
    const norm = (raw, fb) => {
      const p = obj(raw);
      const n = {};
      const or = (v, key, dflt) => (v !== undefined ? v : fb ? fb[key] : dflt);
      const ti = typeof p.tier === "string" ? tiers.indexOf(p.tier) : -1;
      n.ti = ti >= 0 ? ti : fb ? fb.ti : defTi;
      n.tier = tiers[n.ti];
      n.enabled = !(p.enabled === false || p.enabled === 0 || String(p.enabled).toLowerCase() === "false");
      // expires_at has three states: none, a date, or a STORED text that is no date (xBad; imports can leave one).
      // The last one is not "no end date": profiles.js checkCall refuses every call,
      //   if (p.expires_at && !(Date.parse(p.expires_at) > now)) return no("connection_expired", ...
      // because Date.parse gives NaN and NaN > now is false (re-review 1). In AFTER such a text is answered 400 by
      // the server (admin.js: "expires_at must be an ISO date or empty"), so the state before stays.
      n.x = null;
      n.xText = "";
      n.xBad = false;
      if (p.expires_at) {
        const ms = when(p.expires_at);
        if (Number.isFinite(ms)) { n.x = ms; n.xText = String(p.expires_at); }
        else if (fb) { n.x = fb.x; n.xText = fb.xText; n.xBad = fb.xBad; }
        else { n.xBad = true; n.xText = String(p.expires_at).slice(0, 60); }
      }
      n.repos = list(p.repos);
      n.write_branches = list(p.write_branches);
      n.deny_paths = list(p.deny_paths);
      // The stored list keeps doubles (normalizeProfile does not drop them) and profiles.js denyPathsHeader sends it
      // as it is. runner/deny-paths.mjs parseDenyPaths (MAX_ITEMS = 200, MAX_ITEM = 500) then fails CLOSED:
      //   if (!Array.isArray(list) || list.length > MAX_ITEMS || list.some((x) => typeof x !== "string" || x.length > MAX_ITEM)) return [DENY_ALL];
      // and deniedBy answers "every write refused". So the RAW count is a state of its own (re-review 3).
      const dpRaw = (Array.isArray(p.deny_paths) ? p.deny_paths : typeof p.deny_paths === "string" ? p.deny_paths.split(",") : []).map((x) => String(x).trim()).filter(Boolean);
      n.dpAll = dpRaw.length > 200 || dpRaw.some((x) => x.length > 500);
      n.api_rules = list(p.api_rules);
      n.allow_tools = list(p.allow_tools);
      n.deny_tools = list(p.deny_tools);
      const cpm = Number(p.calls_per_minute);
      n.cpm = Number.isFinite(cpm) && cpm > 0 ? cpm : null;
      n.idle = or(parseIdle(p.oauth_idle_days), "idle", 30);
      n.ww = or(parseWW(p.workflow_writes), "ww", { k: "off", inc: [], exc: [] });
      n.et = or(parseET(p.extra_tokens), "et", "default");
      n.tc = or(parseTC(p.token_choice), "tc", "auto");
      n.ta = or(parseTA(p.token_access), "ta", "default");
      n.fa = or(parseFA(p.full_app), "fa", "off");
      n.copy = onOff(p.copy_needs_workflows);
      const ls = String(p.listing || "").toLowerCase();
      n.listing = ["prefix", "full", "compact"].includes(ls) ? ls : "";
      return n;
    };
    // ---------- section 2.2: derived values ----------
    const writes = (n) => n.ti >= 1;
    const live = (n) => n.enabled && !n.xBad && (n.x === null || now === null || n.x > now);
    // extra-token reach: "all" or a list of names
    const reach = (n) => {
      if (Array.isArray(n.ta)) return n.ta.filter((x) => x !== "main" && x !== "reserve");
      if (Array.isArray(n.et)) return n.et;
      if (n.et === "all") return "all";
      if (n.et === "none") return [];
      return writes(n) ? "all" : [];
    };
    const setSame = (x, y) => (Array.isArray(x) && Array.isArray(y) ? same(x, y) : x === y);
    const faSame = (x, y) => (x === "off" || y === "off" ? x === y : x.r === y.r && x.tokens === y.tokens && same(x.allow, y.allow) && same(x.deny, y.deny));
    const equal = (a, b) => a.ti === b.ti && a.enabled === b.enabled && a.x === b.x && a.xBad === b.xBad && a.dpAll === b.dpAll && same(a.repos, b.repos) && same(a.write_branches, b.write_branches)
      && same(a.deny_paths, b.deny_paths) && same(a.api_rules, b.api_rules) && same(a.allow_tools, b.allow_tools) && same(a.deny_tools, b.deny_tools)
      && a.cpm === b.cpm && a.idle === b.idle && wwSame(a.ww, b.ww) && setSame(a.et, b.et) && a.tc === b.tc && setSame(a.ta, b.ta) && faSame(a.fa, b.fa)
      && a.copy === b.copy && a.listing === b.listing;

    // ---------- rules C37 - C44 (full_app), shared by connection.save and fullapp.policy ----------
    // What can RUN counts, not the configured ceiling alone (review R5). full-app.js policyProblem:
    //   if (c.risk > policy.max_risk) return `"${c.name}" is risk ${c.risk} ...
    //   const d = policy.deny.find((p) => patternMatches(p, c, true)); if (d) return ... deny pattern ...
    //   if (policy.allow.length && !policy.allow.some((p) => patternMatches(p, c))) return ... not in ... allow patterns
    // A deny pattern of stars matches every command name, so with it no command runs at any risk level.
    const faBlocked = (p) => p !== "off" && p.deny.some(allStar);
    const faTop = (p) => p !== "off" && p.r === 5 && !faBlocked(p); // risk-5 commands can really run
    // patterns of y that can match a command no pattern of x matches. perm: / kind: / cat: are compared by spelling
    // (patternMatches reads them as exact names, never as globs); a pattern of stars in x covers everything.
    const faFresh = (x, y) => {
      if (x.some(allStar)) return [];
      const named = (q) => /^(perm|kind|cat):/.test(q);
      const globs = new Set(fresh(x.filter((q) => !named(q)), y.filter((q) => !named(q))));
      const names = new Set(plus(x, y.filter(named)));
      return y.filter((q) => globs.has(q) || names.has(q));
    };
    const faItems = (fa, fb) => {
      const out = [];
      const F = "full_app";
      const aOn = fa !== "off", bOn = fb !== "off";
      const sameWhy = "The connection may run commands of the full-permission App up to that level.";
      const blockedWhy = "A deny pattern of stars matches every command, whatever the risk level.";
      const blocked = faBlocked(fb);
      if (faTop(fb) && !faTop(fa)) out.push(mk(F, "danger", "App commands up to risk 5: it can run critical, account-wide commands of the full-permission App (delete repositories, change organization / enterprise settings)", "Risk 5 is the top of the ladder.")); // C38
      if (!aOn && bOn && !faTop(fb)) out.push(mk(F, "warn", `App commands switched on, up to risk ${fb.r} (${RISK_TEXT[fb.r]})` + (blocked ? "; its deny pattern * blocks every command (find / schema still answer)" : ""), sameWhy)); // C37
      if (aOn && bOn) {
        if (fb.r > fa.r && blocked) out.push(mk(F, "info", `App commands risk ${fa.r} -> ${fb.r}: no command can run while the deny pattern * is set`, blockedWhy)); // C39b
        else if (fb.r > fa.r && fb.r < 5) out.push(mk(F, "warn", `App commands risk ${fa.r} -> ${fb.r} (${RISK_TEXT[fb.r]})`, sameWhy)); // C39
        const gone = faFresh(fb.deny, fa.deny);
        // at risk 5 a removed deny pattern can free critical commands: red (review R5)
        if (gone.length) out.push(mk(F, fb.r === 5 ? "danger" : "warn", `App commands: deny pattern(s) removed: ${gone.join(", ")}` + (fb.r === 5 ? " (at risk 5: critical commands may run again)" : ""), "Those commands are no longer blocked.")); // C40
        if (!blocked && fa.allow.length && !fb.allow.length) out.push(mk(F, "warn", "App commands: allow list removed (every command up to the risk level)", "An empty allow list means no command limit.")); // C41
        const added = !blocked && fa.allow.length && fb.allow.length ? faFresh(fa.allow, fb.allow) : [];
        if (added.length) out.push(mk(F, "warn", `App commands: allow pattern(s) added: ${added.join(", ")}`, "More commands match.")); // C42
      }
      if (bOn && fb.tokens && !(aOn && fa.tokens)) out.push(mk(F, "danger", "App commands may return credentials (tokens) in replies", "The word tokens lets replies carry live tokens.")); // C43
      if (out.length && c.fullAppOn === false) out.push(mk(F, "info", "App commands are OFF for the whole server: this does nothing until that switch is on", "Both the server switch and the connection level are needed.")); // C44
      return out;
    };

    // ---------- section 3: connection.save, a -> b (both in normal form), items in the order of the spec table ----------
    const saveItems = (a, b) => {
      const out = [];
      const add = (field, level, text, why) => out.push(mk(field, level, text, why));
      const wa = writes(a), wb = writes(b);
      // tier
      if (b.tier === "full" && a.tier !== "full") add("tier", "danger", "FULL level: it can delete branches, files and repositories, merge pull requests and dismiss security alerts", "The full level allows destructive actions."); // C01
      else if (b.ti > a.ti) add("tier", "warn", `Level ${a.tier} -> ${b.tier}: it can now change files, branches, issues and pull requests`, "A higher level allows write actions."); // C02
      // enabled
      let quiet = 0; // items that only say "it stops working" (C06, C09): they do not call for the closing note C46
      if (!a.enabled && b.enabled) {
        const more = (repoState(b.repos) !== "some" ? ", every repository" : "") + (wb && branchState(b.write_branches) !== "some" ? ", any branch" : "") + (wb && b.ww.k !== "off" ? ", workflow writes" : "");
        add("enabled", "warn", `Connection switched ON (level ${b.tier}${more})`, "A switched-off connection refuses every call; it works again from its next call."); // C05
      }
      if (a.enabled && !b.enabled) { add("enabled", "info", "Connection switched off: its next call is refused (a call already running finishes)", "The Worker reads the profile on each call."); quiet++; } // C06
      // expires_at
      const revived = now !== null && a.x !== null && a.x <= now && (b.x === null || b.x > now);
      // a stored end date that is no date refused every call; without it (or with a date that is not past) it works again
      if (a.xBad && !b.xBad && (b.x === null || now === null || b.x > now)) add("expires_at", "danger", `Blocked connection works again: its stored end date "${a.xText}" was not a date, so every call was refused` + (b.x !== null ? `; new end date ${b.xText}` : "; now it never expires"), "A stored end date that cannot be read counts as expired. The form shows it as empty, so a save of anything else clears it."); // C10x
      if (a.x !== null && b.x === null && !revived) add("expires_at", "warn", "End date removed: it never expires", "Without an end date the connection works until you switch it off."); // C07
      if (revived) add("expires_at", "warn", "Expired connection works again" + (b.x !== null ? ` until ${b.xText}` : ""), "It was refusing calls; the new date lifts that."); // C10
      if (a.x !== null && b.x !== null && b.x > a.x && !revived && !(now !== null && b.x <= now)) add("expires_at", "warn", `End date moved later: ${b.xText}`, "It keeps working for longer."); // C08
      if (now !== null && live(a) && b.x !== null && b.x <= now) { add("expires_at", "info", "End date is already past: its next call is refused", "An end date in the past switches it off at once."); quiet++; } // C09
      // repos (states "empty" / "all" / "some": see repoState)
      const rsa = repoState(a.repos), rsb = repoState(b.repos);
      const ra = rsa !== "some", rb = rsb !== "some";
      const rHow = rsb === "empty" ? "repo list empty" : "repo list: " + b.repos.filter((x) => /^\*+(\/\*+)?$/.test(x)).join(", ");
      const rWhy = rsb === "empty" ? "An empty repo list means no repository limit." : "That pattern matches every owner/repo. GraphQL and account-wide API calls stay refused while the list has an entry.";
      if (wb && rb && (!ra || !wa)) add("repos", "danger", `Can WRITE to EVERY repository the server reaches (${rHow})`, rWhy); // C11
      if (!wb && !ra && rb) add("repos", "warn", `Can READ every repository the server reaches (${rHow})`, rWhy); // C12
      // the list itself is gone (it matched everything already): what its presence refused is allowed again (R1)
      if (rsa === "all" && rsb === "empty" && !(wb && !wa)) add("repos", wb ? "danger" : "warn", "Repo list emptied (it was " + a.repos.join(", ") + "): GraphQL, account-wide API writes, gists / notifications / by-id paths and non-repository App commands are no longer refused", "While the repo list has any entry, calls that cannot be tied to one repository are refused."); // C11p
      const newRepos = !ra && !rb ? fresh(a.repos, b.repos) : [];
      if (newRepos.length) add("repos", "warn", `Repositories added: ${newRepos.join(", ")}`, "Each list entry is a repository (or pattern) it may use. An entry is listed unless an old entry surely covers it."); // C13
      // App commands see installations by OWNER, and only the first 200 distinct owner patterns of the repo list
      // travel to the runner (re-review 4). full-app.js ownersOfRepos:
      //   if (!Array.isArray(repos) || !repos.length) return null;
      //   return [...new Set(repos.map((r) => String(r).split("/")[0].toLowerCase()).filter(Boolean))].slice(0, 200);
      // runner/full-app-tool.mjs then lists and uses only accounts with accountVisible(ctx.owners, account). So the
      // ORDER of the list counts once it has more than 200 owners, and an owner can be new although its repository
      // entry is covered ("*a" covers "me/a", but the owner pattern "*a" does not match the account me).
      // Asked only while App commands can run: a level before and after, and the server switch not known to be off.
      if (a.fa !== "off" && b.fa !== "off" && c.fullAppOn !== false && a.repos.length && b.repos.length && !(rb && !ra)) {
        const owners = (l) => uniq(l.map((r) => r.split("/")[0].toLowerCase()).filter(Boolean)).slice(0, 200);
        const told = new Set(owners(newRepos)); // owners of entries that "Repositories added" names already
        const newOwners = fresh(owners(a.repos), owners(b.repos)).filter((o) => !told.has(o));
        if (newOwners.length) add("repos", "warn", `App commands: installations of ${newOwners.slice(0, 10).join(", ")}${newOwners.length > 10 ? ` and ${newOwners.length - 10} more owner(s)` : ""} become visible and usable`, "Only the first 200 distinct owners of the repo list are passed to App commands, in list order; these were not among them before."); // C13o
      }
      // write_branches (states: see branchState)
      const bsa = branchState(a.write_branches), bsb = branchState(b.write_branches);
      const ba = bsa !== "some", bb = bsb !== "some";
      const newBr = !ba && !bb ? fresh(a.write_branches, b.write_branches) : [];
      const brGone = bsa === "all" && bsb === "empty"; // the list matched every branch already, now it is gone (R1)
      if (wb && bb && (!ba || !wa)) add("write_branches", "danger", "Can write to ANY branch, including main (" + (bsb === "empty" ? "write branches empty" : "write branches: " + b.write_branches.filter(allStar).join(", ")) + ")",
        bsb === "empty" ? "An empty list means no branch limit; it also lifts the bans on merges, raw API writes and gh writes." : "That pattern matches every branch name. Merges, raw API writes and gh writes stay refused while the list has an entry."); // C14
      if (wb && wa && brGone) add("write_branches", "danger", "Write-branch list emptied (it was " + a.write_branches.join(", ") + "): merges, raw API writes, gh writes, tag pushes and writes that name no branch are no longer refused", "While the list has any entry, writes that cannot be tied to one branch are refused."); // C14p
      if (wb && newBr.length) add("write_branches", "warn", `Write branches added: ${newBr.join(", ")}`, "It may write to more branches."); // C15
      if (!wb && ((!ba && bb) || newBr.length || brGone)) add("write_branches", "info", "Write branches changed: no effect while the level is read-only", "A read-only connection cannot write to any branch."); // C16
      // deny_paths (by spelling: the runner checks these paths too, so no pattern reasoning here)
      const gonePaths = plus(b.deny_paths, a.deny_paths);
      if (gonePaths.length) add("deny_paths", wb ? "warn" : "info", `Protected paths removed: ${gonePaths.join(", ")}` + (b.deny_paths.length ? "" : "; git_push is allowed again"), "It may now change those files. git_push is refused while any protected path is set."); // C17
      // more than 200 stored entries (doubles count) or an entry over 500 characters: the runner refused EVERY write
      if (a.dpAll && !b.dpAll) add("deny_paths", wb ? "warn" : "info", "Protected paths: the list is back under the runner's limit (200 entries, 500 characters each), so the runner no longer refuses every write" + (wb ? "" : " (no effect while the level is read-only)"), "Over that limit the runner cannot read the list and refuses every write; doubles count toward the 200."); // C17a
      if (!a.dpAll && b.dpAll) add("deny_paths", "info", "Protected paths: over the runner's limit (200 entries, 500 characters each); the runner will refuse every write of this connection", "Over that limit the runner cannot read the list and fails closed. Doubles count toward the 200."); // C17b
      // api_rules (states: see apiState; "* *" and an empty list are enforced alike)
      const asa = apiState(a.api_rules), asb = apiState(b.api_rules);
      if (asa === "some" && asb !== "some") add("api_rules", wb ? "danger" : "warn", "Raw REST / GraphQL calls no longer limited (" + (asb === "empty" ? "API rules empty" : "API rule " + apiParse(b.api_rules).filter((r) => allStar(r.m) && allStar(r.p)).map((r) => r.text).join(", ")) + ")", "Without API rules github_api may call any path its level allows."); // C18
      const newApi = asa === "some" && asb === "some" ? apiFresh(a.api_rules, b.api_rules) : [];
      if (newApi.length) add("api_rules", "warn", `API rules added: ${newApi.join(", ")}`, "More raw API calls are allowed."); // C19
      // allow_tools
      if (a.allow_tools.length && !b.allow_tools.length) add("allow_tools", "warn", "Tool allow-list removed: every tool its level permits", "An empty allow-list means no tool limit."); // C20
      const newTools = a.allow_tools.length && b.allow_tools.length ? fresh(a.allow_tools, b.allow_tools) : []; // anyGlob(p.allow_tools, tool)
      if (newTools.length) add("allow_tools", "warn", `Tools added to the allow-list: ${newTools.join(", ")}`, "It may see and call more tools."); // C21
      // deny_tools
      const goneTools = fresh(b.deny_tools, a.deny_tools); // anyGlob(p.deny_tools, tool): a removed entry that a kept one covers frees nothing
      if (goneTools.length) add("deny_tools", "warn", `Tools no longer blocked: ${goneTools.join(", ")}`, "Those tools are callable again."); // C22
      // calls_per_minute
      if (a.cpm !== null && (b.cpm === null || b.cpm > a.cpm)) add("calls_per_minute", "warn", `Rate limit ${a.cpm} -> ${b.cpm === null ? "no limit" : b.cpm} calls/min`, "It may make more calls per minute."); // C23
      // oauth_idle_days (skipped when the connection is known not to be an OAuth sign-in)
      if (c.oauth !== false) {
        if (a.idle !== 0 && b.idle === 0) add("oauth_idle_days", "warn", "Sign-in idle limit off: an unused sign-in never ends by itself", "Normally a sign-in ends after 30 unused days."); // C24
        if (a.idle !== 0 && b.idle !== 0 && b.idle > a.idle) add("oauth_idle_days", "info", `Sign-in idle limit ${a.idle} -> ${b.idle} days`, "An unused sign-in stays valid longer."); // C25
      }
      // workflow_writes
      const wider = wwWider(a.ww, b.ww);
      if (wb && wider) add("workflow_writes", "danger", `Workflow-file writes ON (${wwScope(b.ww)}): it can change GitHub Actions workflows, which run with the repository's secrets`, "Workflow files run code with the repository's secrets."); // C26
      if (!wa && wb && b.ww.k !== "off" && !wider) add("workflow_writes", "danger", "Workflow-file writes become active (already ON; the level now allows writes)", "The setting was there but could not be used at read-only."); // C03
      if (!wb && wider) add("workflow_writes", "info", `Workflow-file writes set to ${wwText(b.ww)}: no effect while the level is read-only`, "A read-only connection cannot write files."); // C26r
      if (a.ww.k === "on" && b.ww.k !== "on" && (b.copy || b.fa !== "off")) add("workflow_writes", "info", "Workflow writes no longer ON everywhere: forks / template copies and App GraphQL mutations will be refused", "Those calls need workflow writes ON for every repository."); // C27
      // copy_needs_workflows
      if (a.copy && !b.copy) add("copy_needs_workflows", "warn", "Forks, template copies and fork syncs are allowed again without workflow writes", "Copies bring in another repository's files, workflow files included."); // C28
      // token reach: filed once, under the field that changed (token_access, then extra_tokens, then tier)
      const xa = reach(a), xb = reach(b);
      const taCh = !setSame(a.ta, b.ta), etCh = !setSame(a.et, b.et);
      const taA = Array.isArray(a.ta), taB = Array.isArray(b.ta);
      const taWide = taA && (!taB || plus(a.ta, b.ta).length > 0); // C33 / C34 will say it
      const reachSame = setSame(xa, xb);
      const tokField = taCh ? "token_access" : etCh ? "extra_tokens" : "tier";
      const tokWhy = "Extra tokens reach repositories of other accounts.";
      if (!taWide && xb === "all" && xa !== "all") add(tokField, "warn", "May use EVERY extra token (other accounts' tokens too)", tokWhy); // C29
      if (!taWide && Array.isArray(xa) && Array.isArray(xb) && plus(xa, xb).length) add(tokField, "warn", `May use extra token(s): ${plus(xa, xb).join(", ")}`, tokWhy); // C30
      // "all" -> names is NOT a plain narrowing (review R2). profiles.js extraTokensHeader sends "*" or the names, and
      // runner/extra-tokens.mjs accessOf honours the class of a token only under "*":
      //   if (a === "*") { if (r.use === "off") return { problem: ... only for connections that name it ... }; level = r.use === "read" ? "read" : "full"; }
      //   else { ... if (!l.includes(r.name) && ...) return { problem: ... }; level = "full"; }
      //   if (readOnlyNow()) level = "read";
      // A NAMED token is usable even when its class is "only listed", and at full level even when its class is read-only.
      // The classes are not known here, so this always warns.
      if (!taWide && xa === "all" && Array.isArray(xb) && xb.length) add(tokField, "warn", `Extra token(s) now named: ${xb.join(", ")}: a named token is used even if its class is "only listed"` + (wb ? ", and with write access even if its class is read-only" : " (read access)"), "Under \"all\" each token keeps its class (off / read-only); a named token does not."); // C30n
      if (a.et === "default" && b.et === "all" && reachSame && !taB) add("extra_tokens", "info", "Extra tokens stay allowed even if the level is lowered to read-only", "\"default\" means none for read-only; \"all\" does not."); // C31
      if (etCh && taB && reachSame) add("extra_tokens", "info", "Extra tokens setting has no effect while \"GitHub tokens it may use\" is a list", "The token list decides alone."); // C32
      if (taA && !taB) add("token_access", "warn", `GitHub tokens: ${a.ta.join(", ")} -> all (default)`, "The allow-list is gone: main token, reserve and extra tokens per the extra-tokens setting."); // C33
      if (taA && taB && plus(a.ta, b.ta).length) add("token_access", "warn", `GitHub tokens added: ${plus(a.ta, b.ta).join(", ")}`, "It may act with more of the server's tokens."); // C34
      // token_choice
      if (a.tc !== "auto" && b.tc === "auto") add("token_choice", "warn", `GitHub identity no longer pinned (${a.tc} -> auto): the caller can choose`, "With auto the caller's token argument decides."); // C35
      if (a.tc === "reserve" && b.tc === "user") add("token_choice", "warn", "GitHub identity reserve -> user: it always acts with your own token", "Your own token reaches everything your account can."); // C36
      // review R6: the other way is not surely narrower. runner/token-choice.mjs resolveChoice returns { choice: p } for a
      // pinned connection: every call then runs as the reserve (a GitHub App installation or RESERVE_PAT), whose
      // repositories and permissions are its own and need not lie inside those of the owner token.
      if (a.tc === "user" && b.tc === "reserve") add("token_choice", "warn", "GitHub identity user -> reserve: it always acts as the reserve app / token", "The reserve has its own repositories and permissions; they may reach what your own token does not."); // C36r
      // full_app (C38, C37, C39 - C44)
      for (const it of faItems(a.fa, b.fa)) out.push(it);
      // listing
      if (a.listing !== b.listing) add("listing", "info", `Tool list style ${a.listing || "server default"} -> ${b.listing || "server default"}: the agent sees it when it next loads its tools`, "Only the shape of the tool list changes, not what is allowed."); // C45
      // closing note
      if (out.length > quiet && !live(b)) add("enabled", "info", "This connection is off or expired: nothing changes for it until it is on", "The settings above bite as soon as it is switched on."); // C46
      return out;
    };

    // ---------- kinds ----------
    if (k === "connection.save" || k === "connection.preset") {
      // connection.preset: the same answer as the save would give (the page shows it inline, never as a pop-up)
      const a = norm(before, null);
      return done(saveItems(a, norm(after, a)));
    }
    if (k === "connection.reset") {
      // after is ignored: a reset row gets the server default (ctx.defaultTier, everything else default)
      const a = norm(before, null);
      const b = norm({ tier: tiers[defTi] }, null);
      if (equal(a, b)) return done([mk("reset", "info", "Already on the server default: a reset changes nothing", "The stored settings equal the server default.")]); // R2
      return done([mk("reset", "warn", `Reset: its stored settings are removed and it gets the server default (level ${b.tier}); earlier versions stay in its history`, "A reset row has no limits of its own.")].concat(saveItems(a, b))); // R1
    }
    if (k === "fullapp.policy") {
      // before / after: a profile (its full_app key is read) or the policy itself (text, or { max_risk, allow, deny, tokens })
      const pol = (v) => (isObj(v) ? (has(v, "full_app") ? v.full_app : has(v, "max_risk") ? v : undefined) : v);
      const fa0 = parseFA(pol(before));
      const fa = fa0 === undefined ? "off" : fa0;
      const fb0 = parseFA(pol(after));
      return done(faItems(fa, fb0 === undefined ? fa : fb0));
    }
    if (k === "fullapp.switch") {
      const a = obj(before), b = obj(after);
      const aOn = a.on === true;
      const bOn = b.on === undefined ? aOn : b.on === true;
      const appA = typeof a.app === "string" ? a.app : "";
      const appB = b.app === undefined ? appA : String(b.app || "");
      const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
      const n = num(c.policies), r5 = num(c.risk5) || 0;
      const out = [];
      const arm = "The switch arms every connection that has an App commands level.";
      const who = n === null ? "every connection that has an App commands level" : `${n} connection(s)`;
      if (!aOn && bOn) {
        if (r5 > 0) out.push(mk("on", "danger", `App commands ON for the whole server: ${who} can run full-permission App commands, ${r5} of them up to risk 5 or with credentials`, arm)); // F1
        else if (n === 0) out.push(mk("on", "info", "App commands ON, but no connection has an App commands level yet", "Nothing can run until a connection gets a level.")); // F3
        else out.push(mk("on", "warn", `App commands ON for the whole server: ${who} can run full-permission App commands within ${n === null ? "that" : "their"} level`, arm)); // F2
      }
      if (aOn && !bOn) out.push(mk("on", "info", "App commands OFF: refused for every connection from its next call", "The switch is read on each call; the tool list follows within 60 s.")); // F4
      if (bOn && appA && appB && appB !== appA) out.push(mk("app", "warn", `App commands now use the App ${appB} (was ${appA}): its permissions and installations apply`, "Every command runs with the chosen App.")); // F5
      if ((bOn || b.app !== undefined) && appB && (c.appUse === "full" || c.appUse === "read")) out.push(mk("app", "warn", `"${appB}" has class "${c.appUse}": every connection on "default" also gets its token for ordinary tools`, "An App whose class is not off is also given to every connection on default.")); // F6
      return done(out);
    }
    if (k === "timer") {
      const a = obj(before), b = obj(after);
      if (!has(b, "minutes")) return done([]); // the server answers 400: no item
      const mv = b.minutes;
      if (mv === null || mv === undefined || mv === "" || Number(mv) === 0) {
        if (!a.expires_at) return done([]); // TM0: there was no timer
        return done([mk("timer", "warn", "Auto-off timer removed: the admin page stays on until you switch it off (workflow admin-disable)", "Without the timer the login page stays reachable.")]); // TM1
      }
      const m = Number(mv);
      if (!Number.isFinite(m) || m < 1 || m > 525600) return done([]); // the server answers 400: no item
      if (m > 1440) return done([mk("timer", "warn", `The admin page stays on for ${Math.round(m / 144) / 10} day(s)`, "A long timer keeps the login page reachable.")]); // TM2
      if (m <= 5) return done([mk("timer", "info", `The admin page switches off in ${m} minute(s); you are logged out then`, "The auto-off timer ends every admin session when it runs out.")]); // TM3
      return done([]); // TM0
    }
    if (LATER.includes(k) || k.startsWith("tokens.")) return { level: "none", items: [] }; // later pass
    return done([mk("kind", "warn", "Unknown change type: check it yourself before saving", "The page asked about a change this version does not know.")]);
  } catch (e) {
    // never throws: an input that cannot even be read is answered like a change that could not be checked
    return { level: "warn", items: [mk("change", "warn", "This change could not be checked: check it yourself before saving", "The values of this change could not be read.")] };
  }
}
