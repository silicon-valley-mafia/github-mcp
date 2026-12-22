import {e2eRead} from '../runner/e2e-read.mjs';
import {pickMessage} from '../worker/src/rpc-reader.js';

const pinned = new Set(['get_me','server_info','read_file_padded','read_blob','download_folder',
  'list_files','update_ref','actions_run_trigger']);
function credentials(env){
  return {'x-e2e-tunnel-key':env.E2E_TUNNEL_KEY,'x-mcp-test':'1',
    authorization:`Bearer ${String(env.MCP_KEY||'').trim().split(/[\s,]+/)[0]}`};
}

export function harness(env,send,record,mask=()=>{}){
  const base=String(env.WORKER_URL||'').replace(/\/+$/,'');
  const mode=env.E2E_LANE || 'hybrid';
  const sample=env.E2E_WORKER_SAMPLE?.trim() || '0.1';
  const ratio=Number(sample), names=new Set(sample.split(/[,\s]+/));
  const auth=credentials(env);
  let seen=0,current,pending,fallback=false;
  function disable(){
    if(!fallback)record('fallback');
    fallback=true;
    current=null;
  }
  async function discover(){
    try {
      if(!env.E2E_TUNNEL_KEY || !env.MCP_KEY || new URL(base).protocol!=='https:')return disable();
      record('discovery');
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
      let probe;
      for(let attempt=0;;attempt++){
        record('probe');
        try {
          probe=await send(d.origin+'/status',{headers,redirect:'error',signal:AbortSignal.timeout(8000)});
          if(![502,503,530].includes(probe.status))break;
          await probe.body?.cancel();
        } catch { /* DNS or transport not ready */ }
        if(d.side!==true || attempt>=2)return disable();
        await new Promise(resolve=>setTimeout(resolve,1000));
      }
      if(!probe.ok || String((await probe.json()).run_id)!==d.run)return disable();
      current={origin:d.origin,headers,used:0};
    }catch{disable()}
  }
  function refresh(){
    current=null;
    if(!fallback)pending??=discover().finally(()=>{pending=null});
    return pending;
  }
  function eligible(body){
    if(fallback || !['hybrid','tunnel'].includes(mode))return false;
    let msg;
    try{msg=JSON.parse(body)}catch{return false}
    if(!e2eRead(msg))return false;
    const {name,arguments:a={}}=msg.params;
    if(pinned.has(name) || (name==='read_file_any_size' && a.as!=='none') ||
       (name==='github_api' && !a.path?.startsWith(`/repos/${env.GITHUB_REPOSITORY_OWNER}/`)) ||
       (a.owner && a.owner!==env.GITHUB_REPOSITORY_OWNER) ||
       /(?:\.github[\\/]workflows|e2e-guard-never-created|not-this-repo)/i.test(body))return false;
    if(name==='gh_run' && (!['view','list','get'].includes(a.args?.[1]) || a.args.includes('--repo')))return false;
    if(seen++===0)return false; // first eligible read always exercises the Worker
    if(mode==='tunnel')return msg;
    if(names.has(name))return false;
    if(Number.isNaN(ratio))return msg;
    return ratio>=0 && ratio<=1 && Math.floor((seen-1)*ratio)===Math.floor((seen-2)*ratio) && msg;
  }
  return async function route(url,init={}){
    const worker=()=>{
      if(String(url)===base || String(url).startsWith(base+'/'))record('worker');
      return send(url,init);
    };
    if(String(url)!==base+'/mcp' || init.method!=='POST' ||
       new Headers(init.headers).get('authorization')!==auth.authorization ||
       new Headers(init.headers).get('x-mcp-test')!=='1')return worker();
    const msg=eligible(init.body);
    if(!msg)return worker();
    // Reserve synchronously after each await, including concurrent batches.
    while(!fallback && (!current || current.used>=50))await refresh();
    if(fallback)return worker();
    const target=current;
    target.used++;
    record('tunnel',msg.params.name);
    let res;
    try{
      res=await send(target.origin+'/mcp',{method:'POST',headers:new Headers({...target.headers,
        'content-type':'application/json',accept:'application/json, text/event-stream',
        'mcp-protocol-version':'2025-06-18'}),body:init.body,signal:init.signal,redirect:'manual'});
      if(res.ok){
        const reply=pickMessage(await res.clone().text(),res.headers.get('content-type'),msg.id);
        if(reply && !reply.error && !reply.result?.isError)return res;
        // A tool-level refusal may itself be the expected test result.
        await refresh();
        if(!fallback && reply)return res;
      }else{
        await refresh();
        if([401,403,429,523,530].includes(res.status) || res.status>=500 || res.status<400)disable();
      }
    }catch{
      await refresh();
      disable();
    }
    try{await res?.body?.cancel()}catch{}
    return worker(); // only a classified read can reach this retry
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
  return {over,text:`E2E calls: Worker ${worker}, tunnel ${tunnel}; Worker requests ${requests} (budget ${limit}); tunnel probes ${count('probe')}.`+
    (count('fallback')?' Tunnel unavailable: Worker fallback.':'')+(over?' Worker budget exceeded.':'')};
}
