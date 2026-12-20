import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { checkRunArgs, checkWorkPath, gitConfig, makeGitSessions, GIT_TOOLS, RUN_ALLOWED } from "../git-sessions.mjs";
import {contextFromHeaders,runWithContext} from '../call-context.mjs';
import {sessionBindingError} from '../git-sessions.mjs';

const ENV = { ALLOWED_OWNERS: "me", PATH: process.env.PATH };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gs-"));

// ---------- pure checks (run everywhere) ----------
test("tool schemas: six tools, push needs owner/repo (branch defaults to the session's)", () => {
  assert.deepEqual(GIT_TOOLS.map((t) => t.name), ["git_session_open", "git_session_write", "git_run", "git_push", "git_session_close", "git_branch_transfer"]);
  assert.deepEqual(GIT_TOOLS[5].inputSchema.required, ["source_repo", "source_branch", "owner", "repo"]);
  assert.ok(GIT_TOOLS[0].inputSchema.properties.extra_sources);
  assert.deepEqual(GIT_TOOLS[3].inputSchema.required, ["session_id", "owner", "repo"]);
  assert.ok(!RUN_ALLOWED.has("push") && !RUN_ALLOWED.has("config") && !RUN_ALLOWED.has("remote") && !RUN_ALLOWED.has("submodule"));
});

test("checkRunArgs: allowed commands pass", () => {
  for (const a of [["status"], ["commit", "-am", "msg"], ["commit", "-C", "HEAD"], ["tag", "-a", "v1", "-m", "notes"],
    ["merge", "--no-ff", "origin/dev"], ["rebase", "origin/main"], ["rebase", "-i", "HEAD~2"], ["log", "--oneline", "a..b"],
    ["diff", "main...dev"], ["update-index", "--chmod=+x", "run.sh"], ["lfs", "track", "*.bin"], ["clean", "-xfd"],
    ["fetch", "origin", "dev"], ["grep", "-n", "TODO"], ["checkout", "--", "a/b.txt"], ["show", "HEAD:dir/x"]]) {
    assert.equal(checkRunArgs(a), null, a.join(" "));
  }
});

test("checkRunArgs: message text may hold links and paths; everything else is still checked", () => {
  const link = "see https://github.com/o/r/pull/3 and ../x and /abs and a::b and git@github.com:o/r";
  for (const a of [["commit", "-m", link], ["commit", "-am", "title", "-m", link], ["commit", "--message", link],
    ["commit", "--message=" + link], ["tag", "-a", "v1", "-m", link], ["merge", "--no-ff", "-m", link, "origin/dev"],
    ["stash", "push", "-m", link], ["commit", "-m", "--exec=sh"]]) {
    assert.equal(checkRunArgs(a), null, JSON.stringify(a));
  }
  const bad = [
    [["commit", "-m", "ok", "https://evil/x"], /URL/], // a pathspec after the message is still checked
    [["commit", "-F", "/etc/passwd"], /outside/], [["commit", "--file=/etc/x"], /option --file/],
    [["commit", "--", "-m", "https://x/y"], /URL/], // after -- these are paths
    [["log", "-m", "https://x/y"], /URL/], // log -m is not a message option
    [["fetch", "-m", "https://evil/x.git"], /URL/], [["rebase", "-m", "--exec=sh"], /--exec/],
    [["commit", "-m", "x".repeat(4001)], /4000/],
  ];
  for (const [a, re] of bad) assert.match(String(checkRunArgs(a)), re, JSON.stringify(a).slice(0, 120));
});

test("checkRunArgs: refused commands and options", () => {
  const bad = [
    [["push", "origin"], /not allowed/], [["config", "core.hooksPath", "x"], /not allowed/], [["remote", "add", "x", "y"], /not allowed/],
    [["submodule", "update"], /not allowed/], [["clone", "x"], /not allowed/], [["lfs", "push", "origin"], /lfs push/],
    [["rebase", "-x", "rm -rf ~", "HEAD~1"], /-x/], [["rebase", "-ix", "sh"], /-x/], [["rebase", "--exec=sh", "main"], /--exec/],
    [["grep", "-Ovim", "x"], /-O/], [["grep", "--open-files-in-pager=sh", "x"], /--open-files-in-pager/],
    [["fetch", "--upload-pack=sh", "origin"], /--upload-pack/], [["checkout", "--recurse-submodules", "main"], /recurse/],
    [["diff", "--output=/etc/x"], /--output|outside/], [["apply", "/tmp/p.patch"], /outside/], [["add", "../x"], /outside/],
    [["add", "a/../../x"], /outside/], [["show", "~/x"], /outside/], [["fetch", "https://evil/x.git"], /URL/],
    [["fetch", "ext::sh -c x"], /URL/], [["fetch", "git@github.com:x/y"], /URL/], [[], /1-200/], [["status", 5], /string/],
    [["notes", "--ref=x", "add"], /--ref/], [["log", "--git-dir=/x"], /--git-dir/],
  ];
  for (const [a, re] of bad) assert.match(String(checkRunArgs(a)), re, JSON.stringify(a));
  assert.equal(checkRunArgs(["add", "--", "-weird-name"]), null, "after -- a leading dash is a path");
});

