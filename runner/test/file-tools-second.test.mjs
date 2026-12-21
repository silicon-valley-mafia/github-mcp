import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {makeTools,commitChanges,gitBlobSha} from '../aggregator.mjs';
import {makeExtraTools} from '../extra-tools.mjs';
import {makeFileTools} from '../file-tools.mjs';
import {applyEdits} from '../text-edits.mjs';
import {makeUrlTools} from '../url-tools.mjs';
import {obsolete,checksum,orphanScanner} from '../download-state.mjs';
import {addKeyToSchemas} from '../idempotency.mjs';
import {effectOf} from '../../worker/src/profiles.js';
process.env.ALLOWED_OWNERS='fixture';
const base={owner:'fixture',repo:'files',branch:'main',message:'test'};
const id='a'.repeat(40);
test('T-09: gap before 04; unowned, modified and no-overwrite collisions fail closed',()=>{
  const manifest=checksum('x','b'.repeat(64),Array(4).fill({git:id})).toString();
  const entries=[{name:'x.part04',type:'file',sha:id}];
  assert.deepEqual(obsolete('d/x',2,{entries,manifest},true),[{path:'d/x.part04',delete:true}]);
  assert.throws(()=>obsolete('d/x',2,{entries},true),/collision/);
  assert.throws(()=>obsolete('d/x',2,{entries,manifest},false),/collision/);
  entries[0].sha='f'.repeat(40);assert.throws(()=>obsolete('d/x',2,{entries,manifest},true),/collision/);
});
test('T-10/12: every advertised large call returns the original bytes despite branch movement',async()=>{
  const bytes=Buffer.alloc(125001,65),sha=gitBlobSha(bytes);
  let moved=false;
  const gh=async(m,p,b,o)=>{
    if(p.includes('/commits?'))return {data:[{sha:moved?'f'.repeat(40):id}]};
    if(p.endsWith('/blobs/'+sha))return bytes;
    if(o?.raw)return p.endsWith('ref='+id)||!moved?bytes:Buffer.alloc(bytes.length,66);
    return {data:[{name:'x',sha,type:'file'}]};
  };
  const t={...makeTools({gh}),...makeExtraTools({gh}),...makeFileTools({gh})};
  const a={owner:base.owner,repo:base.repo,path:'x',ref:'main',max_inline_bytes:50000};
  const plans=[await t.read_file_any_size({...a,as:'link',length:30001}),await t.read_file_any_size({...a,as:'base64'}),await t.read_blob({...a,blob_sha:sha,as:'base64'})];
  const first=await t.read_file_padded({...a,length:30001});moved=true;
  assert.equal(first.next_call.blob_sha,sha);
  assert.equal((await t.read_file_padded(first.next_call)).file_sha256,first.file_sha256);
  for(const plan of plans){
    assert.ok(plan.read_calls.length);
    for(const c of plan.read_calls){
      const x=c.arguments;assert.ok(x.max_inline_bytes>=x.length);assert.equal(x.ref||x.blob_sha,c.tool==='read_blob'?sha:id);
      const r=await t[c.tool](x);assert.equal(r.read_calls,undefined);
      if(plan!==plans[0])assert.equal(x.as,'base64');
      assert.deepEqual(r.text!==undefined?Buffer.from(r.text):Buffer.from(r.content_base64,'base64'),bytes.subarray(x.offset,x.offset+x.length));
    }
  }
});
test('T-13: line one preserves a single leading BOM',()=>{
  for(const eol of ['\n','\r\n'])for(const tail of ['A'+eol,''])assert.equal(applyEdits('\ufeff'+tail,[{at_line:1,new:'X'}],eol).text,'\ufeffX'+eol+tail);
});
test('T-11/14: URL clamps and advances; idle collection and orphan ownership',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fetch-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const job=pid=>path.join(dir,`job-${pid}-${'a'.repeat(24)}`);
  for(const pid of [12,13])fs.mkdirSync(job(pid));
  const stats={recovered:0,cleanup_failures:0};orphanScanner(dir,stats,p=>{if(p===12)throw Object.assign(Error(),{code:'ESRCH'});})();
  assert.equal(stats.recovered,1);assert.ok(fs.existsSync(job(13)));fs.rmdirSync(job(13));
  let clock=0;const api=makeUrlTools({dir,now:()=>clock,lookup:async()=>[{address:'93.184.216.34',family:4}],fetchImpl:async()=>new Response('abcdefghij')});t.after(api.close);
  const r=await api.tools.fetch_url({mode:'send',url:'https://example.org/a',length:10,max_inline_bytes:5});
  assert.equal(r.next_offset,5);assert.equal(Buffer.from(r.content_base64,'base64').toString(),'abcde');
  assert.equal(api.stats().reserved_bytes,10);clock=3600001;api.sweep();assert.equal(api.stats().kept,0);assert.deepEqual(fs.readdirSync(dir),[]);
});
test('T-16/17/18/20: server-side validation before writes or plan creation',async()=>{
  const writes=[];const gh=async(m,p,b,o)=>{
    if(m!=='GET')writes.push(p);
    if(p.includes('/ref/heads/'))return {data:{object:{sha:id}},status:200};
    if(p.includes('/git/commits/'))return {data:{tree:{sha:id}}};
    const file = { type:'file', name:'f0', path:'f0', size:0, sha:gitBlobSha(Buffer.alloc(0)), encoding:'base64', content:'' };
    const route = p.split('?')[0];
    if (route.endsWith('/contents')) return {status:200,data:[file]};
    if (route.endsWith('/contents/f0')) return o?.raw ? Buffer.alloc(0) : {status:200,data:file};
    if (o?.allow?.includes(404)) return {status:404,data:{message:'Not Found'}};
    throw Object.assign(Error('missing'),{status:404});
  };
  const t=makeTools({gh});const files=Array.from({length:200},(_,i)=>({path:`f${i}`,text:'x'}));
  await assert.rejects(t.commit_files({...base,files:[]}),/empty/);
  await assert.rejects(t.commit_files({...base,files:[{upload_id:'bad'},...files]}),/200/);
  const preview=await t.commit_files({...base,files,dry_run:true});
  assert.equal(preview.summary.create,199);assert.equal(preview.summary.modify,1);
  for(const dryRun of [false,true])await assert.rejects(commitChanges(gh,{...base,dryRun,build:async()=>[{path:'ok',bytes:Buffer.from('x')},{path:'big',bytes:{length:104857601}}]}),/100 MB/);
  await assert.rejects(t.append_text({...base,path:'empty',text:'x',expected_blob_sha:gitBlobSha(Buffer.alloc(0))}),/existing file/);
  assert.deepEqual(writes,[]);
  const r=await t.upload_chunk({seq:0,data_base64:'YQ==',chunk_sha256:'0'.repeat(64)});assert.equal(r.upload_id,undefined);assert.match(r.reason,/seq 0/);
  await assert.rejects(t.upload_chunk({seq:100000}),/99999/);
});
test('folder conditional write advertises a process-local key',()=>{
  const [tool]=addKeyToSchemas([{name:'download_folder',inputSchema:{type:'object'}}]);
  assert.match(tool.inputSchema.properties.idempotency_key.description,/process-local/);
  assert.equal(effectOf(tool.name,{}),'read');assert.equal(effectOf(tool.name,{save_to:base}),'write');
});

