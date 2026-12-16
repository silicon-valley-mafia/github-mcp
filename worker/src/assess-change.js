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
    const nowMs = typeof c.now === "number" ? c.now : c.now === null || c.now === undefined || c.now === "" ? NaN : Date.parse(String(c.now));
    const now = Number.isFinite(nowMs) ? nowMs : null;

    // ---------- section 2: normalising (ports of the server parsers) ----------
    // repos, write_branches, deny_paths, api_rules, allow_tools, deny_tools: array, or text split on commas / new lines
    const list = (v) => {
      const out = [];
      for (const x of Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\n]/) : []) {
        const s = String(x).trim();
        if (s && !out.includes(s)) out.push(s);
      }
      return out;
    };
    const words = (v) => (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
    const lower = (v) => words(v).map((x) => x.toLowerCase());
    const plus = (x, y) => y.filter((v) => !x.includes(v)); // entries of y that x has not
    const same = (x, y) => x.length === y.length && !plus(x, y).length;
    const starOnly = (s) => /^[*\/]+$/.test(s) && s.includes("*");
    const noLimit = (l) => !l.length || l.some(starOnly); // repos / write_branches: empty, or *, */*, **
    const apiNoLimit = (l) => !l.length || l.some((r) => {
      const m = /^\s*(\S+)\s+(\S.*?)\s*$/.exec(r);
      return !!m && /^\*+$/.test(m[1]) && starOnly(m[2]);
    });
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
        if (x !== raw) { if (!exc.includes(x)) exc.push(x); } else if (!inc.includes(x)) inc.push(x);
      }
      if (!inc.length && !exc.length) return mkW("on", [], []);
      if (all && inc.length) return undefined; // "on" + an inclusion is contradictory
      return mkW("list", inc, exc);
    };
    const wwSame = (x, y) => x.k === y.k && same(x.inc, y.inc) && same(x.exc, y.exc);
    // wider = more repositories may get workflow writes. An inclusion only counts as new when the old list had
    // inclusions (a list of exclusions alone already means "every repository except ...").
    const wwWider = (x, y) => {
      if (y.k === "off" || x.k === "on") return false;
      if (x.k === "off" || y.k === "on") return true;
      return (!y.inc.length && x.inc.length > 0) || (x.inc.length > 0 && plus(x.inc, y.inc).length > 0) || plus(y.exc, x.exc).length > 0;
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
      return items.filter((x, i) => items.indexOf(x) === i).sort();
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
        if (!out.includes(n)) out.push(n);
      }
      return out;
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
    const uniq = (l) => l.filter((x, i) => l.indexOf(x) === i);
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
      n.x = null;
      n.xText = "";
      if (p.expires_at) {
        const ms = Date.parse(String(p.expires_at));
        if (Number.isFinite(ms)) { n.x = ms; n.xText = String(p.expires_at); } else if (fb) { n.x = fb.x; n.xText = fb.xText; }
      }
      n.repos = list(p.repos);
      n.write_branches = list(p.write_branches);
      n.deny_paths = list(p.deny_paths);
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
    const live = (n) => n.enabled && (n.x === null || now === null || n.x > now);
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
    const equal = (a, b) => a.ti === b.ti && a.enabled === b.enabled && a.x === b.x && same(a.repos, b.repos) && same(a.write_branches, b.write_branches)
      && same(a.deny_paths, b.deny_paths) && same(a.api_rules, b.api_rules) && same(a.allow_tools, b.allow_tools) && same(a.deny_tools, b.deny_tools)
      && a.cpm === b.cpm && a.idle === b.idle && wwSame(a.ww, b.ww) && setSame(a.et, b.et) && a.tc === b.tc && setSame(a.ta, b.ta) && faSame(a.fa, b.fa)
      && a.copy === b.copy && a.listing === b.listing;

    // ---------- rules C37 - C44 (full_app), shared by connection.save and fullapp.policy ----------
    const faItems = (fa, fb) => {
      const out = [];
      const F = "full_app";
      const aOn = fa !== "off", bOn = fb !== "off";
      const sameWhy = "The connection may run commands of the full-permission App up to that level.";
      if (bOn && fb.r === 5 && !(aOn && fa.r === 5)) out.push(mk(F, "danger", "App commands up to risk 5: it can run critical, account-wide commands of the full-permission App (delete repositories, change organization / enterprise settings)", "Risk 5 is the top of the ladder.")); // C38
      if (!aOn && bOn && fb.r < 5) out.push(mk(F, "warn", `App commands switched on, up to risk ${fb.r} (${RISK_TEXT[fb.r]})`, sameWhy)); // C37
      if (aOn && bOn) {
        if (fb.r > fa.r && fb.r < 5) out.push(mk(F, "warn", `App commands risk ${fa.r} -> ${fb.r} (${RISK_TEXT[fb.r]})`, sameWhy)); // C39
        const gone = plus(fb.deny, fa.deny);
        if (gone.length) out.push(mk(F, "warn", `App commands: deny pattern(s) removed: ${gone.join(", ")}`, "Those commands are no longer blocked.")); // C40
        if (fa.allow.length && !fb.allow.length) out.push(mk(F, "warn", "App commands: allow list removed (every command up to the risk level)", "An empty allow list means no command limit.")); // C41
        const added = fa.allow.length && fb.allow.length ? plus(fa.allow, fb.allow) : [];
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
        const more = (noLimit(b.repos) ? ", every repository" : "") + (wb && noLimit(b.write_branches) ? ", any branch" : "") + (wb && b.ww.k !== "off" ? ", workflow writes" : "");
        add("enabled", "warn", `Connection switched ON (level ${b.tier}${more})`, "A switched-off connection refuses every call; it works again from its next call."); // C05
      }
      if (a.enabled && !b.enabled) { add("enabled", "info", "Connection switched off: its next call is refused (a call already running finishes)", "The Worker reads the profile on each call."); quiet++; } // C06
      // expires_at
      const revived = now !== null && a.x !== null && a.x <= now && (b.x === null || b.x > now);
      if (a.x !== null && b.x === null && !revived) add("expires_at", "warn", "End date removed: it never expires", "Without an end date the connection works until you switch it off."); // C07
      if (revived) add("expires_at", "warn", "Expired connection works again" + (b.x !== null ? ` until ${b.xText}` : ""), "It was refusing calls; the new date lifts that."); // C10
      if (a.x !== null && b.x !== null && b.x > a.x && !revived && !(now !== null && b.x <= now)) add("expires_at", "warn", `End date moved later: ${b.xText}`, "It keeps working for longer."); // C08
      if (now !== null && live(a) && b.x !== null && b.x <= now) { add("expires_at", "info", "End date is already past: its next call is refused", "An end date in the past switches it off at once."); quiet++; } // C09
      // repos
      const ra = noLimit(a.repos), rb = noLimit(b.repos);
      if (wb && rb && (!ra || !wa)) add("repos", "danger", "Can WRITE to EVERY repository the server reaches (repo list empty)", "An empty repo list (or a lone *) means no repository limit."); // C11
      if (!wb && !ra && rb) add("repos", "warn", "Can READ every repository the server reaches (repo list empty)", "An empty repo list means no repository limit."); // C12
      if (!ra && !rb && plus(a.repos, b.repos).length) add("repos", "warn", `Repositories added: ${plus(a.repos, b.repos).join(", ")}`, "Each list entry is a repository (or pattern) it may use. New entries are always listed, patterns are not compared."); // C13
      // write_branches
      const ba = noLimit(a.write_branches), bb = noLimit(b.write_branches);
      const newBr = !ba && !bb ? plus(a.write_branches, b.write_branches) : [];
      if (wb && bb && (!ba || !wa)) add("write_branches", "danger", "Can write to ANY branch, including main (write branches empty)", "An empty list means no branch limit; it also lifts the bans on merges, raw API writes and gh writes."); // C14
      if (wb && newBr.length) add("write_branches", "warn", `Write branches added: ${newBr.join(", ")}`, "It may write to more branches."); // C15
      if (!wb && ((!ba && bb) || newBr.length)) add("write_branches", "info", "Write branches changed: no effect while the level is read-only", "A read-only connection cannot write to any branch."); // C16
      // deny_paths
      const gonePaths = plus(b.deny_paths, a.deny_paths);
      if (gonePaths.length) add("deny_paths", wb ? "warn" : "info", `Protected paths removed: ${gonePaths.join(", ")}` + (b.deny_paths.length ? "" : "; git_push is allowed again"), "It may now change those files. git_push is refused while any protected path is set."); // C17
      // api_rules
      const aa = apiNoLimit(a.api_rules), ab = apiNoLimit(b.api_rules);
      if (!aa && ab) add("api_rules", wb ? "danger" : "warn", "Raw REST / GraphQL calls no longer limited (API rules empty)", "Without API rules github_api may call any path its level allows."); // C18
      if (!aa && !ab && plus(a.api_rules, b.api_rules).length) add("api_rules", "warn", `API rules added: ${plus(a.api_rules, b.api_rules).join(", ")}`, "More raw API calls are allowed."); // C19
      // allow_tools
      if (a.allow_tools.length && !b.allow_tools.length) add("allow_tools", "warn", "Tool allow-list removed: every tool its level permits", "An empty allow-list means no tool limit."); // C20
      if (a.allow_tools.length && b.allow_tools.length && plus(a.allow_tools, b.allow_tools).length) add("allow_tools", "warn", `Tools added to the allow-list: ${plus(a.allow_tools, b.allow_tools).join(", ")}`, "It may see and call more tools."); // C21
      // deny_tools
      const goneTools = plus(b.deny_tools, a.deny_tools);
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
      if (a.et === "default" && b.et === "all" && reachSame && !taB) add("extra_tokens", "info", "Extra tokens stay allowed even if the level is lowered to read-only", "\"default\" means none for read-only; \"all\" does not."); // C31
      if (etCh && taB && reachSame) add("extra_tokens", "info", "Extra tokens setting has no effect while \"GitHub tokens it may use\" is a list", "The token list decides alone."); // C32
      if (taA && !taB) add("token_access", "warn", `GitHub tokens: ${a.ta.join(", ")} -> all (default)`, "The allow-list is gone: main token, reserve and extra tokens per the extra-tokens setting."); // C33
      if (taA && taB && plus(a.ta, b.ta).length) add("token_access", "warn", `GitHub tokens added: ${plus(a.ta, b.ta).join(", ")}`, "It may act with more of the server's tokens."); // C34
      // token_choice
      if (a.tc !== "auto" && b.tc === "auto") add("token_choice", "warn", `GitHub identity no longer pinned (${a.tc} -> auto): the caller can choose`, "With auto the caller's token argument decides."); // C35
      if (a.tc === "reserve" && b.tc === "user") add("token_choice", "warn", "GitHub identity reserve -> user: it always acts with your own token", "Your own token reaches everything your account can."); // C36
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