test("checkRunArgs: refused commands name the working alternative", () => {
  assert.match(String(checkRunArgs(["pull", "--rebase"])), /^git pull is not allowed here - use git_run \["fetch","origin","<branch>"\] then \["rebase","FETCH_HEAD"\]/);
  assert.match(String(checkRunArgs(["push", "origin", "HEAD"])), /git push is not allowed here - use git_push/);
  assert.match(String(checkRunArgs(["config", "user.name", "x"])), /identity is set by git_session_open.*--author/);
  assert.match(String(checkRunArgs(["remote", "-v"])), /one remote, origin/);
  assert.match(String(checkRunArgs(["reflog"])), /log","-g"/);
  // the suggested replacements are themselves allowed
  for (const a of [["fetch", "origin", "main"], ["rebase", "FETCH_HEAD"], ["merge", "FETCH_HEAD"], ["log", "-g", "--oneline"], ["branch", "-r"], ["show-ref"],
    ["commit", "--author=Name <e@x.y>", "-m", "m"]]) assert.equal(checkRunArgs(a), null, a.join(" "));
  // no hint for an unknown command, and no prototype keys
  assert.match(String(checkRunArgs(["frobnicate"])), /^git frobnicate is not allowed here \(allowed:/);
  assert.match(String(checkRunArgs(["constructor"])), /^git constructor is not allowed here \(allowed:/);
});

test("checkWorkPath", () => {
  assert.equal(checkWorkPath("a/b.sh"), null);
  assert.equal(checkWorkPath(".github/workflows/x.yml"), null, "allowed locally; git_push refuses it");
  for (const p of ["/etc/x", "../x", "a/../b", "a//b", ".git/hooks/pre-commit", ".GIT/config", "~/x", "a\\b", "", 5]) assert.ok(checkWorkPath(p), String(p));
  // the reason is named (live 2026-12-10: "../escape.txt" said only `refused path "../escape.txt"`)
  assert.equal(checkWorkPath("../escape.txt"), 'refused path "../escape.txt" (".." would leave the work tree)');
  assert.equal(checkWorkPath("a//b"), 'refused path "a//b" (empty folder name (//))');
  assert.equal(checkWorkPath("a/"), 'refused path "a/" (a file path can\'t end with /)');
  assert.equal(checkWorkPath("./a"), 'refused path "./a" ("." is not allowed as a path part)');
  assert.match(checkWorkPath("a\\b"), /not a backslash/);
  assert.match(checkWorkPath(""), /^bad path: give a path/);
});

test("gitConfig defaults and bounds", () => {
  assert.deepEqual(gitConfig({}), { maxSessions: 8, idleMs: 900000, maxMb: 2000, forcePush: false, commandMs: 100000 });
  const c = gitConfig({ GIT_MAX_SESSIONS: "99", GIT_SESSION_IDLE_MS: "", GIT_SESSION_MAX_MB: "300", GIT_FORCE_PUSH: "ON" });
  assert.deepEqual([c.maxSessions, c.idleMs, c.maxMb, c.forcePush], [8, 900000, 300, true]);
  assert.equal(gitConfig({ GIT_MAX_SESSIONS: "4" }).maxSessions, 4, "the variable still sets it");
});

// ---------- with a fake git (run everywhere) ----------
function fakeExec(log, { failClone = false, missingRepo = false, stdout = "" } = {}) {
  return async (args, opts) => {
    log.push({ args, env: opts.env, cwd: opts.cwd });
    if (args.includes('ls-remote')) return {code:0,stdout:'a'.repeat(40)+'\trefs/heads/feature/x\n',stderr:''};
    if (args.includes('FETCH_HEAD^{commit}')) return {code:0,stdout:'a'.repeat(40)+'\n',stderr:''};
    const i = args.indexOf("clone");
    if (i >= 0 && missingRepo) return { code: 128, stdout: "", stderr: `Cloning into '${args[args.length - 1]}'...\nremote: Repository not found.\nfatal: repository 'https://github.com/me/r.git/' not found` };
    if (i >= 0) { if (failClone) return { code: 128, stdout: "", stderr: `fatal: auth ghp_SECRETTOKEN123 ${Buffer.from('x-access-token:ghp_SECRETTOKEN123').toString('base64')}` }; fs.mkdirSync(args[args.length - 1], { recursive: true }); }
    if (args.includes("lfs") && args.includes("version")) return { code: 1, stdout: "", stderr: "" };
    return { code: 0, stdout: stdout || "abc123\n", stderr: "" };
  };
}

test('only the opening connection may run, write, push or close; revoked extra tokens fail closed',async t=>{
  const root=tmp(), log=[], exec=fakeExec(log);
  let selected={name:'app-entry',token:'synthetic-initial'}, resolutions=0;
  const used=[];
  const g=makeGitSessions({root,env:ENV,runAs:null,exec,sourceOf:value=>{used.push(value);return 'app-entry';},
    tokenFor:async()=>{resolutions++;return selected;}});
  t.after(()=>{g.closeAll();fs.rmSync(root,{recursive:true,force:true});});
  const invoke=(id,name,args)=>runWithContext(contextFromHeaders({'x-mcp-conn':id}),()=>g.tools[name](args));
  const repo={owner:'me',repo:'r'};
  for(const id of [undefined,'','a,b',['a','b']]) await assert.rejects(invoke(id,'git_session_open',repo),/trusted connection/);
  const missing=sessionBindingError(null,'b');
  assert.match(missing,/not found/);
  assert.equal(sessionBindingError({},'a'),missing);
  const {session_id}=await invoke('a','git_session_open',repo);
  const before=log.length;
  for(const [name,args] of [['git_run',{args:['status']}],['git_session_write',{files:[{path:'blocked',text:'no'}]}],['git_push',{...repo,branch:'dev'}],['git_session_close',{}]]) {
    for (const id of [session_id,'unknown','0'.repeat(24)]) {
      await assert.rejects(invoke('b',name,{session_id:id,connectionId:'a',...args}),{message:`${missing}. Nothing was changed.`});
    }
    await assert.rejects(invoke(undefined,name,{session_id,...args}),/trusted connection/);
  }
  assert.equal(log.length,before);
  assert.equal(resolutions,1);
  assert.equal(fs.existsSync(path.join(root,session_id,'w','blocked')),false);
  await invoke('a','git_session_write',{session_id,files:[{path:'allowed',text:'yes'}]});
  assert.equal((await invoke('a','git_run',{session_id,args:['status']})).exit_code,0);
  // Renewal must reach the network command, not merely pass the session check.
  selected={name:'app-entry',token:'synthetic-renewal'};
  const fetchArgs={session_id,args:['fetch','origin']};
  assert.equal((await invoke('a','git_run',fetchArgs)).exit_code,0);
  assert.equal(used.at(-1),selected.token);
  const commands=log.length;
  selected={...selected,name:'another-entry'}; // even equal token text cannot authorize a different source
  await assert.rejects(invoke('a','git_run',fetchArgs),/credential changed/);
  assert.equal(log.length,commands);
  selected=null;
  await assert.rejects(invoke('a','git_run',{session_id,args:['fetch','origin']}),/credential changed/);
  assert.equal((await invoke('a','git_session_close',{session_id})).closed,true);
  await assert.rejects(invoke('b','git_session_close',{session_id}),{message:`${missing}. Nothing was changed.`});
});

test("open: owner checks, token absent from env and argv, session limit, unknown session", async () => {
  const log = [];
  const g = makeGitSessions({ token: "ghp_SECRETTOKEN123", env: ENV, root: tmp(), exec: fakeExec(log), cfg: { ...gitConfig({}), maxSessions: 1 } });
  await assert.rejects(g.tools.git_session_open({ owner: "stranger", repo: "r" }), /not allowed/);
  await assert.rejects(g.tools.git_session_open({ owner: "me", repo: "../x" }), /bad owner or repo/);
  await assert.rejects(g.tools.git_session_open({ owner: "me", repo: "r", ref: "--upload-pack=x" }), /bad ref/);
  assert.equal(log.length, 0, "refused before any git command");
  const s = await g.tools.git_session_open({ owner: "me", repo: "r" });
  assert.match(s.session_id, /^[0-9a-f]{24}$/);
  const clone = log.find((c) => c.args.includes("clone"));
  assert.ok(!clone.args.join(" ").includes("SECRETTOKEN"), "token not in argv");
  assert.equal(clone.env.GIT_CONFIG_KEY_2,'credential.https://github.com.helper');
  assert.equal(fs.existsSync(clone.env.MCP_GIT_STORE),false);
  await assert.rejects(g.tools.git_run({session_id:s.session_id,args:['lfs','env']}),/not allowed/);
  assert.ok(checkRunArgs(['config','--list']));
  for(const args of [['status'],['fetch','origin'],['lfs','status'],['lfs','fetch','origin']])
    await g.tools.git_run({session_id:s.session_id,args});
  for(const child of log) {
    const snapshot=JSON.stringify([child.args,child.env]);
    assert.doesNotMatch(snapshot,/SECRETTOKEN|authorization:|extraheader/i);
    assert.ok(!snapshot.includes(Buffer.from('x-access-token:ghp_SECRETTOKEN123').toString('base64')));
    if(child.env.MCP_GIT_STORE)assert.equal(fs.existsSync(child.env.MCP_GIT_STORE),false);
    if(child.args.includes('status'))assert.equal(child.env.MCP_GIT_STORE,undefined);
  }
  assert.ok(clone.args.includes("core.hooksPath=/dev/null"));
  assert.equal(clone.env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(clone.env.GIT_ALLOW_PROTOCOL, "https");
  await assert.rejects(g.tools.git_session_open({ owner: "me", repo: "r2" }), /limit GIT_MAX_SESSIONS/);
  // 2026-12-09: the refusal names the open sessions and when they expire, never their ids
  const full = await g.tools.git_session_open({ owner: "me", repo: "r2" }).catch((e) => String(e.message));
  assert.match(full, /me\/r: idle 0 min, expires in ~15 min/);
  assert.match(full, /git_session_close/);
  assert.ok(!full.includes(s.session_id), "no session id in the message");
  await assert.rejects(g.tools.git_run({ session_id: "nope", args: ["status"] }), /not found/);
  await g.tools.git_session_close({ session_id: s.session_id });
  await assert.rejects(g.tools.git_run({ session_id: s.session_id, args: ["status"] }), /was already closed/);
  g.closeAll();
});

test("missing repository: named plainly, no temp folder in the message", async () => {
  const root = tmp();
  const g = makeGitSessions({ token: "t", env: ENV, root, exec: fakeExec([], { missingRepo: true }) });
  const e = await g.tools.git_session_open({ owner: "me", repo: "r" }).catch((x) => x);
  assert.equal(e.message, "git_session_open: repository me/r not found (or the token cannot see it); no session opened");
  g.closeAll();
});

test("token is scrubbed from git output", async () => {
  const log = [];
  const g = makeGitSessions({ token: "ghp_SECRETTOKEN123", env: ENV, root: tmp(), exec: fakeExec(log, { failClone: true }) });
  const e = await g.tools.git_session_open({ owner: "me", repo: "r" }).catch((x) => x);
  assert.match(e.message, /clone failed/);
  assert.match(e.message,/\*\*\*/);
  assert.ok(!e.message.includes("SECRETTOKEN") && !e.message.includes(Buffer.from("x-access-token:ghp_SECRETTOKEN123").toString("base64")));
  g.closeAll();
});

test('source-only fetch and LFS fetch; no destination mappings or gitlink creation',()=>{
  for(const prefix of [['fetch'],['lfs','fetch']]) {
    assert.equal(checkRunArgs([...prefix,'origin','dev']),null);
    for(const tail of [['origin','main:local'],['src1','+refs/heads/dev:refs/remotes/origin/dev'],['--','origin',':local'],['--refmap=refs/heads/*:refs/remotes/o/*','origin']])
      assert.ok(checkRunArgs([...prefix,...tail]));
  }
  for(const args of [['update-index','--cacheinfo','160000','a'.repeat(40),'sub'],['update-index','--cacheinfo=160000,'+'a'.repeat(40)+',sub'],['status','--ignore-submodules=none'],['diff','--no-ignore-submodules']]) assert.ok(checkRunArgs(args));
  assert.equal(checkRunArgs(['update-index','--chmod=+x','--','run.sh']),null);
});

for(const isolated of [false,true]) test(`metadata aliases and repository pinning (isolated=${isolated})`,async t=>{
  const root=tmp(), log=[];
  const runAs=isolated ? {user:'mcpgit',root,node:'/node',exec:'/wrapper'} : null;
  const g=makeGitSessions({root,runAs,env:ENV,exec:fakeExec(log)});
  t.after(()=>{g.closeAll();fs.rmSync(root,{recursive:true,force:true});});
  const {session_id}=await g.tools.git_session_open({owner:'me',repo:'r'});
  const work=path.join(root,session_id,'w');
  for(const part of ['.git','.GiT','.git ','.git.','.GiT. .','GIT~1','git~1.','.git:stream','.g\u200cit']) {
    const p=`sub/${part}/config`;
    assert.match(checkWorkPath(p),/off limits/);
    for(const args of [['mv','a',p],['mv',p,'b'],['rm','--',p],['add',':(top)'+p],['commit','-F'+p]]) assert.match(checkRunArgs(args),/\.git/);
    for(const update of [{text:'x'},{delete:true},{executable:true},{text:'y',append:true}])
      await assert.rejects(g.tools.git_session_write({session_id,files:[{path:'first',text:'ok'},{path:p,...update}]}),/off limits/);
  }
  assert.equal(fs.existsSync(path.join(work,'first')),false);
  assert.equal(checkWorkPath('sub/.gitignore'),null);
  assert.equal(checkWorkPath('sub/.github/notes'),null);
  await g.tools.git_run({session_id,args:['status']});
  const child=log.at(-1);
  for(const item of ['safe.directory=','core.fsmonitor=false','protocol.file.allow=never','submodule.recurse=false','diff.ignoreSubmodules=all','--ignore-submodules=all']) assert.ok(child.args.includes(item),item);
  assert.equal(child.env.GIT_DIR,path.join(work,'.git'));
  assert.equal(child.env.GIT_WORK_TREE,work);
  assert.equal(child.env.GIT_CEILING_DIRECTORIES,path.dirname(work));
});

test("push: missing owner/repo named clearly; omitted branch = the session's branch; detached HEAD refused", async () => {
  const log = [];
  let detached = false;
  const base = fakeExec(log);
  const exec = async (args, opts) => {
    if (args.includes("symbolic-ref")) { log.push({ args }); return detached ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "feature/x\n", stderr: "" }; }
    return base(args, opts);
  };
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root: tmp(), exec });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  await assert.rejects(g.tools.git_push({ session_id }), /give owner and repo too \(this session is owner "me", repo "r"\)/);
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "" }), /bad branch/);
  await g.tools.git_push({ session_id, owner: "me", repo: "r" }).catch(() => {});
  assert.ok(log.some((c) => c.args.includes("symbolic-ref")), "asked git for the current branch");
  assert.ok(log.some((c) => c.args.includes("+refs/heads/feature/x:refs/remotes/origin/feature/x")), "fetched the session's branch");
  detached = true;
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r" }), /detached HEAD/);
  g.closeAll();
});

