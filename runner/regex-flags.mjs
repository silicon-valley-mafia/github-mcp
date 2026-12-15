// Agents often write PCRE / Python inline flags at the start of a pattern: (?i)foo, (?is)a.b, (?m)^x. JavaScript
// regexes refuse them ("Invalid group"; seen live 2026-12-15: grep_repo "(?i)encrypt.{0,20}(default|...)").
// A LEADING group of i / m / s applies to the whole pattern there, exactly like a JavaScript flag, so it is moved
// into the flags. Anything else (a later group, (?x), (?i:...) modifiers) is left to RegExp and its own error.
const LEAD = /^\(\?([a-zA-Z]+)\)/;

export function leadingFlags(pattern, flags = "") {
  const p = String(pattern ?? "");
  const m = LEAD.exec(p);
  if (!m || /[^ims]/.test(m[1])) return { pattern: p, flags };
  let f = String(flags || "");
  for (const ch of m[1]) if (!f.includes(ch)) f += ch;
  const rest = p.slice(m[0].length);
  if (!rest) throw new Error(`pattern "${p}" has only the flag group ${m[0]}; add what to match after it`);
  return { pattern: rest, flags: f, inline: m[0] };
}
