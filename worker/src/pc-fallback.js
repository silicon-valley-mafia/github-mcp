// Only change with the eligible route and its acceptance tests, never via env.
const ready=false;
const key='pc_actions_fallback';
const unavailable='Actions fallback is unavailable until eligible routing is ready.';
const off={enabled:false,updated_at:null,by:null};

async function read(env) {
  try {
    const raw=await env.STATE.get(key);
    if(raw===null)return off;
    const p=JSON.parse(raw);
    if(typeof p.enabled==='boolean' && p.by==='admin' && typeof p.updated_at==='string' &&
       new Date(p.updated_at).toISOString()===p.updated_at)
      return {enabled:p.enabled,updated_at:p.updated_at,by:p.by};
  } catch {}
  return {...off,error:'Cannot read fallback policy. Actions fallback is OFF. Reload before saving.'};
}

export async function blocked(env) {
  if(env.PC_PROVIDER!=='on')return false;
  const p=await read(env);
  return !ready || !p.enabled;
}

export async function runnerBlocked(env,file) {
  if(env.PC_PROVIDER!=='on')return false;
  const name=String(file).toLowerCase();
  return (!/^[\w.-]+\.ya?ml$/.test(name) || name==='runner.yml' ||
    name===String(env.RUNNER_WORKFLOW||'').toLowerCase()) && blocked(env);
}

export async function fallbackAdmin(env,method,b,j) {
  const p=await read(env);
  const status={...p,enabled:ready && p.enabled,ready,reason:ready?'':unavailable};
  if(method==='GET')return j(status);
  if(method!=='POST')return j({error:'Method not allowed'},405);
  if(p.error)return j(status,409);
  if(typeof b?.enabled!=='boolean')return j({error:'Choose ON or OFF.'},400);
  if(b.enabled && !ready)return j({...status,error:unavailable},409);
  if(b.enabled && b.confirm!=='actions')return j({error:'Confirm cloud execution.'},400);
  const next={enabled:b.enabled,updated_at:new Date().toISOString(),by:'admin'};
  try {await env.STATE.put(key,JSON.stringify(next));}
  catch {return j({error:'Could not save fallback policy. Reload to check.'},503);}
  return j({...status,...next});
}

export const fallbackPanel=`<section id="pcFallback" data-v="maintenance">
<h2>PC: Actions fallback</h2>
<p>Off by default. Enabling this can send eligible calls and their data to GitHub Actions when the PC is offline and use Actions minutes.</p>
<label><input id="fbOn" type="checkbox" disabled> Allow Actions fallback</label>
<button id="fbSave" disabled>Save</button> <button id="fbReload">Reload</button>
<p id="fbStatus" role="status"></p></section>`;

export const fallbackScript=`
let fbLoaded=false,fbReason='';
async function fbRequest(body){
  const box=$('fbOn'),save=$('fbSave'),reload=$('fbReload'),msg=$('fbStatus');
  fbLoaded=true;
  box.disabled=save.disabled=reload.disabled=true;
  try {
    const {s,d}=await api('/admin/api/pc-fallback',body);
    if(s!==200||d.error){box.checked=false;msg.textContent=d.error||'Reload to check fallback policy.';return;}
    fbReason=d.ready?'':d.reason;
    box.checked=d.enabled;
    box.disabled=save.disabled=false;
    msg.textContent=(body?'Saved. ':'')+(d.enabled?'ON':'OFF')+(d.updated_at?' · '+d.updated_at+' by '+d.by:'')+' '+fbReason;
  } catch {box.checked=false;msg.textContent='Cannot verify fallback policy. Reload to check.';}
  finally {reload.disabled=false;}
}
$('fbReload').onclick=()=>fbRequest();
$('fbSave').onclick=()=>{
  const box=$('fbOn');
  if(box.checked){
    if(!confirm('Allow eligible PC calls and data to run in GitHub Actions and consume Actions minutes?'))return;
    if(fbReason){box.checked=false;$('fbStatus').textContent='Refused. OFF. '+fbReason;return;}
  }
  fbRequest({enabled:box.checked,confirm:box.checked?'actions':''});
};`;
