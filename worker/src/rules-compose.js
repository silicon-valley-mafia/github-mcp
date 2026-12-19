import {TIERS,normalizeProfile,checkCall,filterTools,readOnlyHeader,denyPathsHeader,copyGuardHeader,
  tokenAccessHeader,extraTokensHeader,tokenPinHeader,codeGuardOf,parseCodeGuard} from './profiles.js';

// Owner policy switches. No live grant is sourced from a rules document.
export const TIGHTEST_WINS=true;
export const GRANT_CAN_LIFT_MACHINE_FILE=false;
const rank=t=>TIERS.indexOf(t);
const lowest=tiers=>TIERS[Math.min(...tiers.map(rank))];
const minimum=values=>values.some(Boolean)?Math.min(...values.filter(Boolean)):null;
const sparse=(doc,id)=>Object.fromEntries((doc.set?.[id]??Object.keys(doc.connections[id]??{})).map(k=>[k,doc.connections[id][k]]));
export function intersectNames(values) {
  const lists=values.filter(x=>x!=='*').map(x=>x==='-'?[]:x.split(','));
  if(!lists.length)return '*';
  return lists[0].filter(x=>lists.every(l=>l.includes(x))).join(',')||'-';
}

// Keep patterns separate: intersecting two glob arrays by string equality
// would turn disjoint allow lists into an unrestricted empty list.
export function compose(sources,id,{stopped=false,grant=null}={}) {
  if(stopped||!sources.length||sources.some(s=>!s.doc))return {blocked:true,rows:[],source:sources.find(s=>!s.doc)?.name??'controls'};
  const tier=lowest(sources.map(s=>s.doc.default_tier));
  const parts=sources.flatMap(({name,doc})=>[
    {name,values:sparse(doc,id)},...(doc.all?[{name,values:doc.all,cap:true}]:[])]);
  const fill=Object.assign({},...parts.filter(p=>!p.cap).reverse().map(p=>p.values));
  // Caps never supply a more permissive default for an unlisted connection.
  const rows=parts.map(({name,values,cap})=>{
    const overlay=grant&&(name!=='file'||GRANT_CAN_LIFT_MACHINE_FILE)?grant:{};
    const profile=normalizeProfile({...fill,...values,...overlay},tier);
    // token_access takes precedence over extra_tokens in the shared helpers.
    // Do not let another source's inherited token list hide a local restriction.
    if(Object.hasOwn(values,'extra_tokens')&&!Object.hasOwn(values,'token_access'))profile.token_access='default';
    return {name,cap:!!cap,profile,inherited:!cap&&sources.length>1};
  });
  // Preserve the standalone decision of each explicit source. In particular,
  // a pending wider tier cannot fill a formerly silent, read-only row, and
  // another source cannot authorize workflow writes disabled by default.
  for(const {name,doc} of sources) {
    const base=doc.connections[id]??normalizeProfile({},doc.default_tier);
    const overlay=grant&&(name!=='file'||GRANT_CAN_LIFT_MACHINE_FILE)?grant:{};
    if(sources.length>1)rows.push({name,cap:false,profile:normalizeProfile({...base,...overlay})});
  }
  const order=sources.map(s=>s.name);
  rows.sort((a,b)=>order.indexOf(a.name)-order.indexOf(b.name));
  const selected=TIGHTEST_WINS?rows:rows.filter(r=>r.name==='admin'||r.name==='file');
  const checks=selected.length?selected:rows,ps=checks.map(r=>r.profile);
  const expiry=ps.map(p=>p.expires_at).filter(Boolean).sort((a,b)=>Date.parse(a)-Date.parse(b))[0]??null;
  const fields=Object.keys(normalizeProfile());
  const differences=fields.filter(k=>new Set(ps.map(p=>JSON.stringify(p[k]))).size>1);
  const idle=ps.map(p=>p.oauth_idle_days??30);
  // Pins are constraints, not preferences. Check explicit rows before sparse
  // copies so the refusal names the source imposing the conflicting pin.
  let pin='auto',pinConflict=null;
  for(const row of [...checks].sort((a,b)=>Number(!!a.inherited)-Number(!!b.inherited))) {
    const choice=tokenPinHeader(row.profile);
    if(choice==='auto')continue;
    if(pin!=='auto' && pin!==choice){pinConflict=row.name;break;}
    pin=choice;
  }
  return {rows:checks,differences,enabled:ps.every(p=>p.enabled),tier:lowest(ps.map(p=>p.tier)),expires_at:expiry,
    calls_per_minute:minimum(ps.map(p=>p.calls_per_minute)),oauth_idle_days:minimum(idle)??0,
    deny_paths:[...new Set(ps.flatMap(p=>p.deny_paths))],readOnly:ps.some(p=>readOnlyHeader(p)),
    token_access:intersectNames(ps.map(tokenAccessHeader)),extra_tokens:intersectNames(ps.map(extraTokensHeader)),
    token_choice:pinConflict?null:pin,pinConflict,label:ps[0].label,listing:ps[0].listing};
}
export function visibleTools(view,tools,now) {
  if(view.blocked)return [];
  return view.rows.reduce((visible,r)=>filterTools(r.profile,visible,now),tools);
}
export function evaluate(view,name,args,now,opts={}) {
  if(view.blocked)return {code:'rules_unavailable',source:view.source};
  if(view.pinConflict)return {code:'token_conflict',source:view.pinConflict};
  let workflows=true,copy='';
  // Attribute a refusal to the source imposing it, not to an earlier
  // source that merely inherited the same restriction during sparse fill.
  for(const row of [...view.rows].sort((a,b)=>Number(!!a.inherited)-Number(!!b.inherited))) {
    let verdict;
    try {verdict=checkCall(row.profile,name,args,now,opts);} catch {return {code:'bad_arguments',source:row.name};}
    if(!verdict.ok)return {code:verdict.code,source:row.name};
    workflows=workflows&&!!verdict.workflows;
    copy=copy||copyGuardHeader(row.profile,opts.codeLocked);
  }
  return {ok:true,workflows,copy};
}
export function localDecision(sources,id,msg,env,now,rate) {
  const view=compose(sources,id);
  if(msg.method==='tools/list')return {filter:tools=>visibleTools(view,tools,now).filter(t=>t.name!=='full_app')};
  if(msg.method!=='tools/call')return {};
  const name=msg.params?.name,args=msg.params?.arguments??{};
  if(typeof name!=='string'||!name||typeof args!=='object'||Array.isArray(args))return {code:'bad_arguments'};
  const cg=codeGuardOf(null,env);
  const v=evaluate(view,name,args,now,{codeGuard:parseCodeGuard(cg.spec),codeLocked:cg.lock,fullApp:null});
  if(!v.ok)return v;
  if(!rate(id,view.calls_per_minute,now))return {code:'rate_limited',source:view.rows.find(r=>r.profile.calls_per_minute===view.calls_per_minute)?.name};
  const headers={'x-mcp-conn':id,'x-mcp-code-guard':cg.spec||'off','x-mcp-tokens':view.extra_tokens,
    'x-mcp-token-pin':view.token_choice,'x-mcp-token-access':view.token_access};
  if(v.workflows)headers['x-mcp-workflows']='1';
  if(view.readOnly)headers['x-mcp-read-only']='1';
  if(view.deny_paths.length)headers['x-mcp-deny-paths']=denyPathsHeader(view);
  if(v.copy)headers['x-mcp-copy-guard']=v.copy;
  return {headers};
}
