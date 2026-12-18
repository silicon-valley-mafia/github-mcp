// Regenerates fixtures/timed-main-parity.json from a checkout of PINNED MAIN (review #453 finding 5, part A).
//   git worktree add /tmp/main 62bdef517bcbc8f4e5080834f13559a32604dbc1
//   node worker/test/fixtures/gen-timed-main-parity.mjs /tmp/main/worker/src 62bdef517bcbc8f4e5080834f13559a32604dbc1
// The scenario (fixtures/timed-parity-scenario.mjs) is run TWICE on that tree; the two runs must be identical.
import fs from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import nodePath from "node:path";
import { load, run } from "./timed-parity-scenario.mjs";

const [src, commit] = process.argv.slice(2);
if (!src || !/^[0-9a-f]{40}$/.test(commit || "")) { console.error("usage: node gen-timed-main-parity.mjs <path to main worker/src> <full commit sha>"); process.exit(2); }
const mods = await load(pathToFileURL(nodePath.resolve(src) + nodePath.sep));
if (mods.tap) { console.error("this tree has timed-tap.js: it is not the pinned base"); process.exit(2); }
const a = await run(mods, "none"), b = await run(mods, "none");
const sa = await run(mods, "none", { stepped: true }), sb = await run(mods, "none", { stepped: true }); // 3f-7: 1 ms per clock read
if (JSON.stringify(a) !== JSON.stringify(b) || JSON.stringify(sa) !== JSON.stringify(sb)) { console.error("the scenario is not deterministic on this tree"); process.exit(1); }
const out = {
  _generated: {
    what: "Classic replies of pinned main for the fixed-clock / fixed-entropy scenario: status, headers, raw body bytes (base64), waitUntil counts, KV operations, outside calls.",
    from_commit: commit,
    script: "worker/test/fixtures/gen-timed-main-parity.mjs",
    scenario: "worker/test/fixtures/timed-parity-scenario.mjs",
    regenerate: "node worker/test/fixtures/gen-timed-main-parity.mjs <checkout of from_commit>/worker/src " + commit,
    node: process.version,
    do_not_edit: "generated; never produced from the head tree",
  },
  binding: a.binding,
  steps: a.steps,
  stepped: sa.steps, // 3f-7: the stepped-clock scenario (/wake + files around the expiry instant)
};
const file = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "timed-main-parity.json");
fs.writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log(`wrote ${file}: ${a.steps.length} steps + ${sa.steps.length} stepped`);
