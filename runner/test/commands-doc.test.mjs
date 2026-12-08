import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { renderAll, noteProblems, orphanPages, parseNote, allCommands, groupOf, exampleCall, CMD_DIR, NOTE_SECTIONS } from "../../scripts/gen-commands-doc.mjs";
import { buildSnapshot, slimTool } from "../../scripts/snapshot-official-tools.mjs";

// docs/commands/ is the per-command reference (TODO #151): one page per command, generated from the tool schemas, the
// official-tool snapshot and the hand-written notes. A tool added, renamed or changed without its docs fails here:
// write docs/commands/notes/<name>.md and run `node scripts/gen-commands-doc.mjs`.
const files = renderAll();

test("every page in docs/commands matches the generator", () => {
  const stale = Object.entries(files).filter(([f, text]) => {
    const p = path.join(CMD_DIR, f);
    return !fs.existsSync(p) || fs.readFileSync(p, "utf8") !== text;
  }).map(([f]) => f);
  assert.deepEqual(stale, [], "stale pages: run node scripts/gen-commands-doc.mjs and commit docs/commands/");
});

test("no page without a command, no note without a command", () => {
  assert.deepEqual(orphanPages(files), []);
  assert.deepEqual(noteProblems().filter((p) => /no such command/.test(p)), []);
});

test("every command of this server and the Worker has a complete hand-written note", () => {
  assert.deepEqual(noteProblems(), []);
  const own = allCommands().filter((c) => c.source !== "official");
  assert.ok(own.length >= 45, `only ${own.length} own commands`);
  for (const c of own) for (const s of NOTE_SECTIONS) assert.match(files[`${c.name}.md`], new RegExp(`^## ${s}$`, "m"), `${c.name}: ${s}`);
});

test("the index lists every command exactly once and the counts add up", () => {
  const all = allCommands();
  const idx = files["README.md"];
  for (const c of all) {
    const hits = idx.split(`[\`${c.name}\`](${c.name}.md)`).length - 1;
    assert.equal(hits, 1, `${c.name} listed ${hits} times`);
  }
  assert.match(idx, new RegExp(`\\*\\*${all.length}\\*\\*`));
  assert.equal(all.filter((c) => groupOf(c.name) === "Other").length, 0, "every command belongs to a named group");
});

test("relative links between pages resolve", () => {
  for (const [f, text] of Object.entries(files)) {
    for (const m of text.matchAll(/\]\(([a-z0-9_]+)\.md(#[^)]*)?\)/g)) assert.ok(`${m[1]}.md` in files, `${f} links to missing ${m[1]}.md`);
  }
});

test("fork-safe: no deployment names, addresses or tokens in the generated docs or the notes", () => {
  const bad = /trycloudflare\.com|workers\.dev|ghp_[A-Za-z0-9]{10}|github_pat_|silicon-valley|deepesh/i;
  for (const [f, text] of Object.entries(files)) assert.doesNotMatch(text, bad, f);
});

test("noteProblems: an own command without a note and a note without a command are reported; official notes optional", () => {
  const good = NOTE_SECTIONS.map((s) => `## ${s}\n\nx\n`).join("\n");
  const all = [{ name: "mine", source: "server" }, { name: "theirs", source: "official" }, { name: "w", source: "worker" }];
  const probs = noteProblems(all, new Map([["w", good], ["ghost", good]]));
  assert.deepEqual(probs.sort(), ["mine: no docs/commands/notes/mine.md", "notes/ghost.md: no such command"]);
  assert.deepEqual(noteProblems(all, new Map([["mine", good], ["w", good], ["theirs", "## When to use\n\nx\n"]])),
    ["theirs: missing section \"## Example call\"", "theirs: missing section \"## Example reply\"", "theirs: missing section \"## Limits and refusals\"", "theirs: missing section \"## Related\""]);
});

test("parseNote: missing, empty, duplicate and out-of-order sections are reported", () => {
  const good = NOTE_SECTIONS.map((s) => `## ${s}\n\nx\n`).join("\n");
  assert.deepEqual(parseNote(good).errors, []);
  assert.match(parseNote(good.replace("## Related\n\nx\n", "")).errors.join(), /missing section "## Related"/);
  assert.match(parseNote(good.replace("## Related\n\nx", "## Related\n\n")).errors.join(), /"## Related" is empty/);
  assert.match(parseNote(good + "\n## Related\n\ny\n").errors.join(), /twice/);
  const swapped = ["Example call", "When to use", "Example reply", "Limits and refusals", "Related"].map((s) => `## ${s}\n\nx\n`).join("\n");
  assert.match(parseNote(swapped).errors.join(), /out of order/);
  assert.match(parseNote("intro\n" + good).errors.join(), /before the first/);
});

test("generated example call fills required arguments and the first sub-action", () => {
  const c = { name: "issue_read", source: "official", inputSchema: { properties: { owner: { type: "string" }, repo: { type: "string" },
    issue_number: { type: "number" }, method: { type: "string", enum: ["get", "get_comments"] } }, required: ["owner", "repo", "issue_number"] } };
  const j = JSON.parse(exampleCall(c).split("\n").slice(2, -1).join("\n"));
  assert.deepEqual(j, { tool: "issue_read", arguments: { owner: "your-name", repo: "your-repo", issue_number: 1, method: "get" } });
});

test("snapshot: own tools skipped, wrapper arguments folded, server notes cut", () => {
  const t = { name: "list_x", description: "List x [custom-github-mcp: all_pages=true ...]", annotations: { title: "List x", readOnlyHint: true },
    inputSchema: { properties: { owner: { type: "string", "x-mcp-header": "owner" }, verbosity: { type: "string" }, all_pages: { type: "boolean" } }, required: ["owner"] } };
  const s = slimTool(t);
  assert.equal(s.description, "List x");
  assert.deepEqual(s.wrappers, ["all_pages", "verbosity"]);
  assert.deepEqual(Object.keys(s.properties), ["owner"]);
  assert.equal(s.properties.owner["x-mcp-header"], undefined);
  const snap = buildSnapshot([t, { ...t, name: "commit_files" }], { skip: new Set(["commit_files"]), date: "2026-01-01", source: "test" });
  assert.deepEqual(snap.tools.map((x) => x.name), ["list_x"]);
});

test("officialDrift: added = live official names not in the snapshot (own tools ignored), removed = snapshot names gone", async () => {
  const { officialDrift, ownToolNames } = await import("../../scripts/snapshot-official-tools.mjs");
  assert.deepEqual(officialDrift(["a_tool", "b_tool"], ["b_tool", "c_tool", "commit_files"], new Set(["commit_files"])), { added: ["c_tool"], removed: ["a_tool"] });
  assert.deepEqual(officialDrift(["a_tool"], ["a_tool"]), { added: [], removed: [] });
  const own = await ownToolNames();
  for (const n of ["commit_files", "wake_runner", "github", "server_info"]) assert.ok(own.has(n), n);
  const snap = JSON.parse(fs.readFileSync(new URL("../../docs/commands/official-tools.json", import.meta.url), "utf8"));
  assert.equal(snap.tools.filter((t) => own.has(t.name)).length, 0, "snapshot holds no own tool");
});
