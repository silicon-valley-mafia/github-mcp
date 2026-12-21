import {effectOf} from '../worker/src/profiles.js';

const pinned = new Set(['get_me','wake_runner','server_info','github','github_tools','full_app',
  'read_file_padded','read_blob','download_folder','fetch_url','list_files',
  'git_push','git_branch_transfer','delete_branch','update_ref','actions_run_trigger']);
const contextNames = new Set(['x-mcp-conn','x-mcp-code-guard','x-mcp-tokens','x-mcp-token-pin',
  'x-mcp-token-access','x-mcp-copy-guard','x-mcp-queue-share']);

export function harness(env, send, record) {
  const base=String(env.WORKER_URL||'').replace(/\/+$/,'');
  const mode=env.E2E_LANE || 'hybrid';
  const client=String(env.MCP_KEY||'').trim().split(/[\s,]+/)[0];
  const key=env.RUNNER_KEY;
  const sample=env.E2E_WORKER_SAMPLE?.trim() || '0.1';
  const ratio=Number(sample), names=new Set(sample.split(/[,\s]+/));
  const effects=new Set();
  let seen=0, discovery, fallback=false;
  function disable(){
    if (!fallback) record('fallback');
    fallback=true;
    return null;
  }
  async function discover(){
    try {
      if (!key || !client || new URL(base).protocol!=='https:') return disable();
      const auth={'x-runner-key':key,'x-mcp-test':'1'};
      record('discovery');
      const reply=await send(base+'/health',{headers:{...auth,'x-e2e-discovery':'1',authorization:`Bearer ${client}`},
        signal:AbortSignal.timeout(8000),redirect:'error'});
      if (!reply.ok) return disable();
      const d=await reply.json();
      if (d.available!==true || !/^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com$/.test(d.origin) ||
          !/^\d{1,20}$/.test(d.run) || !/^[a-f0-9]{16}$/.test(d.context?.['x-mcp-conn']) ||
          !d.context['x-mcp-code-guard'] || Object.keys(d.context).some(k=>!contextNames.has(k))) return disable();
      record('probe');
      const probe=await send(d.origin+'/status',{headers:auth,redirect:'error',signal:AbortSignal.timeout(8000)});
      if (!probe.ok || String((await probe.json()).run_id)!==d.run) return disable();
      return {origin:d.origin,headers:{...auth,...d.context}};
    } catch {return disable()}
  }
  function eligible(body){
    if (mode==='worker' || fallback || !['hybrid','tunnel'].includes(mode)) return false;
    let msg;
    try {msg=JSON.parse(body)} catch {return false}
    if (msg?.method!=='tools/call') return false;
    const {name,arguments:a={}}=msg.params||{};
    if (!name || pinned.has(name) || !a || a.dry_run || a.token || a.idempotency_key ||
        (name==='read_file_any_size' && a.as!=='none') ||
        (name==='github_api' && !a.path?.startsWith(`/repos/${env.GITHUB_REPOSITORY_OWNER}/`)) ||
        (a.owner && a.owner!==env.GITHUB_REPOSITORY_OWNER) ||
        /(?:\.github[\\/]workflows|e2e-guard-never-created|not-this-repo)/i.test(body)) return false;
    if (name==='gh_run' && (!['view','list','get'].includes(a.args?.[1]) || a.args.includes('--repo'))) return false;
    if (name==='git_run' && ['push','rebase'].includes(a.args?.[0])) return false;
    const effect=effectOf(name,a);
    if (!effects.has(effect)) { effects.add(effect); return false; }
    if (mode==='tunnel') return true;
    if (names.has(name)) return false;
    if (Number.isNaN(ratio)) return true;
    if (ratio<0 || ratio>1) return false;
    seen++;
    return Math.floor(seen*ratio)===Math.floor((seen-1)*ratio);
  }
  return async function route(url,init={}){
    const worker=()=>{
      if (String(url)===base || String(url).startsWith(base+'/')) record('worker');
      return send(url,init);
    };
    if (String(url)!==base+'/mcp' || init.method!=='POST' ||
        new Headers(init.headers).get('authorization')!==`Bearer ${client}` ||
        new Headers(init.headers).get('x-mcp-test')!=='1' || !eligible(init.body)) return worker();
    const target=await (discovery??=discover());
    if (!target || fallback) return worker();
    const headers=new Headers(target.headers);
    for (const k of ['content-type','accept','mcp-protocol-version']) {
      const value=new Headers(init.headers).get(k);
      if(value) headers.set(k,value);
    }
    record('tunnel');
    let res;
    try {
      res=await send(target.origin+'/mcp',{method:'POST',headers,body:init.body,signal:init.signal,redirect:'manual'});
    } catch (error) {
      disable();
      if(['ENOTFOUND','ECONNREFUSED','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT'].includes(error?.cause?.code))
        return worker();
      // A broken connection can mean a committed write. Never replay it.
      throw Error('Tunnel outcome unknown; verify before retrying');
    }
    if (res.status===401 || res.status===403) {
      disable();
      await res.body?.cancel();
      return worker();
    }
    if (res.status===429 || res.status===530 || res.status===523) {
      // Edge rejected the request before it reached the serving runner.
      disable();
      await res.body?.cancel();
      return worker();
    }
    if ((res.status>=300 && res.status<400) || res.status>=500) {
      disable();
      throw Error('Tunnel outcome unknown; verify before retrying');
    }
    return res;
  };
}

export function totals(lines,limit){
  const count=k=>lines.filter(x=>x===k).length;
  const worker=count('worker'),tunnel=count('tunnel'),requests=worker+count('discovery');
  const over=!Number.isSafeInteger(limit)||limit<0||requests>limit;
  return {over,text:`E2E calls: Worker ${worker}, tunnel ${tunnel}; Worker requests ${requests} (budget ${limit}); tunnel probes ${count('probe')}.`+
    (count('fallback')?' Tunnel unavailable: Worker fallback.':'')+(over?' Worker budget exceeded.':'')};
}
