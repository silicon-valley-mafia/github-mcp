import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { renderToolsDoc, DOC_PATH } from "../../scripts/gen-tools-doc.mjs";

// docs/TOOLS.md is generated from the tool schemas (TODO-6 #80). A tool added or changed without regenerating the
// reference fails here: run `node scripts/gen-tools-doc.mjs` and commit docs/TOOLS.md.
test("docs/TOOLS.md matches the code", () => {
  const want = renderToolsDoc();
  const have = fs.readFileSync(DOC_PATH, "utf8");
  assert.ok(have === want, "docs/TOOLS.md is out of date: run node scripts/gen-tools-doc.mjs and commit the result");
});

test("every own tool and the Worker tools have a section; no addresses or tokens", () => {
  const doc = renderToolsDoc();
  for (const n of ["wake_runner", "github", "github_tools", "github_call", "download_folder", "git_branch_transfer", "commit_files", "server_info"]) {
    assert.match(doc, new RegExp(`^### \`${n}\`$`, "m"), n);
  }
  assert.doesNotMatch(doc, /trycloudflare\.com|workers\.dev|ghp_|github_pat_/);
});
