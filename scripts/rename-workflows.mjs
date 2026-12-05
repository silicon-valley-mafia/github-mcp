// One-off (owner request 2026-12-05): give every workflow a categorized name so the Actions list groups itself:
//   admin: ...  owner switches for the admin page
//   ops:   ...  what keeps the server running (runner, deploy, settings, snapshots, housekeeping, reminders)
//   setup: ...  one-time set-up
//   dev:   ...  tests and probes (only needed while developing)
// The MCP server refuses every write to .github/workflows (by design), so the OWNER runs this locally:
//   git fetch && git switch chore/workflow-names && git pull
//   node scripts/rename-workflows.mjs
//   git commit -am "workflow names: admin / ops / setup / dev prefixes" && git push
// It only changes the listed lines, refuses if a file does not look as expected, and is safe to run twice.
import { readFileSync, writeFileSync } from "node:fs";

const W = ".github/workflows/";
const RENAMES = [
  ["admin-enable.yml", 'name: "admin page - ENABLE"', 'name: "admin: turn admin page ON"'],
  ["admin-disable.yml", 'name: "admin page - DISABLE"', 'name: "admin: turn admin page OFF"'],
  ["runner.yml", 'name: "custom GitHub MCP - runner"', 'name: "ops: runner (started by the Worker)"'],
  ["deploy.yml", 'name: "custom GitHub MCP - test and deploy Worker"', 'name: "ops: test + deploy Worker"'],
  ["worker-settings.yml", 'name: "custom GitHub MCP - Worker settings"', 'name: "ops: apply Worker settings"'],
  ["profiles-snapshot.yml", 'name: "profiles - snapshot"', 'name: "ops: profiles snapshot"'],
  ["housekeeping.yml", 'name: "custom GitHub MCP - Actions housekeeping"', 'name: "ops: Actions housekeeping"'],
  ["token-expiry.yml", 'name: "custom GitHub MCP - token expiry reminder"', 'name: "ops: token expiry reminder"'],
  ["repo-pointers.yml", 'name: "custom GitHub MCP - set private repo pointers"', 'name: "setup: private repo pointers (one-time)"'],
  ["e2e.yml", 'name: "custom GitHub MCP - end-to-end test"', 'name: "dev: test - end-to-end"'],
  ["e2e-tools.yml", 'name: "custom GitHub MCP - tool matrix"', 'name: "dev: test - tool matrix"'],
  ["e2e-protocol.yml", 'name: "custom GitHub MCP - protocol check"', 'name: "dev: test - protocol"'],
  ["e2e-safety.yml", 'name: "custom GitHub MCP - write-safety test"', 'name: "dev: test - write safety"'],
  ["e2e-oauth.yml", 'name: "custom GitHub MCP - OAuth sign-in check"', 'name: "dev: test - OAuth sign-in"'],
  ["e2e-git.yml", 'name: "custom GitHub MCP - git sessions test"', 'name: "dev: test - git sessions"'],
  ["e2e-gh.yml", 'name: "custom GitHub MCP - gh CLI test"', 'name: "dev: test - gh CLI"'],
  ["e2e-load.yml", 'name: "custom GitHub MCP - upload load test"', 'name: "dev: test - upload load"'],
  ["e2e-layout.yml", 'name: "custom GitHub MCP - layout test"', 'name: "dev: test - runner layout"'],
  ["local-mode.yml", "name: local-mode", 'name: "dev: test - local mode (Linux / macOS / Windows)"'],
  ["container.yml", "name: container", 'name: "dev: test - container image"'],
  ["tunnel-probe.yml", 'name: "tunnel probe (named tunnel / Workers VPC feasibility)"', 'name: "dev: probe - named tunnel feasibility"'],
  ["vpc-probe.yml", 'name: "VPC probe (named tunnel through Workers VPC, end to end)"', 'name: "dev: probe - Workers VPC end to end"'],
  // comments / summary text that name other workflows
  ["admin-enable.yml", 'until "admin page - DISABLE" runs', 'until "admin: turn admin page OFF" runs'],
  ["admin-enable.yml", "until **admin page - DISABLE** runs", "until **admin: turn admin page OFF** runs"],
  ["deploy.yml", 'the workflow "custom GitHub MCP - Worker settings"', 'the workflow "ops: apply Worker settings"'],
];

let changed = 0, already = 0;
const problems = [];
const files = new Map();
for (const [f, from, to] of RENAMES) {
  const p = W + f;
  let s = files.has(p) ? files.get(p) : readFileSync(p, "utf8");
  // whole-line match for the name lines (first line of the file or its own line), substring for the rest
  const isName = from.startsWith("name:");
  const lines = s.split("\n");
  if (isName) {
    const iOld = lines.findIndex((l) => l === from);
    const iNew = lines.findIndex((l) => l === to);
    if (iOld >= 0) { lines[iOld] = to; s = lines.join("\n"); changed++; }
    else if (iNew >= 0) already++;
    else problems.push(`${p}: neither "${from}" nor "${to}" found as a line`);
  } else {
    const n = s.split(from).length - 1;
    if (n === 1) { s = s.replace(from, to); changed++; }
    else if (n === 0 && s.includes(to)) already++;
    else problems.push(`${p}: "${from}" found ${n} times`);
  }
  files.set(p, s);
}
if (problems.length) { console.error("NOTHING WRITTEN:\n" + problems.join("\n")); process.exit(1); }
for (const [p, s] of files) writeFileSync(p, s);
console.log(`done: ${changed} changed, ${already} already renamed, ${files.size} files`);
