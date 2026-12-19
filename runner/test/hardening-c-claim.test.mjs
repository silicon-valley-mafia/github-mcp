import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {claimLeaseMs,claimScope,scopedClaimName,claimStale,reapClaim} from '../journal-claim.mjs';

const prefix='.mcp-lock-';
const dead=2147483647;
const lease={MCP_JOURNAL_CLAIM_MODE:'lease'};
async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'claim-c-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}
const aged=(file,ms)=>{const d=new Date(Date.now()-ms);return fs.utimes(file,d,d);};

test('A-W2 two contenders remove a forged expired claim exactly once and emit one audit line',async t=>{
  const dir=await temp(t), name=await scopedClaimName(prefix,dead,null,'abc',lease);
  const file=path.join(dir,name), lines=[];
  await fs.writeFile(file,'');
  await aged(file,claimLeaseMs-5000);
  assert.equal(await reapClaim(file,name,prefix,claimLeaseMs,lease,s=>lines.push(s)),false);
  assert.deepEqual(lines,[]);
  await aged(file,claimLeaseMs+5000);
  const attempt=()=>reapClaim(file,name,prefix,claimLeaseMs,lease,s=>lines.push(s));
  assert.deepEqual(await Promise.all([attempt(),attempt()]),[true,true]);
  assert.deepEqual(lines,['journal claim: stale claim removed']);
  await assert.rejects(fs.lstat(file),{code:'ENOENT'});
});

test('A-W3 lease observer and lease owner each suppress a same-boot PID check',async t=>{
  const dir=await temp(t);
  const tag=await claimScope();
  if (!tag) return t.skip('OS boot scope unavailable');
  const same=await scopedClaimName(prefix,dead,null,'abc',{});
  const local=path.join(dir,same);
  await fs.writeFile(local,'');
  assert.equal(await claimStale(local,same,prefix,claimLeaseMs,{}),true);
  assert.equal(await claimStale(local,same,prefix,claimLeaseMs,lease),false);
  const name=await scopedClaimName(prefix,dead,null,'def',lease);
  assert.ok(name.endsWith('.blease'));
  const file=path.join(dir,name);
  await fs.writeFile(file,'');
  assert.equal(await claimStale(file,name,prefix,claimLeaseMs,{}),false);
  await aged(file,claimLeaseMs+5000);
  assert.equal(await claimStale(file,name,prefix,claimLeaseMs,{}),true);
});

test('A-W4 a foreign-boot PID has no authority until its heartbeat expires',async t=>{
  const dir=await temp(t), tag=await claimScope();
  const other=(tag==='a'.repeat(64)?'b':'a').repeat(64);
  const name=`${prefix}${dead}-unknown-abc.b${other}`;
  const file=path.join(dir,name);
  await fs.writeFile(file,'');
  assert.equal(await claimStale(file,name,prefix,claimLeaseMs,{}),false);
  await aged(file,claimLeaseMs+5000);
  assert.equal(await claimStale(file,name,prefix,claimLeaseMs,{}),true);
});
