import path from 'node:path';
import {createHash} from 'node:crypto';
import {conflictFor,DEFAULT_FOLLOW} from '../worker/src/rules-compose.js';
import {diffRules,RulesError} from './rules-file.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId=id=>/^(local|[0-9a-f]{16})$/.test(id);
const fail=why=>{throw new RulesError('rules: '+why);};
const row=p=>({default_tier:'read-only',connections:{local:p}});
function wider(a,b) {
  return a.token_choice!==b.token_choice || diffRules(row(a),row(b),Date.now()).widenings.length>0;
}

// The command writes a request; only the running policy owner changes the
// active state. A widening is bound to the exact compared versions and target.
export function followState({dir,load,save,log,env,binding,record}) {
  const file=path.join(dir,'rules-follow.json'),inbox=path.join(dir,'rules-follow-request.json');
  const data=load(file);
  let choices=data?.binding===binding?data.choices:{},conflicts=[],last;
  if(!choices||typeof choices!=='object'||Array.isArray(choices))fail('invalid follow state');
  const persist=()=>save(file,{binding,choices});
  function request(arg,status) {
    const match=/^(local|[0-9a-fA-F]{16})=(page|file)$/.exec(arg??'');
    if(!match)fail('expected --rules-follow <connection>=page|file');
    const id=match[1].toLowerCase(),item=status?.conflicts?.find(c=>c.id===id);
    if(!item||status.binding!==binding)fail('no matching active conflict');
    if(load(inbox))fail('previous follow request pending; try again shortly');
    save(inbox,{binding,id,target:match[2],version:item.version});
  }
  function update(sources,started=false) {
    const admin=sources.find(s=>s.name==='admin'&&!s.held)?.doc;
    const list=Object.keys(admin?.connections??{}).map(id=>conflictFor(sources,id)).filter(Boolean);
    const command=load(inbox);
    // A proposed agreement is not an owner decision. Even when another
    // source changes, defer automatic deletion until every hold has cleared.
    const next=sources.some(s=>s.held||s.pending)?{...choices}:{};
    let matched=false;
    conflicts=list.map(c=>{
      const {id,fields,page,files}=c,version=digest([binding,c]);
      const old=choices[id],selected=old?.follow==='file'?'file':DEFAULT_FOLLOW;
      let choice=old;
      if(command?.binding===binding && command.id===id && command.version===version && ['file','page'].includes(command.target)) {
        matched=true;
        const target=command.target;
        const broadens=target!==selected && files.some(f=>target==='file'?wider(page,f.row):wider(f.row,page));
        choice=broaderChoice(broadens,selected,target,version);
      } else if(old?.waiting && old.version!==version) {
        // Never carry approval over to a changed proposal. Keep both limits.
        choice=broaderChoice(true,selected,old.target,version);
      }
      if(choice)next[id]=choice;
      return {id,fields,version,follow:choice?.follow??DEFAULT_FOLLOW,...(choice?.waiting?{waiting:choice.waiting,target:choice.target}:{})};
    });
    if(command) {
      if(!matched)log('rules: stale follow request ignored; check current conflicts');
      save(inbox,null);
    }
    if(JSON.stringify(next)!==JSON.stringify(choices)){choices=next;persist();}
    const key=digest(conflicts);
    if(started && key!==last) {
      const cleared=last!==undefined&&!conflicts.length;
      last=key;
      if(!conflicts.length&&!cleared)return;
      const lines=conflicts.map(c=>`${c.id} [${c.fields.join(',')}] follow=${c.follow}; node runner/local.mjs --rules-follow ${c.id}=page or node runner/local.mjs --rules-follow ${c.id}=file`+
        (c.waiting?`; WIDENING waiting: node runner/local.mjs --approve-rules ${c.waiting}`:''));
      log('rules: '+(cleared?'conflicts cleared':'CONFLICT '+lines.join('; ')));
      // Audit's conn field fits exactly one ID. Keep individual entries short,
      // with field names only, never raw profile values or secret material.
      for(const c of cleared?[{id:'local',fields:[]}]:conflicts) {
        const message=cleared?'conflicts cleared':`--rules-follow ${c.id}=page|file ${c.fields.join(',')}`;
        record({at:new Date().toISOString(),conn:c.id,tool:'rules_conflict',decision:'allow',outcome:'ok',
          code:cleared?'cleared':c.waiting?'waiting':c.follow,msg:message}).catch(()=>log('rules: conflict audit write failed'));
      }
    }
  }
  function broaderChoice(hold,follow,target,version) {
    if(!hold||env.MCP_RULES_WIDEN==='apply')return {follow:target};
    return {follow,target,version,waiting:digest([binding,version,target])};
  }
  function approve(a) {
    if(!a||a.binding!==binding||!validId(a.id))return false;
    const item=choices[a.id];
    if(!item?.waiting||item.waiting!==a.digest)return false;
    choices[a.id]={follow:item.target};persist();return true;
  }
  function options(id) {
    const item=choices[id];
    return {follow:item?.waiting?'both':item?.follow??DEFAULT_FOLLOW};
  }
  return {request,update,approve,options,status:()=>({binding,conflicts,waiting:conflicts.filter(c=>c.waiting).map(c=>({source:'follow',id:c.id,digest:c.waiting}))})};
}
