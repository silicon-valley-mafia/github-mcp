import {inboxOn,ownerInbox} from './pc-inbox-client.js';
import {settings} from './pc-inbox-control.js';
import {archiveAccess,archiveResult as result} from './pc-inbox-archive.js';

const errors={
  busy:'Archive operation in progress. Refresh and retry.',
  disabled:'Archive engine is off.',
  stale_seal:'Confirmation or seal changed. Refresh first.',
  archive_pending:'A sealed batch blocks configuration changes. Resolve it first.',
  invalid_config:'Use 0–3650 days and 1–3 distinct targets with a valid repository, branch and credential reference.'
};
const number=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const repo=v=>typeof v==='string'&&/^[\w-]{1,39}\/[\w.-]{1,100}$/.test(v)?v:'unknown';
const generation=v=>typeof v==='string' && /^(legacy|[0-9a-f-]{36})$/.test(v)?v:null;

// Whitelist the response independently of the object. No record, stream, file
// path, principal, credential value or raw exception belongs in the admin API.
function view(s) {
  const config=s.settings?.targets?.length?settings(s.settings):{days:number(s.settings?.days)??7,targets:[]};
  const gaps={};
  for(const key of ['archive_failed','inbox_full','unrecordable','day_limit'])
    if(s.gaps?.[key])gaps[key]=number(s.gaps[key].count);
  return {active:s.active===true,busy:s.busy===true,rows:number(s.rows),bytes:number(s.bytes),
    groups:number(s.groups),gaps,gap_count:number(s.gap_count),settings:config,
    override:s.override===true,conflict:s.conflict===true,failures:number(s.failures),
    next:number(s.next),last:number(s.last),error:s.error?result(s.error):null,
    sealed:s.sealed?{count:number(s.sealed.count),generation:generation(s.sealed.generation),
      created:number(s.sealed.created),repos:s.sealed.repos.map(repo)}:null,
    results:s.results.map(t=>({repo:repo(t.repo),result:result(t.result)}))};
}

export async function inboxAdmin(env,request,body,log,hash,currentRepo) {
  if(!inboxOn(env))return null;
  const fail=(status,error)=>({status,data:{error}});
  const read=request.method==='GET';
  if(!read && request.method!=='POST')return null;
  try {
    const ids=Object.keys(JSON.parse(env.PC_CONNECTIONS||'{}')).filter(s=>/^[A-Za-z0-9_-]{1,64}$/.test(s)).sort();
    const choices=await Promise.all(['unattributed',...ids.map(id=>'pc:'+id)].map(async(name,i)=>({
      key:await hash('inbox:'+name),label:i?'PC '+i:'Unattributed',name
    })));
    const key=read?new URL(request.url).searchParams.get('box'):body?.box;
    const selected=read && !key?choices[0]:choices.find(c=>c.key===key);
    if(!selected)return fail(400,'Unknown inbox. Refresh the page.');
    const box=ownerInbox(env,selected.name);
    if(!read) {
      const {action}=body;
      if(!['save','reset','now','abandon'].includes(action))return fail(400,'Unknown inbox action.');
      let input={};
      if(action==='save') {
        try {input=settings(body.settings);} catch {return fail(400,errors.invalid_config);}
      }
      if(action==='abandon') {
        if(body.confirm!=='ABANDON'||!generation(body.generation))return fail(409,errors.stale_seal);
        input={confirm:'ABANDON',generation:body.generation};
      }
      const changed=await box.ownerChange(action,input);
      if(!changed?.ok)return fail(409,Object.hasOwn(errors,changed?.code)?errors[changed.code]:'Inbox action failed.');
      await log(`PC inbox ${selected.label}: ${action==='abandon'?'abandoned sealed batch; records retained':action}`);
      return {status:200,data:{ok:true}};
    }
    const status=await box.ownerStatus();
    if(!status?.ok)throw Error();
    const safe=view(status);
    const current=safe.settings.targets.some(t=>t.role==='pc_inbox')?await currentRepo():null;
    const access=current?await archiveAccess(env,current,safe.settings.targets):null;
    return {status:200,data:{choices:choices.map(({key,label})=>({key,label})),box:selected.key,...safe,
      ...(safe.settings.targets.some(t=>t.role==='pc_inbox')?{current,access:access||'role_unavailable'}:{})}};
  } catch {return fail(503,'Inbox unavailable. Refresh before retrying.');}
}

