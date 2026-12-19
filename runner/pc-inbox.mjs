import {createHash} from 'node:crypto';

const hash = text => createHash('sha256').update(text,'utf8').digest('hex');
const invalid = reason => Object.assign(Error('PC_INBOX_INVALID'),{code:'PC_INBOX_INVALID',reason});
const valid = (ok,reason='page_shape') => { if (!ok) throw invalid(reason); };
const reasons = new Set(['page_shape','record_identity','record_summary','record_field',
  'redacted_summary','record_counter','record_timestamp','gap_summary','gap_reason','gap_count','release_ack']);
export const inboxPendingReason = e => e?.code==='PC_INBOX_INVALID' && reasons.has(e.reason)
  ? `${e.code}:${e.reason}` : ['PC_INBOX_REFETCH','PC_PROTOCOL','PC_UNAVAILABLE','PC_OFFLINE',
    'JOURNAL_ARGUMENT','JOURNAL_STATE','JOURNAL_LOCKED','JOURNAL_IO','journal_full'].includes(e?.code)
    ? e.code : 'unavailable';
const natural = n => Number.isSafeInteger(n) && n>=0;
const hex = s => typeof s==='string' && /^[a-f0-9]{32}$/.test(s);
const iso = s => typeof s==='string' && s.length===24 && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
const wire = Symbol('inbox proof');

// The hub sends compact JSON. Locate the top-level records array, skipping quoted
// text and nested values. Hash original record slices, not parsed objects or the envelope.
export function decodePage(text) {
  const page=JSON.parse(text);
  valid(page?.type==='inbox' && hex(page.stream) && natural(page.released_through) &&
    typeof page.more==='boolean' && Array.isArray(page.records) && page.records.length<=128);
  const lines=[];
  let depth=0, array=-1, start=-1, found=false;
  for(let i=0;i<text.length;i++) {
    const c=text[i];
    if(c==='"') {
      const pos=i;
      while(++i<text.length && text[i]!=='"')if(text[i]==='\\')i++;
      if(depth===1 && text[i+1]===':' && JSON.parse(text.slice(pos,i+1))==='records') {
        valid(!found && text[i+2]==='[');
        found=true;array=i+2;
      }
    } else if(c==='{' || c==='[') {
      if(array>=0 && i>array && depth===2) { valid(c==='{'); start=i; }
      depth++;
    } else if(c==='}' || c===']') {
      depth--;
      if(array>=0 && depth===2 && start>=0) {
        lines.push(text.slice(start,i+1)+'\n');start=-1;
      }
      if(array>=0 && depth===1) {
        valid(Buffer.byteLength(text.slice(array,i+1))<=262144);
        array=-1;
      }
    }
  }
  valid(found && lines.length===page.records.length && (!page.more || lines.length));
  // Keep the wire identity private; do not allow an untrusted message to supply a digest.
  for(const record of page.records) {
    valid(record && typeof record==='object' && record.body && typeof record.body==='object');
    if(record.body.reasons) {
      for(const reason of Object.values(record.body.reasons))Object.freeze(reason);
      Object.freeze(record.body.reasons);
    }
    Object.freeze(record.body);Object.freeze(record);
  }
  Object.freeze(page.records);
  Object.defineProperty(page,wire,{value:{hash:hash(lines.join('')),digests:lines.map(hash)}});
  return Object.freeze(page);
}

export function preparePage(page,clean) {
  valid(page?.[wire] && page.records.length);
  const rows=page.records.map(({seq,id,at,body},i)=>{
    valid(natural(seq) && seq===page.released_through+i+1 && hex(id) && iso(at) &&
      body && typeof body==='object' && !Array.isArray(body),'record_identity');
    const gap=body.decision==='gap';
    valid((gap || (['deny','rate','refuse','offline','unknown'].includes(body.decision) && body.at===at)) &&
      typeof body.code==='string' && body.code.length,'record_summary');
    const summary={at,tool:'pc_inbox'};
    for(const k of ['conn','tool','effect','decision','code','repo','branch','path','trace']) {
      if(body[k]!==undefined) { valid(typeof body[k]==='string','record_field');summary[k]=body[k]; }
    }
    const event=clean(summary);
    valid(event && event.at===at,'redacted_summary');
    Object.assign(event,{id,inbox_stream:page.stream,inbox_seq:seq});
    for(const k of ['level','n','count'])if(body[k]!==undefined) {
      valid(natural(body[k]) && body[k]>0,'record_counter');event[k]=body[k];
    }
    for(const k of ['first_at','last_at'])if(body[k]!==undefined) {
      valid(iso(body[k]),'record_timestamp');event[k]=body[k];
    }
    if(body.at_least!==undefined) { valid(typeof body.at_least==='boolean','record_counter');event.at_least=body.at_least; }
    if(gap) {
      valid(event.count && body.reasons && typeof body.reasons==='object','gap_summary');
      event.reasons={};
      let total=0;
      for(const [reason,r] of Object.entries(body.reasons)) {
        valid(['inbox_full','unrecordable','archive_failed','day_limit'].includes(reason) &&
          natural(r?.count) && iso(r.first_at) && iso(r.last_at),'gap_reason');
        event.reasons[reason]={count:r.count,first_at:r.first_at,last_at:r.last_at};
        total+=r.count;
      }
      valid(total===event.count,'gap_count');
    }
    return {seq,id,digest:page[wire].digests[i],body:JSON.stringify(event)};
  });
  return {source:page.stream,first:rows[0].seq,last:rows.at(-1).seq,hash:page[wire].hash,rows};
}

export function releaseAck(msg,through) {
  return msg?.type==='ack' && msg.through_seq===through && natural(msg.released);
}

// One request at a time. Always fetch from the remote frontier: registration
// changes discard the hub's proofs, and an ack lost in transit may already have applied.
export async function collectInbox(exchange,gate,live,waitForPublication) {
  while(live()) {
    const page=await exchange('inbox_fetch',{after:0,limit:128});
    if(!live())return;
    valid(page?.[wire]);
    if(!page.records.length) {
      gate.inboxReleased(page.stream,page.released_through);
      return;
    }
    const proof=gate.ingestInbox(page);
    await gate.flush();
    if(!live())return;
    if(!gate.inboxPublished(proof)) {
      if(!waitForPublication)return;
      await waitForPublication(proof);
      if(!live() || !gate.inboxPublished(proof))return;
    }
    let ack;
    try { ack=await exchange('inbox_release',{through_seq:proof.last,receipt_hash:proof.hash}); }
    catch(e) {
      // A proof may have expired or been evicted. Keep the mapping and obtain
      // a fresh page on the next pass; only a fetch refusal disables collection.
      if(e?.code==='PC_BAD_REQUEST')throw Object.assign(Error('PC_INBOX_REFETCH'),{code:'PC_INBOX_REFETCH'});
      throw e;
    }
    valid(releaseAck(ack,proof.last) && (ack.released===0 || ack.released===page.records.length),'release_ack');
    if(!live())return;
    gate.inboxReleased(proof.source,proof.last);
    if(!page.more)return;
  }
}
