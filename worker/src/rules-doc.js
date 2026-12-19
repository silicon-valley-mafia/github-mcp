// No filesystem, network or process state. Validate BEFORE using the tolerant store normalizer.
import {TIERS,normalizeProfile,parseWorkflowWrites,parseExtraTokens,parseTokenAccess,tokenAccessProblem} from './profiles.js';
import {parseFullAppPolicy} from './full-app.js';
import {wideningChanges} from './admin-status.js';
import {assessChange} from './assess-change.js';
import {PATTERNS} from './secret-patterns.js';

export const SCHEMA2='github-mcp-rules/2';
export const SCHEMA='github-mcp-rules/1',MAX_BYTES=256*1024,MAX_CONNECTIONS=1024;
const defaults=normalizeProfile(),fields=Object.keys(defaults);
const object=x=>x!==null && typeof x==='object' && !Array.isArray(x);
const list=x=>Array.isArray(x)&&x.every(s=>typeof s==='string' && s.trim() && !/[\x00-\x1f]/.test(s));
const secretPatterns=PATTERNS.map(([,re])=>new RegExp(re.source,re.flags.replace(/[gy]/g,'')));
secretPatterns.push(/(?:github_pat_|gh[opusr]_|bearer\s+|-----BEGIN [^\n]*PRIVATE KEY-----|\beyJ[\w-]+\.[\w-]+\.)/i);
const tierText='expected read-only, read-write or full';
export class RulesError extends Error {}
function reject(line,field,why){throw new RulesError(`line ${line} ${field}: ${why}`);}

