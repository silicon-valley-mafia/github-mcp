// Local-only. Measure the actual SQL cursor after draining it, not just output rows.
import { DurableObject } from 'cloudflare:workers';
import { PcAuditInboxStore } from '../../src/pc-audit-inbox.js';
import { InboxArchive } from '../../src/pc-inbox-archive.js';

const at = '2026-12-19T00:00:00.000Z';
const event = {id:'e'.repeat(32),at,body:{at,conn:'a'.repeat(16),tool:'fixture',decision:'deny',code:'denied'}};
function check(ok) { if (!ok) throw Error('inbox probe failed'); }
export class Meter extends DurableObject {
  #box;
  #wakeReads;
  archive() {
    const env={PC_PROVIDER:'on',PC_AUDIT_INBOX:'on',PC_INBOX_ARCHIVE:'on',PC_INBOX_PAT_TEST:'fixture',
      PC_INBOX_ARCHIVE_TARGETS:'[{"repo":"example/fixture","auth":"pat","secret":"PC_INBOX_PAT_TEST"}]'};
    return new InboxArchive(this.ctx.storage,this.#box,env,async()=>Response.json({private:false,visibility:'public'}));
  }
  async armArchive() {
    check(this.#box.submit(event).ok);
    await this.archive().schedule(true);
  }
  async alarm() { await this.archive().alarm(); }
  async archiveChecked() {
    const state=await this.archive().status();
    if(!state.failures)return false;
    check(state.error==='not_private' && state.next_due && this.#box.status().rows===1 && this.#box.archiveSeal());
    await this.ctx.storage.deleteAlarm();
    return true;
  }
  constructor(ctx, env) {
    super(ctx,env);
    const storage=ctx.storage;
    let reads=0;
    this.#box=new PcAuditInboxStore({transactionSync:fn=>storage.transactionSync(fn),sql:{
      exec(...args) {
        const cursor=storage.sql.exec(...args);
        const rows=cursor.toArray();
        reads+=cursor.rowsRead;
        return {toArray:()=>rows};
      }
    }});
    this.#wakeReads=reads;
  }
  checkFolds() {
    const r=this.#box.submit(event);
    check(r.ok && this.#box.submit({...event,id:'d'.repeat(32)}).seq===r.seq);
    const count=()=>this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM folds').one().n;
    check(count()===1);
    check(this.#box.release({stream:r.stream,through:r.seq,receipt:{first:1,last:r.seq,sha256:'f'.repeat(64)}}).released===1);
    return count()===0;
  }
  fill() {
    // One RPC and one transaction, on a separate local object only.
    const {sql}=this.ctx.storage, body=JSON.stringify(event.body);
    this.ctx.storage.transactionSync(()=>{
      for(let i=1;i<=1000;i++) sql.exec('INSERT INTO records VALUES (?,?,?,?)',i,i.toString(16).padStart(32,'0'),at,body);
      sql.exec('UPDATE meta SET rows=1000,next_seq=1001,bytes=?,day_admitted=1000 WHERE k=1',1000*body.length);
    });
    return this.#box.status().rows;
  }
  measure() { return {reads:this.#wakeReads,rows:this.#box.status().rows}; }
}
export async function probeInbox(request,env,path) {
  const box=env.PC_INBOX.get(env.PC_INBOX.idFromName('fixture'));
  const meter=env.METER.get(env.METER.idFromName('full'));
  if (path==='/inbox/write') {
    check(await env.METER.get(env.METER.idFromName('fold-release')).checkFolds());
    check((await box.fetch('https://local.invalid/')).status===404);
    const r=await box.submit(event);
    check(r.ok && !r.duplicate && r.seq===1);
    check(await meter.fill()===1000);
    return new Response(r.stream);
  }
  const stream=await request.text();
  const s=await box.status(), p=await box.peek({after:0});
  check(s.stream===stream && s.rows===1 && s.next_seq===2 && s.released_through===0 && s.bytes===JSON.stringify(event.body).length);
  check(p.records.length===1 && p.records[0].seq===1 && p.records[0].id===event.id && p.records[0].body.code==='denied');
  const retry=await box.submit(event);
  check(retry.duplicate && retry.seq===1 && retry.stream===stream);
  const ack={stream,through:1,receipt:{first:1,last:1,sha256:'f'.repeat(64)}};
  check((await box.release(ack)).released===1 && (await box.release(ack)).released===0);
  check((await box.status()).rows===0);
  const {reads,rows}=await meter.measure();
  check(rows===1000 && Number.isSafeInteger(reads) && reads>0 && reads<=16);
  // Isolated fixture name; no traffic on the connector probe's home registration.
  const peer=env.PC_HUB.get(env.PC_HUB.idFromName('roundtrip'));
  const target=env.PC_INBOX.get(env.PC_INBOX.idFromName('pc:roundtrip'));
  const who={v:1,connection_id:'roundtrip',boot_id:crypto.randomUUID(),generation:1};
  const send=async(type,extra={})=>{
    const r=await peer.fetch('https://pc.internal/connect',{method:'POST',body:JSON.stringify({...who,type,...extra})});
    check(r.ok);return r.json();
  };
  check((await target.submit(event)).ok);
  check((await send('register',{capabilities:['v1.1']})).capabilities[0]==='v1.1');
  const page=await send('inbox_fetch');
  check(page.type==='inbox' && page.records.length===1 && page.records[0].id===event.id);
  const bytes=new TextEncoder().encode(JSON.stringify(page.records[0])+'\n');
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  const receipt_hash=Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
  const receipt={through_seq:page.records[0].seq,receipt_hash};
  check((await send('inbox_release',receipt)).released===1);
  check((await send('inbox_release',receipt)).released===0);
  check((await send('inbox_fetch')).records.length===0);
  await send('unregister');
  const archive=env.METER.get(env.METER.idFromName('archive'));
  await archive.armArchive();
  for(let i=0;!(await archive.archiveChecked());i++) {
    check(i<40);await new Promise(resolve=>setTimeout(resolve,100));
  }
  return new Response('PASS inbox restart, replay, release; 1000 waiting, wake rowsRead='+reads+'; checkFolds passed\n'+
    'PASS v1.1 inbox fetch -> release -> refetch empty\nPASS inbox archive alarm retained sealed records on public target\n');
}
