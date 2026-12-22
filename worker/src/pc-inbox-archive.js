// Alarm-only publisher. No destination, path or credential comes from a PC.
import {appJwtWeb,validAppId} from './app-key.js';
import {roles,registry,validRepo} from './storage-roles.js';

const utf8=new TextEncoder(), day=86400000, max=262144;
// Shared by the publisher and the owner API. Unknown exceptions are never reflected.
export const archiveCodes=Object.freeze({
  verified:'verified',pending:'pending',credential:'credential',installation:'installation',
  invalid_config:'invalid_config',seal_changed:'seal_changed',not_private:'not_private',
  unconfirmed:'unconfirmed',release_failed:'release_failed',oversize:'oversize',
  schedule_failed:'schedule_failed',divergent:'divergent',sequence:'sequence',
  empty_page:'empty_page',request_budget:'request_budget',role_unavailable:'role_unavailable',
  write_denied:'write_denied',not_targeted:'not_targeted',branch_missing:'branch_missing'
});
export const archiveResult=v=>typeof v==='string' && (Object.hasOwn(archiveCodes,v)||/^http_\d{3}$/.test(v))?v:'unknown';
export const archiveEnabled=e=>e.PC_PROVIDER==='on' && e.PC_AUDIT_INBOX==='on' &&
  e.PC_INBOX_ARCHIVE==='on' && String(e.AUDIT||'on').toLowerCase()!=='off';
