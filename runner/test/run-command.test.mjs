// TODO-6 #85: run_command (local mode only, off by default, allow-listed, no shell, confined folder, no secrets).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCommandConfig, programKey, resolveCwd, makeRunCommand, RUN_COMMAND_TOOL } from "../run-command.mjs";
import { auditEventFor, flushStream } from "../local-core.mjs";
import { Writable } from "node:stream";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCAL = path.join(HERE, "..", "local.mjs");
const NODE = programKey(process.execPath); // "node" (also on Windows: node.exe -> node)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "runcmd-"));
const ON = (dir, extra = {}) => ({ RUN_COMMAND: "on", MCP_MODE: "local", RUN_COMMAND_ALLOW: NODE, RUN_COMMAND_DIR: dir,
  PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot, ...extra });

test("config: off by default; local mode only; never on a GitHub-hosted runner; needs an allow list", () => {
  const d = tmp();
  assert.match(runCommandConfig({}, d).reason, /off/);
  assert.match(runCommandConfig({ RUN_COMMAND: "on", RUN_COMMAND_ALLOW: "node" }, d).reason, /local mode/);
  assert.match(runCommandConfig({ RUN_COMMAND: "on", MCP_MODE: "local", RUN_COMMAND_ALLOW: "node", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }, d).reason, /GitHub-hosted/);
  assert.equal(runCommandConfig({ RUN_COMMAND: "on", MCP_MODE: "local", RUN_COMMAND_ALLOW: "node", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" }, d).enabled, true);
  assert.match(runCommandConfig({ RUN_COMMAND: "on", MCP_MODE: "local" }, d).reason, /no programs allowed/);
  assert.match(runCommandConfig({ RUN_COMMAND: "on", MCP_MODE: "local", RUN_COMMAND_ALLOW: "node", RUN_COMMAND_DIR: path.join(d, "nope") }, d).reason, /not a folder/);
  const c = runCommandConfig({ RUN_COMMAND: "ON ", MCP_MODE: "local", RUN_COMMAND_ALLOW: "*", RUN_COMMAND_TIMEOUT_S: "9999" }, d);
  assert.equal(c.enabled, true);
  assert.equal(c.allow, "*");
  assert.equal(c.timeoutMs, 60000, "out-of-range timeout falls back to the default");
  assert.equal(c.dir, path.resolve(d));
});

test("programKey / resolveCwd", () => {
  assert.equal(programKey("NPM.cmd", "win32"), "npm");
  assert.equal(programKey("node.exe", "win32"), "node");
  assert.equal(programKey("Node", "linux"), "Node");
  const d = tmp();
  fs.mkdirSync(path.join(d, "proj"));
  assert.equal(resolveCwd(d, "proj").dir, fs.realpathSync(path.join(d, "proj")));
  assert.equal(resolveCwd(d, "").dir, fs.realpathSync(d));
  assert.match(resolveCwd(d, "..").error, /leaves/);
  assert.match(resolveCwd(d, "proj/../..").error, /leaves/);
  assert.match(resolveCwd(d, "/etc").error, /relative/);
  assert.match(resolveCwd(d, "C:\\Windows").error, /relative/);
  assert.match(resolveCwd(d, "missing").error, /does not exist/);
  try {
    fs.symlinkSync(os.tmpdir(), path.join(d, "out"), "dir");
    assert.match(resolveCwd(d, "out").error, /leaves/, "a symbolic link out of the folder is refused");
  } catch (e) { if (e.code !== "EPERM") throw e; } // Windows without symlink rights
});

test("refusals: disabled, not allowed, paths as program, bad args - nothing is run", async () => {
  const d = tmp();
  let spawned = 0;
  const spy = (...a) => { spawned++; return spawn(...a); };
  const off = makeRunCommand({ env: {}, cwd: d, spawnImpl: spy });
  await assert.rejects(off.tools.run_command({ command: "node" }), /off.*Nothing was run/);
  const rc = makeRunCommand({ env: ON(d), cwd: d, spawnImpl: spy });
  await assert.rejects(rc.tools.run_command({ command: "rm", args: ["-rf", "x"] }), /not allowed/);
  await assert.rejects(rc.tools.run_command({ command: "/bin/sh" }), /program name only/);
  await assert.rejects(rc.tools.run_command({ command: "..\\node" }), /program name only/);
  await assert.rejects(rc.tools.run_command({ command: NODE, args: "-v" }), /args must be a list/);
  await assert.rejects(rc.tools.run_command({ command: NODE, cwd: ".." }), /leaves/);
  await assert.rejects(rc.tools.run_command({ command: NODE, timeout_seconds: 0 }), /timeout_seconds/);
  assert.equal(spawned, 0);
  assert.equal(rc.stats().refused, 6);
});

test("runs the program with list arguments (no shell), stdin, exit code, inside the folder", async () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "proj"));
  const rc = makeRunCommand({ env: ON(d), cwd: d });
  const script = "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{console.log(JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd(),stdin:s}));process.stderr.write('warn');process.exit(3)})";
  const r = await rc.tools.run_command({ command: NODE, args: ["-e", script, "a b", "; echo hacked", "$(whoami)"], cwd: "proj", stdin_text: "hello" });
  assert.equal(r.ran, true);
  assert.equal(r.exit_code, 3);
  assert.equal(r.cwd, "proj");
  assert.equal(r.stderr, "warn");
  const o = JSON.parse(r.stdout);
  assert.deepEqual(o.argv, ["a b", "; echo hacked", "$(whoami)"], "arguments arrive unchanged: no shell");
  assert.equal(fs.realpathSync(o.cwd), fs.realpathSync(path.join(d, "proj")));
  assert.equal(o.stdin, "hello");
});

