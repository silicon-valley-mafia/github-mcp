// Platform P2: runner/runtime-id.mjs - the run id on GitHub Actions (unchanged, byte for byte), a per-boot
// "local-<12 hex>" id anywhere else - and its one call site, server_info.boot (additive: mode / run_id stay).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeId, makeRuntimeId, LOCAL_ID } from "../runtime-id.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCAL = path.join(HERE, "..", "local.mjs");

test("on GitHub Actions: the run id, byte for byte, kind actions - and no local id is made", () => {
  let asked = 0;
  const id = makeRuntimeId({ random: (n) => { asked += 1; return Buffer.alloc(n, 1); } });
  for (const run of ["1", "50239842537", "00012", "12345678901234567890"]) {
    assert.deepEqual(id({ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: run }), { id: run, kind: "actions" });
  }
  assert.equal(asked, 0, "no random bytes are drawn on Actions");
});

test("not Actions, or no numeric run id: a local id", () => {
  const id = makeRuntimeId({ random: (n) => Buffer.from("0a1b2c3d4e5f", "hex").subarray(0, n) });
  const local = { id: "local-0a1b2c3d4e5f", kind: "local" };
  for (const env of [
    {}, { GITHUB_RUN_ID: "123" }, { GITHUB_ACTIONS: "false", GITHUB_RUN_ID: "123" }, { GITHUB_ACTIONS: "1", GITHUB_RUN_ID: "123" },
    { GITHUB_ACTIONS: "TRUE", GITHUB_RUN_ID: "123" }, { GITHUB_ACTIONS: "true" }, { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "" },
    { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "12a" }, { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: " 123" }, { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "123\n" },
    { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "-1" }, { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "1.5" }, { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "123456789012345678901" },
    { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: 123 }, { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "local" },
  ]) assert.deepEqual(id(env), local, JSON.stringify(env));
  assert.deepEqual(id(null), local);
});

test("the local id: local-<12 hex>, made once and kept, also after the environment changes", () => {
  let asked = 0;
  const id = makeRuntimeId({ random: (n) => { asked += 1; return Buffer.alloc(n, 0xab + asked); } });
  const first = id({});
  assert.match(first.id, LOCAL_ID);
  assert.equal(first.id, "local-acacacacacac");
  assert.deepEqual(id({ SOMETHING: "else" }), first);
  assert.deepEqual(id({ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77" }), { id: "77", kind: "actions" }, "Actions is read from the env it is given");
  assert.deepEqual(id({}), first, "and the local id is still the first one");
  assert.equal(asked, 1, "random bytes drawn once");
  // another source = another boot
  const other = makeRuntimeId();
  assert.match(other({}).id, LOCAL_ID);
  assert.notEqual(other({}).id, makeRuntimeId()({}).id, "two boots do not share an id (48 random bits)");
  assert.equal(other({}).id, other({}).id);
  assert.ok(LOCAL_ID.test("local-000000000000"));
  assert.ok(!LOCAL_ID.test("local") && !LOCAL_ID.test("local-ABCDEF012345") && !LOCAL_ID.test("local-0a1b2c3d4e5f6"));
});

test("the shared runtimeId: stable inside this process; never the bare literal \"local\"", () => {
  const a = runtimeId({}), b = runtimeId({});
  assert.deepEqual(a, b);
  assert.equal(a.kind, "local");
  assert.match(a.id, LOCAL_ID);
  assert.notEqual(a.id, "local");
  assert.deepEqual(runtimeId({ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "42" }), { id: "42", kind: "actions" });
});

// ---- the call site: server_info of a real child of runner/local.mjs ----
function serverInfo(extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-boot-"));
  const env = { ...process.env, MCP_GH_PAT: "not-a-real-token", REMOTE_MCP_URL: "off", ALLOWED_OWNERS: "probe", AUDIT_SINK: "off",
    MCP_DATA_DIR: path.join(dir, "data"), MCP_SCRATCH_DIR: path.join(dir, "scratch"), UPLOAD_DIR: path.join(dir, "uploads"), ...extraEnv };
  delete env.MCP_HTTP_PORT;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LOCAL], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 60000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
      try {
        assert.equal(code, 0, err.slice(-600));
        const infos = out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((m) => m.id === 2 || m.id === 3).map((m) => JSON.parse(m.result.content[0].text));
        assert.equal(infos.length, 2, out.slice(0, 600));
        resolve(infos);
      } catch (e) { reject(e); }
    });
    for (const id of [2, 3]) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "server_info", arguments: {} } }) + "\n");
    child.stdin.end();
  });
}

test("server_info off Actions: boot is a local id, the same for the whole process, new at the next start; mode and run_id are as before", async () => {
  const off = { GITHUB_ACTIONS: "", GITHUB_RUN_ID: "" };
  const [first, second] = await Promise.all([serverInfo(off), serverInfo(off)]);
  for (const infos of [first, second]) {
    assert.equal(infos[0].boot.kind, "local");
    assert.match(infos[0].boot.id, LOCAL_ID);
    assert.deepEqual(infos[1].boot, infos[0].boot, "two calls of one process: the same id");
    assert.deepEqual(Object.keys(infos[0].boot).sort(), ["id", "kind"]);
    // unchanged fields (what existing consumers match)
    assert.equal(infos[0].mode, "local");
    assert.equal(infos[0].run_id, null);
  }
  assert.notEqual(first[0].boot.id, second[0].boot.id, "two starts: two ids");
});

test("server_info with the Actions variables: boot is the run id, and equals run_id", async () => {
  const [info] = await serverInfo({ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "50239842537" });
  assert.deepEqual(info.boot, { id: "50239842537", kind: "actions" });
  assert.equal(info.run_id, "50239842537");
  assert.equal(info.mode, "local");
});