function requireOk(ok,code='invalid_config') {
  if (!ok) throw Object.assign(Error(code),{archiveCode:code});
}
export function targets(env) {
  let list;
  try { list=JSON.parse(env.PC_INBOX_ARCHIVE_TARGETS); } catch { requireOk(false); }
  requireOk(Array.isArray(list) && list.length>=1 && list.length<=3);
  const seen=new Set();
  return list.map(({repo,role,branch='main',auth,secret})=>{
    requireOk(role===undefined ? validRepo(repo) :
      repo===undefined && typeof role==='string' && Object.hasOwn(roles,role));
    const key=role ? ':'+role : repo.toLowerCase();
    requireOk(!seen.has(key));
    seen.add(key);
    requireOk(typeof branch==='string' && /^\w[\w./-]{0,199}$/.test(branch) && !branch.includes('..') && !branch.includes('//') && !/[/.]$/.test(branch) && !branch.split('/').some(p=>p.startsWith('.') || p.endsWith('.lock')));
    requireOk(auth==='app' || (auth==='pat' && typeof secret==='string' && /^PC_INBOX_PAT_[A-Z0-9_]{1,64}$/.test(secret)));
    return {...(role?{role}:{repo}),branch,auth,...(auth==='pat'?{secret}:{})};
  });
}
async function resolveTargets(env,store,request) {
  const configured=targets(env);
  if(!configured.some(t=>t.role))return configured;
  const raw=store.archiveSeal(), pinned=raw && JSON.parse(raw).repos;
  let view;
  if (!raw) {
    requireOk(validRepo(env.GH_REPO) && env.MCP_GH_PAT,'credential');
    const vars={};
    for(let page=1;page<=3;page++) {
      const data=await request(env.MCP_GH_PAT,`/repos/${env.GH_REPO}/actions/variables?per_page=100&page=${page}`);
      requireOk(Array.isArray(data.variables),'role_unavailable');
      for(const {name,value} of data.variables)
        if(Object.values(roles).includes(name)||name==='ALLOWED_OWNERS')vars[name]=value;
      if(data.variables.length<100)break;
      requireOk(page<3,'role_unavailable');
    }
    vars.ALLOWED_OWNERS ||= env.GH_REPO.split('/')[0];
    view=registry(vars);
    if(env.WAKE_LOCK) {
      const lock=env.WAKE_LOCK.get(env.WAKE_LOCK.idFromName('storage-rollover'));
      const r=await lock.fetch('https://lock/storage',{method:'POST',body:'{"op":"read"}'});
      requireOk(r.ok,'role_unavailable');
      Object.assign(view,(await r.json()).before);
    }
  }
  const list=configured.map((target,i)=>{
    if(!target.role)return target;
    const repo=raw?pinned?.[i]:view[target.role].repo;
    requireOk(validRepo(repo),'role_unavailable');
    return {...target,repo};
  });
  requireOk(new Set(list.map(t=>t.repo.toLowerCase())).size===list.length);
  return list;
}
async function hash(text,algorithm='SHA-256') {
  const b=await crypto.subtle.digest(algorithm,utf8.encode(text));
  return Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,'0')).join('');
}
function base64(text) {
  const bytes=utf8.encode(text);
  if (bytes.toBase64) return bytes.toBase64();
  let binary='';
  for(let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(binary);
}
async function file(path,text) {
  const bytes=utf8.encode(text).length;
  requireOk(bytes<=max,'oversize');
  return {path,text,bytes,sha256:await hash(text),sha:await hash(`blob ${bytes}\0${text}`,'SHA-1')};
}

// A peek closes folds. Reconstruct only this prefix on retry, even after new arrivals.
async function prepare(store,list,now) {
  const seal=store.archiveSeal(), old=seal && JSON.parse(seal);
  const page=store.peek({limit:old ? old.last-old.first+1 : 128});
  requireOk(page.records?.length,'empty_page');
  const {stream,records}=page, first=records[0].seq;
  const date=records[0].at.slice(0,10);
  const lines=[];
  for (const r of records) {
    if (r.at.slice(0,10)!==date) break;
    requireOk(r.seq===first+lines.length,'sequence');
    lines.push(JSON.stringify({stream,...r})+'\n');
  }
  const last=first+lines.length-1;
  const prefix=`pc-inbox/${date.replaceAll('-','/')}/${stream}-${first}-${last}`;
  const parts=[];
  let text='',bytes=0;
  for (const line of lines) {
    const n=utf8.encode(line).length;
    if (bytes+n>max) { parts.push(text); text=''; bytes=0; }
    text+=line; bytes+=n;
  }
  parts.push(text);
  requireOk(parts.length<=2,'oversize');
  const files=await Promise.all(parts.map((part,i)=>file(`${prefix}-p0${i+1}.jsonl`,part)));
  const manifest={stream,first,last,parts:files.map(({path,sha256,sha,bytes})=>({path,sha256,sha,bytes}))};
  files.push(await file(prefix+'-manifest.json',JSON.stringify(manifest)+'\n'));
  const batch={stream,first,last,sha256:await hash(lines.join('')),manifest:files.at(-1).sha256,
    targets:await hash(JSON.stringify(list))};
  // Preserve the exact bytes of pre-panel seals. New seals have an opaque
  // generation so a delayed owner confirmation cannot clear a re-sealed page.
  if (!old || old.generation) Object.assign(batch,{
    generation:old?.generation ?? crypto.randomUUID(),
    created:old?.created ?? now,
    repos:list.map(t=>t.repo)
  });
  if (old) requireOk(JSON.stringify(batch)===seal,'seal_changed');
  else store.seal(batch);
  return {files,batch,seal:JSON.stringify(batch)};
}

function client(fetchImpl) {
  let requests=0;
  return async (token,path,body,allow=[])=>{
    requireOk(++requests<=40,archiveCodes.request_budget);
    const response=await fetchImpl('https://api.github.com'+path,{
      method:body ? (path.startsWith('/app/') || path.endsWith('/git/blobs')?'POST':'PUT') : 'GET',
      redirect:'manual',signal:AbortSignal.timeout(10000),
      headers:{authorization:`Bearer ${token}`,'user-agent':'pc-inbox-archive',
        accept:'application/vnd.github+json','content-type':'application/json'},
      body:body ? JSON.stringify(body) : undefined
    });
    if (!(response.status>=300 && response.status<400) && allow.includes(response.status)) { await response.body?.cancel(); return null; }
    if (!response.ok) {
      await response.body?.cancel();
      const seconds=Number(response.headers.get('retry-after'));
      throw Object.assign(Error(),{archiveCode:`http_${response.status}`,
        retry:Number.isSafeInteger(seconds) && seconds>0 ? seconds*1000 : 0});
    }
    return response.json();
  };
}
async function authorize(env,request,target) {
  const {repo,auth,secret}=target, root='/repos/'+repo;
  let token,grant;
  if (auth==='app') {
    requireOk(validAppId(env.GH_APP_ID),'credential');
    const jwt=await appJwtWeb(env.GH_APP_ID,env.GH_APP_PRIVATE_KEY);
    const installation=await request(jwt,root+'/installation');
    requireOk(Number.isSafeInteger(installation.id) && installation.id>0,'installation');
    const minted=await request(jwt,`/app/installations/${installation.id}/access_tokens`,{
      repositories:[repo.split('/')[1]],permissions:{contents:'write'}
    });
    token=minted.token;
    grant=minted.permissions?.contents;
  } else token=env[secret];
  requireOk(typeof token==='string' && !!token,'credential');
  const info=await request(token,root);
  requireOk(info.private===true && info.visibility==='private' &&
    info.full_name?.toLowerCase()===repo.toLowerCase(),'not_private');
  return {token,grant,push:info.permissions?.push};
}

// Separate from the alarm's 40-call budget. Cache only the fixed result, never
// the installation token, response body or a promise owned by another request.
const accessCache=new Map();
export async function archiveAccess(env,repo,configured,fetchImpl=fetch,now=Date.now) {
  if(!validRepo(repo))return 'role_unavailable';
  try {
    const list=configured??targets(env);
    const target=list.find(t=>t.role==='pc_inbox') ||
      list.find(t=>t.repo?.toLowerCase()===repo.toLowerCase());
    if(!target)return 'not_targeted';
    const identity=target.auth==='app'?env.GH_APP_PRIVATE_KEY:env[target.secret];
    if(!identity)return 'credential';
    const key=await hash(JSON.stringify([repo,target,env.GH_APP_ID,identity]));
    const hit=accessCache.get(key);
    if(hit && hit.until>now())return hit.code;
    const request=client(fetchImpl);
    let code;
    try {
      const {token,grant,push}=await authorize(env,request,{...target,repo});
      requireOk(push!==false,'write_denied');
      // The App grant is scoped to Contents, unlike a user's repository role.
      // Never create a file or a probe commit on a status GET.
      if(target.auth==='app')requireOk(grant==='write','unconfirmed');
      const branch=await request(token,`/repos/${repo}/branches/${encodeURIComponent(target.branch)}`,null,[404]);
      requireOk(branch?.name===target.branch,'branch_missing');
      if(target.auth==='pat') {
        // permissions.push describes the user, not a fine-grained PAT. Like
        // rollover, verify Contents write with an empty, unreferenced blob.
        const probe=await request(token,`/repos/${repo}/git/blobs`,{content:'',encoding:'utf-8'});
        requireOk(probe.sha==='e69de29bb2d1d6434b8b29ae775ad8c2e48c5391','unconfirmed');
      }
      code='verified';
    } catch(e) { code=archiveResult(e.archiveCode||'unconfirmed'); }
    if(accessCache.size>=64)accessCache.delete(accessCache.keys().next().value);
    accessCache.set(key,{code,until:now()+60000});
    return code;
  } catch {return 'invalid_config';}
}

async function publish(env,request,target,files) {
  const root='/repos/'+target.repo,branch=target.branch;
  const {token}=await authorize(env,request,target);
  for (const f of files) {
    const path=root+'/contents/'+f.path.split('/').map(encodeURIComponent).join('/');
    const read=()=>request(token,path+'?ref='+encodeURIComponent(branch),null,[404]);
    let remote=await read();
    if (!remote) {
      // Create only. A competing create is success only after the same read-back.
      await request(token,path,{branch,message:'Archive PC inbox batch',content:base64(f.text)},[409,422]);
      remote=await read();
    }
    requireOk(remote?.type==='file' && remote.sha===f.sha && remote.encoding==='base64' &&
      remote.size===f.bytes && typeof remote.content==='string' && remote.content.length<400000,'divergent');
    const binary=atob(remote.content), raw=new Uint8Array(binary.length);
    for(let i=0;i<binary.length;i++) raw[i]=binary.charCodeAt(i);
    const digest=await crypto.subtle.digest('SHA-256',raw);
    requireOk(Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')===f.sha256,'divergent');
  }
}

export class InboxArchive {
  constructor(storage,store,env,fetchImpl=fetch,now=Date.now) {
    Object.assign(this,{storage,store,env,fetchImpl,now});
  }
  async status() {
    const state=await this.storage.get('archive') || {};
    return {last_archive:state.last??null,failures:state.failures||0,next_due:await this.storage.getAlarm(),
      targets:state.results||[],error:state.error??null,requested:!!state.manual};
  }
  due(s,state) {
    const age=Number(this.env.PC_INBOX_ARCHIVE_DAYS??7);
    const days=Number.isInteger(age)&&age>=0&&age<=3650 ? age : 7;
    return state.manual || (state.draining && s.rows>=500) || s.archive_due || this.store.archiveSeal() ? this.now() :
      days ? Date.parse(s.oldest_at)+days*day : null;
  }
  async schedule(manual=false) {
    if (!archiveEnabled(this.env)) return;
    const state=await this.storage.get('archive') || {};
    const s=this.store.status();
    if (s.code) throw Error('inbox unavailable');
    if (!s.rows) return;
    if (manual) {
      state.manual=s.next_seq-1;
      state.retry=0;
      await this.storage.put('archive',state);
    }
    const due=this.due(s,state);
    if (due===null) return;
    const next=Math.max(this.now(),due,state.retry||0);
    const current=await this.storage.getAlarm();
    if (current==null || current>next) await this.storage.setAlarm(next);
  }
  async alarm() {
    if (!archiveEnabled(this.env)) return;
    const state=await this.storage.get('archive') || {};
    const s=this.store.status();
    if (s.code) throw Error('inbox unavailable');
    if (!s.rows) return;
    const due=this.due(s,state);
    if (due===null) return;
    if (Math.max(due,state.retry||0)>this.now()) return this.schedule();
    // Watchdog for interruption after remote success and before local commit.
    await this.storage.setAlarm(this.now()+600000);
    const results=[];
    try {
      const request=client(this.fetchImpl);
      const list=await resolveTargets(this.env,this.store,request);
      const {files,batch,seal}=await prepare(this.store,list,this.now());
      results.push(...list.map(t=>({repo:t.repo,result:'pending'})));
      for (const [i,target] of list.entries()) {
        const result=results[i];
        try { await publish(this.env,request,target,files); result.result='verified'; }
        catch (e) { result.result=e.archiveCode||'unconfirmed'; throw e; }
      }
      const {stream,first,last,sha256}=batch;
      const released=this.store.release({stream,through:last,receipt:{first,last,sha256}},seal);
      requireOk(released.ok,'release_failed');
      const latest=await this.storage.get('archive') || {};
      await this.storage.put('archive',{results,failures:state.failures||0,draining:!!(state.draining || s.archive_due) && this.store.status().rows>=500,
        manual:latest.manual>last?latest.manual:0,last:{at:this.now(),first,last,path:files.at(-1).path}});
      await this.storage.deleteAlarm();
      await this.schedule();
    } catch (e) {
      const latest=await this.storage.get('archive') || {};
      const streak=Math.min(7,(latest.streak||0)+1);
      const retry=this.now()+Math.max(e.retry||0,Math.min(3600000,60000*2**(streak-1)));
      await this.storage.put('archive',{...latest,streak,retry,results,
        failures:(latest.failures||0)+1,error:e.archiveCode||'unconfirmed'});
      await this.storage.setAlarm(retry);
    }
  }
}
