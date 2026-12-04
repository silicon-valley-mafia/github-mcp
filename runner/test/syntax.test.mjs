import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Every runner/*.mjs must at least compile. Most are imported by unit tests, but the e2e-*.mjs scripts run only in
// live workflows on main - a syntax error there (2026-12-04: a `//` comment swallowed `} catch {}` on a one-line try,
// PR #124) passed CI and was found only by the next live e2e run.
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort();

test("runner/*.mjs: every file compiles (node --check), e2e scripts included", () => {
  assert.ok(files.includes("e2e-tools.mjs") && files.length >= 20, `found ${files.length} files`);
  const bad = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ["--check", path.join(dir, f)], { encoding: "utf8" });
    if (r.status !== 0) bad.push(`${f}: ${(r.stderr || "").split("\n").filter((l) => /Error/.test(l))[0] || `exit ${r.status}`}`);
  }
  assert.deepEqual(bad, []);
});

test("the check really catches the 2026-12-04 mistake", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "syntax-"));
  try {
    const f = path.join(tmp, "x.mjs");
    fs.writeFileSync(f, "async function g() { try { await 1; f(); // note } catch {}\n}\n");
    assert.notEqual(spawnSync(process.execPath, ["--check", f]).status, 0);
    fs.writeFileSync(f, "async function g() { try { await 1; f(/* note */); } catch {}\n}\n");
    assert.equal(spawnSync(process.execPath, ["--check", f]).status, 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
