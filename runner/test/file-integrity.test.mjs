import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {makeTools,createHandler,gitBlobSha,sha256} from '../aggregator.mjs';
import {makeExtraTools} from '../extra-tools.mjs';
import {makeUrlTools} from '../url-tools.mjs';
import {makeIdempotencyStore,withIdempotency,unclearReply} from '../idempotency.mjs';
import {replacePiece} from '../file-integrity.mjs';
import { checksum } from '../download-state.mjs';
function oldParts(n){return [...Array.from({length:n-2},(_,i)=>({name:`data.part0${i+3}`,type:'file',sha:'a'.repeat(40)})),{name:'data.parts.sha256',type:'file',size:300}];}

process.env.ALLOWED_OWNERS='fixture';
const target={owner:'fixture',repo:'files',branch:'main',message:'fixture'};
const url='https://example.org/data';
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'file-tools-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;
}
function repo({failBlob=0,ambiguous=false,compare='ahead',move=false,after='X\nA\nB\nC\n'}={}) {
  const state={trees:[],updates:0,blobs:0};
  state.gh=async(method,p,body,opts)=>{
    const head=state.updates?'later':'first';
    if(p.includes('/git/ref/heads/'))return {status:200,data:{object:{sha:head}}};
    if(p.includes('/git/commits/'))return {status:200,data:{tree:{sha:'base'}}};
    if(p.includes('/contents')) {
      if(opts?.raw && p.includes('data.parts.sha256'))return checksum('data','f'.repeat(64),Array(4).fill({git:'a'.repeat(40)}));
      if(opts?.raw)return Buffer.from(state.updates && p.includes('/data?')?after:'A\nB\nC\n');
      return {status:200,data:oldParts(3)};
    }
    if(p.endsWith('/git/blobs')) {
      if(++state.blobs===failBlob)throw Error('part failed');
      return {status:201,data:{sha:gitBlobSha(Buffer.from(body.content,'base64'))}};
    }
    if(p.endsWith('/git/trees')){state.trees.push(body.tree);return {status:201,data:{sha:'tree'}};}
    if(p.endsWith('/git/commits'))return {status:201,data:{sha:'ours'}};
    if(method==='PATCH') {
      state.updates++;
      if(ambiguous)throw Error('terminated');
      if(move && state.updates===1)return {status:409,data:{}};
      return {status:200,data:{}};
    }
    if(p.endsWith('/compare/ours...later'))return {status:200,data:{status:compare}};
    throw Error(`unexpected ${method} ${p}`);
  };
  return state;
}
function download(t,gh,bytes,options={}) {
  return makeUrlTools({dir:temp(t),gh,lookup:async()=>[{address:'93.184.216.34',family:4}],
    fetchImpl:async()=>new Response(bytes),...options}).tools.fetch_url;
}
const save={...target,url,path:'data',split_over:1000000,part_bytes:1000000,overwrite:true};
test('T-01: every part, checksum and stale deletion go through one tree and one ref',async t=>{
  const f=repo(),data=Buffer.alloc(1500000,42);
  const r=await download(t,f.gh,data)(save);
  assert.equal(r.status,'done',r.error);assert.equal(f.updates,1);assert.equal(f.trees.length,1);
  assert.deepEqual(f.trees[0].map(x=>[x.path,x.sha]),[
    ['data.part01',gitBlobSha(data.subarray(0,1000000))],['data.part02',gitBlobSha(data.subarray(1000000))],
    ['data.parts.sha256',gitBlobSha(checksum('data',sha256(data),[data.subarray(0,1000000),data.subarray(1000000)].map(b=>({git:gitBlobSha(b)}))))],['data.part03',null]]);
  assert.deepEqual(r.saved.commits,['ours']);
});
test('T-01/06: second blob fault never publishes; poll and immediate reply report failure',async t=>{
  const f=repo({failBlob:2}),fetchUrl=download(t,f.gh,Buffer.alloc(1500000));
  const r=await fetchUrl(save);assert.equal(r.failed,true);assert.match(r.error,/part failed/);
  assert.equal(f.updates,0);assert.equal(f.trees.length,0);assert.equal(r.partly_saved,undefined);
  const poll=await fetchUrl({download_id:r.download_id});assert.equal(poll.failed,true);assert.equal(poll.status,'failed');
});
function keyed(name,handler) {
  const store=makeIdempotencyStore(),runnerKey='fixture-only-key-123456';
  const server=createHandler({runnerKey,tools:{[name]:handler}});
  const request=withIdempotency(server.http,store);
  return async args=>{
    const message={jsonrpc:'2.0',method:'tools/call',id:1,params:{name,arguments:{...args,idempotency_key:'same'}}};
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(message))]),{method:'POST',url:'/mcp',headers:{'x-runner-key':runnerKey}});
    let body='';await request(req,{writeHead(){},end(s){body+=s;}});
    return JSON.parse(body).result;
  };
}
test('T-03: dropped PATCH reply with descendant reconciles; inconclusive history retains unknown key',async()=>{
  for(const compare of ['ahead','diverged']) {
    const f=repo({ambiguous:true,compare});
    const call=keyed('append_text',makeTools({gh:f.gh}).append_text);
    const args={...target,branch:'append-'+compare,path:'data',text:'line'};
    const first=await call(args),again=await call(args);
    assert.equal(f.updates,1);
    if(compare==='ahead') {
      assert.equal(first.isError,false);assert.equal(JSON.parse(first.content[0].text).commit,'ours');
      assert.equal(again._meta.idempotent_replay,true);
    } else {
      assert.equal(first._meta.outcome_unknown,true);assert.match(again.content[0].text,/IDEMPOTENCY_OUTCOME_UNKNOWN/);
    }
  }
  assert.equal(unclearReply(JSON.stringify({result:{isError:true,_meta:{outcome_unknown:true},content:[{text:'terminated'}]}})),true);
});
test('T-04: short writes loop on both download paths, zero progress, corrupt bytes and early EOF fail closed',async t=>{
  const data=Buffer.from('fixture-data');
  for(const stream of [false,true]) {
    const fetchImpl=async()=>stream?new Response(data):{ok:true,headers:new Headers(),arrayBuffer:async()=>data};
    for(const [fault,overrides] of Object.entries({short:{writeSync:(fd,b,o,n)=>fs.writeSync(fd,b,o,Math.min(n,2),null)},zero:{writeSync:()=>0},eof:{readSync:()=>0},corrupt:{writeSync:(fd,b)=>fs.writeSync(fd,Buffer.alloc(b.length))}})) {
      const f=repo();const call=download(t,f.gh,data,{fetchImpl,io:Object.assign(Object.create(fs),overrides)});
      const r=await call({...save,branch:'io-'+stream+fault,expected_sha256:sha256(data)});
      assert.equal(r.status,fault==='short'?'done':'failed',`${fault}: ${r.error}`);
      assert.equal(f.updates,fault==='short'?1:0);
    }
  }
});
test('T-05: positional retries require matching expectations on every changed target',async()=>{
  for(const [i,edit,after,ok] of [
    [1,{lines:'2',new:'Y'},undefined,false],[2,{at_line:2,new:'Y'},undefined,false],
    [3,{lines:'2',expect:'B',new:'Y'},undefined,false],[4,{lines:'2',expect:'B',new:'Y'},'A\nB\nD\n',true],
    [5,{at_line:2,new:'Y'},'A\nB\nC\n',true]]) {
    const f=repo({move:true,after});
    const patch=makeExtraTools({gh:f.gh}).patch_text;
    const promise=patch({...target,branch:'patch-'+i,files:[{path:'other',edits:[{lines:'1',new:'Z'}]},{path:'data',edits:[edit]}]});
    if(ok)assert.equal((await promise).written,true);else await assert.rejects(promise,/positional|expected text/);
    assert.equal(f.updates,ok?2:1);
  }
});
test('T-06: confirmed partials and unknown publication are separate from clean failures',async t=>{
  const partial={commits:['old'],files:[{path:'old'}]};
  const partialCall=download(t,repo().gh,Buffer.from('a'),{commit:async()=>({failed:true,partly_saved:partial})});
  const r=await partialCall(save);assert.equal(r.failed,true);assert.deepEqual(r.partly_saved,partial);
  const unknown=await download(t,repo({ambiguous:true,compare:'diverged'}).gh,Buffer.from('a'))({...save,branch:'unknown'});
  assert.equal(unknown.failed,true);assert.equal(unknown.outcome_unknown,true);assert.equal(unknown.candidate_commit,'ours');
});
test('T-08: partial write or failed rename leaves old numbered piece intact and removes temporary file',t=>{
  const dir=temp(t),p=path.join(dir,'000000');fs.writeFileSync(p,'original');
  for(const fault of [{writeSync(fd){fs.writeSync(fd,Buffer.from('x'));throw Error('disk full');}},{renameSync(){throw Error('rename failed');}}]) {
    assert.throws(()=>replacePiece(p,Buffer.from('replacement'),Object.assign(Object.create(fs),fault)),/disk full|rename failed/);
    assert.equal(fs.readFileSync(p,'utf8'),'original');assert.deepEqual(fs.readdirSync(dir),['000000']);
  }
});

