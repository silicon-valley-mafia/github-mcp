// custom GitHub MCP - dry runs for writes (research #83 item 30; Terraform-style plan / apply).
//   commit_files / patch_text / append_text {..., dry_run: true}
//     -> the SAME code path builds the change, nothing is written (not even blobs), and the reply shows per file:
//        create / modify / delete / unchanged / not_found, bytes and blob shas before/after, a unified diff for text,
//        plus `plan` = p2.<branch head>.<digest of message + exact changes>.<message hash>.<file-list hash>.
//     (p2, 2026-12-10: the two short hashes let a refused write say WHAT differs - the message, the set of files, or
//     a file's content - instead of "other arguments, message or upload content". p1 tokens are still accepted.)
//   the same call again with plan: "<token>" (and no dry_run)
//     -> writes only if the branch is still at the planned head AND the call would write exactly the planned changes;
//        otherwise nothing is written and the reply says to run dry_run again (stale plan).
// A plan token needs no server state (it survives runner restarts) and is a binding, not a permission.
import crypto from "node:crypto";

export const DRY_RUN_DOC = "dry_run:true writes nothing and shows what would change (diff per file) plus a plan token; " +
  "the same call with plan:<token> then writes exactly that, or refuses if the branch moved (run dry_run again).";
export const DRY_RUN_PROPS = {
  dry_run: { type: "boolean", description: "Only show what would change (diff, blob shas) and return a plan token; nothing is written" },
  plan: { type: "string", description: "Token from a dry_run: write only if the branch is still at the planned commit and the changes are exactly the planned ones" },
};
export const PLAN_RE = /^p([12])\.([0-9a-f]{40})\.([0-9a-f]{24})(?:\.([0-9a-f]{8})\.([0-9a-f]{8}))?$/;
export const DIFF_LIMITS = { fileBytes: 512 * 1024, fileChars: 20000, totalChars: 60000, context: 3, cells: 4000000 };

const blobSha = (buf) => crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
const encPath = (p) => String(p).split("/").map(encodeURIComponent).join("/");

export function planDigest(message, files) {
  const changes = files.map((f) => [f.path, f.delete ? "D" : blobSha(f.bytes)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return crypto.createHash("sha256").update(JSON.stringify([String(message), changes])).digest("hex").slice(0, 24);
}
const h8 = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 8);
const fileList = (files) => files.map((f) => [f.path, f.delete ? "D" : "W"]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
export function planParts(message, files) {
  return { digest: planDigest(message, files), msg: h8(String(message)), set: h8(JSON.stringify(fileList(files))) };
}
export function makePlan(head, message, files) {
  const p = planParts(message, files);
  return `p2.${head}.${p.digest}.${p.msg}.${p.set}`;
}
export function parsePlan(token) {
  const m = PLAN_RE.exec(String(token || "").trim());
  if (!m || (m[1] === "2") !== (m[4] !== undefined)) {
    throw new Error("plan must be the token a dry_run returned (p2.<40 hex>.<24 hex>.<8 hex>.<8 hex>); nothing written");
  }
  return m[1] === "2" ? { head: m[2], digest: m[3], msg: m[4], set: m[5] } : { head: m[2], digest: m[3] };
}

// null when the call would write exactly the planned changes, else the refusal text - naming what differs when the
// token is a p2 one (the ChatGPT connection repeated a bare "differ from the plan" refusal 5x on 2026-12-09).
export function planMismatch(planned, message, files) {
  const p = planParts(message, files);
  if (p.digest === planned.digest) return null;
  const tail = "; nothing written - run dry_run again";
  if (!planned.msg) return `these changes differ from the plan (other arguments, message or upload content)${tail}`;
  const what = [];
  if (p.msg !== planned.msg) what.push("the commit message is not the one in the dry run");
  if (p.set !== planned.set) {
    const now = fileList(files).map(([path, k]) => (k === "D" ? `${path} (delete)` : path));
    what.push(`the files written or deleted are not the ones in the dry run (this call: ${now.slice(0, 10).join(", ")}${now.length > 10 ? `, +${now.length - 10} more` : ""})`);
  }
  if (!what.length) what.push("the new content of at least one file is not the one in the dry run (other text, edits or upload)");
  return `these changes differ from the plan: ${what.join("; ")}${tail}`;
}

// dry_run / plan arguments of a write tool -> { dryRun, plan } (refuses both at once and wrong types).
export function planArgs(a) {
  if (a.dry_run !== undefined && typeof a.dry_run !== "boolean") throw new Error("dry_run must be true or false");
  if (a.plan !== undefined && a.plan !== null && typeof a.plan !== "string") throw new Error("plan must be a string");
  const dryRun = a.dry_run === true, plan = a.plan || null;
  if (dryRun && plan) throw new Error("give dry_run (make a plan) OR plan (write it), not both");
  if (plan) parsePlan(plan);
  return { dryRun, plan };
}

const isText = (buf) => !buf.includes(0) && Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
// Lines of a text; a last line without "\n" carries NOEOL so a newline-only change still shows (as git does).
const NOEOL = "\u0000noeol";
const splitLines = (s) => {
  if (s === "") return [];
  const l = s.split("\n");
  if (l[l.length - 1] === "") l.pop(); else l[l.length - 1] += NOEOL;
  return l;
};
const showLine = (op, line) => (line.endsWith(NOEOL) ? `${op}${line.slice(0, -NOEOL.length)}\n\\ No newline at end of file` : op + line);

// Line diff: common prefix/suffix trimmed, LCS on the middle (or replace-all when too big). -> [[op, line]] op in " -+"
export function diffOps(a, b, maxCells = DIFF_LIMITS.cells) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const A = a.slice(p, a.length - s), B = b.slice(p, b.length - s);
  const mid = [];
  if (A.length * B.length > maxCells) {
    for (const x of A) mid.push(["-", x]);
    for (const y of B) mid.push(["+", y]);
  } else {
    const n = A.length, m = B.length, w = m + 1;
    const L = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) { mid.push([" ", A[i]]); i++; j++; }
      else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) mid.push(["-", A[i++]]);
      else mid.push(["+", B[j++]]);
    }
    while (i < n) mid.push(["-", A[i++]]);
    while (j < m) mid.push(["+", B[j++]]);
  }
  return [...a.slice(0, p).map((x) => [" ", x]), ...mid, ...a.slice(a.length - s).map((x) => [" ", x])];
}