test("the program never sees this server's secrets; listed RUN_COMMAND_ENV names pass (secret-like names never)", async () => {
  const d = tmp();
  const rc = makeRunCommand({ env: ON(d, { MCP_GH_PAT: "ghp_SECRET", RUNNER_KEY: "rk", GH_TOKEN: "t", MY_VAR: "ok", RUN_COMMAND_ENV: "MY_VAR,MCP_GH_PAT,GH_TOKEN" }), cwd: d });
  const r = await rc.tools.run_command({ command: NODE, args: ["-e", "console.log(JSON.stringify(process.env))"] });
  const e = JSON.parse(r.stdout);
  assert.equal(e.MY_VAR, "ok");
  for (const k of ["MCP_GH_PAT", "RUNNER_KEY", "GH_TOKEN", "RUN_COMMAND_ALLOW"]) assert.equal(e[k], undefined, k);
  assert.ok(!r.stdout.includes("ghp_SECRET"));
});

test("timeout stops the program (and its children) and says so; output is capped", async () => {
  const d = tmp();
  const rc = makeRunCommand({ env: ON(d, { RUN_COMMAND_MAX_CHARS: "1000" }), cwd: d });
  const t0 = Date.now();
  const r = await rc.tools.run_command({ command: NODE, args: ["-e", "setInterval(()=>{},1000)"], timeout_seconds: 1 });
  assert.equal(r.timed_out, true);
  assert.ok(Date.now() - t0 < 15000);
  assert.equal(rc.stats().timed_out, 1);
  // A grandchild that would write a file 2.5 s later must be stopped together with its parent.
  const marker = path.join(d, "survived.txt");
  const grand = "setTimeout(()=>require('fs').writeFileSync(process.argv[1],'x'),2500)";
  const kid = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grand)},${JSON.stringify(marker)}],{stdio:'ignore'});setInterval(()=>{},1000)`;
  const r2 = await rc.tools.run_command({ command: NODE, args: ["-e", kid], timeout_seconds: 1 });
  assert.equal(r2.timed_out, true, r2.stderr);
  await new Promise((res) => setTimeout(res, 3500));
  assert.equal(fs.existsSync(marker), false, "the program's own children are stopped too");
  const big = await rc.tools.run_command({ command: NODE, args: ["-e", "process.stdout.write('x'.repeat(50000))"] });
  assert.equal(big.truncated, true);
  assert.ok(big.stdout.length < 1200);
  assert.match(big.stdout, /cut: \d+ more characters/);
});

test("a missing program is reported, not thrown", async () => {
  const d = tmp();
  const rc = makeRunCommand({ env: ON(d, { RUN_COMMAND_ALLOW: "definitely-not-a-program-xyz" }), cwd: d });
  const r = await rc.tools.run_command({ command: "definitely-not-a-program-xyz" });
  assert.equal(r.ran, false);
  assert.match(r.error, /ENOENT|not found|installed/);
});

test("schema + audit: no shell field; audit keeps folder and program name, never arguments or input", () => {
  assert.deepEqual(Object.keys(RUN_COMMAND_TOOL.inputSchema.properties).sort(), ["args", "command", "cwd", "stdin_text", "timeout_seconds"]);
  const ev = auditEventFor({ method: "tools/call", params: { name: "run_command", arguments: { command: "npm", args: ["publish", "--otp=123456"], cwd: "app", stdin_text: "pw" } } }, new Date(0));
  assert.equal(ev.path, "app $ npm");
  assert.ok(!JSON.stringify(ev).includes("123456"));
  assert.ok(!JSON.stringify(ev).includes("pw\""));
});

function runLocal(lines, extraEnv) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, Path: process.env.Path, SYSTEMROOT: process.env.SYSTEMROOT, SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      MCP_GH_PAT: "ghp_local_test_not_real", REMOTE_MCP_URL: "off", ALLOWED_OWNERS: "me", ...extraEnv };
    const child = spawn(process.execPath, [LOCAL], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => resolve({ code, out, err }));
    for (const l of lines) child.stdin.write(l + "\n");
    child.stdin.end();
  });
}

test("local.mjs end to end: listed only when on; runs; server_info shows the setup; off = not listed", { timeout: 60000 }, async () => {
  const d = tmp();
  const msgs = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_command", arguments: { command: NODE, args: ["-e", "console.log(6*7)"] } } }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "server_info", arguments: {} } }),
  ];
  const on = await runLocal(msgs, { RUN_COMMAND: "on", RUN_COMMAND_ALLOW: NODE, RUN_COMMAND_DIR: d });
  assert.equal(on.code, 0, on.err);
  const m = new Map(on.out.trim().split("\n").map((l) => JSON.parse(l)).map((x) => [x.id, x]));
  const listed = m.get(1).result.tools.find((t) => t.name === "run_command");
  assert.ok(listed, "listed when on");
  assert.ok(listed.inputSchema.properties.idempotency_key, "write-class tool: idempotency_key offered");
  const r = JSON.parse(m.get(2).result.content[0].text);
  assert.equal(r.exit_code, 0);
  assert.equal(r.stdout.trim(), "42");
  const info = JSON.parse(m.get(3).result.content[0].text);
  assert.equal(info.run_command.enabled, true);
  assert.equal(info.run_command.calls, 1);
  assert.ok(info.own_tools.includes("run_command"));
  assert.match(on.err, /run_command: on/);

  const off = await runLocal(msgs, {});
  const m2 = new Map(off.out.trim().split("\n").map((l) => JSON.parse(l)).map((x) => [x.id, x]));
  assert.ok(!m2.get(1).result.tools.some((t) => t.name === "run_command"), "not listed when off");
  assert.equal(m2.get(2).result.isError, true);
  assert.equal(JSON.parse(m2.get(3).result.content[0].text).run_command.enabled, false);
});

test("cwd is reported relative to the REAL folder (macOS: /var -> /private/var); a linked root still works", async (t) => {
  const real = tmp();
  fs.mkdirSync(path.join(real, "proj"));
  const link = path.join(tmp(), "link");
  try { fs.symlinkSync(real, link, "junction"); } catch { t.skip("no symlinks here"); return; }
  const w = resolveCwd(link, "proj");
  assert.equal(w.rel, "proj");
  assert.equal(resolveCwd(link, "").rel, ".");
  const rc = makeRunCommand({ env: ON(link), cwd: link });
  const r = await rc.tools.run_command({ command: NODE, args: ["-e", "1"], cwd: "proj" });
  assert.equal(r.cwd, "proj");
  const r2 = await rc.tools.run_command({ command: NODE, args: ["-e", "1"] });
  assert.equal(r2.cwd, ".");
});

test("flushStream waits for a slow stream before exit; gone stream / timeout never hang", async () => {
  const got = [];
  const slow = new Writable({ highWaterMark: 1, write(c, _e, cb) { setTimeout(() => { got.push(String(c)); cb(); }, 30); } });
  slow.write("a"); slow.write("b"); slow.write("c");
  assert.equal(await flushStream(slow, 2000), "flushed");
  assert.equal(got.join(""), "abc", "everything written before is out");
  const stuck = new Writable({ write() {} });
  stuck.write("x");
  assert.equal(await flushStream(stuck, 50), "timeout");
  const ended = new Writable({ write(_c, _e, cb) { cb(); } }); ended.end();
  assert.equal(await flushStream(ended, 50), "gone");
  assert.equal(await flushStream(null, 50), "gone");
});
