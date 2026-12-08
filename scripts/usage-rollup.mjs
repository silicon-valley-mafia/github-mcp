#!/usr/bin/env node
// #160 part 2: build a day's usage rollup from its raw audit .jsonl (backfill for days before the rollup existed, or a
// rebuild after a USAGE_ROLLUP=off period). Same code as the live path (runner/usage-rollup.mjs), so both agree.
//   node scripts/usage-rollup.mjs <day.jsonl> [out.json]      (day taken from the file name yyyy-mm-dd.jsonl)
// Prints the JSON when no out file is given. Lines that are not JSON are skipped and counted on stderr.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rollupOf, stringifyRollup } from "../runner/usage-rollup.mjs";

export function rollupFromJsonl(text, day) {
  const events = [];
  let bad = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { bad++; }
  }
  return { rollup: rollupOf(day, events), bad };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [inFile, outFile] = process.argv.slice(2);
  const m = /(\d{4}-\d\d-\d\d)\.jsonl$/.exec(inFile || "");
  if (!m) { console.error("usage: node scripts/usage-rollup.mjs <yyyy-mm-dd.jsonl> [out.json]"); process.exit(2); }
  const { rollup, bad } = rollupFromJsonl(fs.readFileSync(inFile, "utf8"), m[1]);
  if (bad) console.error(`skipped ${bad} line(s) that are not JSON`);
  const text = stringifyRollup(rollup);
  if (outFile) { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, text); console.error(`${outFile}: ${rollup.events} events, ${text.length} bytes`); }
  else process.stdout.write(text);
}
