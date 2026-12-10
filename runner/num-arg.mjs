// Numeric tool arguments, one rule for all (bug hunt 2026-12-10, live): grep_repo max_matches 0 quietly meant 200,
// context 9 quietly meant 3; search limit 0 answered `results: []` (looks like "nothing found"); search_job_log offset -4
// quietly searched from line 1. A value below the minimum is a caller bug - say so. Above the documented maximum it is
// capped as before (the maximum is in every tool description).
//   missing (undefined / null / "") -> def;  not a number -> refused;  < lo -> refused;  > hi -> hi;  else rounded.
export function numArg(v, name, lo, hi, def) {
  if (v === undefined || v === null || v === "") return def;
  const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number (got ${String(JSON.stringify(v)).slice(0, 40)})`);
  const r = Math.round(n);
  if (r < lo) throw new Error(`${name} ${r}: give ${lo} or more${Number.isFinite(hi) && hi < Number.MAX_SAFE_INTEGER ? ` (at most ${hi})` : ""}`);
  return Math.min(hi, r);
}
