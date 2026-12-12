// custom GitHub MCP - regular expressions from callers with a time limit (bug hunt 2026-12-13).
// Problem: one runner process serves every connection, and JavaScript runs a regular expression to the end without
// yielding. A caller's pattern with nested repeats - (a+)+$, (.*)*x, (\w+\s?)+$ - can take minutes or years on one
// unlucky line (catastrophic backtracking), and while it runs NO other call on the runner gets an answer.
// Fix: run caller regexes inside a node:vm context with a timeout. V8 interrupts the regex when the time is up, the
// call fails with a clear message, and the runner carries on. The budget is shared by the whole tool call.
import vm from "node:vm";

export const REGEX_BUDGET_MS = 20000;
let budgetMs = REGEX_BUDGET_MS;
// tests only: a short budget so a runaway pattern fails in milliseconds; no argument = back to the default
export function setRegexBudget(ms) { budgetMs = ms === undefined ? REGEX_BUDGET_MS : ms; }

// one pass over all lines of a file: [line index, match start, match length] for each matching line
const LINES = new vm.Script(
  "(() => { const out = []; for (let i = 0; i < lines.length; i++) { re.lastIndex = 0; const m = re.exec(lines[i]); " +
  "if (m) out.push([i, m.index, m[0].length]); } return out; })()");
const TEST = new vm.Script("(re.lastIndex = 0, re.test(s))");
const REPLACE = new vm.Script("s.replace(re, by)");

export function regexTimeoutMessage(ms) {
  return `the regular expression ran for more than ${ms / 1000} s, so the call was stopped (nested repeats such as ` +
    "(a+)+ or (.*)* can take practically forever on some lines); simplify the pattern - nothing was changed";
}

// A runner with one shared time budget: lines(re, lines), test(re, s), replace(re, s, by).
export function regexRunner(ms = budgetMs) {
  const end = Date.now() + ms;
  const ctx = vm.createContext({ re: null, lines: null, s: null, by: null });
  const run = (script) => {
    const left = end - Date.now();
    if (left <= 0) throw new Error(regexTimeoutMessage(ms));
    try { return script.runInContext(ctx, { timeout: Math.max(1, Math.ceil(left)) }); }
    catch (e) {
      if (e && e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new Error(regexTimeoutMessage(ms));
      throw e;
    } finally { ctx.lines = null; ctx.s = null; ctx.by = null; ctx.re = null; }
  };
  return {
    lines(re, lines) { ctx.re = re; ctx.lines = lines; return Array.from(run(LINES), (x) => ({ i: x[0], at: x[1], len: x[2] })); },
    test(re, s) { ctx.re = re; ctx.s = String(s); return run(TEST) === true; },
    replace(re, s, by) { ctx.re = re; ctx.s = String(s); ctx.by = by; return String(run(REPLACE)); },
  };
}