export const inboxPanel=`<section id="pcInbox" data-v="maintenance">
<h2>PC inbox</h2>
<p>Inspect one inbox at a time. Records stay queued until verified publication.</p>
<label>Inbox <select id="ibBox"></select></label> <button id="ibRefresh">Refresh inbox</button>
<p id="ibWarning" role="alert" class="err"></p>
<p id="ibCounts"></p><p id="ibStats"></p><p id="ibAccess"></p><ul id="ibResults"></ul>
<p><button id="ibNow" disabled>Archive now</button>
<button id="ibAbandon" class="danger" disabled>Abandon sealed batch</button></p>
<fieldset id="ibSettings"><legend>Archive settings for this inbox</legend>
<label>Archive after days (0 disables age trigger) <input type="number" id="ibDays" min="0" max="3650" value="7"></label>
<p>Up to 3 private repositories. Use role:pc_inbox to follow the PC inbox repository at the next seal. Enter a Worker secret name only, never its value. App uses the deployment App credentials.</p>
${[1,2,3].map(i=>`<fieldset><legend>Target ${i}</legend>
<label>Repository <input id="ibRepo${i}" placeholder="owner/repo" autocomplete="off"></label>
<label>Branch <input id="ibBranch${i}" placeholder="main"></label>
<label>Credential <select id="ibAuth${i}"><option value="pat">PAT</option><option value="app">App</option></select></label>
<label>PAT secret name <input id="ibSecret${i}" placeholder="PC_INBOX_PAT_LOGS" autocomplete="off"></label>
</fieldset>`).join('')}
<p><button id="ibSave">Save inbox settings</button> <button id="ibReset">Use deployment settings</button></p>
</fieldset><p role="status" id="ibMessage"></p></section>`;

export const inboxStyle=`#pcInbox{overflow-wrap:anywhere}#pcInbox fieldset{min-width:0;margin:.65rem 0;padding:.6rem}
#pcInbox label{display:inline-grid;max-width:100%;margin:.3rem;gap:.2rem}
#pcInbox input,#pcInbox select,#pcInbox button{max-width:100%;min-width:0;box-sizing:border-box}
#pcInbox button{white-space:normal;margin:.2rem 0}#ibWarning:not(:empty){border:2px solid currentColor;padding:.75rem}
@media(max-width:600px){#pcInbox label{display:grid;margin:.5rem 0}}`;