test('T-06: keyed terminal errors are not successes; pending repeats inspect the same failed job',async t=>{
  const {CUSTOM_TOOLS}=await import('../aggregator.mjs');
  const {URL_TOOLS}=await import('../url-tools.mjs');
  const schema=URL_TOOLS.find(x=>x.name==='fetch_url');
  if(!CUSTOM_TOOLS.some(x=>x.name==='fetch_url')) {
    CUSTOM_TOOLS.push(schema);t.after(()=>CUSTOM_TOOLS.splice(CUSTOM_TOOLS.indexOf(schema),1));
  }
  let downloads=0;
  const fetchUrl=download(t,repo().gh,null,{fetchImpl:async()=>{downloads++;return new Response('fixture');}});
  const terminal=keyed('fetch_url',fetchUrl);
  const args={...save,expected_sha256:'0'.repeat(64)};
  assert.equal((await terminal(args)).isError,true);
  assert.equal((await terminal(args)).isError,true);
  assert.equal(downloads,2);
  const asyncCall=keyed('fetch_url',fetchUrl);
  const initial=await asyncCall({...args,wait_s:0});
  const pending=JSON.parse(initial.content[0].text);
  assert.equal(pending.status,'running');
  const done=await fetchUrl({download_id:pending.download_id,wait_s:3});
  assert.equal(done.failed,true);
  const repeated=await asyncCall({...args,wait_s:0});
  assert.equal(repeated.isError,true);
  assert.equal(JSON.parse(repeated.content[0].text).download_id,pending.download_id);
  assert.equal(downloads,3);
});

