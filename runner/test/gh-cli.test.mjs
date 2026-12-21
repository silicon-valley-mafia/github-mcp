import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeGhCli, spawnGh, checkFileName, fileNameClash, GH_RUN_TOOL } from "../gh-cli.mjs";

const TOKEN = "ghp_testtoken_1234567890";
function rig(reply = { code: 0, stdout: "ok", stderr: "" }) {
  const calls = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghcli-"));
  const exec = async (args, o) => {
    const files = {};
    const walk = (d, pre = "") => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, pre + e.name + "/"); else files[pre + e.name] = fs.readFileSync(p, "utf8"); } };
    walk(o.cwd);
    const gitConfig = o.env && o.env.GIT_DIR ? fs.readFileSync(path.join(o.env.GIT_DIR, "config"), "utf8") : null;
    calls.push({ args, env: o.env, cwd: o.cwd, input: o.input, files, gitConfig });
    return typeof reply === "function" ? reply(args, o) : reply;
  };
  const c = makeGhCli({ token: TOKEN, env: { ALLOWED_OWNERS: "me", PATH: "/usr/bin:/bin" }, root, exec });
  return { c, calls, root };
}
const run = (c, a) => c.tools.gh_run({ owner: "me", repo: "sandbox", ...a });

test("release create: files in an empty folder, env fixed to the repo, folder removed", async () => {
  const { c, calls, root } = rig();
  const r = await run(c, { args: ["release", "create", "v1", "dist/app.txt", "--notes", "see https://example.com"], files: [{ name: "dist/app.txt", text: "hello" }] });
  assert.equal(r.exit_code, 0);
  assert.equal(r.effect, "write");
  const k = calls[0];
  assert.deepEqual(k.args, ["release", "create", "v1", "dist/app.txt", "--notes", "see https://example.com"]);
  assert.deepEqual(k.files, { "dist/app.txt": "hello" });
  assert.equal(k.env.GH_REPO, "me/sandbox");
  // 2026-12-10: gh repo view (no argument) needs a git remote - origin points at owner/repo, outside the files folder.
  assert.ok(k.env.GIT_DIR && !k.env.GIT_DIR.startsWith(k.env.GIT_WORK_TREE), "git dir is not inside the files folder");
  assert.match(k.gitConfig, /\[remote "origin"\]\n\turl = https:\/\/github\.com\/me\/sandbox\.git\n/);
  assert.equal(k.env.GH_TOKEN, undefined);
  assert.ok(!JSON.stringify(k.env).includes(TOKEN));
  assert.equal(fs.existsSync(path.join(k.env.GH_CONFIG_DIR,'hosts.yml')),false);
  assert.equal(k.env.GH_HOST, "github.com");
  assert.equal(k.env.GH_PROMPT_DISABLED, "1");
  assert.ok(k.env.GH_CONFIG_DIR.startsWith(root));
  assert.equal(k.env.GITHUB_TOKEN, undefined);
  assert.deepEqual(fs.readdirSync(root), []); // per-call folder deleted
});

for (const outcome of ['success','failure','throw']) test(`gh config is private and removed on ${outcome}`,async t=>{
  let snapshot;
  const {c,root}=rig((argv,{env,cwd})=>{
    const config=env.GH_CONFIG_DIR, file=path.join(config,'hosts.yml');
    const contents=fs.readFileSync(file,'utf8');
    snapshot={file, outside:!file.startsWith(cwd+path.sep),
      valid:contents.startsWith('github.com:\n') && contents.includes(`oauth_token: ${JSON.stringify(TOKEN)}`),
      dirMode:fs.statSync(config).mode & 0o777, fileMode:fs.statSync(file).mode & 0o777,
      clean:!JSON.stringify([argv,env]).includes(TOKEN)};
    if(outcome==='throw') throw Error('fixture error');
    return {code:outcome==='success'?0:1,stdout:'',stderr:''};
  });
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const result=run(c,{args:['issue','list']});
  if(outcome==='throw') await assert.rejects(result,/CLI execution failed/);
  else assert.equal((await result).exit_code,outcome==='success'?0:1);
  assert.ok(snapshot.valid && snapshot.outside && snapshot.clean);
  if(process.platform!=='win32') {
    assert.equal(snapshot.dirMode,0o700);
    assert.equal(snapshot.fileMode,0o600);
  }
  assert.equal(fs.existsSync(snapshot.file),false);
  assert.deepEqual(fs.readdirSync(root),[]);
});

