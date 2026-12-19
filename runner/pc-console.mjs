// Loaded only for durable local tail. No interception of free text or third-party stderr.
import path from 'node:path';
import {dataDir} from './paths.mjs';
import {diagLine,makeTailSanitizer} from './live-log.mjs';
import {journalAvailable} from './journal-store.mjs';
import {openJournalWriter} from './journal-writer.mjs';
import {openJournalBatch} from './journal-batch.mjs';
import {openJournalDrain} from './journal-drain.mjs';
import {publishBatch} from './journal-github.mjs';

export function requireTailEngine() {
  if(!journalAvailable().ok)throw Error('MCP_TAIL_DURABLE=1 requires built-in node:sqlite (Node 22.13+); no RAM fallback');
}

// JournalBatch.append assigns the sequence and commits WAL/FULL before returning.
// This synchronous boundary also works for signal, ready and EOF handlers.
export function consoleWriter({append,env={},secrets,now=Date.now,emit=s=>process.stderr.write(s),limit=1024}) {
  const sanitize=makeTailSanitizer({env,secrets});
  // ownSecrets intentionally skips short values. Include the runner's explicit
  // short literals too, even after rotation (e.g. a numeric diagnostic value).
  const short=new Set();
  let accepted=0,rejected=0,oversize=0,stderr_errors=0;
  function diag(event,fields,level) {
    let line,seq;
    try {
      const raw=diagLine(event,fields,level,new Date(now()));
      if(!raw) { rejected++; return false; }
      line=sanitize(raw);
      for(const v of secrets?.()??[])if(typeof v==='string' && v.length>=4 && v.length<12)short.add(v);
      for(const v of [...short].sort((a,b)=>b.length-a.length))line=line.split(v).join('[redacted]');
      if(Buffer.byteLength(JSON.stringify(line))+1>limit) { oversize++; rejected++; return false; }
      seq=append(line);
      if(!Number.isSafeInteger(seq)||seq<1)throw Error('no commit');
    } catch { rejected++; return false; }
    accepted++;
    try { emit(line+'\n'); } catch { stderr_errors++; }
    return seq;
  }
  return {diag,stats:()=>({accepted,rejected,oversize,stderr_errors})};
}

// Row 8 owns reconciliation, privacy checks, segment immutability and the single
// non-forced ref update. Decorate only its new tree, never the receipt or replay.
// The segment lookup already walks its parent at this exact base; use that
// inventory to distinguish a missing view from a failed read or a symlink.
export function publishTail(gh,batch,maxBytes) {
  if(batch.sink!=='tail')throw Error('not tail');
  const root=`/repositories/${batch.destination.repo_id}`;
  let head;
  const trees=new Map();
  return publishBatch(async(method,url,body,options)=>{
    if(method==='POST' && url===root+'/git/trees') {
      const segment=body.tree.find(e=>e.path.endsWith(`/${batch.stream}/${batch.first}-${batch.last}.jsonl`));
      if(!segment || !/^[0-9a-f]{40}$/.test(head))throw Error('missing segment or head');
      const folder=segment.path.slice(0,segment.path.lastIndexOf('/'));
      let sha=body.base_tree;
      for(const part of folder.split('/')) {
        if(!sha)break;
        sha=trees.get(sha).find(e=>e.path===part)?.sha;
      }
      const prior=sha && trees.get(sha).find(e=>e.path==='tail.txt');
      const view=folder+'/tail.txt';
      let old=Buffer.alloc(0);
      if(prior) {
        if(prior.type!=='blob'||prior.mode!=='100644'||prior.size>2048*1024)throw Error('unsafe view');
        old=Buffer.from(await gh('GET',`${root}/contents/${view}?ref=${head}`,undefined,{raw:true,accept:'application/vnd.github.raw'}));
        if(old.length>2048*1024 || (old.length && old.at(-1)!==10))throw Error('invalid view');
      }
      const lines=batch.bytes.toString('utf8').trimEnd().split('\n').map(s=>{
        const {body:line}=JSON.parse(s);
        if(typeof line!=='string'||/[\r\n]/.test(line))throw Error('invalid diagnostic');
        return line+'\n';
      });
      const all=Buffer.concat([old,Buffer.from(lines.join(''))]);
      // Drop whole oldest lines, never split a UTF-8 code point.
      const start=all.length>maxBytes?all.indexOf(10,all.length-maxBytes-1)+1:0;
      const content=all.subarray(start).toString('base64');
      const blob=await gh('POST',root+'/git/blobs',{encoding:'base64',content});
      if(!/^[0-9a-f]{40}$/.test(blob.data.sha))throw Error('invalid view blob');
      body={...body,tree:[...body.tree,{path:view,mode:'100644',type:'blob',sha:blob.data.sha}]};
    }
    const result=await gh(method,url,body,options);
    if(method==='GET' && url.startsWith(root+'/git/ref/heads/')) {
      head=result.data.object.sha; trees.clear();
    }
    if(method==='GET' && url.startsWith(root+'/git/trees/'))trees.set(url.split('/').at(-1),result.data.tree);
    return result;
  },batch);
}

