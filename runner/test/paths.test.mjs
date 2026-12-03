import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scratchRoot, uploadDir, dataDir, osTemp, childEnvBase, envGet } from "../paths.mjs";
import { auditSink, makeFileAppend } from "../audit-sink.mjs";

// TODO-6 #82 step 1 (owner 2026-12-03): every location configurable, logging switchable, nothing Linux-only.
const LINUX = { platform: "linux", tmpdir: "/tmp", home: "/home/u" };
const MAC = { platform: "darwin", tmpdir: "/var/folders/x/T", home: "/Users/u" };
const WIN = { platform: "win32", tmpdir: "C:\\Users\\u\\AppData\\Local\\Temp", home: "C:\\Users\\u" };

test("paths: GitHub runner defaults are exactly what they were before", () => {
  assert.equal(uploadDir({}, LINUX), "/tmp/custom-mcp-uploads");
  assert.equal(scratchRoot({}, LINUX), "/tmp");
  assert.equal(scratchRoot({ RUNNER_TEMP: "/home/runner/work/_temp" }, LINUX), "/home/runner/work/_temp");
  assert.equal(uploadDir({ RUNNER_TEMP: "/home/runner/work/_temp" }, LINUX), "/tmp/custom-mcp-uploads", "uploads never followed RUNNER_TEMP");
  assert.equal(uploadDir({ UPLOAD_DIR: "/data/up" }, LINUX), "/data/up");
});

test("paths: MCP_SCRATCH_DIR moves scratch AND default uploads; explicit UPLOAD_DIR still wins", () => {
  assert.equal(scratchRoot({ MCP_SCRATCH_DIR: "/srv/mcp", RUNNER_TEMP: "/rt" }, LINUX), "/srv/mcp");
  assert.equal(uploadDir({ MCP_SCRATCH_DIR: "/srv/mcp" }, LINUX), "/srv/mcp/custom-mcp-uploads");
  assert.equal(uploadDir({ MCP_SCRATCH_DIR: "/srv/mcp", UPLOAD_DIR: "/u" }, LINUX), "/u");
  assert.equal(scratchRoot({ MCP_SCRATCH_DIR: "   " }, LINUX), "/tmp", "blank = unset");
});

test("paths: Windows and macOS defaults", () => {
  assert.equal(osTemp("win32", WIN.tmpdir), WIN.tmpdir);
  assert.equal(scratchRoot({}, WIN), WIN.tmpdir);
  assert.equal(uploadDir({}, WIN), "C:\\Users\\u\\AppData\\Local\\Temp\\custom-mcp-uploads");
  assert.equal(scratchRoot({}, MAC), "/tmp");
  assert.equal(dataDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, WIN), "C:\\Users\\u\\AppData\\Local\\github-mcp");
  assert.equal(dataDir({}, WIN), "C:\\Users\\u\\AppData\\Local\\github-mcp", "no LOCALAPPDATA -> from home");
  assert.equal(dataDir({}, MAC), "/Users/u/Library/Application Support/github-mcp");
  assert.equal(dataDir({}, LINUX), "/home/u/.local/state/github-mcp");
  assert.equal(dataDir({ XDG_STATE_HOME: "/xdg" }, LINUX), "/xdg/github-mcp");
  assert.equal(dataDir({ MCP_DATA_DIR: "D:\\mcp" }, WIN), "D:\\mcp");
});

test("audit sink: unset keeps today's behaviour (repo if AUDIT_LOG_REPO, else off)", () => {
  assert.deepEqual(auditSink({ AUDIT_LOG_REPO: "o/logs" }, LINUX), { mode: "repo", dir: null, warning: null });
  assert.deepEqual(auditSink({}, LINUX), { mode: "off", dir: null, warning: null });
});

test("audit sink: off wins even with a log repo; file uses AUDIT_FILE_DIR or <data dir>/audit", () => {
  assert.equal(auditSink({ AUDIT_SINK: "off", AUDIT_LOG_REPO: "o/logs" }, LINUX).mode, "off");
  assert.equal(auditSink({ AUDIT_SINK: "OFF " }, LINUX).mode, "off");
  assert.deepEqual(auditSink({ AUDIT_SINK: "file" }, LINUX), { mode: "file", dir: "/home/u/.local/state/github-mcp/audit", warning: null });
  assert.equal(auditSink({ AUDIT_SINK: "file", AUDIT_FILE_DIR: "/var/log/mcp" }, LINUX).dir, "/var/log/mcp");
  assert.equal(auditSink({ AUDIT_SINK: "file", MCP_DATA_DIR: "/d" }, LINUX).dir, "/d/audit");
});

