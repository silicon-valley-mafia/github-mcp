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

const KINDS = ["old", "regex", "after", "before", "lines", "at_line"];
export const REGEX_TIME_MS = 2000;
const CTX = 2;
const MAX_PLACES = 3;
const clip = (l) => (l.length > 200 ? l.slice(0, 200) + "…" : l);
const nl = (s) => s.replace(/\r$/, "");

export function editKind(e, i) {
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error(`edit ${i + 1}: must be an object`);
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
  if (e.count !== undefined && e.count !== null && (["lines", "at_line"].includes(k) || !Number.isInteger(Number(e.count)) || Number(e.count) < 0)) {
    throw new Error(`edit ${i + 1}: count only with old / regex / after / before (0 = all, else the exact number)`);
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
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(String(v));
  if (!m) throw new Error(`edit ${i + 1}: lines must be "N" or "N-M" (1-based), got ${JSON.stringify(v)}`);
  const a = Number(m[1]), b = m[2] === undefined ? a : Number(m[2]);
  if (a < 1 || b < a || b > total) throw new Error(`edit ${i + 1}: lines ${a}-${b} outside the file (it has ${total} lines); nothing written`);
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
function runRegex(s, pattern, flags, replacement, i) {
  try { new RegExp(pattern, flags); } catch (e) { throw new Error(`edit ${i + 1}: bad regex: ${e.message}`); }
  const ctx = vm.createContext({ s, pattern, flags, out: null });
  try {
    vm.runInContext(`out = JSON.stringify([...s.matchAll(new RegExp(pattern, flags + "g"))].slice(0, 100001).map((m) => [m.index, [...m], m.groups || null]))`,
      ctx, { timeout: REGEX_TIME_MS });
  } catch (e) {
    if (e && e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new Error(`edit ${i + 1}: regex took longer than ${REGEX_TIME_MS / 1000} s (too complex for this file); nothing written`);
    throw e;
  }
  const matches = JSON.parse(ctx.out);
  if (matches.some(([, g]) => g[0] === "")) throw new Error(`edit ${i + 1}: regex matches empty text; use after / before / at_line to insert`);
  let text = "", pos = 0; const hits = [];
  for (const [off, g, named] of matches) {
    const one = expand(replacement, g, off, s, named);
    text += s.slice(pos, off);
    hits.push({ off: text.length, len: one.length });
    text += one; pos = off + g[0].length;
  }
  return { text: text + s.slice(pos), hits };
}
export function expand(rep, g, off, s, named) {
  return rep.replace(/\$(\$|&|`|'|<([^>]*)>|(\d\d?))/g, (all, what, name, num) => {
    if (what === "$") return "$";
    if (what === "&") return g[0];
    if (what === "`") return s.slice(0, off);
    if (what === "'") return s.slice(off + g[0].length);
    if (name !== undefined) return named ? (named[name] ?? "") : all;
    let n = Number(num);
    if (num.length === 2 && !(n >= 1 && n < g.length)) { n = Number(num[0]); if (n >= 1 && n < g.length) return (g[n] ?? "") + num[1]; return all; }
    return n >= 1 && n < g.length ? (g[n] ?? "") : all;
  });
}

// text (string), edits (validated here), eol ("\n" | "\r\n") -> { text, report }
export function applyEdits(text, edits, eol) {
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
        const have = s.slice(start, end);
        if (have !== want) throw new Error(`edit ${i + 1}: lines ${a}-${b} do not hold the expected text; they are now: ${JSON.stringify(clip(have.length > 600 ? have.slice(0, 600) + "…" : have))} (the file may have changed); nothing written`);
      }
      let rep = conv(e.new, /\r/.test(e.new));
      if (rep === "") ops.push({ i, start, end: endAll, text: "", a, b });
      else { rep = rep.replace(/\r?\n$/, ""); ops.push({ i, start, end, text: rep, a, b }); }
    } else if (k === "at_line") {
      const n = Number(e.at_line);
      if (!Number.isInteger(n) || n < 1 || n > t.count + 1) throw new Error(`edit ${i + 1}: at_line must be 1..${t.count + 1} (file has ${t.count} lines); nothing written`);
      let ins = conv(e.new, /\r/.test(e.new));
      if (!ins.endsWith("\n")) ins += eol;
      const at = n <= t.count ? t.starts[n - 1] : s.length;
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
    const bad = (found, needle) => {
      let msg = `edit ${i + 1}: ${k} text found ${found} time(s), expected ${want === 0 ? "at least 1" : want}`;
      if (found === 0 && needle !== undefined) { const h = closestHint(s, needle); if (h) msg += `; ${h}`; }
      if (found > 0) {
        const lines = []; let p = -1;
        while (lines.length < 5 && (p = s.indexOf(needle, p + 1)) !== -1) lines.push(lineOf(s, p));
        if (needle !== undefined && lines.length) msg += ` (at lines ${lines.join(", ")}${found > lines.length ? ", …" : ""}; add surrounding text to make it unique, or set count)`;
      }
      return new Error(msg + "; nothing written");
    };
    if (k === "regex") {
      const r = runRegex(s, e.regex, e.flags || "", conv(e.new, false), i);
      if (want === 0 ? r.hits.length < 1 : r.hits.length !== want) {
        throw new Error(`edit ${i + 1}: regex matched ${r.hits.length} time(s), expected ${want === 0 ? "at least 1" : want}; nothing written`);
      }
      s = r.text;
      report[i] = { edit: i + 1, kind: k, replaced: r.hits.length, at: r.hits.slice(0, MAX_PLACES).map((h) => place(s, h.off, h.off + h.len)) };
      return;
    }
    const raw = /\r/.test(e[k]);
    const needle = conv(e[k], raw);
    const add = conv(e.new, raw);
    const found = s.split(needle).length - 1;
    if (want === 0 ? found < 1 : found !== want) throw bad(found, needle);
    const piece = k === "old" ? add : k === "after" ? needle + add : add + needle;
    const places = [];
    let out = "", pos = 0;
    for (let p = s.indexOf(needle); p !== -1; p = s.indexOf(needle, pos)) {
      out += s.slice(pos, p);
      const newFrom = k === "after" ? out.length + needle.length : out.length;
      places.push([newFrom, newFrom + add.length]);
      out += piece; pos = p + needle.length;
    }
    s = out + s.slice(pos);
    report[i] = {
      edit: i + 1, kind: k, [k === "old" ? "replaced" : "inserted"]: found,
      ...(needle !== e[k] || add !== e.new ? { line_endings: "crlf" } : {}),
      at: places.slice(0, MAX_PLACES).map(([f, to]) => place(s, f, to)),
    };
  });
  return { text: s, report };
}
const toEolLocal = (text, eol) => (eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text);