export const inboxScript=`
let ibCurrent=null,ibEpoch=0;
const ibTime=v=>v==null?'none':new Date(v).toISOString();
function ibLock(on){
  $('ibRefresh').disabled=$('ibBox').disabled=on;
  $('ibSettings').disabled=on||!ibCurrent||!!ibCurrent.sealed||ibCurrent.busy;
  $('ibNow').disabled=on||!ibCurrent?.active||!ibCurrent?.rows||ibCurrent.busy;
  $('ibAbandon').disabled=on||!ibCurrent?.sealed?.generation||ibCurrent.busy;
}
async function ibLoad(message=''){
  const epoch=++ibEpoch;
  ibCurrent=null;ibLock(true);
  try{
    const {s,d}=await api('/admin/api/pc-inbox?box='+encodeURIComponent($('ibBox').value));
    if(epoch!==ibEpoch)return;
    if(s!==200){$('ibMessage').textContent=d.error||'Inbox unavailable';return}
    ibCurrent=d;
    $('ibBox').replaceChildren(...d.choices.map(c=>new Option(c.label,c.key)));
    $('ibBox').value=d.box;
    const warnings=[];
    $('ibAccess').textContent=d.access?'Current pc_inbox: '+(d.current||'unavailable')+' · Archive credential: '+d.access:'';
    if(d.access && d.access!=='verified')warnings.push('Archive write access not confirmed. Check the current repository and archive identity.');
    if(d.sealed)warnings.push('BLOCKED: PC release waits for '+d.sealed.count+' sealed records. Do not switch PC_INBOX_ARCHIVE off. Seal age: '+(d.sealed.created==null?'unknown':Math.max(0,Math.floor((Date.now()-d.sealed.created)/60000))+' minutes')+'. Targets: '+(d.sealed.repos.join(', ')||'unknown')+'.');
    if(!d.settings.targets.length)warnings.push('No valid archive targets. Configure a private repository before enabling the engine.');
    if(!d.active)warnings.push('Archive engine off. A pending seal still blocks PC release.');
    if(d.error)warnings.push('Archive error: '+d.error+'.');
    if(d.gap_count)warnings.push('Gaps: '+d.gap_count+' — '+Object.entries(d.gaps).map(([k,n])=>k+': '+n).join(', '));
    if(d.conflict)warnings.push('Page settings override conflicting deployment settings.');
    if(d.busy)warnings.push('Archive busy. Refresh to check progress.');
    $('ibWarning').textContent=warnings.join(' ');
    $('ibCounts').textContent='Waiting: '+d.rows+' records / '+d.bytes+' bytes · Open groups: '+d.groups+' · Gap count: '+d.gap_count;
    $('ibStats').textContent='Last archive: '+ibTime(d.last)+' · Failures: '+d.failures+' · Next due: '+ibTime(d.next)+' · Source: '+(d.override?'page':'deployment');
    $('ibResults').replaceChildren(...d.results.map(r=>{const el=document.createElement('li');el.textContent=r.repo+': '+r.result;return el}));
    $('ibDays').value=d.settings.days;
    for(let i=1;i<=3;i++){
      const row=d.settings.targets[i-1]||{};
      $('ibRepo'+i).value=row.role?'role:'+row.role:row.repo||'';$('ibBranch'+i).value=row.branch||'main';
      $('ibAuth'+i).value=row.auth||'pat';$('ibSecret'+i).value=row.secret||'';
    }
    $('ibMessage').textContent=message;
  }finally{if(epoch===ibEpoch)ibLock(false)}
}
async function ibChange(action){
  if(!ibCurrent)return;
  const body={action,box:ibCurrent.box};
  if(action==='abandon'){
    if(!confirm('Abandon sealed batch? No records will be deleted. A later archive may duplicate a copy.'))return;
    body.generation=ibCurrent.sealed.generation;body.confirm='ABANDON';
  }else if(action==='reset'){
    if(!confirm('Replace this inbox override with deployment settings?'))return;
  }else if(action==='save'){
    const targets=[];
    for(let i=1;i<=3;i++){
      const repo=$('ibRepo'+i).value.trim(),branch=$('ibBranch'+i).value.trim()||'main',auth=$('ibAuth'+i).value;
      if(repo)targets.push({...(repo.startsWith('role:')?{role:repo.slice(5)}:{repo}),branch,auth,...(auth==='pat'?{secret:$('ibSecret'+i).value.trim()}:{})});
    }
    body.settings={days:$('ibDays').valueAsNumber,targets};
  }
  ibLock(true);
  try{
    const {s,d}=await api('/admin/api/pc-inbox',body);
    if(s!==200){$('ibMessage').textContent=d.error||'Inbox action failed';return}
    await ibLoad(({save:'Settings saved.',reset:'Deployment settings restored.',now:'Archive requested.',abandon:'Seal abandoned. Records retained.'})[action]);
  }finally{ibLock(false)}
}
$('ibRefresh').onclick=$('ibBox').onchange=()=>ibLoad();
for(const [id,action] of Object.entries({ibSave:'save',ibReset:'reset',ibNow:'now',ibAbandon:'abandon'}))
  $(id).onclick=()=>ibChange(action);
`;
