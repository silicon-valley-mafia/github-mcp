import test from "node:test";
import assert from "node:assert/strict";
import { CUSTOM_TOOLS } from "../aggregator.mjs";
import { addExtraTools, withBlobSha, INFO_TOOL, SERVER_VERSION, buildHandler } from "../server.mjs";
import { withCallContext } from "../call-context.mjs";
import { makeLineHandler, fakeExchange } from "../local-core.mjs";
import { decide } from "../local-rules.mjs";
import { normalizeProfile } from "../../worker/src/profiles.js";
import { parseRules, SCHEMA2 } from "../rules-file.mjs";
import { makeIdempotencyStore, withIdempotency } from "../idempotency.mjs";

test("server_info checks trusted tier on every call, even on a reused key", async t => {
  const runnerKey = "fixture", extra = { tool: { name: "future" }, stats: () => ({ dir: "/private/path" }) };
  const h = buildHandler({ runnerKey, token: "fixture-token", extras: [extra], remote: null });
  t.after(() => h.downloads.close());
  const serve = withIdempotency(withCallContext(h.http), makeIdempotencyStore());
  const msg = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info",
    arguments: { idempotency_key: "repeat" }, _meta: { "x-mcp-info-owner": "1" } } };
  const line = JSON.stringify(msg);
  async function local(conn = "local") {
    let reply;
    await makeLineHandler({ serve, runnerKey, conn, write: r => { reply = r; } })(line);
    return JSON.parse(reply.result.content[0].text);
  }
  assert.ok((await local()).storage.scratch_dir);
  for (const tier of ["full", "read-write", "read-only"]) {
    serve.localRules = { decide: (id, m) => decide({ connections: {}, default_tier: tier }, id, m) };
    const info = await local();
    assert.equal(info.server, "custom-github-mcp");
    assert.ok(info.uploads.max_open);
    assert.deepEqual(info.rate.identities,[]);
    for (const field of ["storage", "tokens", "git_sessions", "future"])
      assert.equal(field in info, tier === "full", field);
  }
  for (const tier of ["full", "read-write"]) {
    const doc = parseRules(JSON.stringify({ schema: SCHEMA2, default_tier: "full", connections: {}, all: { tier } }), { local: true });
    serve.localRules = { decide: (id, m) => decide(doc, id, m) };
    assert.equal("tokens" in await local(), tier === "full");
  }
  delete serve.localRules;
  assert.ok(!(await local("pc:fixture")).tokens);
  for (const headers of [{ "x-mcp-conn": "local" }, { "x-mcp-info-owner": "1" }]) {
    const x = fakeExchange(line, { "x-runner-key": runnerKey, ...headers });
    await serve(x.req, x.res);
    const { body } = await x.result();
    assert.match(body, /custom-github-mcp/);
    assert.doesNotMatch(body, /private\/path|scratch_dir|\"tokens\"/);
  }
});

const views=['summary','rate','apps','tokens','health','logs','usage','tools','full'];
test("server_info is listed once, with a client-safe enum array schema", () => {
  addExtraTools(); addExtraTools();
  const hits = CUSTOM_TOOLS.filter((t) => t.name === "server_info");
  assert.equal(hits.length, 1);
  const {properties,additionalProperties}=INFO_TOOL.inputSchema;
  assert.equal(additionalProperties,false);
  assert.deepEqual(Object.keys(properties),['view']);
  assert.equal(properties.view.type,'array');
  assert.deepEqual(properties.view.items,{type:'string',enum:views});
  assert.equal(properties.view.minItems,1);
  for(const v of views)assert.ok(properties.view.description.includes(v));
  assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+$/);
});