export async function startLocalTail({env,tailCfg,tailClient,secrets,log,now=Date.now,emit,fetchImpl,autoStart=true}) {
  requireTailEngine();
  if(!tailCfg.enabled || !env.MCP_TAIL_UPLOAD_AUTH?.trim())throw Error('missing durable tail destination');
  const {max_bytes,dest:{owner,repo}}=tailCfg,full_name=`${owner}/${repo}`;
  // Separate claim domain: the audit drainer cannot publish a tail segment
  // without its view. Both sinks keep independent capacity and recovery.
  const dir=path.join(env.MCP_JOURNAL_DIR?.trim()||path.join(dataDir(env),'journal'),'tail');
  openJournalWriter({dir}).close();
  const journal=openJournalBatch({dir,env,now});
  try {
    let dest=journal.streams('tail').find(s=>s.active && s.destination.full_name===full_name)?.destination;
    if(!dest) {
      const {data}=await tailClient.runUpload(()=>tailClient.gh('GET',`/repos/${full_name}`));
      if(data?.private!==true)throw Error('private tail destination required');
      dest={kind:'github',repo_id:data.id,full_name,branch:data.default_branch};
    }
    const stream=journal.bind('tail',dest);
    const drain=openJournalDrain({journal,env,log,now,fetchImpl,publishers:{github:(gh,b)=>publishTail(gh,b,max_bytes)}});
    const writer=consoleWriter({env,secrets,now,emit,append:line=>journal.append(stream,'diag',line)});
    if(autoStart)drain.start();
    return {diag:writer.diag,flush:drain.tick,
      stats:()=>({enabled:true,durable:true,stream,max_bytes,...writer.stats(),drain:drain.status()}),
      async stop(){try {await drain.stop();} finally {journal.close();}}};
  } catch(e) { journal.close(); throw e; }
}

// The inner handler already awaits gate.run for each audited batch member.
// Keep the outer barrier request-local: no shared reply slot across parallel calls.
export async function tailLine({handle,line,write,diag,method,t0}) {
  let out;
  try { await handle(value=>{out=value;})(line); }
  catch { diag('message',{method,outcome:'error',ms:Date.now()-t0},'error'); return; }
  const ok=diag('message',{method,outcome:'ok',ms:Date.now()-t0});
  if(out===undefined)return;
  const unknown=o=>({jsonrpc:'2.0',id:o?.id??null,error:{code:-32603,message:'OUTCOME_UNKNOWN'}});
  write(ok?out:Array.isArray(out)?out.map(unknown):unknown(out));
}

// local-http's send() uses only writeHead/end. Stage both, not just the body.
export async function tailHttp({front,req,res,diag,t0}) {
  let headers,body;
  try { await front(req,{writeHead:(...args)=>{headers=args;},end:value=>{body=value;}}); }
  catch { headers=[500]; body=undefined; }
  const ok=diag('http_request',{status:headers?.[0]??499,ms:Date.now()-t0});
  if(!headers)return; // disconnected while sending the request
  if(!ok && headers[0]>=200 && headers[0]<300) {
    res.writeHead(500,{'cache-control':'no-store','content-type':'application/json'});
    res.end(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32603,message:'OUTCOME_UNKNOWN'}}));
  } else { res.writeHead(...headers); res.end(body); }
}
