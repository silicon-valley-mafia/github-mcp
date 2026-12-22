// patch_text edit kinds (TODO #118). Pure functions: text in, text + report out; patch_text (extra-tools.mjs) does the
// GitHub side (read, one commit, dry_run / plan, branch lock). Each edit has exactly ONE target:
//   {old, new, count}        exact text (count 1 by default, 0 = every occurrence, at least one)
//   {regex, new, flags, count} JavaScript regex; new may use $1, $<name>, $&; time-limited (no runaway patterns)
//   {after, new, count} / {before, new, count}  insert new right after / before an exact anchor (anchor kept)
//   {lines: "120-140", new, expect}  replace whole lines (1-based, inclusive); new "" deletes them; expect = the text
//                                    those lines must hold now (a stale line number then fails instead of editing
//                                    the wrong place)
//   {at_line: N, new}        insert new as whole line(s) before line N (N = last line + 1 appends)
// Order: line edits (lines / at_line) all refer to the file as it was BEFORE the call and are applied first; they may
// not overlap. Then the text edits run in the given order, each on the result of the previous one.
// CRLF files: line breaks in new / old / after / before / expect are written and matched as CRLF (as before), unless
// the edit's target text contains a carriage return (then used exactly as given). Regex patterns are never changed.
// The report gives each edit's place (1-based line numbers right after that edit) with 2 lines of context, and a
// "not found" error names the closest line (whitespace / indentation differences) so the caller can fix the edit.
import vm from "node:vm";
import { leadingFlags } from "./regex-flags.mjs";

const KINDS = ["old", "regex", "after", "before", "between", "lines", "at_line"];
const TEXT_KINDS = ["old", "regex", "after", "before", "between"];
const WS_KINDS = ["old", "after", "before", "between"];
export const EDIT_FIELDS = [...KINDS, "new", "count", "nth", "flags", "expect", "inclusive", "ignore_whitespace"];
export const REGEX_TIME_MS = 2000;
// Agent review G25 (2026-12-13): 200 edits x 2 s each could hold the runner for 400 s. All regex work of one
// patch_text call (every edit, every file) now shares this budget; each regex still stops after REGEX_TIME_MS.
export const REGEX_TOTAL_MS = 6000;
export function regexBudget(ms = REGEX_TOTAL_MS) { return { left: ms, cap: replaceLimit() }; }
let budget = null; // set by applyEdits for the duration of one (synchronous) call
const CTX = 2;
const MAX_PLACES = 3;
const clip = (l) => (l.length > 200 ? l.slice(0, 200) + "…" : l);
const nl = (s) => s.replace(/\r$/, "");

export function editKind(e, i) {
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error(`edit ${i + 1}: must be an object`);
  // a misspelt field (e.g. "exepct") would otherwise be ignored silently - and with it the guard it was meant to add
  const unknown = Object.keys(e).filter((f) => !EDIT_FIELDS.includes(f));
  if (unknown.length) throw new Error(`edit ${i + 1}: unknown field(s) ${unknown.join(", ")}; an edit takes ${EDIT_FIELDS.join(", ")}`);
  const kinds = KINDS.filter((k) => e[k] !== undefined && e[k] !== null);
  if (kinds.length !== 1) throw new Error(`edit ${i + 1}: give exactly one of ${KINDS.join(", ")} (got ${kinds.length ? kinds.join(" + ") : "none"})`);
  const k = kinds[0];
  if (typeof e.new !== "string") throw new Error(`edit ${i + 1}: new must be a string`);
  if (["old", "regex", "after", "before"].includes(k) && (typeof e[k] !== "string" || !e[k])) throw new Error(`edit ${i + 1}: ${k} must be a non-empty string`);
  if (k === "regex" && e.regex.length > 2000) throw new Error(`edit ${i + 1}: regex longer than 2000 characters`);
  if (e.flags !== undefined && (k !== "regex" || typeof e.flags !== "string" || !/^[imsu]*$/.test(e.flags))) {
    throw new Error(`edit ${i + 1}: flags only with regex, any of i m s u`);
  }
  if (e.expect !== undefined && (k !== "lines" || typeof e.expect !== "string")) throw new Error(`edit ${i + 1}: expect only with lines (a string)`);
  const has = (f) => e[f] !== undefined && e[f] !== null;
  if (has("count") && (!["old", "regex", "after", "before"].includes(k) || !Number.isInteger(Number(e.count)) || Number(e.count) < 0)) {
    throw new Error(`edit ${i + 1}: count only with old / regex / after / before (0 = all, else the exact number)`);
  }
  if (k === "between") {
    const b = e.between;
    if (!Array.isArray(b) || b.length !== 2 || b.some((x) => typeof x !== "string" || !x)) {
      throw new Error(`edit ${i + 1}: between must be [start, end]: two non-empty anchor texts`);
    }
  }
  if (has("inclusive") && (k !== "between" || typeof e.inclusive !== "boolean")) throw new Error(`edit ${i + 1}: inclusive only with between (true / false)`);
  if (has("nth")) {
    if (!TEXT_KINDS.includes(k) || !Number.isInteger(e.nth) || e.nth === 0) {
      throw new Error(`edit ${i + 1}: nth only with ${TEXT_KINDS.join(" / ")}: 1 = first occurrence, 2 = second, -1 = last`);
    }
    if (has("count")) throw new Error(`edit ${i + 1}: give nth or count, not both`);
  }
  if (has("ignore_whitespace") && (!WS_KINDS.includes(k) || typeof e.ignore_whitespace !== "boolean")) {
    throw new Error(`edit ${i + 1}: ignore_whitespace only with ${WS_KINDS.join(" / ")} (true / false)`);
  }
  return k;
}