test("push refusals before any network call: wrong repo, bad branch, force off", async () => {
  const log = [];
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root: tmp(), exec: fakeExec(log) });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const n = log.length;
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "other", branch: "main" }), /this session is me\/r/);
  for (const b of ["", "-x", "a..b", "a b", "a:b", "x.lock", "/a", "a/"]) await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: b }), /bad branch/, b);
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main", tags: ["--all"] }), /bad tags/);
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main", force_with_lease: true }), /GIT_FORCE_PUSH/);
  await assert.rejects(g.tools.git_run({ session_id, args: ["push"] }), /not allowed/);
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: ".git/hooks/post-commit", text: "x" }] }), /off limits/);
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "a", text: "x", delete: true }] }), /only one/);
  assert.equal(log.length, n, "nothing ran");
  g.closeAll();
});

test("git_session_write append: adds at the end, line break only when missing, creates a missing file", async () => {
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root: tmp(), exec: fakeExec([]) });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const w = async (f) => (await g.tools.git_session_write({ session_id, files: [f] })).written[0];
  assert.equal((await w({ path: "n.md", text: "a\nb" })).bytes, 3);
  let r = await w({ path: "n.md", text: "c\n", append: true });
  assert.equal(r.bytes, 6, "a\\nb + \\n + c\\n"); assert.equal(r.appended, true);
  assert.equal((await w({ path: "n.md", text: "d\n", append: true })).bytes, 8, "no extra break after a trailing newline");
  assert.equal((await w({ path: "n.md", content_base64: Buffer.from("xy").toString("base64"), append: true })).bytes, 10, "binary: no break added");
  assert.equal((await w({ path: "new/z.txt", text: "z", append: true })).bytes, 1, "missing file is created");
  assert.equal((await w({ path: "n.md", text: "only" })).bytes, 4, "without append the file is replaced");
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "n.md", append: true, executable: true }] }), /append needs text/);
  g.closeAll();
});

