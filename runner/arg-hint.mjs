// "did you mean" for unknown arguments (bug hunt 2026-12-13: the audit log showed per_page for perPage, keep_fields for
// fields - each cost a second call because the refusal only listed every accepted name).
// Strict on purpose: a wrong hint is worse than none. Matches the same name in another case / with _ or -
// (per_page -> perPage, Repo -> repo), a 1-letter slip (2 for names of 6+ letters), or one name inside the other (5+).
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

function dist(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length];
}

// Names from other tools that mean one of ours (audit 2026-12-15: github_api {jq: ...} from the gh CLI habit).
// Only used when the target name is really accepted by the tool.
const ALIASES = { jq: "fields" };

export function closestArg(name, known) {
  const w = norm(name);
  if (!w) return null;
  if (ALIASES[w] && known.includes(ALIASES[w])) return ALIASES[w];
  let best = null;
  for (const k of known) {
    const r = norm(k);
    let score = null;
    if (r === w) score = 0;
    else if (dist(w, r) <= (w.length >= 6 ? 2 : 1) && Math.min(w.length, r.length) >= 4) score = dist(w, r);
    else if (Math.min(w.length, r.length) >= 5 && (w.includes(r) || r.includes(w))) score = 3;
    if (score !== null && (!best || score < best[0])) best = [score, k];
  }
  return best ? best[1] : null;
}

// " (did you mean perPage?)" / " (did you mean perPage for per_page, repo for Repo?)" or "".
export function argHint(unknown, known) {
  const pairs = [];
  for (const u of unknown) { const k = closestArg(u, known); if (k) pairs.push([k, u]); }
  if (!pairs.length) return "";
  if (unknown.length === 1) return ` (did you mean ${pairs[0][0]}?)`;
  return ` (did you mean ${pairs.map(([k, u]) => `${k} for ${u}`).join(", ")}?)`;
}
