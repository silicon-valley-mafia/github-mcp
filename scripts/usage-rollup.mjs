#!/usr/bin/env node
// #160 part 2: build a day's usage rollup from its raw audit .jsonl (backfill for days before the rollup existed, or a
// rebuild after a USAGE_ROLLUP=off period). Same code as the live path (runner/usage-rollup.mjs), so both agree.
//   node scripts/usage-rollup.mjs <day.jsonl> [out.json]      (day taken from the file name yyyy-mm-dd.jsonl)
// Preview skips invalid lines. Publishing requires a complete day and removes its sibling repair marker.
// --repo is used by usage-rebuild.yml; all reads use one commit and the ref update is fast-forward only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectRollup, rollupOf, stringifyRollup, usageSettings } from "../runner/usage-rollup.mjs";

export function rollupFromJsonl(text, day) {
  const events = [];
  let bad = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e?.tool === "-" && e.decision === "note" && /^buffer_overflow_dropped_\d+$/.test(e.code)) continue;
      if (typeof e?.at !== "string" || !e.at.startsWith(day + "T") || !Number.isFinite(Date.parse(e.at)) ||
          typeof e.tool !== "string" || !e.tool || typeof e.decision !== "string" || !e.decision) bad++;
      else events.push(e);
    } catch { bad++; }
  }
  return { rollup: rollupOf(day, events), bad };
}

export function rebuildDay(raw, day, current = null, force = false) {
  const { rollup, bad } = rollupFromJsonl(raw, day);
  if (bad || !rollup.events) throw Error("Incomplete or empty audit day; rebuild refused");
  const old = inspectRollup(current, day);
  if (old.status === "unavailable") throw Error("Rollup unavailable");
  if (old.rollup?.rate) rollup.rate = old.rollup.rate; // samples are not in the raw log
  if (!force && rollup.events < old.rollup?.events) throw Error("Fewer events than current rollup; use force");
  const text = stringifyRollup(rollup);
  if (inspectRollup(text, day).status !== "valid") throw Error("Invalid rebuild");
  return text;
}

export async function rebuildRepo(day, env = process.env, request = fetch) {
  const repo = env.PTR_AUDIT_LOG_REPO;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "")) throw Error("Missing audit repository");
  const token = env.AUDIT_LOG_TOKEN_IN || env.MCP_GH_PAT;
  const api = async (path, method = "GET", body, raw = false) => {
    const response = await request(`https://api.github.com/repos/${repo}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (raw && response.status === 404) return null;
    if (!response.ok) throw Error(`GitHub ${method} failed (HTTP ${response.status})`);
    return raw ? new Uint8Array(await response.arrayBuffer()) : response.json();
  };
  const branch = (env.BRANCH_IN || "").trim() || (await api("")).default_branch;
  const ref = branch.split("/").map(encodeURIComponent).join("/");
  const head = (await api(`/git/ref/heads/${ref}`)).object.sha;
  const read = path => api(`/contents/${path}?ref=${head}`, "GET", undefined, true);
  const audit = (env.AUDIT_DIR_IN || "").trim().replace(/^\/+|\/+$/g, "") || "github-mcp-audit";
  if (usageSettings({ USAGE_DIR: audit }).dir !== audit) throw Error("Invalid audit directory");
  const usage = usageSettings({ USAGE_DIR: env.USAGE_DIR_IN }).dir;
  const stem = `${day.slice(0, 7)}/${day}`;
  const file = `${usage}/${stem}.json`, marker = `${usage}/${stem}.rebuild.json`;
  const [raw, current, repair] = await Promise.all([read(`${audit}/${stem}.jsonl`), read(file), read(marker)]);
  if (!raw) throw Error("Missing audit log");
  const preview = env.DRY_RUN === "true";
  const text = rebuildDay(new TextDecoder("utf-8", { fatal: true }).decode(raw), day, current, preview || env.FORCE === "true");
  const previous = inspectRollup(current, day);
  const summary = `${day}: ${previous.rollup?.events ?? previous.status} -> ${JSON.parse(text).events} events`;
  if (preview) return `${summary} (dry run)`;
  if (repair === null && current && Buffer.from(text).equals(current)) return `${summary} (unchanged)`;
  const tree = [{ path: file, mode: "100644", type: "blob", content: text }];
  if (repair !== null) tree.push({ path: marker, mode: "100644", type: "blob", sha: null });
  const base = (await api(`/git/commits/${head}`)).tree.sha;
  const next = await api("/git/trees", "POST", { base_tree: base, tree });
  const commit = await api("/git/commits", "POST", { message: `usage rollup: rebuild ${day}`, tree: next.sha, parents: [head] });
  await api(`/git/refs/heads/${ref}`, "PATCH", { sha: commit.sha, force: false });
  return `${summary} (written ${commit.sha.slice(0, 8)})`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [inFile, outFile] = process.argv.slice(2);
  if (inFile === "--repo") {
    try {
      const day = process.env.DAY_IN || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(day).toISOString().slice(0, 10) !== day || day >= new Date().toISOString().slice(0, 10)) throw Error("Expected a past UTC day");
      const summary = await rebuildRepo(day);
      console.log(summary);
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
    } catch (e) {
      console.error(/^GitHub (GET|POST|PATCH) failed \(HTTP \d+\)$/.test(e.message) || e.message === "Fewer events than current rollup; use force" ? e.message : "Rebuild failed: check past UTC date, audit data and access");
      process.exitCode = 1;
    }
  } else {
  const m = /(\d{4}-\d\d-\d\d)\.jsonl$/.exec(inFile || "");
  if (!m) { console.error("usage: node scripts/usage-rollup.mjs <yyyy-mm-dd.jsonl> [out.json]"); process.exit(2); }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(inFile));
  if (outFile) {
    const text = rebuildDay(raw, m[1], fs.existsSync(outFile) ? fs.readFileSync(outFile) : null);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const staging = `${outFile}.${process.pid}.new`;
    fs.writeFileSync(staging, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(staging, outFile);
    if (path.basename(outFile) === `${m[1]}.json`) fs.rmSync(path.join(path.dirname(outFile), `${m[1]}.rebuild.json`), { force: true });
  } else {
    const { rollup, bad } = rollupFromJsonl(raw, m[1]);
    if (bad) console.error(`skipped ${bad} invalid line(s)`);
    process.stdout.write(stringifyRollup(rollup));
  }
  }
}