test('T-01: branch race recomputes stale paths against the winning commit, never publishes an intermediate part',async t=>{
  const f=repo({move:true});
  const gh=async(method,p,...rest)=>{
    if(p.includes('/contents?')&&p.endsWith('ref=later')) return {status:200,data:oldParts(4)};
    return f.gh(method,p,...rest);
  };
  const r=await download(t,gh,Buffer.alloc(1500000))({...save,branch:'retry-split'});
  assert.equal(r.status,'done',r.error);
  assert.equal(f.updates,2);assert.equal(r.saved.commits.length,1);
  assert.deepEqual(r.saved.removed_stale_parts,['data.part03','data.part04']);
  for(const tree of f.trees)assert.deepEqual(tree.slice(0,3).map(x=>x.path),['data.part01','data.part02','data.parts.sha256']);
});

test('T-15: URL save preserves executable mode and creates regular files',async t=>{
  for(const existing of [false,true]){
    const f=repo();const gh=async(m,p,...rest)=>p.includes('/git/trees/')?{data:{tree:existing?[{path:'data',mode:'100755',type:'blob'}]:[]}}:f.gh(m,p,...rest);
    const r=await download(t,gh,Buffer.from('x'))(save);assert.equal(r.status,'done',r.error);
    assert.equal(f.trees[0][0].mode,existing?'100755':'100644');
  }
});
