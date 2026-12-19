import {followState} from './rules-follow.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {dataDir} from './paths.mjs';
import {loadLocalRules,readRulesBytes} from './local-rules.mjs';
import {parseRules,MAX_BYTES,RulesError,diffRules} from './rules-file.mjs';
import {compose,localDecision} from '../worker/src/rules-compose.js';
import {rateOk,normalizeProfile} from '../worker/src/profiles.js';

const hash=s=>createHash('sha256').update(s).digest('hex');
const fail=s=>{throw new RulesError('rules: '+s);};
const decode=b=>new TextDecoder('utf-8',{fatal:true}).decode(b);
const parse=s=>parseRules(s,{local:true});
export function sourceNames(env) {
  const names=env.MCP_RULE_SOURCES.split(',').map(s=>s.trim());
  if(names.some(n=>!['file','repo','admin'].includes(n))||new Set(names).size!==names.length)
    fail('expected a comma list of unique file, repo, admin sources');
  if(env.MCP_RULES_FILE!==undefined&&!names.includes('file'))fail('include file or unset MCP_RULES_FILE');
  if(!['hold','apply'].includes(env.MCP_RULES_WIDEN??'hold'))fail('MCP_RULES_WIDEN must be hold or apply');
  return names;
}
function save(file,value) {
  const tmp=file+'.'+randomUUID();
  try {fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file);}
  finally {fs.rmSync(tmp,{force:true});}
}
function load(file) {
  try {return JSON.parse(fs.readFileSync(file,'utf8'));}
  catch(e){if(e.code==='ENOENT')return null;fail('invalid local cache; inspect before restarting');}
}
async function get(url,token,fetchImpl,raw=false) {
  const r=await fetchImpl(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{authorization:'Bearer '+token,accept:raw?'application/vnd.github.raw+json':'application/json','user-agent':'github-mcp-rules'}});
  if(r.status!==200||!r.body)throw Error('unavailable');
  const chunks=[];let n=0;
  for await(const b of r.body){n+=b.length;if(n>MAX_BYTES)throw Error('oversize');chunks.push(b);}
  return decode(Buffer.concat(chunks));
}
function reader(name,env,fetchImpl) {
  if(name==='admin') {
    let url;
    try {url=new URL(env.MCP_RULES_ADMIN_URL);}catch {fail('admin needs MCP_RULES_ADMIN_URL');}
    const token=env.MCP_RULES_ADMIN_TOKEN;
    if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!token?.trim())
      fail('admin needs an HTTPS export URL and MCP_RULES_ADMIN_TOKEN');
    return {origin:url.href,pull:()=>get(url.href,token,fetchImpl)};
  }
  if(env.MCP_RULES_REPO_FILE) {
    const file=path.resolve(env.MCP_RULES_REPO_FILE);
    return {origin:file,pull:()=>decode(readRulesBytes(file))};
  }
  const repo=env.MCP_RULES_REPO,token=env.MCP_RULES_REPO_TOKEN,filename=env.MCP_RULES_REPO_PATH||'rules/rules.json';
  if(!/^[\w-]+\/[\w.-]+$/.test(repo??'')||repo.includes('..')||repo.endsWith('/.')||!token?.trim()||
    filename.split('/').some(s=>!s||s==='.'||s==='..'))fail('repo needs owner/repo, a relative file path and MCP_RULES_REPO_TOKEN');
  const root='https://api.github.com/repos/'+repo;
  return {origin:root+'/'+filename,pull:async()=>{
    const info=JSON.parse(await get(root,token,fetchImpl));
    if(info.private!==true||!Number.isSafeInteger(info.id)||info.id<1)throw Error('private repository required');
    return get(`https://api.github.com/repositories/${info.id}/contents/`+filename.split('/').map(encodeURIComponent).join('/'),token,fetchImpl,true);
  }};
}

