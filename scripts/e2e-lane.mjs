import {e2eRead} from '../runner/e2e-read.mjs';
import {pickMessage} from '../worker/src/rpc-reader.js';

const pinned = new Set(['get_me','server_info','read_file_padded','read_blob','download_folder',
  'list_files','update_ref','actions_run_trigger']);
function credentials(env){
  return {'x-e2e-tunnel-key':env.E2E_TUNNEL_KEY,'x-mcp-test':'1',
    authorization:`Bearer ${String(env.MCP_KEY||'').trim().split(/[\s,]+/)[0]}`};
}

// Only fixed categories are safe to print: fetch errors can contain the
// private hostname, response bytes, or request details.
function transportReason(error){
  const code=error?.cause?.code ?? error?.code;
  if(['ENOTFOUND','EAI_AGAIN','ENODATA'].includes(code))return 'DNS';
  if(error?.name==='TimeoutError' || ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT'].includes(code))return 'timeout';
  return 'transport';
}

export function harness(env,send,record,mask=()=>{},{
  sideDns,note=()=>{},now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
}={}){
  const base=String(env.WORKER_URL||'').replace(/\/+$/,'');
  const mode=env.E2E_LANE || 'hybrid';
  const sample=env.E2E_WORKER_SAMPLE?.trim() || '0.1';
  const ratio=Number(sample), names=new Set(sample.split(/[,\s]+/));
  const auth=credentials(env);
  let resolvedOrigin;
  let seen=0,current,pending,fallback=false;
  // Leave eight of the listener's 32 connections for probes and turnover.
  let active=0;
  const waiting=[];
  function disable(){
    if(!fallback)record('fallback');
    fallback=true;
    current=null;
  }
  async function discover(reason){
    try {
      if(!env.E2E_TUNNEL_KEY || !env.MCP_KEY || new URL(base).protocol!=='https:')return disable();
      record('discovery',undefined,reason);
      const reply=await send(base+'/health',{headers:{...auth,'x-e2e-discovery':'1'},
        // A private runner may need to start its separate read endpoint.
        signal:AbortSignal.timeout(40000),redirect:'error'});
      if(!reply.ok)return disable();
      const d=await reply.json();
      if(d.available!==true || typeof d.origin!=='string' ||
         !/^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com$/.test(d.origin) ||
         !/^\d{1,20}$/.test(d.run))return disable();
      mask(d.origin);
      mask(new URL(d.origin).hostname);
      const headers={'x-e2e-tunnel-key':env.E2E_TUNNEL_KEY,'x-mcp-test':'1'};
      // Edge registration can precede DNS propagation for a new side origin.
      // Retry only transient readiness failures, never auth or a run mismatch.
      const side=d.side===true;
      // A refused or lost listener gets one policy recheck, not another
      // direct attempt. Do not spend the readiness budget on a dead route.
      if(reason==='http-error'||reason==='transport-error')return disable();
      // Reuse a working lookup on the next policy checkpoint, never across
      // runner changes or a newly assigned side hostname.
      let direct=side && resolvedOrigin?.origin===d.origin && resolvedOrigin.run===d.run
        ? resolvedOrigin.send : send;
      const deadline=now()+30000;
      const delays=[1000,2000,4000,5000,5000,5000,5000];
      for(let attempt=0;;attempt++){
        const remaining=deadline-now();
        if(remaining<=0)return disable();
        const label=`${side?'side':'primary'} run ${d.run} probe ${attempt+1}: ${direct===send?'':'DoH '}`;
        record('probe');
        let probe;
        try {
          probe=await direct(d.origin+'/status',{headers,redirect:'error',
            signal:AbortSignal.timeout(Math.min(8000,remaining))});
        } catch(error) {
          const reason=transportReason(error);
          note(label+reason);
          if(side && sideDns && reason==='DNS'){
            // A resolver can itself have a negative cache. Keep the system
            // path available if the alternate lookup also fails.
            direct=direct===send?sideDns(d.origin):send;
          }
        }
        if(probe){
          const status=`HTTP ${probe.status}`;
          if(probe.ok){
            let body;
            try {body=await probe.json()} catch {note(label+status+' invalid reply');return disable()}
            if(String(body?.run_id)!==d.run){note(label+status+' wrong run');return disable()}
            note(label+status+' ready');
            current={origin:d.origin,headers,used:0,send:direct};
            resolvedOrigin=direct===send?undefined:{origin:d.origin,run:d.run,send:direct};
            return;
          }
          note(label+status);
          try{await probe.body?.cancel()}catch{}
          if(![502,503,530].includes(probe.status))return disable();
        }
        if(!side || attempt>=delays.length || now()+delays[attempt]>=deadline)return disable();
        await sleep(delays[attempt]);
      }
    }catch{disable()}
  }
  function refresh(reason){
    current=null;
    if(!fallback)pending??=discover(reason).finally(()=>{pending=null});
    return pending;
  }
  function eligible(body){
    if(!['hybrid','tunnel'].includes(mode))return 'worker-mode';
    let msg;
    try{msg=JSON.parse(body)}catch{return 'protocol'}
    if(msg?.method!=='tools/call')return 'protocol';
    const tool=msg.params?.name;
    if(['github','github_tools','github_call','full_app'].includes(tool))return 'wrapper';
    if(typeof tool==='string' && tool.startsWith('git_'))return 'git';
    if(!e2eRead(msg))return 'restricted';
    const {name,arguments:a={}}=msg.params;
    if(pinned.has(name) || (name==='read_file_any_size' && a.as!=='none') ||
       (name==='github_api' && !a.path?.startsWith(`/repos/${env.GITHUB_REPOSITORY_OWNER}/`)) ||
       (a.owner && a.owner!==env.GITHUB_REPOSITORY_OWNER) ||
       /(?:\.github[\\/]workflows|e2e-guard-never-created|not-this-repo)/i.test(body))return 'pinned';
    if(name==='gh_run' && (!['view','list','get'].includes(a.args?.[1]) || a.args.includes('--repo')))return 'pinned';
    if(seen++===0)return 'first'; // first eligible read always exercises the Worker
    if(mode==='tunnel')return msg;
    if(names.has(name))return 'sample';
    if(Number.isNaN(ratio))return msg;
    return ratio>=0 && ratio<=1 && Math.floor((seen-1)*ratio)===Math.floor((seen-2)*ratio) ? msg : 'sample';
  }
  return async function route(url,init={}){
    const worker=reason=>{
      if(String(url)===base || String(url).startsWith(base+'/'))record('worker',undefined,reason);
      return send(url,init);
    };
    if(String(url)!==base+'/mcp' || init.method!=='POST' ||
       new Headers(init.headers).get('authorization')!==auth.authorization ||
       new Headers(init.headers).get('x-mcp-test')!=='1')return worker('protocol');
    const msg=eligible(init.body);
    if(typeof msg==='string')return worker(msg);
    if(active>=24)await new Promise(resolve=>waiting.push(resolve));
    else active++;
    try {return await directRead(msg,init,worker)}
    finally {
      if(waiting.length)waiting.shift()();
      else active--;
    }
  };
  async function directRead(msg,init,worker){
    // Reserve synchronously after each await, including concurrent batches.
    while(!fallback && (!current || current.used>=50))await refresh(current?'checkpoint':'initial');
    if(fallback)return worker('unavailable');
    const target=current;
    target.used++;
    record('tunnel',msg.params.name);
    let res;
    try{
      res=await target.send(target.origin+'/mcp',{method:'POST',headers:new Headers({...target.headers,
        'content-type':'application/json',accept:'application/json, text/event-stream',
        'mcp-protocol-version':'2025-06-18'}),body:init.body,signal:init.signal,redirect:'manual'});
      if(res.ok){
        const reply=pickMessage(await res.clone().text(),res.headers.get('content-type'),msg.id);
        // A matching MCP error is a completed read, not a lost listener.
        // It still consumes one of the 50 calls. Never replay it.
        if(reply)return res;
      }else{
        if([401,403,410,502,503,504,520,521,522,523,524,525,526,530].includes(res.status)){
          if(current===target)await refresh('http-error');
          disable();
        }else if(res.status===429 || res.status>=500 || res.status<400)disable();
      }
    }catch{
      if(current===target)await refresh('transport-error');
      disable();
    }
    try{await res?.body?.cancel()}catch{}
    return worker('replay'); // only a classified read can reach this retry
  };
}

export async function auditRun(env,lines,send){
  if(!env.E2E_TUNNEL_KEY || !env.MCP_KEY || env.E2E_LANE==='worker' || !lines.length)return;
  const counts=Object.create(null);
  for(const entry of lines)if(entry.startsWith('tunnel:')){
    const name=entry.slice(7);
    counts[name]=(counts[name]||0)+1;
  }
  const base=String(env.WORKER_URL||'').replace(/\/+$/,'');
  if(!base.startsWith('https://'))throw Error('Missing Worker');
  lines.push('audit');
  const r=await send(base+'/health',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{...credentials(env),'x-e2e-summary':'1','content-type':'application/json'},
    body:JSON.stringify({run:`${env.GITHUB_RUN_ID}.${env.GITHUB_RUN_ATTEMPT}`,counts})});
  // During staged deployment, an unprovisioned Worker refuses discovery
  // and receipts. No tunnel traffic exists to account for in that case.
  if(r.status===401 && !Object.keys(counts).length && lines.includes('fallback'))return;
  if(!r.ok || (await r.json()).ok!==true)throw Error('Audit unavailable');
}

export function totals(lines,limit){
  const count=k=>lines.filter(x=>x===k).length;
  const worker=count('worker'),tunnel=lines.filter(x=>x.startsWith('tunnel:')).length;
  const requests=worker+count('discovery')+count('audit');
  const over=!Number.isSafeInteger(limit)||limit<0||requests>limit;
  const counts=keys=>keys.map(k=>`${k}=${count('reason:'+k)}`).join(', ');
  const reasons=lines.some(k=>k.startsWith('reason:')) ?
    `\nWorker routing: ${counts(['protocol','wrapper','git','restricted','pinned','first','sample','unavailable','replay','worker-mode'])}.`+
    `\nDiscovery: ${counts(['initial','checkpoint','http-error','transport-error'])}; audit=${count('audit')}.` : '';
  return {over,text:`E2E calls: Worker ${worker}, tunnel ${tunnel}; Worker requests ${requests} (budget ${limit}); tunnel probes ${count('probe')}.`+
    (count('fallback')?' Tunnel unavailable: Worker fallback.':'')+(over?' Worker budget exceeded.':'')+reasons};
}