// Line table of a text: start offset of every line, and its line break ("\r\n", "\n" or "" for a last line without).
function lineTable(s) {
  const starts = [0];
  for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) starts.push(i + 1);
  const endsNl = s.endsWith("\n");
  if (endsNl || s === "") starts.pop(); // no empty "line" after the last break
  return { starts, count: starts.length, endsNl };
}
const lineOf = (s, off) => { let n = 1; for (let i = s.indexOf("\n"); i !== -1 && i < off; i = s.indexOf("\n", i + 1)) n++; return n; };

function parseRange(v, total, i) {
  // "7", "120-140", 7, [120, 140] (or ["120", "140"]); [7] = line 7
  if (Array.isArray(v) && (v.length === 1 || v.length === 2) && v.every((x) => /^\s*\d+\s*$/.test(String(x)))) v = v.map(String).join("-");
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(typeof v === "number" || typeof v === "string" ? String(v) : "");
  if (!m) throw new Error(`edit ${i + 1}: lines must be "N", "N-M", N or [N, M] (1-based), got ${JSON.stringify(v)}`);
  const a = Number(m[1]), b = m[2] === undefined ? a : Number(m[2]);
  // live 2026-12-10: "3-2" in a 10-line file was called "outside the file" - it is backwards
  if (b < a) throw new Error(`edit ${i + 1}: lines ${a}-${b} is backwards (the first line comes after the last; did you mean ${b}-${a}?); nothing written`);
  if (a < 1) throw new Error(`edit ${i + 1}: lines start at 1 (got ${a}); nothing written`);
  if (b > total) throw new Error(`edit ${i + 1}: lines ${a}-${b} outside the file (it has ${total} lines); nothing written`);
  return [a, b];
}