test('server_info projects and merges the cached diagnostics, including strict and unknown arguments',async t=>{
  const runnerKey='view-fixture';
  const h=buildHandler({runnerKey,token:'fixture-token',remote:null,
    audit:{stats:()=>({enabled:true,failures:2}),groupStats:()=>({batches:3,files_per_batch:2,api_calls_saved:5,
      journal_pending:4,skipped:1,rerouted:2,settings:{LOG_FLUSH_SECONDS:240,configured_seconds:60}})},
    queue:{stats:()=>({waiting:3,refused_full:4})},
    memory:{stats:()=>({peak_pct:71,refused:1})}});
  t.after(()=>h.downloads.close());
  h.state.officialTools=[{name:'get_me'},{name:'get_file_contents'}];
  const serve=withCallContext(h.http);
  async function get(args,owner=true){
    const x=fakeExchange(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'server_info',arguments:args}}),
      {'x-runner-key':runnerKey,'x-mcp-conn':'test',...(owner?{'x-mcp-info-owner':'1'}:{})});
    await serve(x.req,x.res);
    const {result}=JSON.parse((await x.result()).body);
    if(args.typo)return result.isError;
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  }
  assert.equal(await get({typo:true}),true);
  for(const view of ['invalid','rate, bad','health,',['health','bad'],[],null,42])assert.deepEqual(await get({view}),{views});
  for(const owner of [true,false]){
    const {views:hint,...legacy}=await get({},owner);
    assert.deepEqual(hint,views);
    const full=await get({view:'full'},owner);
    assert.deepEqual(Object.keys(full).sort(),Object.keys(legacy).sort());
    const parts={};
    for(const view of views)parts[view]=await get({view},owner);
    assert.deepEqual(parts.rate,{rate:legacy.rate});
    assert.deepEqual(parts.apps,{apps:[]});
    assert.ok(parts.tokens.tokens);
    assert.ok(parts.health.uploads && parts.usage.gh_cli);
    assert.ok(Buffer.byteLength(JSON.stringify(parts.summary))<2048);
    assert.equal(parts.summary.health.audit_failures,owner?2:null);
    assert.equal(parts.summary.health.queue_waiting,owner?3:null);
    assert.equal(parts.summary.health.memory_refused,1);
    assert.equal(parts.summary.lowest_remaining,null);
    assert.deepEqual(parts.logs,owner?{audit_log:legacy.audit_log}:{});
    const combined=await get({view:['rate','logs']},owner);
    assert.deepEqual(combined,{...parts.rate,...parts.logs});
    if(owner){
      assert.equal(combined.audit_log.batches,3);
      assert.equal(combined.audit_log.rerouted,2);
      assert.deepEqual(combined.audit_log.settings,{LOG_FLUSH_SECONDS:240,configured_seconds:60});
    }else assert.doesNotMatch(JSON.stringify(combined),/LOG_FLUSH_SECONDS|journal_pending|rerouted/);
    assert.deepEqual(parts.tools.official_tools,owner?['get_me','get_file_contents']:undefined);
    const merged=await get({view:['tools','rate','tools','apps']},owner);
    assert.deepEqual(merged,{...parts.tools,...parts.rate,...parts.apps});
    assert.deepEqual(await get({view:'tools, rate,tools, apps'} ,owner),merged);
    if(owner){
      for(const k of ['lifecycle','git_sessions','official_write_guard','gh_read_retry'])assert.ok(k in parts.health);
      for(const k of ['github_api','full_app','download_folder','fetch_url'])assert.ok(k in parts.usage);
    }else assert.doesNotMatch(JSON.stringify(parts),/scratch_dir|audit_log|git_sessions|official_tools|allowed_owners/);
  }
});

test('no-arg owner and repo-limited full retain main 09623c63 fields and exact pool diagnostics',async t=>{
  const main=`server runner_version commit mode run_id started_at boot runner_role allowed_owners audit_log
    storage queue idempotency output_budget auto_paging verbosity github_api git_sessions gh_cli download_folder
    fetch_url full_app wait_for_checks read_pull_requests repo_overview upload_release_asset issue_tools research_tools
    wiki undo_commit strict_args ref_retry gh_read_retry official_write_guard workflow_merge_guard uploads memory
    lifecycle tokens redaction ifc_labels own_tools note`.split(/\s+/).sort();
  const stats={sources:[{name:'app',kind:'app',account:'owner (installation 12345)'}],
    repo_rules:['owner/project:main'],repo_rule_errors:['fixture error'],
    extra:{tokens:[{name:'helper',scope:['org/project'],owners:['org']}],
      connect_app:{installations:[{id:'56789',account:'org'}]}}};
  const runnerKey='fixture';
  const h=buildHandler({runnerKey,token:'fixture-token',remote:null,
    pool:{stats:()=>structuredClone(stats),secrets:()=>[]}});
  t.after(()=>h.downloads.close());
  const serve=withCallContext(h.http);
  for(const scoped of [false,true]){
    if(scoped)serve.localRules={decide:(id,m)=>decide({connections:{[id]:normalizeProfile({tier:'full',repos:['owner/project']})},default_tier:'full'},id,m)};
    let reply;
    await makeLineHandler({serve,runnerKey,conn:'local',write:r=>{reply=r;}})(JSON.stringify({
      jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'server_info',arguments:{}}}));
    const {rate,views:hint,...legacy}=JSON.parse(reply.result.content[0].text);
    assert.deepEqual(hint,views);
    assert.ok(rate.totals);
    assert.deepEqual(Object.keys(legacy).sort(),main);
    const {choice,...actual}=legacy.tokens;
    assert.equal(choice.argument,'token: auto | user | reserve');
    assert.deepEqual(actual,stats);
  }
});

test("append_text results gain git_blob_sha + bytes; failures of the extra read never break the append", async () => {
  const calls = [];
  const gh = async (m, url) => { calls.push(url); return { status: 200, data: { sha: "b".repeat(40), size: 13 } }; };
  const base = async () => ({ written: true, commit: "c".repeat(40), path: "x/log.md", bytes_after: 13 });
  const r = await withBlobSha(gh, base)({ owner: "me", repo: "r", path: "x/log.md" });
  assert.equal(r.git_blob_sha, "b".repeat(40));
  assert.equal(r.bytes, 13);
  assert.match(calls[0], /\/repos\/me\/r\/contents\/x\/log\.md\?ref=c{40}$/);
  const failing = async () => { throw new Error("boom"); };
  const r2 = await withBlobSha(failing, base)({ owner: "me", repo: "r", path: "x/log.md" });
  assert.equal(r2.written, true);
  assert.equal(r2.git_blob_sha, undefined);
  const already = async () => ({ written: true, commit: "c".repeat(40), git_blob_sha: "a".repeat(40) });
  calls.length = 0;
  const r3 = await withBlobSha(gh, already)({ owner: "me", repo: "r", path: "y" });
  assert.equal(r3.git_blob_sha, "a".repeat(40));
  assert.equal(calls.length, 0);
});