test('split inventory checks the pinned directory beyond 1000 entries and refuses incomplete trees', async () => {
  const {splitInventory, rebuild} = await import('../download-state.mjs');
  const root='1'.repeat(40), sub='2'.repeat(40);
  let truncated=false;
  const gh=async(m,p)=>{
    assert.equal(m,'GET');
    if(p.endsWith('/contents/d?ref='+id)) return {status:200,data:Array(1000).fill({name:'unrelated'})};
    if(p.endsWith('/git/commits/'+id)) return {data:{tree:{sha:root}}};
    if(p.endsWith('/git/trees/'+root)) return {data:{truncated:false,tree:[{type:'tree',path:'d',sha:sub}]}};
    if(p.endsWith('/git/trees/'+sub)) return {data:{truncated,tree:[{type:'blob',mode:'100644',path:'x.part04',sha:id}]}};
    throw Error(p);
  };
  const target={...base,path:'d/x'};
  const result=await splitInventory(gh,target,id);
  assert.equal(result.entries[0].name,'x.part04');
  assert.throws(()=>obsolete(target.path,2,result,true),/collision/);
  truncated=true;
  await assert.rejects(splitInventory(gh,target,id),/cannot verify/);
  const cmd=rebuild({files:[{path:'d/x.part01'}],sha_file:'d/x.parts.sha256'},target.path);
  assert.ok(cmd.endsWith("head -n 1 './x.parts.sha256' | sha256sum -c -"));
});