// Unified diff text (hunks with `context` lines around changes).
export function unifiedDiff(oldText, newText, path, context = DIFF_LIMITS.context) {
  const ops = diffOps(splitLines(oldText), splitLines(newText));
  const changed = ops.map((o, k) => (o[0] !== " " ? k : -1)).filter((k) => k >= 0);
  if (!changed.length) return "";
  const out = [`--- a/${path}`, `+++ b/${path}`];
  let k = 0;
  while (k < changed.length) {
    let start = Math.max(0, changed[k] - context), end = Math.min(ops.length - 1, changed[k] + context);
    while (k + 1 < changed.length && changed[k + 1] - context <= end + 1) { k++; end = Math.min(ops.length - 1, changed[k] + context); }
    let oldLine = 1, newLine = 1;
    for (let x = 0; x < start; x++) { if (ops[x][0] !== "+") oldLine++; if (ops[x][0] !== "-") newLine++; }
    const body = ops.slice(start, end + 1);
    const oc = body.filter((o) => o[0] !== "+").length, nc = body.filter((o) => o[0] !== "-").length;
    out.push(`@@ -${oc ? oldLine : oldLine - 1},${oc} +${nc ? newLine : newLine - 1},${nc} @@`);
    for (const o of body) out.push(showLine(o[0], o[1]));
    k++;
  }
  return out.join("\n") + "\n";
}

// What is at a path on a commit: { kind: "none" } | { kind: "folder" } | { kind: "file", sha, size, bytes|null }.
async function before(gh, owner, repo, p, head) {
  const r = await gh("GET", `/repos/${owner}/${repo}/contents/${encPath(p)}?ref=${head}`, undefined, { allow: [404] });
  if (r.status === 404 || !r.data) return { kind: "none" };
  if (Array.isArray(r.data)) return { kind: "folder" };
  const d = r.data;
  let bytes = null;
  if (d.encoding === "base64" && typeof d.content === "string") { // "" = an empty file (big files come as encoding "none")
    const b = Buffer.from(d.content, "base64");
    if (blobSha(b) === d.sha) bytes = b;
  }
  return { kind: "file", sha: d.sha, size: d.size ?? (bytes ? bytes.length : null), bytes };
}

// The dry-run reply for files built by a write tool at `head` (nothing is written).
export async function previewChanges(gh, { owner, repo, branch, head, message, files, emptied = new Set() }) {
  let budget = DIFF_LIMITS.totalChars;
  const out = [];
  const summary = { create: 0, modify: 0, delete: 0, unchanged: 0, not_found: 0 };
  for (const f of files) {
    let b = await before(gh, owner, repo, f.path, head);
    // A folder whose every file is deleted in this change becomes this file (checkWriteTargets decided that).
    if (b.kind === "folder" && !f.delete && emptied.has(f.path)) b = { kind: "none" };
    if (b.kind === "folder") throw new Error(`${f.path} is a folder on ${branch}; nothing would be written`);
    if (f.delete) {
      const change = b.kind === "none" ? "not_found" : "delete";
      summary[change]++;
      out.push({ path: f.path, change, ...(b.kind === "file" ? { bytes_before: b.size, blob_before: b.sha } : {}) });
      continue;
    }
    const after = blobSha(f.bytes);
    const change = b.kind === "none" ? "create" : b.sha === after ? "unchanged" : "modify";
    summary[change]++;
    const row = { path: f.path, change, ...(b.kind === "file" ? { bytes_before: b.size, blob_before: b.sha } : {}), bytes_after: f.bytes.length, blob_after: after };
    if (change !== "unchanged") {
      const oldBuf = b.kind === "none" ? Buffer.alloc(0) : b.bytes;
      if (!oldBuf) row.diff_note = "old version not available in full (over 1 MB): no diff, compare blob shas";
      else if (oldBuf.length > DIFF_LIMITS.fileBytes || f.bytes.length > DIFF_LIMITS.fileBytes) row.diff_note = "over 512 KB: no diff, compare blob shas";
      else if (!isText(oldBuf) || !isText(f.bytes)) row.diff_note = "binary: no diff, compare blob shas";
      else if (budget <= 0) row.diff_note = "diff budget for this reply used up (60,000 characters): compare blob shas";
      else {
        let d = unifiedDiff(oldBuf.toString("utf8"), f.bytes.toString("utf8"), f.path);
        const cap = Math.min(DIFF_LIMITS.fileChars, budget);
        if (d.length > cap) { d = d.slice(0, cap); row.diff_truncated = true; }
        budget -= d.length;
        row.diff = d;
      }
    }
    out.push(row);
  }
  const writes = summary.create + summary.modify + summary.delete;
  return {
    dry_run: true, written: false, owner, repo, branch, head, message, summary, files: out,
    plan: makePlan(head, message, files),
    next: writes
      ? "Nothing was written. To write exactly this, call the same tool again with the same arguments plus plan (and without dry_run). If the branch moves first, that call is refused: run dry_run again."
      : "Nothing was written. The real call would change no file's content.",
  };
}