// JSON.parse checks grammar; scan valid tokens for repeated (including escaped)
// object keys before trusting its last-value-wins result. Keep location, not values.
function locations(text) {
  const stack=[],lines=new Map();let line=1;
  for(const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]\n]/g)) {
    if(token[0]==='"') {
      const key=token.endsWith(':'),s=JSON.parse(key?token.slice(0,-1):token);
      if(secretPatterns.some(re=>re.test(s)))reject(line,'credential','token-like text is forbidden');
      if(key) {
        const obj=stack.at(-1),name=s.toLowerCase();
        if(obj.keys.has(name))reject(line,'key','duplicate field or connection ID');
        obj.keys.add(name);obj.key=s;lines.set([...obj.path,s].join('/'),line);
      }
    } else if(token==='{'||token==='[') {
      const parent=stack.at(-1);
      if(stack.length>=8)reject(line,'JSON','too deeply nested');
      stack.push({keys:new Set(),path:parent?[...parent.path,parent.key]:[]});
    } else if(token==='}'||token===']')stack.pop();
    line+=token.split('\n').length-1;
  }
  return lines;
}
function valid(k,v) {
  switch(k) {
    case 'tier':return TIERS.includes(v);
    case 'enabled':case 'copy_needs_workflows':return typeof v==='boolean';
    case 'label':case 'note':return typeof v==='string';
    case 'expires_at':return v===null || (typeof v==='string' && Number.isFinite(Date.parse(v)));
    case 'calls_per_minute':return v===null || (Number.isSafeInteger(v)&&v>0);
    case 'oauth_idle_days':return v===null || (Number.isInteger(v)&&v>=0&&v<=3650);
    case 'listing':return ['','prefix','compact','full'].includes(v);
    case 'token_choice':return ['auto','user','reserve'].includes(v);
    case 'token_access':return v==='default'||(list(v)&&v.length>0&&Array.isArray(parseTokenAccess(v)));
    case 'extra_tokens':return ['default','all','none'].includes(v)||(list(v)&&v.length>0&&Array.isArray(parseExtraTokens(v)));
    case 'workflow_writes':return ['on','off'].includes(v)||(list(v)&&v.length>0&&parseWorkflowWrites(v)!==undefined);
    case 'full_app':return v==='off'||(object(v)&&Object.keys(v).every(n=>['max_risk','allow','deny','tokens'].includes(n))&&
      Number.isInteger(v.max_risk)&&['allow','deny'].every(n=>!(n in v)||list(v[n]))&&
      (!('tokens' in v)||typeof v.tokens==='boolean')&&parseFullAppPolicy(v)!==undefined);
    default:return fields.includes(k)&&list(v);
  }
}
export function parseRules(text,{local=false}={}) {
  if(typeof text!=='string'||new TextEncoder().encode(text).length>MAX_BYTES)reject(1,'JSON','expected at most 256 KiB');
  let doc;
  try {doc=JSON.parse(text);} catch(e) {reject(Number(e.message.match(/line (\d+)/)?.[1])||1,'JSON','invalid JSON');}
  const lines=locations(text);
  if(!object(doc)||![SCHEMA,SCHEMA2].includes(doc.schema))reject(lines.get('schema')||1,'schema',`expected ${SCHEMA} or ${SCHEMA2}`);
  for(const k of Object.keys(doc))if(!['schema','default_tier','connections','note',...(doc.schema===SCHEMA2?['all']:[])].includes(k))reject(lines.get(k),'document','unknown field');
  if(!TIERS.includes(doc.default_tier))reject(lines.get('default_tier')||1,'default_tier',tierText);
  if('note' in doc && typeof doc.note!=='string')reject(lines.get('note'),'note','expected text');
  if(!object(doc.connections)||Object.keys(doc.connections).length>MAX_CONNECTIONS)reject(lines.get('connections')||1,'connections','expected object with at most 1024 rows');
  const rows=[],set={};let all;
  const entries=Object.entries(doc.connections);
  if('all' in doc)entries.push([null,doc.all]);
  for(const [key,row] of entries) {
    const path=key===null?'all':'connections/'+key,at=lines.get(path),id=key?.toLowerCase();
    if(key!==null&&!/^[a-f0-9]{16}$/.test(id)&&!(local&&key==='local'))reject(at,'connections','expected a 16-hex key ID'+(local?' or local':''));
    if(!object(row))reject(at,'connection','expected a profile object');
    for(const [k,v] of Object.entries(row)) {
      const line=lines.get(path+'/'+k)||at;
      if(!fields.includes(k)&&k!=='note')reject(line,'connection','unknown profile field');
      if(!valid(k,v))reject(line,k,k==='tier'?tierText:Array.isArray(defaults[k])?'expected a list of non-empty strings':'invalid value; see Rules from a local file');
    }
    const p=normalizeProfile(row,doc.default_tier);
    if(tokenAccessProblem(p))reject(at,'token_access','incompatible with token_choice');
    if(local)for(const k of ['listing','oauth_idle_days','full_app'])if(p[k]!==defaults[k])
      reject(lines.get(path+'/'+k)||at,k,'non-default value not supported locally');
    const keys=fields.filter(k=>Object.hasOwn(row,k));
    if(key===null)all=Object.fromEntries(keys.map(k=>[k,p[k]]));
    else {set[id]=keys;rows.push([id,p]);}
  }
  const result={schema:doc.schema,default_tier:doc.default_tier,connections:Object.fromEntries(rows.sort(([a],[b])=>a<b?-1:a>b?1:0)),...(all?{all}:{})};
  // Metadata is not a wire field. Preserve /1 JSON bytes and equality.
  return Object.defineProperty(result,'set',{value:set});
}
export function exportRules(stored,default_tier=stored?.default_tier,{sparse=false,local=false}={}) {
  if(!object(stored?.connections)||!TIERS.includes(default_tier))reject(1,'profiles','expected connections and an explicit default tier');
  const connections=Object.fromEntries(Object.entries(stored.connections).map(([id,row])=>{
    if(!object(row))reject(1,'connection','expected a stored profile');
    const p=normalizeProfile(row,default_tier),base=normalizeProfile({},default_tier);
    const keys=stored.set?.[id]??fields.filter(k=>Object.hasOwn(row,k)&&JSON.stringify(p[k])!==JSON.stringify(base[k]));
    return [id,sparse?Object.fromEntries(keys.map(k=>[k,p[k]])):p];
  }));
  const schema=stored.schema===SCHEMA2||stored.all?SCHEMA2:SCHEMA;
  const text=JSON.stringify({schema,default_tier,connections,...(stored.all?{all:stored.all}:{})},null,2)+'\n';
  const doc=parseRules(text,{local});
  if(sparse)for(const [id,p] of Object.entries(doc.connections))doc.connections[id]=Object.fromEntries(doc.set[id].map(k=>[k,p[k]]));
  return JSON.stringify(doc,null,2)+'\n';
}

// Compare each effective profile in both directions. A replacement can both
// widen and narrow. Never log the assessment's free-form strings.
export function diffRules(before,after,now=0) {
  const result={widenings:[],narrowings:[]};
  if(before.all||after.all) {
    const cap=d=>({default_tier:'full',connections:{all:normalizeProfile(d.all??{},'full')}});
    const delta=diffRules(cap(before),cap(after),now);
    for(const k of Object.keys(result))result[k].push(...delta[k]);
  }
  const ids=new Set(['default_tier',...Object.keys(before.connections),...Object.keys(after.connections)]);
  for(const id of ids) {
    const get=d=>d.connections[id]??normalizeProfile({},d.default_tier);
    const a=get(before),b=get(after);
    for(const [k,x,y] of [['widenings',a,b],['narrowings',b,a]]) {
      const changed=fields.filter(f=>JSON.stringify(x[f])!==JSON.stringify(y[f]));
      if(!changed.length)continue;
      const reasons=wideningChanges(x,y,TIERS);
      const assessment=assessChange('connection.save',x,y,{tiers:TIERS,now});
      if(reasons.length||assessment.items.some(i=>['warn','danger'].includes(i.level)))
        result[k].push({id,fields:changed,reasons,assessment});
    }
  }
  return result;
}
