import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { failText } from "../aggregator.mjs";

test("failText names the tool once", () => {
  assert.equal(failText("git_session_write", 'git_session_write: refused path "../x" (".." would leave the work tree). Nothing was changed.'),
    'git_session_write failed: refused path "../x" (".." would leave the work tree). Nothing was changed.');
  assert.equal(failText("append_text", 'refused path "t/"'), 'append_text failed: refused path "t/"');
  // another tool's name inside the message stays (it says where the error came from)
  assert.equal(failText("wiki", "git_session_open: clone failed"), "wiki failed: git_session_open: clone failed");
  // only an exact "<name>: " prefix is dropped
  assert.equal(failText("git_run", "git_run_x: y"), "git_run failed: git_run_x: y");
  assert.equal(failText("x", undefined), "x failed: ");
});

test("every '<tool> failed:' reply in the aggregator goes through failText", () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "aggregator.mjs"), "utf8");
  assert.equal((src.match(/\$\{params\.name\} failed:/g) || []).length, 0);
  assert.ok((src.match(/failText\(params\.name, /g) || []).length >= 6);
});