// A disappearance of an explicit field can expose another source's wider value.
// Compare both the normalized values and sparse ownership (including all).
export function mayWiden(a,b) {
  if(diffRules(a,b).widenings.length)return true;
  const cap=doc=>({default_tier:doc.default_tier,connections:{local:normalizeProfile(doc.all??{},doc.default_tier)}});
  if(diffRules(cap(a),cap(b)).widenings.length)return true;
  for(const id of new Set([...Object.keys(a.connections),...Object.keys(b.connections),'all'])) {
    const keys=d=>id==='all'?Object.keys(d.all??{}):d.set[id]??[];
    const old=keys(a),next=keys(b);
    const policy=k=>!['label','note'].includes(k);
    if(old.some(k=>policy(k)&&!next.includes(k)))return true;
    const row=id==='all'?b.all:b.connections[id];
    if(next.some(k=>!old.includes(k)&&policy(k)&&(
      (k==='tier'&&row[k]!=='read-only')||(k==='enabled'&&row[k])||
      (['allow_tools','repos','write_branches','api_rules'].includes(k)&&!row[k].length)||
      ['token_choice','token_access','extra_tokens','workflow_writes','copy_needs_workflows'].includes(k))))return true;
  }
  return false;
}

export async function openRuleSources(env,{log=console.error,fetchImpl=globalThis.fetch,argv=[]}={}) {
  const names=sourceNames(env),dir=dataDir(env),folder=path.join(dir,'rules-cache');
  const approval=path.join(dir,'rules-approved.json'),statusFile=path.join(dir,'rules-status.json');
  const file=names.includes('file')?loadLocalRules(env,log,()=>{
    try {reconcile();} catch {log('rules: cannot save conflict status');}
  }):null;
  const remote=names.filter(n=>n!=='file').map(name=>{
    const source=reader(name,env,fetchImpl),binding=hash(name+'\n'+source.origin);
    const cache=path.join(folder,name+'.json');
    return {name,...source,binding,cache};
  });
  // Dedicated pull credentials must not be inherited by tools or subprocesses.
  delete env.MCP_RULES_ADMIN_TOKEN;delete env.MCP_RULES_REPO_TOKEN;
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  let started=false;
  async function record(e){
    if(!audit?.enabled)return;
    if(audit.run)await audit.run({params:{name:e.tool,arguments:{}}},e,add=>add({outcome:e.outcome}));
    else await audit.add([e]);
  }
  const binding=hash(JSON.stringify([names,remote.map(s=>s.binding),file?path.resolve(env.MCP_RULES_FILE):null]));
  const follow=followState({dir,load,save,log,env,binding,record});
  const command=argv[0];
  if(command==='--rules-follow'){follow.request(argv[1],load(statusFile));return null;}
  if(command==='--sync'){save(path.join(folder,'sync.json'),{id:randomUUID()});return null;}
  if(command==='--approve-rules') {
    const digest=argv[1];
    if(!/^[0-9a-f]{64}$/.test(digest??''))fail('expected the complete pending digest');
    for(const s of remote) {
      const state=load(s.cache);
      if(state?.binding===s.binding&&state.waiting===digest){save(approval,{binding:s.binding,digest});return null;}
    }
    const state=load(statusFile);
    const item=state?.conflicts?.find(c=>c.waiting===digest);
    if(item&&state.binding===binding){save(approval,{binding,digest,id:item.id});return null;}
    fail('no matching pending digest');
  }
  const previous=load(statusFile);
  for(const n of previous?.sources??[])if(!names.includes(n))log(`rules: source removed WIDENED=${n}`);
  function restore(s) {
    const saved=load(s.cache);
    if(!saved)return;
    if(saved.binding!==s.binding)fail(`${s.name} origin changed; use a separate MCP_DATA_DIR`);
    if(!Array.isArray(saved.texts)||!saved.texts.length||saved.texts.length>16)fail('invalid cache');
    s.docs=saved.texts.map(parse);s.texts=saved.texts;s.at=saved.at;s.waiting=saved.waiting;
    if(s.waiting && s.waiting!==hash(s.binding+JSON.stringify(s.texts)))fail('pending digest mismatch');
  }
  remote.forEach(restore);
  let busy,closed=false,timer,watch,audit,lastSync=load(path.join(folder,'sync.json'))?.id;
  const layers=()=>names.flatMap(name=>name==='file'?[{name,doc:file.snapshot(),machine:true}]:
    remote.find(r=>r.name===name).docs.map((doc,i)=>({name,doc,held:i>0,
      pending:!!remote.find(r=>r.name===name).waiting})));
  function reconcile(){follow.update(layers(),started);save(statusFile,stats());}
  function stats() {
    const sources=layers(),ids=new Set(['local',...sources.flatMap(s=>Object.keys(s.doc.connections))]);
    return {sources:names,digests:Object.fromEntries(names.map(n=>[n,n==='file'?file.digest():hash(remote.find(s=>s.name===n).texts.at(-1))])),
      differences:[...ids].filter(id=>{const v=compose(sources,id,follow.options(id));return v.conflict||v.differences.length;}).length,
      ...follow.status(),waiting:[...follow.status().waiting,...remote.filter(s=>s.waiting).map(s=>({source:s.name,digest:s.waiting}))]};
  }
  function publish(s,texts,waiting,at) {
    const docs=texts.map(parse);
    save(s.cache,{binding:s.binding,texts,waiting,at});Object.assign(s,{docs,texts,waiting,at});
    if(waiting)log(`rules ${s.name}: WIDENING waiting ${waiting}; approve with: node runner/local.mjs --approve-rules ${waiting}`);
    else log(`rules ${s.name}: applied ${hash(texts.at(-1))}`);
  }
  function approve() {
    if(load(path.join(dir,'rules-follow-request.json')))reconcile();
    const a=load(approval);if(!a)return;
    if(a.id){
      reconcile();
      if(follow.approve(a)){fs.unlinkSync(approval);reconcile();}
      else {fs.unlinkSync(approval);log('rules: stale follow approval ignored');}
      return;
    }
    for(const s of remote)if(s.waiting&&s.waiting===a.digest&&s.binding===a.binding) {
      fs.unlinkSync(approval);publish(s,[s.texts.at(-1)],null,s.at);reconcile();break;
    }
  }
  function refresh(s,result) {
    try {
      if(result.status!=='fulfilled')throw Error('offline');
      const text=result.value;
      const doc=parse(text);
      if(s.texts?.at(-1)===text)return;
      // Preserve every already-effective tightening during repeated mixed edits.
      const hold=env.MCP_RULES_WIDEN!=='apply'&&s.docs?.some(old=>mayWiden(old,doc));
      // Slot zero remains the approved baseline; the final slot is the
      // proposal to approve. A revert can still widen an intermediate hold.
      const texts=hold?[s.texts[0],...new Set(s.texts.slice(1).filter(v=>v!==text)),text]:[text];
      if(texts.length>16)fail('approval queue full');
      publish(s,texts,hold?hash(s.binding+JSON.stringify(texts)):null,Date.now());
    } catch {
      if(!s.docs)fail(`${s.name} unavailable or invalid; no good cache; refusing to start`);
      log(`rules ${s.name}: unavailable or invalid; keeping last good (${Math.floor((Date.now()-s.at)/1000)} s old)`);
    }
  }
  function sync() {
    // Do not expose a half-updated source set between two network responses.
    return busy??=Promise.allSettled(remote.map(async s=>s.pull())).then(results=>{
      if(closed)return;
      remote.forEach((s,i)=>refresh(s,results[i]));reconcile();
    }).finally(()=>{busy=null;});
  }
  await sync();approve();
  const request=()=>sync().catch(()=>log('rules: sync failed; check cache permissions'));
  function start(sink) {
    audit=sink;started=true;file?.start(sink);reconcile();

    timer=setInterval(request,1800000);timer.unref();
    process.on('SIGHUP',request);
    watch=setInterval(()=>{
      try {
        approve();const id=load(path.join(folder,'sync.json'))?.id;

        if(id&&id!==lastSync){lastSync=id;request();}
      } catch {log('rules: cannot read local approval or sync request');}
    },1000);watch.unref();
  }
  return {start,stats,sync,approve,record,decide(conn,msg){
    const id=conn.replace(/^http:/,'');
    return localDecision(layers(),id,msg,env,Date.now(),rateOk,follow.options(id));
  },
    close(){closed=true;clearInterval(timer);clearInterval(watch);process.off('SIGHUP',request);file?.close();}};
}