// Found by the Windows leg of local-mode.yml (#82 step 2): the audit folder must be joined with the target platform's
// separators, not the host's, so the result is the same on every machine.
test("audit sink: file folder uses the platform's own separators whatever the host is", () => {
  assert.equal(auditSink({ AUDIT_SINK: "file", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, WIN).dir, "C:\\Users\\u\\AppData\\Local\\github-mcp\\audit");
  assert.equal(auditSink({ AUDIT_SINK: "file" }, MAC).dir, "/Users/u/Library/Application Support/github-mcp/audit");
  assert.equal(auditSink({ AUDIT_SINK: "file", MCP_DATA_DIR: "D:\\mcp" }, WIN).dir, "D:\\mcp\\audit");
});

test("audit sink: bad values fall back to off WITH a warning (never a crash, never a silent repo write)", () => {
  const a = auditSink({ AUDIT_SINK: "s3", AUDIT_LOG_REPO: "o/logs" }, LINUX);
  assert.equal(a.mode, "off");
  assert.match(a.warning, /not repo, file or off/);
  const b = auditSink({ AUDIT_SINK: "repo" }, LINUX);
  assert.equal(b.mode, "off");
  assert.match(b.warning, /AUDIT_LOG_REPO is not set/);
});

test("file append: creates folders, appends, never leaves the folder", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "audit-file-"));
  try {
    const append = makeFileAppend(root);
    await append({ owner: "x", repo: "y", branch: "z", path: "github-mcp-audit/2026-12/2026-12-03.jsonl", text: "{\"a\":1}\n" });
    await append({ path: "github-mcp-audit/2026-12/2026-12-03.jsonl", text: "{\"a\":2}\n" });
    const f = path.join(root, "github-mcp-audit", "2026-12", "2026-12-03.jsonl");
    assert.equal(fs.readFileSync(f, "utf8"), "{\"a\":1}\n{\"a\":2}\n");
    for (const bad of ["../x.jsonl", "a/../../x", "", "C:/x", "a/./b"]) {
      await assert.rejects(append({ path: bad, text: "x" }), /refused/, bad);
    }
    assert.deepEqual(fs.readdirSync(root), ["github-mcp-audit"], "nothing written outside");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Found by local-mode.yml's Windows leg (#82 step 2): git / gh child processes got PATH "/usr/bin:/bin" because a copied
// Windows env spells it "Path", and they lost SystemRoot (Git for Windows needs it for networking).
test("childEnvBase: PATH found whatever its case; Windows keeps SystemRoot etc.; never copies secrets", () => {
  const win = { Path: "C:\\Program Files\\Git\\cmd;C:\\Windows", SystemRoot: "C:\\Windows", PATHEXT: ".COM;.EXE", TEMP: "C:\\T",
    MCP_GH_PAT: "secret", RUNNER_KEY: "secret2" };
  const w = childEnvBase(win, "win32");
  assert.deepEqual(w, { PATH: "C:\\Program Files\\Git\\cmd;C:\\Windows", SystemRoot: "C:\\Windows", PATHEXT: ".COM;.EXE", TEMP: "C:\\T" });
  assert.ok(!JSON.stringify(w).includes("secret"));
  assert.deepEqual(childEnvBase({ PATH: "/opt/bin:/usr/bin", MCP_GH_PAT: "secret", SystemRoot: "x" }, "linux"), { PATH: "/opt/bin:/usr/bin" });
  assert.deepEqual(childEnvBase({}, "linux"), { PATH: "/usr/bin:/bin" });
  assert.equal(envGet({ pAtH: "a" }, "PATH"), "a");
  assert.equal(envGet({ PATH: "exact", Path: "other" }, "PATH"), "exact");
  assert.equal(envGet({}, "PATH"), undefined);
});