// ---------- real git (skipped where git is not installed; CI and the runner have it) ----------
let hasGit = true;
try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { hasGit = false; }
const G = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8" }).trim();

function fixture() {
  const dir = tmp();
  const bare = path.join(dir, "me", "r.git");
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  G(dir, "init", "--bare", bare);
  const seed = path.join(dir, "seed");
  G(dir, "init", seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "first");
  G(seed, "branch", "dev");
  G(seed, "push", bare, "main", "dev");
  const g = makeGitSessions({ token: "t0k3n-0000000", env: { ...ENV, GIT_ALLOW_PROTOCOL_TEST: "file" }, root: path.join(dir, "sessions"),
    remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git` });
  return { dir, bare, seed, g };
}

test('real git: diverged topic may retain workflows from its merge base or match the new default', {skip:!hasGit}, async t=>{
  const {dir,bare,seed,g}=fixture();
  t.after(()=>{g.closeAll();fs.rmSync(dir,{recursive:true,force:true});});
  const {session_id}=await g.tools.git_session_open({owner:'me',repo:'r'});
  const work=path.join(dir,'sessions',session_id,'w');
  fs.writeFileSync(path.join(work,'topic.txt'),'ordinary');
  G(work,'add','-A');G(work,'commit','-m','topic change');
  const workflow='.github/workflows/default.yml';
  fs.mkdirSync(path.join(seed,'.github','workflows'),{recursive:true});
  fs.writeFileSync(path.join(seed,workflow),'fixture\n');
  G(seed,'add','-A');G(seed,'commit','-m','new default workflow');G(seed,'push',bare,'main');
  const push=branch=>g.tools.git_push({session_id,owner:'me',repo:'r',branch});
  // Topic differs from the default, but matches their common ancestor.
  assert.equal((await push('from-common')).pushed,true);
  await g.tools.git_session_write({session_id,files:[{path:workflow,text:'fixture\n'}]});
  G(work,'add','-A');G(work,'commit','-m','same workflow as current default');
  assert.equal((await push('from-default')).pushed,true);
});

test('real git: merge-only workflow on a tag is refused before publishing either ref', {skip:!hasGit}, async t=>{
  const {dir,bare,g}=fixture();
  t.after(()=>{g.closeAll();fs.rmSync(dir,{recursive:true,force:true});});
  const {session_id}=await g.tools.git_session_open({owner:'me',repo:'r'});
  const work=path.join(dir,'sessions',session_id,'w');
  G(work,'checkout','-b','side');
  fs.writeFileSync(path.join(work,'ordinary.txt'),'side');
  G(work,'add','-A');G(work,'commit','-m','side');
  G(work,'checkout','main');G(work,'merge','--no-ff','--no-commit','side');
  fs.mkdirSync(path.join(work,'.github','workflows'),{recursive:true});
  fs.writeFileSync(path.join(work,'.github','workflows','merge.yml'),'fixture');
  G(work,'add','-A');G(work,'commit','-m','merge');
  G(work,'tag','-a','merge-only','-m','tagged merge');
  G(work,'reset','--hard','HEAD^1');
  await assert.rejects(g.tools.git_push({session_id,owner:'me',repo:'r',branch:'clean',tags:['merge-only']}),/tag merge-only.*workflow files are off limits/);
  assert.equal(G(dir,'--git-dir',bare,'tag','--list','merge-only'),'');
  assert.equal(G(dir,'--git-dir',bare,'branch','--list','clean'),'');
});

test('real git: orphan history receives full-tree workflow check', {skip:!hasGit}, async t=>{
  const {dir,g}=fixture();
  t.after(()=>{g.closeAll();fs.rmSync(dir,{recursive:true,force:true});});
  const {session_id}=await g.tools.git_session_open({owner:'me',repo:'r'});
  const work=path.join(dir,'sessions',session_id,'w');
  G(work,'checkout','--orphan','unrelated');
  await g.tools.git_session_write({session_id,files:[{path:'.github/workflows/orphan.yml',text:'fixture'}]});
  G(work,'add','-A');G(work,'commit','-m','independent root');
  await assert.rejects(g.tools.git_push({session_id,owner:'me',repo:'r',branch:'unrelated'}),/workflow files are off limits/);
});

test("real git: exec bit + annotated tag + push; workflow commit refused; stale push rejected", { skip: !hasGit && "git not installed" }, async () => {
  const { dir, bare, seed, g } = fixture();
  const { session_id, branch } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  assert.equal(branch, "main");
  await g.tools.git_session_write({ session_id, files: [{ path: "bin/run.sh", text: "#!/bin/sh\necho hi\n", executable: true }] });
  let r = await g.tools.git_run({ session_id, args: ["add", "-A"] }); assert.equal(r.exit_code, 0, r.stderr);
  r = await g.tools.git_run({ session_id, args: ["commit", "-m", "add run.sh"] }); assert.equal(r.exit_code, 0, r.stderr);
  r = await g.tools.git_run({ session_id, args: ["tag", "-a", "v1.0", "-m", "release one"] }); assert.equal(r.exit_code, 0, r.stderr);
  const p = await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main", tags: ["v1.0"] });
  assert.equal(p.pushed, true);
  assert.match(G(dir, "--git-dir", bare, "ls-tree", "main", "bin/run.sh"), /^100755 /);
  // pushing again with nothing new: honest answer (live 2026-12-09: was pushed: true)
  const again = await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" });
  assert.equal(again.pushed, false);
  assert.equal(again.up_to_date, true);
  assert.match(again.note, /^nothing new to push: main on GitHub is already at [0-9a-f]{7}/);
  assert.equal(again.commit, p.commit);
  assert.equal(p.up_to_date, undefined, "a real push carries no up_to_date flag");
  assert.equal(G(dir, "--git-dir", bare, "cat-file", "-t", "v1.0"), "tag");
  assert.equal(G(dir, "--git-dir", bare, "rev-parse", "main"), p.commit);

  await g.tools.git_session_write({ session_id, files: [{ path: ".github/workflows/x.yml", text: "on: push\n" }] });
  await g.tools.git_run({ session_id, args: ["add", "-A"] });
  await g.tools.git_run({ session_id, args: ["commit", "-m", "wf"] });
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "wf" }), /workflow files are off limits/);
  await g.tools.git_run({ session_id, args: ["reset", "--hard", "HEAD~1"] });

  // someone else pushes to main -> our push is rejected, fetch + rebase fixes it
  G(seed, "pull", "-q", bare, "main");
  fs.writeFileSync(path.join(seed, "b.txt"), "theirs\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "theirs"); G(seed, "push", bare, "main");
  await g.tools.git_session_write({ session_id, files: [{ path: "c.txt", text: "ours\n" }] });
  await g.tools.git_run({ session_id, args: ["add", "-A"] });
  await g.tools.git_run({ session_id, args: ["commit", "-m", "ours"] });
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" }), /rejected/);
  r = await g.tools.git_run({ session_id, args: ["rebase", "origin/main"] }); assert.equal(r.exit_code, 0, r.stderr);
  const p2 = await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" });
  assert.equal(G(dir, "--git-dir", bare, "log", "--format=%s", "-3", "main"), "ours\ntheirs\nadd run.sh");
  assert.equal(p2.forced, false);
  await g.tools.git_session_close({ session_id });
  g.closeAll();
});

test("real git: merge dev with --no-ff, push new branch; force_with_lease only when enabled", { skip: !hasGit && "git not installed" }, async () => {
  const { dir, bare, g } = fixture();
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r", ref: "dev" });
  await g.tools.git_session_write({ session_id, files: [{ path: "d.txt", text: "dev\n" }] });
  await g.tools.git_run({ session_id, args: ["add", "-A"] });
  await g.tools.git_run({ session_id, args: ["commit", "-m", "on dev"] });
  await g.tools.git_run({ session_id, args: ["checkout", "-b", "feature", "origin/main"] });
  const m = await g.tools.git_run({ session_id, args: ["merge", "--no-ff", "-m", "merge dev", "dev"] });
  assert.equal(m.exit_code, 0, m.stderr);
  await g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "feature" });
  assert.equal(G(dir, "--git-dir", bare, "rev-list", "--parents", "-1", "feature").split(" ").length, 3, "merge commit has 2 parents");
  g.closeAll();

  const g2 = makeGitSessions({ token: "t0k3n-0000000", env: { ...ENV, GIT_ALLOW_PROTOCOL_TEST: "file" }, root: path.join(dir, "s2"),
    remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git`, cfg: { ...gitConfig({}), forcePush: true } });
  const s2 = await g2.tools.git_session_open({ owner: "me", repo: "r", ref: "feature" });
  await g2.tools.git_run({ session_id: s2.session_id, args: ["reset", "--hard", "HEAD~1"] });
  await assert.rejects(g2.tools.git_push({ session_id: s2.session_id, owner: "me", repo: "r", branch: "feature" }), /rejected/);
  const f = await g2.tools.git_push({ session_id: s2.session_id, owner: "me", repo: "r", branch: "feature", force_with_lease: true });
  assert.equal(f.forced, true);
  assert.equal(G(dir, "--git-dir", bare, "rev-parse", "feature"), f.commit);
  g2.closeAll();
});