test("secret set: value only via stdin, scrubbed from output; token scrubbed", async () => {
  const { c, calls } = rig({ code: 0, stdout: `set s3cr3t-value with ${TOKEN}`, stderr: "" });
  const r = await run(c, { args: ["secret", "set", "API_KEY"], stdin_text: "s3cr3t-value" });
  assert.equal(calls[0].input, "s3cr3t-value");
  assert.ok(!r.stdout.includes("s3cr3t-value") && !r.stdout.includes(TOKEN), r.stdout);
  await assert.rejects(run(c, { args: ["secret", "set", "API_KEY"] }), /stdin_text/);
  await assert.rejects(run(c, { args: ["secret", "set", "API_KEY", "--body", "x"], stdin_text: "v" }), /stdin_text, never in args/);
  assert.equal(calls.length, 1);
});

const REFUSED = [
  [["api", "/user"], /not allowed/],
  [["auth", "token"], /not allowed/],
  [["extension", "install", "x/y"], /not allowed/],
  [["release", "download", "v1"], /not allowed/],
  [["release", "list", "--repo", "other/repo"], /--repo/],
  [["release", "list", "--repo=other/repo"], /--repo/],
  [["release", "list", "-R", "other/repo"], /-R/],
  [["release", "list", "-yRother/repo"], /short options separately/],
  [["pr", "view", "--web"], /--web/],
  [["pr", "view", "https://github.com/other/repo/pull/1"], /URL/],
  [["issue", "view", "other/repo#3"], /another repository/],
  [["pr", "view", "github.com/other/repo/pull/1"], /URL/],
  [["release", "upload", "v1", "/etc/passwd"], /absolute/],
  [["release", "upload", "v1", "../x"], /absolute or \.\.\//],
  [["release", "create", "v1", "--notes-file", "~/x"], /absolute/],
  [["release", "create", "v1", "--notes-file=/etc/passwd"], /outside the work folder/],
  [["secret", "set", "X", "--org", "acme"], /repository-level/],
  [["variable", "set", "X", "-o", "acme", "--body", "v"], /repository-level/],
  [["variable", "list", "--user"], /repository-level/],
  [["repo", "sync", "other/fork"], /may only name/],
];
for (const [args, re] of REFUSED) {
  test(`refused: gh ${args.join(" ")}`, async () => {
    const { c, calls } = rig();
    await assert.rejects(run(c, { args, stdin_text: "v" }), re);
    assert.equal(calls.length, 0);
  });
}

test("text after --body / --notes may contain URLs and dashes", async () => {
  const { c, calls } = rig();
  await run(c, { args: ["issue", "comment", "3", "--body", "--repo https://github.com/x/y ../z"] });
  assert.equal(calls.length, 1);
});

test("owner must be allowed; bad file names refused", async () => {
  const { c, calls } = rig();
  await assert.rejects(c.tools.gh_run({ owner: "other", repo: "r", args: ["release", "list"] }), /ALLOWED_OWNERS/);
  for (const n of ["../a", "/a", "a/../b", "a\\b", "./a", ""]) assert.ok(checkFileName(n), n);
  assert.equal(checkFileName("dist/app.zip"), null);
  await assert.rejects(run(c, { args: ["release", "upload", "v1", "a"], files: [{ name: "../a", text: "x" }] }), /relative path/);
  assert.equal(calls.length, 0);
});

test("repo sync of the same repo allowed; --force is destructive", async () => {
  const { c } = rig();
  assert.equal((await run(c, { args: ["repo", "sync", "me/sandbox"] })).effect, "write");
  assert.equal((await run(c, { args: ["repo", "sync", "--force"] })).effect, "destructive");
});

test("non-zero exit is returned, not thrown", async () => {
  const { c } = rig({ code: 1, stdout: "", stderr: "HTTP 404" });
  const r = await run(c, { args: ["release", "view", "nope"] });
  assert.equal(r.exit_code, 1);
  assert.equal(r.failed, true, "marked failed -> the handler answers isError: true");
  assert.match(r.stderr, /404/);
  assert.equal(c.stats().failed, 1);
});

test("exit 0 and exit 8 (checks pending) are not failures", async () => {
  for (const code of [0, 8]) {
    const { c } = rig({ code, stdout: "x", stderr: "" });
    const r = await run(c, { args: ["release", "view", "v1"] });
    assert.equal(r.exit_code, code);
    assert.equal(r.failed, undefined, String(code));
  }
});

test("tool schema", () => {
  assert.equal(GH_RUN_TOOL.name, "gh_run");
  assert.deepEqual(GH_RUN_TOOL.inputSchema.required, ["owner", "repo", "args"]);
});

const hasGh = spawnSync("gh", ["--version"]).status === 0;
test("real gh binary runs with the fixed environment", { skip: !hasGh && "gh not installed here (runs in CI)" }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ghreal-"));
  const r = await spawnGh(["--version"], { cwd: d, env: { PATH: process.env.PATH, HOME: d, GH_CONFIG_DIR: d, GH_NO_UPDATE_NOTIFIER: "1" }, timeoutMs: 20000, input: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /gh version/);
});

test("bug hunt 2026-12-13: duplicate / file-vs-folder names refused up front, nothing run", async () => {
  assert.equal(fileNameClash(["a.txt", "b/c.txt"]), null);
  assert.match(fileNameClash(["a.txt", "a.txt"]), /given twice/);
  assert.match(fileNameClash(["dist", "dist/app.zip"]), /both a file and the folder/);
  assert.match(fileNameClash(["x/y/z", "x/y"]), /both a file and the folder/);
  const { c, calls } = rig();
  await assert.rejects(run(c, { args: ["release", "create", "v1", "a"], files: [{ name: "a", text: "1" }, { name: "a", text: "2" }] }), /given twice\. Nothing was changed/);
  await assert.rejects(run(c, { args: ["release", "create", "v1", "d"], files: [{ name: "d", text: "1" }, { name: "d/e", text: "2" }] }), /both a file and the folder/);
  assert.equal(calls.length, 0);
});

test("bug hunt 2026-12-13: spawnGh keeps a UTF-8 character that is split across output chunks", async () => {
  // writes the 3 bytes of the euro sign in two chunks with a pause, on stdout and stderr
  const js = "const b=Buffer.from('\\u20ac');for(const s of [process.stdout,process.stderr])s.write(b.subarray(0,1));" +
    "setTimeout(()=>{for(const s of [process.stdout,process.stderr])s.write(b.subarray(1))},150)";
  const r = await spawnGh(["-e", js], { cwd: os.tmpdir(), env: process.env, timeoutMs: 10000, input: "", cmd: process.execPath });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "\u20ac");
  assert.equal(r.stderr, "\u20ac");
});

test('A14: oversized gh --json never returns a parseable-looking prefix',async()=>{
  const {c}=rig({code:0,stdout:JSON.stringify([{body:'x'.repeat(65000)}]),stderr:''});
  const result=await run(c,{args:['pr','list','--json','body']});
  assert.equal(result.stdout_truncated,true);assert.equal(JSON.parse(result.stdout).truncated,true);assert.match(result.output_note,/--jq/);
});