// Where a "not found" text probably is: same text with other whitespace, else the most similar line.
export function closestHint(s, needle) {
  const squash = (x) => x.replace(/\s+/g, " ").trim();
  const want = squash(needle);
  const lines = s.split("\n");
  if (want) {
    const first = squash(needle.split("\n").find((l) => l.trim()) || "");
    for (let i = 0; i < lines.length && i < 200000; i++) {
      if (squash(lines[i]) !== first) continue;
      const n = needle.split("\n").length;
      if (squash(lines.slice(i, i + n).join("\n")) === want) {
        return `same text with different whitespace / indentation at line ${i + 1}: ${JSON.stringify(clip(nl(lines[i])))}`;
      }
    }
  }
  const target = (needle.split("\n").find((l) => l.trim()) || "").trim().slice(0, 300);
  if (target.length < 3) return null;
  const grams = (x) => { const g = new Map(); const t = x.toLowerCase(); for (let i = 0; i < t.length - 1; i++) { const k = t.slice(i, i + 2); g.set(k, (g.get(k) || 0) + 1); } return g; };
  const tg = grams(target); const tn = Math.max(1, target.length - 1);
  let best = null, bestScore = 0;
  for (let i = 0; i < lines.length && i < 50000; i++) {
    const l = lines[i].trim().slice(0, 300);
    if (l.length < 2) continue;
    const lg = grams(l); let common = 0;
    for (const [k, c] of lg) common += Math.min(c, tg.get(k) || 0);
    const score = (2 * common) / (tn + Math.max(1, l.length - 1));
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return best !== null && bestScore >= 0.6 ? `closest line ${best + 1} (${Math.round(bestScore * 100)}% similar): ${JSON.stringify(clip(nl(lines[best])))}` : null;
}

// Place report for text that now spans [from, to) in s (from === to: a deletion point; text is then empty).
function place(s, from, to) {
  const lines = s.split("\n");
  const first = lineOf(s, from);
  const last = to > from ? lineOf(s, to - 1) : first - 1;
  const body = lines.slice(first - 1, last).map((l) => clip(nl(l)));
  const tail = lines.slice(last, last + CTX);
  if (last + tail.length === lines.length && tail[tail.length - 1] === "") tail.pop(); // the empty piece after a final line break
  return {
    line: first, ...(last > first ? { end_line: last } : {}),
    before: lines.slice(Math.max(0, first - 1 - CTX), first - 1).map((l) => clip(nl(l))),
    text: body.length > 6 ? [...body.slice(0, 3), `… ${body.length - 5} more lines …`, ...body.slice(-2)] : body,
    after: tail.map((l) => clip(nl(l))),
  };
}

// Matches are found inside a vm with a time limit (a runaway pattern stops after REGEX_TIME_MS); the replacement text
// is then built outside with the usual $ patterns: $$ $& $` $' $1..$99 $<name>.
// All matches of a regex: [[index, groups[], named|null], ...], time-limited.
function matchList(s, pattern, flags, i) {
  try { new RegExp(pattern, flags); } catch (e) { throw new Error(`edit ${i + 1}: bad regex: ${e.message}`); }
  const ctx = vm.createContext({ s, pattern, flags, out: null });
  const limit = Math.max(1, Math.min(REGEX_TIME_MS, budget ? budget.left : REGEX_TIME_MS));
  if (budget && budget.left <= 0) throw new Error(`edit ${i + 1}: this call already used its ${REGEX_TOTAL_MS / 1000} s of regex time; split the edits over several calls; nothing written`);
  const t0 = Date.now();
  try {
    // G25: stop after 100001 matches instead of building the full match list first
    vm.runInContext(`{ const r = []; for (const m of s.matchAll(new RegExp(pattern, flags + "g"))) { r.push([m.index, [...m], m.groups || null]); if (r.length > 100000) break; } out = JSON.stringify(r); }`,
      ctx, { timeout: limit });
  } catch (e) {
    if (e && e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      // G-F: a timeout spends the budget even when the clock saw a little less than the limit (busy machine)
      if (budget && limit >= budget.left) budget.left = 0;
      if (limit < REGEX_TIME_MS) throw new Error(`edit ${i + 1}: this call ran out of its ${REGEX_TOTAL_MS / 1000} s of regex time; split the edits over several calls; nothing written`);
      throw new Error(`edit ${i + 1}: regex took longer than ${REGEX_TIME_MS / 1000} s (too complex for this file); nothing written`);
    }
    throw e;
  } finally { if (budget) budget.left -= Date.now() - t0; }
  return JSON.parse(ctx.out);
}

// ignore_whitespace: the needle with its leading / trailing whitespace dropped and every inner whitespace run
// matching any run of whitespace (spaces, tabs, line breaks). Exact text otherwise.
export function wsPattern(needle) {
  const parts = needle.trim().split(/\s+/).filter(Boolean);
  return parts.map((p) => p.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&")).join("\\s+");
}

// Non-overlapping occurrences of an exact (or whitespace-tolerant) text: [[from, to], ...]
function findSpans(s, needle, ws, i, from = 0) {
  if (ws) {
    const p = wsPattern(needle);
    if (!p) throw new Error(`edit ${i + 1}: with ignore_whitespace the text must hold more than whitespace`);
    return matchList(s.slice(from), p, "", i).map(([off, g]) => [from + off, from + off + g[0].length]);
  }
  const out = [];
  for (let p = s.indexOf(needle, from); p !== -1; p = s.indexOf(needle, p + needle.length)) out.push([p, p + needle.length]);
  return out;
}

// Which occurrences an edit touches: nth (1-based, negative from the end) or all of them after the count check.
function pick(n, e, i, what, describe) {
  if (e.nth !== undefined && e.nth !== null) {
    const idx = e.nth > 0 ? e.nth - 1 : n + e.nth;
    if (idx < 0 || idx >= n) throw new Error(`edit ${i + 1}: nth ${e.nth} but the ${what} occurs ${n} time(s)${describe(n)}; nothing written`);
    return [idx];
  }
  const want = e.count === undefined || e.count === null ? 1 : Number(e.count);
  if (want === 0 ? n < 1 : n !== want) return null;
  return [...Array(n).keys()];
}
// Replace [from, to) ranges (ascending, not overlapping) with texts; hits = where each new text now sits.
function splice(s, list) {
  let out = "", pos = 0; const hits = [];
  for (const [f, t, txt] of list) { out += s.slice(pos, f); hits.push([out.length, out.length + txt.length]); out += txt; pos = t; }
  return { text: out + s.slice(pos), hits };
}
export function replaceLimit(){
  const n=Number(process.env.REGEX_MAX_OUTPUT_BYTES);
  return Number.isSafeInteger(n)&&n>0?n:32*1024*1024;
}
export function expand(rep, g, off, s, named, left=replaceLimit()) {
  const sub=(all, what, name, num) => {
    if (what === "$") return "$";
    if (what === "&") return g[0];
    if (what === "`") return s.slice(0, off);
    if (what === "'") return s.slice(off + g[0].length);
    // low list: own groups only - "$<constructor>" gave "function Object() { [native code] }" (native: "")
    if (name !== undefined) return named ? (Object.hasOwn(named, name) ? (named[name] ?? "") : "") : all;
    let n = Number(num);
    if (num.length === 2 && !(n >= 1 && n < g.length)) { n = Number(num[0]); if (n >= 1 && n < g.length) return (g[n] ?? "") + num[1]; return all; }
    return n >= 1 && n < g.length ? (g[n] ?? "") : all;
  };
  let result='',pos=0;
  function add(text){
    left-=Buffer.byteLength(text);
    if(left<0)throw Error('Regex replacement exceeds output limit');
    result+=text;
  }
  for(const m of rep.matchAll(/\$(\$|&|`|'|<([^>]*)>|(\d\d?))/g)){
    add(rep.slice(pos,m.index));add(sub(...m));pos=m.index+m[0].length;
  }
  add(rep.slice(pos));
  return result;
}

// text (string), edits (validated here), eol ("\n" | "\r\n") -> { text, report }
export function applyEdits(text, edits, eol, shared = null) {
  const prev = budget;
  budget = shared || regexBudget();
  try { return applyEditsInner(text, edits, eol); } finally { budget = prev; }
}
function applyEditsInner(text, edits, eol) {
  const kinds = edits.map((e, i) => editKind(e, i));
  const conv = (x, raw) => (raw ? x : toEolLocal(x, eol));
  const report = new Array(edits.length);
  let s = text;

  // 1) line edits against the original file, bottom-up after an overlap check
  const t = lineTable(s);
  const ops = [];
  kinds.forEach((k, i) => {
    const e = edits[i];
    if (k === "lines") {
      const [a, b] = parseRange(e.lines, t.count, i);
      const start = t.starts[a - 1];
      const endAll = b < t.count ? t.starts[b] : s.length; // incl. line b's break
      const brk = /\r?\n$/.exec(s.slice(start, endAll));
      const end = endAll - (brk ? brk[0].length : 0); // line b without its break
      if (e.expect !== undefined) {
        const want = conv(e.expect, /\r/.test(e.expect)).replace(/\r?\n$/, "");
        let have = s.slice(start, end);
        // low list: a byte-order mark before line 1 is invisible; it neither fails expect nor gets lost by the edit
        if (start === 0 && have.startsWith("\uFEFF") && !want.startsWith("\uFEFF")) have = have.slice(1);
        const shown = (v) => JSON.stringify(clip(v.length > 600 ? v.slice(0, 600) + "…" : v)).replace(/[\uFEFF\u200B-\u200D\u2060\u00A0]/g, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`);
        if (have !== want) throw new Error(`edit ${i + 1}: lines ${a}-${b} do not hold the expected text; they are now: ${shown(have)} (the file may have changed); nothing written`);
      }
      let rep = conv(e.new, /\r/.test(e.new));
      const st = start === 0 && s.startsWith("\uFEFF") && !String(e.new).startsWith("\uFEFF") ? 1 : start; // low list: keep the BOM
      if (rep === "") ops.push({ i, start: st, end: endAll, text: "", a, b });
      else { rep = rep.replace(/\r?\n$/, ""); ops.push({ i, start: st, end, text: rep, a, b }); }
    } else if (k === "at_line") {
      const n = Number(e.at_line);
      if (!Number.isInteger(n) || n < 1 || n > t.count + 1) throw new Error(`edit ${i + 1}: at_line must be 1..${t.count + 1} (file has ${t.count} lines); nothing written`);
      let ins = conv(e.new, /\r/.test(e.new));
      if (!ins.endsWith("\n")) ins += eol;
      const at = n === 1 && s.charCodeAt(0) === 0xfeff ? 1 : n <= t.count ? t.starts[n - 1] : s.length;
      if (n === t.count + 1 && s !== "" && !t.endsNl) ins = eol + ins.replace(/\r?\n$/, "");
      ops.push({ i, start: at, end: at, text: ins, a: n, b: n - 1 });
    }
  });
  if (ops.length) {
    const sorted = ops.slice().sort((x, y) => x.start - y.start || (x.end - x.start) - (y.end - y.start) || x.i - y.i);
    for (let k = 1; k < sorted.length; k++) {
      const p = sorted[k - 1], c = sorted[k];
      if (c.start < p.end) { // inserts sort before a replacement at the same point, so only real overlaps land here
        throw new Error(`edit ${c.i + 1}: overlaps edit ${p.i + 1} (line edits refer to the file before the call and must not overlap); nothing written`);
      }
    }
    let out = "", pos = 0; const at = new Map();
    for (const o of sorted) { out += s.slice(pos, o.start); at.set(o.i, [out.length, out.length + o.text.length]); out += o.text; pos = o.end; }
    s = out + s.slice(pos);
    for (const o of ops) {
      const [from, to] = at.get(o.i);
      const kind = kinds[o.i];
      report[o.i] = kind === "lines"
        ? { edit: o.i + 1, kind, lines: o.a === o.b ? String(o.a) : `${o.a}-${o.b}`, ...(o.text === "" ? { deleted: o.b - o.a + 1 } : {}), at: place(s, from, to) }
        : { edit: o.i + 1, kind, at_line: o.a, at: place(s, from, to) };
    }
  }

  // 2) text edits in order
  kinds.forEach((k, i) => {
    if (k === "lines" || k === "at_line") return;
    const e = edits[i];
    const want = e.count === undefined || e.count === null ? 1 : Number(e.count);
    const ws = e.ignore_whitespace === true;
    const nth = e.nth !== undefined && e.nth !== null ? { nth: e.nth } : {};
    const where = (spans) => (n) => {
      const l = [...new Set(spans.slice(0, 5).map(([p]) => lineOf(s, p)))];
      return l.length ? ` (at lines ${l.join(", ")}${n > 5 ? ", …" : ""})` : "";
    };
    const bad = (spans, needle, what) => {
      const found = spans.length;
      let msg = `edit ${i + 1}: ${what} found ${found} time(s), expected ${want === 0 ? "at least 1" : want}`;
      if (found === 0) { const h = closestHint(s, needle); if (h) msg += `; ${h}`; }
      else {
        const l = [...new Set(spans.slice(0, 5).map(([p]) => lineOf(s, p)))];
        msg += ` (at lines ${l.join(", ")}${found > 5 ? ", …" : ""}; add surrounding text to make it unique, or set count / nth)`;
      }
      return new Error(msg + "; nothing written");
    };

    if (k === "regex") {
      let lf;
      try { lf = leadingFlags(e.regex, e.flags || ""); } catch (err) { throw new Error(`edit ${i + 1}: ${err.message}`); }
      const m = matchList(s, lf.pattern, lf.flags, i);
      if (m.some(([, g]) => g[0] === "")) throw new Error(`edit ${i + 1}: regex matches empty text; use after / before / at_line to insert`);
      const spans = m.map(([off, g]) => [off, off + g[0].length]);
      const sel = pick(m.length, e, i, "regex", where(spans));
      if (!sel) throw new Error(`edit ${i + 1}: regex matched ${m.length} time(s), expected ${want === 0 ? "at least 1" : want}; nothing written`);
      const rep = conv(e.new, false);
      let left=budget?.cap??replaceLimit(); // charge only net growth
      for(const j of sel)left+=Buffer.byteLength(m[j][1][0]);
      const r = splice(s, sel.map(j=>{
        const [off,g,named]=m[j];
        const text=expand(rep,g,off,s,named,left);
        left-=Buffer.byteLength(text);
        return [off,off+g[0].length,text];
      }));
      budget.cap=Math.min(budget.cap??replaceLimit(),left); // shrinking cannot mint more credit
      s = r.text;
      report[i] = { edit: i + 1, kind: k, replaced: r.hits.length, ...nth, at: r.hits.slice(0, MAX_PLACES).map(([f, t]) => place(s, f, t)) };
      return;
    }

    if (k === "between") {
      const raw = e.between.some((x) => /\r/.test(x));
      const [a, b] = e.between.map((x) => conv(x, raw));
      const add = conv(e.new, raw);
      const starts = findSpans(s, a, ws, i);
      const sel = pick(starts.length, e, i, "start anchor", where(starts));
      if (!sel) throw bad(starts, a, "between start anchor");
      const [sf, st] = starts[sel[0]];
      const ends = findSpans(s, b, ws, i, st);
      if (!ends.length) {
        let msg = `edit ${i + 1}: between end anchor not found after the start anchor (line ${lineOf(s, sf)})`;
        const h = closestHint(s.slice(st), b);
        if (h) msg += `; ${h.replace(/line (\d+)/, (x, n) => `line ${Number(n) + lineOf(s, st) - 1}`)}`;
        throw new Error(msg + "; nothing written");
      }
      const [ef, et] = ends[0];
      const from = e.inclusive ? sf : st, to = e.inclusive ? et : ef;
      const startLine = lineOf(s, sf), endLine = lineOf(s, Math.max(ef, et - 1));
      const removed = s.slice(from, to);
      const r = splice(s, [[from, to, add]]);
      s = r.text;
      report[i] = {
        edit: i + 1, kind: k, ...nth, anchors: { start_line: startLine, end_line: endLine }, ...(e.inclusive ? { inclusive: true } : {}),
        removed: { chars: removed.length, lines: removed === "" ? 0 : removed.split("\n").length - (removed.endsWith("\n") ? 1 : 0) },
        ...(raw === false && (a !== e.between[0] || b !== e.between[1] || add !== e.new) ? { line_endings: "crlf" } : {}),
        at: [place(s, r.hits[0][0], r.hits[0][1])],
      };
      return;
    }

    const raw = /\r/.test(e[k]);
    const needle = conv(e[k], raw);
    const add = conv(e.new, raw);
    const spans = findSpans(s, needle, ws, i);
    const sel = pick(spans.length, e, i, `${k} text`, where(spans));
    if (!sel) throw bad(spans, needle, `${k} text`);
    const chosen = sel.map((j) => { const [f, t] = spans[j]; return k === "old" ? [f, t, add] : k === "after" ? [t, t, add] : [f, f, add]; });
    const firstMatch = s.slice(spans[sel[0]][0], spans[sel[0]][1]);
    const r = splice(s, chosen);
    s = r.text;
    report[i] = {
      edit: i + 1, kind: k, [k === "old" ? "replaced" : "inserted"]: sel.length, ...nth,
      ...(ws && firstMatch !== needle ? { matched: clip(firstMatch.length > 300 ? firstMatch.slice(0, 300) + "…" : firstMatch) } : {}),
      ...(needle !== e[k] || add !== e.new ? { line_endings: "crlf" } : {}),
      at: r.hits.slice(0, MAX_PLACES).map(([f, t]) => place(s, f, t)),
    };
  });
  return { text: s, report };
}
const toEolLocal = (text, eol) => (eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text);