test("write through a symlinked folder that leaves the work tree is refused", async () => {
  const root = tmp();
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root, exec: fakeExec([]) });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const outside = tmp();
  fs.symlinkSync(outside, path.join(root, session_id, "w", "link"));
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "link/x.txt", text: "x" }] }), /leaves the work tree/);
  assert.equal(fs.existsSync(path.join(outside, "x.txt")), false);
  await g.tools.git_session_write({ session_id, files: [{ path: "ok/x.txt", text: "x" }] });
  g.closeAll();
});

// ---------- git_branch_transfer + extra_sources (TODO-6 #100) ----------
test("git_branch_transfer: refusals before any git command", async () => {
  const log = [];
  const gh = async () => ({ data: { default_branch: "main" } });
  const g = makeGitSessions({ token: "t0k3n-0000000", gh, env: ENV, root: tmp(), exec: fakeExec(log) });
  const T = g.tools.git_branch_transfer;
  const base = { source_repo: "s", source_branch: "feat", owner: "me", repo: "t" };
  await assert.rejects(T({ ...base, owner: "stranger" }), /not allowed/);
  await assert.rejects(T({ ...base, source_owner: "stranger" }), /not allowed/);
  await assert.rejects(T({ ...base, repo: "../x" }), /bad owner or repo/);
  await assert.rejects(T({ ...base, mode: "force" }), /mode must be/);
  await assert.rejects(T({ ...base, source_branch: "-x" }), /bad source_branch/);
  await assert.rejects(T({ ...base, branch: "a..b" }), /bad branch/);
  await assert.rejects(T({ ...base, source_repo: "t" }), /same branch/);
  await assert.rejects(T({ ...base, source_branch: "main", delete_source: true }), /default branch/);
  await assert.rejects(T({ ...base, lfs: "yes" }), /lfs must be/);
  await assert.rejects(T({ ...base, mode: "snapshot", message: "" }), /message/);
  assert.equal(log.length, 0, "refused before any git command");
  const g2 = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root: tmp(), exec: fakeExec(log) });
  await assert.rejects(g2.tools.git_branch_transfer({ ...base, delete_source: true }), /needs the GitHub API/);
  g.closeAll(); g2.closeAll();
});

