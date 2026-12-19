// Row 8: closed receipt schema. Never use a remote path as an instruction to write.
import {createHash} from 'node:crypto';
import {cleanEvent} from './audit.mjs';

const hex=(s,n)=>typeof s==='string' && s.length===n && /^[0-9a-f]+$/.test(s);
const positive=n=>Number.isSafeInteger(n) && n>0;
const valid=r=>r?.schema===1 && Object.keys(r).sort().join() === 'first,last,paths,schema,sha256,stream' &&
  hex(r.stream,32) && hex(r.sha256,64) && positive(r.first) && positive(r.last) && r.first<=r.last &&
  Array.isArray(r.paths) && r.paths.length>0 && new Set(r.paths).size===r.paths.length &&
  r.paths.every(p=>typeof p==='string' && /^[a-z0-9./-]+$/.test(p) && !p.split('/').some(x=>!x || x==='.' || x==='..'));

export function buildReceipt({stream,first,last,sha256},paths) {
  const r={stream,first,last,sha256,paths:[...paths].sort(),schema:1};
  if(!valid(r))throw Error('invalid_receipt');
  return r;
}
export function parseReceipt(bytes) {
  try {
    const r=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    return valid(r)?r:null;
  } catch {return null;}
}
export function verifyReceipt(actual,expected) {
  return valid(actual) && valid(expected) && ['stream','first','last','sha256'].every(k=>actual[k]===expected[k]) &&
    actual.paths.length===expected.paths.length && actual.paths.every(p=>expected.paths.includes(p));
}
export const receiptPath=r=>`.mcp-receipts/v1/${r.stream}/${r.first}-${r.last}.json`;

// GitHub destination (hardening B, R1): receipts are sharded so that no folder grows without
// bound, and frontier.json (written in the same commit as each batch) says how far the stream
// is published. Publication reads the checkpoint and one receipt; it never lists them all.
// The flat layout above is "legacy": listed only while frontier.json does not exist yet.
export const RECEIPT_BUCKET=4096;
export const shardedReceiptPath=r=>
  `.mcp-receipts/v1/${r.stream}/${String(Math.floor(r.first/RECEIPT_BUCKET)).padStart(8,'0')}/${r.first}-${r.last}.json`;
export const checkpointPath=stream=>`.mcp-receipts/v1/${stream}/frontier.json`;
const validCheckpoint=c=>c?.schema===1 && Object.keys(c).sort().join()==='receipts,schema,sha256,through' &&
  positive(c.through) && positive(c.receipts) && c.receipts<=c.through && hex(c.sha256,64);
export function buildCheckpoint({through,sha256,receipts}) {
  const c={schema:1,through,sha256,receipts};
  if(!validCheckpoint(c))throw Error('invalid_checkpoint');
  return c;
}
export function parseCheckpoint(bytes) {
  try {
    const c=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    return validCheckpoint(c)?c:null;
  } catch {return null;}
}

// Require a complete, non-overlapping stream prefix. A truncated listing is not proof of absence.
export function frontier(paths,r) {
  const prefix=`.mcp-receipts/v1/${r.stream}/`, ranges=[];
  for(const path of paths){
    if(!path.startsWith(prefix))continue;
    const m=/^([1-9]\d*)-([1-9]\d*)\.json$/.exec(path.slice(prefix.length));
    if(!m || !positive(+m[1]) || !positive(+m[2]) || +m[2]<+m[1])return 'divergent';
    ranges.push([+m[1],+m[2]]);
  }
  let next=1,found=false;
  for(const [a,b] of ranges.sort((x,y)=>x[0]-y[0])){
    if(a!==next)return 'divergent';
    if(a===r.first && b===r.last)found=true;
    else if(a<=r.last && b>=r.first)return 'divergent';
    next=b+1;
  }
  return found?'present':next===r.first?'new':'divergent';
}

// Only the final byte is needed, including for large local days.
export const daySeparator = last => last === undefined || last === 10 ? Buffer.alloc(0) : Buffer.from('\n');

export function projectBytes(batch) {
  const {stream,first,last,sha256,sink}=batch;
  const bytes=Buffer.from(batch.bytes);
  if(!['audit','tail'].includes(sink) || !bytes.length || bytes.at(-1)!==10 ||
    createHash('sha256').update(bytes).digest('hex')!==sha256)throw Error('invalid_batch');
  const rows=new TextDecoder('utf-8',{fatal:true}).decode(bytes).slice(0,-1).split('\n');
  if(rows.length!==last-first+1)throw Error('invalid_batch');
  const groups=new Map();
  for(const [i,line] of rows.entries()){
    const row=JSON.parse(line);
    if(row.stream!==stream || row.sink!==sink || row.seq!==first+i || !Object.hasOwn(row,'body') ||
      typeof row.at!=='string' || new Date(row.at).toISOString()!==row.at)throw Error('invalid_batch');
    // The audit event may predate journal admission. Keep its original timestamp
    // in the legacy body; use the envelope time only when it has no event time.
    const when=sink==='audit' && typeof row.body?.at==='string'?row.body.at:row.at;
    const parsed=Date.parse(when);
    // Legacy unzoned timestamps retain their written calendar day on every host.
    const day=Number.isFinite(parsed) && !/(?:Z|[+-]\d\d:?\d\d)$/i.test(when) && /^\d{4}-\d\d-\d\d/.test(when)
      ? when.slice(0,10) : new Date(Number.isFinite(parsed)?parsed:row.at).toISOString().slice(0,10);
    const month=day.slice(0,7);
    if(sink==='tail'){
      if(!i)groups.set(`runner-logs/${month}/pc/${stream}/${first}-${last}.jsonl`,bytes);
    }else{
      const path=`github-mcp-audit/${month}/${day}.jsonl`;
      if(!groups.has(path))groups.set(path,[]);
      // cleanEvent is the legacy writer's field order. Never use its wall-clock
      // fallback during replay; fill missing event time from the frozen envelope.
      const legacy=row.body?.tool && row.body?.decision
        ? cleanEvent({...row.body,at:Number.isFinite(parsed)&&when.length<=40?when:row.at}) : row.body;
      // The gate already scrubbed and validated inbox metadata. Preserve it in
      // both file and repository projections without widening ordinary audit events.
      if(legacy && /^[a-f0-9]{32}$/.test(row.body?.inbox_stream) && Number.isSafeInteger(row.body.inbox_seq))
        for(const k of ['id','inbox_stream','inbox_seq','level','n','count','first_at','last_at','at_least','reasons'])
          if(Object.hasOwn(row.body,k))legacy[k]=row.body[k];
      groups.get(path).push(JSON.stringify(legacy)+'\n');
    }
  }
  if(sink==='audit')for(const [path,lines] of groups)groups.set(path,Buffer.from(lines.join('')));
  return {files:groups,receipt:buildReceipt(batch,groups.keys()),sink};
}
