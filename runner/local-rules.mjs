import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseRules,diffRules,RulesError,MAX_BYTES} from './rules-file.mjs';
import {checkCall,filterTools,rateOk,rateDelay,normalizeProfile,codeGuardOf,parseCodeGuard,readOnlyHeader,
  tokenAccessHeader,extraTokensHeader,tokenPinHeader,denyPathsHeader,copyGuardHeader,rateScopeHeader,toolScopeHeader} from '../worker/src/profiles.js';

const digest=b=>createHash('sha256').update(b).digest('hex');
export {read as readRulesBytes};
import {localDecision} from '../worker/src/rules-compose.js';
function read(file) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile())throw new RulesError('expected a regular file');
    if(stat.size>MAX_BYTES)throw new RulesError('file exceeds 256 KiB');
    const bytes=Buffer.alloc(stat.size+1);let n=0;
    while(n<bytes.length){const got=fs.readSync(fd,bytes,n,bytes.length-n,null);if(!got)break;n+=got;}
    const end=fs.fstatSync(fd);
    if(n!==stat.size||stat.mtimeMs!==end.mtimeMs||end.size!==n)throw new RulesError('file changed during read');
    return bytes.subarray(0,n);
  } finally {fs.closeSync(fd);}
}
function decode(bytes){
  let text;
  try {text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);} catch {throw new RulesError('invalid UTF-8');}
  return parseRules(text,{local:true});
}
const explain=e=>e instanceof RulesError?e.message:e.code==='ENOENT'?'file missing':'cannot read file';
function initial(file,seed) {
  try {return read(file);} catch(e) {if(e.code!=='ENOENT'||!seed)throw e;}
  const bytes=read(seed);decode(bytes);
  fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});
  return read(file);
}

// Only the authenticated transport supplies conn. Never read a profile ID or
// permission headers out of the client's params or HTTP headers.
export function decide(doc,conn,msg,env={},now=Date.now()) {
  const id=conn.startsWith('http:')?conn.slice(5):conn;
  if(doc.all)return localDecision([{name:'file',doc}],id,msg,env,now,rateOk);
  const p=doc.connections[id]??normalizeProfile({},doc.default_tier);
  if(msg.method==='tools/list')return {filter:tools=>filterTools(p,tools,now).filter(t=>t.name!=='full_app')};
  if(msg.method!=='tools/call')return {};
  const name=msg.params?.name,args=msg.params?.arguments??{};
  if(typeof name!=='string'||!name||typeof args!=='object'||Array.isArray(args))return {code:'bad_arguments'};
  const cg=codeGuardOf(null,env);
  let v;
  try {v=checkCall(p,name,args,now,{codeGuard:parseCodeGuard(cg.spec),codeLocked:cg.lock,fullApp:null});}
  catch {return {code:'bad_arguments'};}
  if(!v.ok)return {code:v.code};
  if(!rateOk(id,p.calls_per_minute,now))return {code:'rate_limited',retryMs:rateDelay(id,p.calls_per_minute,now)};
  const headers={'x-mcp-conn':id,'x-mcp-code-guard':cg.spec||'off','x-mcp-tokens':extraTokensHeader(p),
    'x-mcp-token-pin':tokenPinHeader(p),'x-mcp-token-access':tokenAccessHeader(p)};
  if(p.tier==='full')headers['x-mcp-info-owner']='1';
  if(name==='server_info')headers['x-mcp-tool-scope']=toolScopeHeader([p]);
  if(name==='server_info'&&(p.tier!=='full'||p.repos.length))headers['x-mcp-rate-scope']=rateScopeHeader([p]);
  if(v.workflows)headers['x-mcp-workflows']='1';
  if(readOnlyHeader(p))headers['x-mcp-read-only']='1';
  const deny=denyPathsHeader(p),copy=copyGuardHeader(p,cg.lock);
  if(p.write_branches.length)headers['x-mcp-branch-limited']='1';
  if(deny)headers['x-mcp-deny-paths']=deny;
  if(copy)headers['x-mcp-copy-guard']=copy;
  return {headers};
}

export function loadLocalRules(env,log=console.error,onChange=()=>{}) {
  if(!env.MCP_RULES_FILE?.trim())throw new RulesError('rules file: expected a path; refusing to start');
  const file=path.resolve(env.MCP_RULES_FILE);
  let doc,hash,last,watcher,poll,debounce,audit,closed=false;
  try {
    const bytes=initial(file,env.MCP_RULES_SEED);doc=decode(bytes);hash=last=digest(bytes);
  } catch(e) {throw new RulesError('rules file: '+explain(e)+'; refusing to start');}
  async function record(event) {
    if(!audit?.enabled)return;
    if(audit.run)await audit.run({params:{name:event.tool,arguments:{}}},event,add=>add({outcome:event.outcome}));
    else await audit.add([event]);
  }
  function reload() {
    if(closed)return;
    let next,key;
    try {
      const bytes=read(file);key=digest(bytes);
      if(last===key)return;
      next=decode(bytes);
    } catch(e) {
      const why=explain(e);key??=why;
      if(last!==key)log('rules file: '+why+'; keeping last good rules');
      last=key;return;
    }
    const {widenings,narrowings}=diffRules(doc,next,Date.now()),old=hash;
    doc=next;last=hash=key;
    onChange();
    const summary=rows=>rows.map(r=>r.id+':'+r.fields.join(',')).join(';')||'none';
    log(`rules file: applied ${hash.slice(0,12)} WIDENED=${summary(widenings)} NARROWED=${summary(narrowings)}`);
    record({at:new Date().toISOString(),conn:'local',tool:'rules_reload',decision:'allow',outcome:'ok',
      code:widenings.length?'widened':'applied',msg:`old=${old} new=${hash}`}).catch(()=>log('rules file: audit write failed'));
  }
  function start(sink) {
    audit=sink;
    log(`rules file: loaded ${hash.slice(0,12)} (${Object.keys(doc.connections).length} connections)`);
    // Watch the directory so atomic editor replacements do not detach us.
    // Poll the content too: timestamps and equal-length edits can coincide.
    try {
      watcher=fs.watch(path.dirname(file),{persistent:false},(_,name)=>{
        if(name&&String(name)!==path.basename(file))return;
        clearTimeout(debounce);debounce=setTimeout(reload,100);debounce.unref();
      });
      watcher.on('error',()=>watcher.close());
    } catch { /* polling still works */ }
    poll=setInterval(reload,1000);poll.unref();
    reload();
  }
  return {start,snapshot:()=>doc,digest:()=>hash,decide:(conn,msg)=>decide(doc,conn,msg,env),record,
    close(){closed=true;clearTimeout(debounce);clearInterval(poll);watcher?.close();}};
}