test("git_branch_transfer: git creates the work folder itself (separate git user owns it; live e2e 2026-12-14)", async () => {
  const seen = [];
  const exec = async (args, opts) => {
    const i = args.indexOf("init");
    if (i >= 0) { const d = args[args.length - 1]; seen.push({ dir: d, existed: fs.existsSync(d), cwd: opts.cwd }); fs.mkdirSync(d, { recursive: true }); return { code: 0, stdout: "", stderr: "" }; }
    if (args.includes("lfs") && args.includes("version")) return { code: 1, stdout: "", stderr: "" };
    if (args.includes("remote")) return { code: 1, stdout: "", stderr: "stop here" };
    return { code: 0, stdout: "abc123\n", stderr: "" };
  };
  const root = tmp();
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root, exec });
  await assert.rejects(g.tools.git_branch_transfer({ source_repo: "s", source_branch: "feat", owner: "me", repo: "t" }), /adding the target failed.*stop here/s);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].existed, false, "the work folder must not be made by the runner before git init");
  assert.equal(path.basename(seen[0].dir), "w");
  assert.equal(fs.readdirSync(root).length, 0, "throwaway session removed");
  g.closeAll();
});

test("git_session_open extra_sources: checks + read-only remotes src1..", async () => {
  const log = [];
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root: tmp(), exec: fakeExec(log) });
  const O = g.tools.git_session_open;
  await assert.rejects(O({ owner: "me", repo: "r", extra_sources: [{ owner: "stranger", repo: "x" }] }), /not allowed/);
  await assert.rejects(O({ owner: "me", repo: "r", extra_sources: [{ owner: "me", repo: "R" }] }), /listed twice/);
  await assert.rejects(O({ owner: "me", repo: "r", extra_sources: [{ owner: "me", repo: "a" }, { owner: "me", repo: "a" }] }), /listed twice/);
  await assert.rejects(O({ owner: "me", repo: "r", extra_sources: [1, 2, 3, 4, 5, 6].map((i) => ({ owner: "me", repo: `a${i}` })) }), /at most 5/);
  await assert.rejects(O({ owner: "me", repo: "r", extra_sources: [{ owner: "me", repo: ".." }] }), /bad owner or repo/);
  assert.equal(log.length, 0);
  const s = await O({ owner: "me", repo: "r", extra_sources: [{ owner: "me", repo: "a" }, { owner: "me", repo: "b" }] });
  assert.deepEqual(s.sources.map((x) => x.remote), ["src1", "src2"]);
  const adds = log.filter((c) => c.args.includes("remote")).map((c) => c.args.slice(c.args.indexOf("remote")));
  assert.deepEqual(adds, [["remote", "add", "src1", "https://github.com/me/a.git"], ["remote", "add", "src2", "https://github.com/me/b.git"]]);
  assert.equal(checkRunArgs(["fetch", "src1", "dev"]), null);
  assert.equal(checkRunArgs(["lfs", "fetch", "src1", "src1/dev"]), null);
  assert.match(String(checkRunArgs(["lfs", "push", "src1"])), /lfs push/);
  assert.match(String(checkRunArgs(["remote", "add", "x", "y"])), /not allowed/);
  g.closeAll();
});

function fixture2() {
  const dir = tmp();
  const mk = (name) => { const b = path.join(dir, "me", `${name}.git`); fs.mkdirSync(path.dirname(b), { recursive: true }); G(dir, "init", "--bare", b); return b; };
  const tgt = mk("t"), src = mk("s");
  const seed = path.join(dir, "seed");
  G(dir, "init", seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "first");
  G(seed, "push", src, "main");
  G(seed, "checkout", "-b", "feat");
  fs.writeFileSync(path.join(seed, "run.sh"), "#!/bin/sh\necho hi\n");
  fs.chmodSync(path.join(seed, "run.sh"), 0o755);
  // update-index: Windows ignores chmod, so the exec bit is recorded in git's index directly (same result on Linux).
  G(seed, "add", "-A"); G(seed, "update-index", "--chmod=+x", "run.sh"); G(seed, "commit", "-m", "exec");
  fs.writeFileSync(path.join(seed, "b.txt"), "two\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "second");
  G(seed, "push", src, "feat", "feat:refs/heads/feat2");
  G(seed, "checkout", "-b", "other", "main");
  fs.writeFileSync(path.join(seed, "c.txt"), "other\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "other");
  G(seed, "push", src, "other");
  G(seed, "checkout", "-b", "wf", "main");
  fs.mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(seed, ".github", "workflows", "x.yml"), "on: push\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "wf");
  G(seed, "push", src, "wf");
  const gh = async () => ({ data: { default_branch: "main" } });
  const g = makeGitSessions({ token: "t0k3n-0000000", gh, env: { ...ENV, GIT_ALLOW_PROTOCOL_TEST: "file" }, root: path.join(dir, "sessions"),
    remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.git` });
  const T = (git, ...a) => G(dir, "--git-dir", git, ...a);
  return { dir, tgt, src, g, T };
}

test('real git: transfers check Unicode workflow names and merge trees before publishing new refs', {skip:!hasGit},async t=>{
  const {dir,bare,seed,g}=fixture();
  t.after(()=>{g.closeAll();fs.rmSync(dir,{recursive:true,force:true});});
  G(seed,'checkout','-b','side');
  fs.writeFileSync(path.join(seed,'ordinary'),'side');
  G(seed,'add','-A');G(seed,'commit','-m','ordinary');
  G(seed,'checkout','-b','merged','main');
  G(seed,'merge','--no-ff','--no-commit','side');
  const wf=path.join(seed,'.github','workflows');
  fs.mkdirSync(wf,{recursive:true});
  fs.writeFileSync(path.join(wf,'déploiement.yml'),'fixture');
  G(seed,'add','-A');G(seed,'commit','-m','merge-only workflow');G(seed,'push',bare,'merged');
  G(seed,'checkout','-b','unicode','main');
  fs.mkdirSync(wf,{recursive:true});
  fs.writeFileSync(path.join(wf,'検証.yml'),'fixture');
  G(seed,'add','-A');G(seed,'commit','-m','workflow');G(seed,'push',bare,'unicode');
  for(const source_branch of ['merged','unicode'])for(const mode of ['history','snapshot']) {
    const branch=`copy-${source_branch}-${mode}`;
    await assert.rejects(g.tools.git_branch_transfer({owner:'me',repo:'r',source_repo:'r',source_branch,branch,mode}),/workflow files are off limits/);
    assert.equal(G(dir,'--git-dir',bare,'branch','--list',branch),'');
  }
});

test("real git: branch transfer - history (same SHAs, exec bit), idempotent, snapshot, diverged refused, move", { skip: !hasGit && "git not installed" }, async () => {
  const { tgt, src, g, T } = fixture2();
  const X = g.tools.git_branch_transfer;
  const base = { source_repo: "s", source_branch: "feat", owner: "me", repo: "t" };

  const r1 = await X(base);
  assert.equal(r1.transferred, true);
  assert.equal(r1.verified, true);
  assert.equal(r1.commits_pushed, 3);
  assert.equal(r1.target.previous, null);
  assert.equal(T(tgt, "rev-parse", "feat"), T(src, "rev-parse", "feat"));
  assert.equal(T(tgt, "log", "--format=%H %an %ad %s", "feat"), T(src, "log", "--format=%H %an %ad %s", "feat"), "identical history");
  assert.match(T(tgt, "ls-tree", "feat", "run.sh"), /^100755 /);

  const r2 = await X(base);
  assert.equal(r2.transferred, false, "second call: nothing to do");

  const s1 = await X({ ...base, branch: "snap", mode: "snapshot" });
  assert.equal(s1.commits_pushed, 1);
  assert.equal(T(tgt, "rev-parse", "snap^{tree}"), T(src, "rev-parse", "feat^{tree}"), "same files");
  assert.equal(T(tgt, "rev-list", "--parents", "-1", "snap").split(" ").length, 1, "root commit");
  assert.match(T(tgt, "log", "-1", "--format=%s", "snap"), /^Snapshot of me\/s feat /);
  const s2 = await X({ ...base, source_branch: "feat2", branch: "snap", mode: "snapshot" });
  assert.equal(s2.transferred, false, "same tree: nothing to do");

  await assert.rejects(X({ ...base, source_branch: "other", branch: "feat" }), /never rewrites/);
  assert.equal(T(tgt, "rev-parse", "feat"), r1.target.commit, "target untouched");
  const s3 = await X({ ...base, source_branch: "other", branch: "feat", mode: "snapshot", message: "take other" });
  assert.equal(T(tgt, "rev-parse", "feat^"), r1.target.commit, "snapshot goes on top");
  assert.equal(T(tgt, "rev-parse", "feat^{tree}"), T(src, "rev-parse", "other^{tree}"));
  assert.equal(s3.target.previous, r1.target.commit);

  await assert.rejects(X({ ...base, source_branch: "wf", branch: "wf" }), /workflow files are off limits/);
  await assert.rejects(X({ ...base, source_branch: "wf", branch: "wf2", mode: "snapshot" }), /workflow files are off limits/);
  assert.throws(() => T(tgt, "rev-parse", "--verify", "wf"));
  await assert.rejects(X({ ...base, source_branch: "nope" }), /not found/);

  const featSha = T(src, "rev-parse", "feat2");
  const m = await X({ ...base, source_branch: "feat2", branch: "moved", delete_source: true });
  assert.equal(m.source_deleted, true);
  assert.equal(T(tgt, "rev-parse", "moved"), featSha);
  assert.throws(() => T(src, "rev-parse", "--verify", "refs/heads/feat2"), "source branch deleted");
  await assert.rejects(X({ ...base, source_branch: "main", delete_source: true }), /default branch/);
  assert.equal(g.stats().open, 0, "transfer workspaces are removed");

  // same repository: rename a branch (move)
  const ren = await X({ source_owner: "me", source_repo: "t", source_branch: "moved", owner: "me", repo: "t", branch: "renamed", delete_source: true });
  assert.equal(ren.source_deleted, true);
  assert.equal(T(tgt, "rev-parse", "renamed"), featSha);
  assert.throws(() => T(tgt, "rev-parse", "--verify", "refs/heads/moved"));
  g.closeAll();
});

test("real git: session with extra_sources fetches another repository and pushes its history", { skip: !hasGit && "git not installed" }, async () => {
  const { tgt, src, g, T } = fixture2();
  const { session_id, sources } = await g.tools.git_session_open({ owner: "me", repo: "t", extra_sources: [{ owner: "me", repo: "s" }] });
  assert.equal(sources[0].remote, "src1");
  let r = await g.tools.git_run({ session_id, args: ["fetch", "src1", "other"] }); assert.equal(r.exit_code, 0, r.stderr);
  r = await g.tools.git_run({ session_id, args: ["checkout", "-b", "via", "src1/other"] }); assert.equal(r.exit_code, 0, r.stderr);
  const p = await g.tools.git_push({ session_id, owner: "me", repo: "t", branch: "via" });
  assert.equal(p.commit, T(src, "rev-parse", "other"));
  assert.equal(T(tgt, "rev-parse", "via"), T(src, "rev-parse", "other"));
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "s", branch: "x" }), /this session is me\/t/);
  r = await g.tools.git_run({ session_id, args: ["fetch", "src1", "wf"] }); assert.equal(r.exit_code, 0, r.stderr);
  r = await g.tools.git_run({ session_id, args: ["checkout", "-b", "wfx", "src1/wf"] }); assert.equal(r.exit_code, 0, r.stderr);
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "t", branch: "wfx" }), /workflow files are off limits/);
  g.closeAll();
});

test("#172: session ids carry the runner tag; gone sessions say why; closing a gone session is not an error", async () => {
  const log = [];
  const env = { ...ENV, GITHUB_RUN_ID: "48003269207" };
  const g = makeGitSessions({ token: "t", env, root: tmp(), exec: fakeExec(log) });
  const s = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const tag = ((48003269207 * 31) % 65536).toString(16).padStart(4, "0");
  assert.equal(s.session_id.slice(0, 4), tag);
  assert.match(s.session_id, /^[0-9a-f]{24}$/);
  assert.deepEqual(await g.tools.git_session_close({ session_id: s.session_id }), { closed: true, session_id: s.session_id });
  const again = await g.tools.git_session_close({ session_id: s.session_id });
  assert.equal(again.already_gone, true); assert.match(again.note, /already closed/);
  await assert.rejects(g.tools.git_run({ session_id: s.session_id, args: ["status"] }), /was already closed/);
  const other = (tag === "0000" ? "0001" : "0000") + "a".repeat(20);
  // A different runner prefix does not prove ownership; no session history is disclosed.
  await assert.rejects(g.tools.git_run({session_id:other,args:['status']}),/not found/);
  await assert.rejects(g.tools.git_session_close({session_id:other}),/not found/);
  await assert.rejects(g.tools.git_session_close({}), /session_id is required/);
  const r2 = makeGitSessions({ token: "t", env: { ...env, RUNNER_RESTARTS: "1" }, root: tmp(), exec: fakeExec([]) });
  const s2 = await r2.tools.git_session_open({ owner: "me", repo: "r" });
  assert.notEqual(s2.session_id.slice(0, 4), tag, "a planned restart is a different runner");
  g.closeAll?.(); r2.closeAll?.();
});

test("bug hunt 2026-12-13: spawnGit keeps a UTF-8 character split across output chunks", async () => {
  const { spawnGit } = await import("../git-sessions.mjs");
  const os = await import("node:os");
  const js = "const b=Buffer.from('\\u20ac');for(const s of [process.stdout,process.stderr])s.write(b.subarray(0,1));" +
    "setTimeout(()=>{for(const s of [process.stdout,process.stderr])s.write(b.subarray(1))},150)";
  const r = await spawnGit(["-e", js], { cwd: os.tmpdir(), env: process.env, timeoutMs: 10000, cmd: process.execPath });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "\u20ac");
  assert.equal(r.stderr, "\u20ac");
});

test("bug hunt 2026-12-13: a symlink to outside never gets a folder created through it; checks run before any write", async () => {
  const root = tmp();
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root, exec: fakeExec([]) });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const w = path.join(root, session_id, "w");
  const outside = tmp();
  fs.symlinkSync(outside, path.join(w, "link"));
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "link/new/deeper/x.txt", text: "x" }] }), /leaves the work tree/);
  assert.deepEqual(fs.readdirSync(outside), [], "no folder was created outside the work tree");
  // a bad file later in the list: the earlier good one is not written either
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "good.txt", text: "1" }, { path: "link/y.txt", text: "2" }] }), /leaves the work tree\. Nothing was changed/);
  assert.equal(fs.existsSync(path.join(w, "good.txt")), false, "nothing written when one file is refused");
  // file + folder of the same name in one call
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "d", text: "1" }, { path: "d/e.txt", text: "2" }] }), /both a file and the folder/);
  assert.equal(fs.existsSync(path.join(w, "d")), false);
  g.closeAll();
});

test("audit 2026-12-15: git_session_close takes owner / repo like git_push; another repo's session is never closed", async () => {
  const g = makeGitSessions({ token: "t", env: ENV, root: tmp(), exec: fakeExec([]) });
  const s = await g.tools.git_session_open({ owner: "me", repo: "r" });
  assert.deepEqual(GIT_TOOLS[4].inputSchema.required, ["session_id"]);
  assert.ok(GIT_TOOLS[4].inputSchema.properties.owner && GIT_TOOLS[4].inputSchema.properties.repo);
  await assert.rejects(g.tools.git_session_close({ session_id: s.session_id, owner: "me", repo: "other" }), /this session is me\/r, not me\/other\. Nothing was closed/);
  await assert.rejects(g.tools.git_session_close({ session_id: s.session_id, owner: "you" }), /Nothing was closed/);
  assert.deepEqual(await g.tools.git_session_close({ session_id: s.session_id, owner: "ME", repo: "R" }), { closed: true, session_id: s.session_id });
  g.closeAll?.();
});

test('transfer child environments stay clean through source and target fetch',async t=>{
  const root=tmp(), token='transfer-fixture', snapshots=[];
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const exec=async(args,{env})=>{
    snapshots.push({args,env});
    if(args.includes('init'))fs.mkdirSync(args.at(-1),{recursive:true});
    if(args.includes('fetch') && args.includes('origin'))return {code:1,stdout:'',stderr:'fixture stop'};
    return {code:0,stdout:'',stderr:''};
  };
  const g=makeGitSessions({root,token,env:ENV,exec,runAs:null});
  t.after(()=>g.closeAll());
  await assert.rejects(g.tools.git_branch_transfer({source_repo:'s',source_branch:'feat',owner:'me',repo:'t'}),/fixture stop/);
  assert.equal(snapshots.filter(c=>c.args.includes('fetch')).length,2);
  for(const {args,env} of snapshots){
    const snapshot=JSON.stringify([args,env]);
    assert.doesNotMatch(snapshot,/transfer-fixture|extraheader|authorization:/i);
    assert.ok(!snapshot.includes(Buffer.from(`x-access-token:${token}`).toString('base64')));
    if(args.includes('fetch'))assert.ok(env.MCP_GIT_STORE && !fs.existsSync(env.MCP_GIT_STORE));
    if(args.includes('config'))assert.equal(env.MCP_GIT_STORE,undefined);
  }
});
