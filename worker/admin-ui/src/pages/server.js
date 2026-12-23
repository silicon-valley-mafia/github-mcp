import {logWrites} from './log-writes.js';
import {request} from '../core/api.js';
import {action,element,link,undoToast} from '../ui/components.js';
import {preferencePage} from './preference.js';
import {canonicalRunnerSetting} from '../../../src/runner-settings.js';
import {canonicalRepoSetting} from '../../../src/repo-settings.js';
import {parseListed} from '../../../src/listing.js';
import {quotaRules} from '../../../src/cf-quota.js';
import {api,field,tick,feedback,loadPanel,review} from './more-ui.js';

export function runnerBody(rows,inputs) {
  const values={};
  for(const row of rows) {
    const value=inputs[row.name].trim();
    if(value===(row.value||'')) continue;
    const rule={lo:row.lo,hi:row.hi,def:row.default,...(row.off_ok===false?{}:{off:0})};
    if(canonicalRunnerSetting(row.name,value,{[row.name]:rule}).error)
      throw new Error(`${row.name}: enter ${row.lo}–${row.hi}${row.off_ok?' or off':''}, or clear for default.`);
    values[row.name]=value;
  }
  return {values};
}
export function listedBody(names,defaults) {
  const all=[...new Set(names)];
  const value=all.length===defaults.length && defaults.every(n=>all.includes(n))?'':all.length?all.join(','):'none';
  if(parseListed(value).error) throw new Error('Invalid tool names.');
  return {value};
}
export function quotaBody(values) {
  const body={};
  for(const key of ['cf_quota_saver','cf_quota_saver_percent','cf_quota_alert_percents']) {
    if(!quotaRules[key](values[key])) throw new Error('Check the saver percentage and the two increasing alert percentages.');
    body[key]=values[key];
  }
  return body;
}
export const repoBody=(name,value,drop_secret=false)=>({name,value:value.trim(),drop_secret});
// Classic admin.js:2158 (rotate) and :2173–2176 (resolve / clear).
export const rotateBody=(role,repo)=>({action:'rotate',role,repo,confirm:'rotate'});
export const storageBody=(action,revision,confirm)=>({action,revision,confirm});

function runner(box,data) {
  const inputs={},groups=new Map();
  const labels={UPLOAD:'Uploads',MEM:'Memory',AUDIT:'Audit log',LOG:'Log retention',STORAGE:'Storage',LIVE:'Live logs',TOKEN:'Token fallback',HEARTBEAT:'Runner heartbeat',MAX:'Runner lifetime',HANDOVER:'Runner handover'};
  box.append(element('p','Clear a value for its default. Worker changes apply now; runner and workflow changes apply at their next start. Saving does not restart the runner.'));
  for(const row of data.settings) {
    const title=row.group||({worker:'Worker',workflow:'Scheduled jobs'}[row.scope]||labels[row.name.split('_')[0]]||'Runner');
    if(!groups.has(title)) {
      const group=element('details');
      group.append(element('summary',title));
      box.append(group);
      groups.set(title,group);
    }
    const group=groups.get(title);
    inputs[row.name]=field(group,row.name,row.name,row.value);
    const help=row.name==='MCP_MAX_BODY_MB'?row.help.replace('no runner restart','the separate runner limit changes at its next start'):row.help;
    group.append(element('p',`${help} Default: ${row.default} ${row.unit}. Range: ${row.lo}–${row.hi}${row.off_ok?', or off':''}.`));
  }
  const note=feedback(box);
  if(data.error) { note.textContent='Cannot read repository variables. Reload before editing.';return; }
  function submit(body,undo=false) {
    const names=Object.keys(body.values);
    if(!names.length) {note.textContent='Nothing changed.';return;}
    const previous={values:{}};
    const diff=names.map(name=>{
      previous.values[name]=data.settings.find(row=>row.name===name).value;
      return `${name}: ${previous.values[name]||'default'} → ${body.values[name]||'default'}`;
    });
    if(names.includes('MCP_MAX_BODY_MB')) diff.push('The Worker limit applies immediately. The runner keeps its current limit until its next start.');
    review(box,undo?'Undo runner settings':'Runner settings',diff.join('\n'),async()=>{
      if(undo) {
        const fresh=await api('runner-settings');
        if(fresh.error||names.some(n=>fresh.settings.find(r=>r.name===n)?.value!==previous.values[n])) throw new Error('409');
      }
      const result=await api('runner-settings',body);
      if(!result.ok || typeof result.applied_now==='string') throw new Error();
      for(const row of data.settings) if(names.includes(row.name)) {
        row.value=result.values[row.name];
        if(inputs[row.name].value.trim()===body.values[row.name] || inputs[row.name].value===previous.values[row.name]) inputs[row.name].value=row.value;
      }
      note.replaceChildren(undoToast('Saved.',()=>submit(previous,true)));
    },{kind:'runner.settings',before:previous,after:body});
  }
  box.append(action('Review runner settings',()=>{
    try {submit(runnerBody(data.settings,Object.fromEntries(Object.entries(inputs).map(([k,v])=>[k,v.value]))));}
    catch(e){note.textContent=e.message;}
  }));
}
function listed(box,{listed,default_tier,profiles_enforced}) {
  box.append(element('p',`Default tier: ${default_tier}. Profiles: ${profiles_enforced?'on':'off'}. Unlisted tools remain reachable through github.`));
  const checks=listed.defaults.map(n=>tick(box,n,n,listed.names.includes(n)));
  const extra=field(box,'extras','Other tools, separated by commas',listed.names.filter(n=>!listed.defaults.includes(n)).join(', '));
  const note=feedback(box);
  function save(body) {
    review(box,'Direct tools',`${listed.value||'default'} → ${body.value||'default'}`,async()=>{
      const answer=await api('listed',body);
      listed.value=answer.value;
      checks.forEach(c=>c.checked=answer.names.includes(c.name));
      extra.value=answer.names.filter(n=>!listed.defaults.includes(n)).join(', ');
      note.textContent=answer.warning?'Applied now, but repository persistence failed.':'Saved.';
    },{kind:'listed.tools'});
  }
  box.append(action('Review tools',()=>{
    try { save(listedBody([...checks.filter(c=>c.checked).map(c=>c.name),...extra.value.split(/[\s,]+/).filter(Boolean)],listed.defaults)); }
    catch {note.textContent='Check tool names.';}
  }),action('Use default tools',()=>save({value:''})),action('List none',()=>save({value:'none'})));
}
function repos(box,data) {
  if(data.error) throw new Error();
  const options=element('datalist');
  options.id='repository-choices';
  for(const name of data.choices)options.append(element('option',name));
  box.append(options);
  for(const row of data.settings) {
    const group=element('details');
    group.append(element('summary',row.label),element('p',row.help));
    const input=field(group,row.name,row.name,row.value);
    input.setAttribute('list',options.id);
    const drop=row.name==='AUDIT_LOG_REPO' && data.audit_secret?.length ? tick(group,'drop','Also delete the overriding audit secret',false) : null;
    const note=feedback(group);
    if(drop)note.textContent='An audit repository secret overrides this variable. Its value is never shown.';
    group.append(action('Review '+row.label,()=>{
      const body=repoBody(row.name,input.value,!!drop?.checked);
      if(canonicalRepoSetting(row.name,body.value).error) {note.textContent='Check the repository format and limits.';return;}
      review(group,row.label,`${row.value||'default'} → ${body.value||'default'}${body.drop_secret?' · Delete overriding secret':''}`,async()=>{
        const answer=await api('repos',body);
        if(answer.ok===false) throw new Error();
        row.value=body.value;
        if(drop && body.drop_secret){drop.checked=false;drop.disabled=true;}
        note.textContent='Saved. Reload to check related repository changes.';
      },{kind:'repos.setting',risk:body.drop_secret||!body.value});
    }));
    box.append(group);
  }
  const status=feedback(box);
  function operation(title,body,warning) {
    review(box,title,warning,async()=>{
      const result=await api('repos',body);
      status.textContent=result.outcome||'Operation accepted. Reload before another storage change.';
      for(const button of box.querySelectorAll('[data-storage]'))button.disabled=true;
    },{risk:true,kind:'repos.setting'});
  }
  function storageButton(title,disabled,run) {
    const button=action(title,run);
    button.disabled=disabled;
    button.dataset.storage='true';
    box.append(button);
  }
  const plan=data.pending_plan;
  if(plan?.roles) {
    box.append(element('p',`Pending ${plan.roles.join(', ')}: ${plan.source} → ${plan.next}`));
    storageButton('Resolve pending change',!!plan.active,()=>operation('Resolve storage change',
      storageBody('resolve',plan.revision,'resolve'),'Commit a completed change or restore the previous variables.'));
    if(plan.canClear&&!plan.active) {
      const confirm=field(box,'clear-plan','To keep current pointers type CLEAR '+plan.source);
      storageButton('Clear plan',false,()=>{
        if(confirm.value!=='CLEAR '+plan.source){status.textContent='Confirmation does not match.';return;}
        operation('Clear plan',storageBody('clear',plan.revision,confirm.value),'Stop recovery even if the current pointers are inconsistent.');
      });
    }
  }
  for(const item of data.storage||[]) {
    box.append(element('p',[item.role,item.current||'Not set',item.level,item.size==null?'Size unavailable':item.size+' MB',
      'Previous: '+(item.old?.join(', ')||'none'),item.last,item.rotation_reason,item.archive_access].filter(Boolean).join(' · ')));
    storageButton('Rotate '+item.role,!item.ready,()=>operation('Rotate '+item.current,
      rotateBody(item.role,item.current),'Moves all roles sharing this repository to a private successor and requests runner handover.'));
  }
}
export function serverPage() {
  const root=element('div','','keys');
  const box=element('aside','','ui-choice');
  const select=element('select');
  const label=element('label','ADMIN_UI · Default admin page');
  select.name='ADMIN_UI';
  for(const mode of ['classic','new'])select.append(element('option',mode));
  select.value=document.body.dataset.ui || 'classic';
  label.append(select);
  box.append(label,element('p','Choose where admin bookmarks open. Both pages stay available.'),
    action('Review default',()=>preferencePage(select.value)));
  root.append(box);
  loadPanel(root,'Runner settings',async box=>runner(box,await api('runner-settings')));
  logWrites(root,{element,action,request});
  loadPanel(root,'Direct tools',async box=>listed(box,await api('state')));
  loadPanel(root,'Repository targets',async box=>repos(box,await api('repos')));
  loadPanel(root,'Cloudflare saver',async box=>{
    const {quotaSettings:q,code_guard:guard}=await api('status');
    const mode=field(box,'cf_quota_saver','Saver override',q.override,['','off','on']);
    const start=field(box,'cf_quota_saver_percent','Start saving at 50–99%',q.saverPercent);
    const alerts=field(box,'cf_quota_alert_percents','Two increasing alert percentages (1–100)',q.alertPercents.join(','));
    const note=feedback(box);
    box.append(action('Review quota',()=>{
      try {
        const body=quotaBody({cf_quota_saver:mode.value,cf_quota_saver_percent:start.value,cf_quota_alert_percents:alerts.value});
        review(box,'Quota settings',`${mode.value||'default'} · ${start.value}% · alerts ${alerts.value}`,async()=>{
          await api('quota-settings',body);note.textContent='Quota settings saved.';
        });
      } catch(e){note.textContent=e.message;}
    }));
    if(guard) {
      const section=element('section');
      const spec=element('textarea');
      spec.name='code-spec';
      spec.rows=3;
      const label=element('label','Guarded code · one owner/repo:folder,folder per line');
      label.append(spec);
      section.append(element('h3','Code protection'),label);
      const msg=feedback(section);
      function update(g) {
        spec.value=g.spec==='off'?'off':g.spec.split(';').join('\n');
        lock.textContent=g.lock?'Unlock code':'Lock code';
        lock.onclick=()=>change({action:g.lock?'unlock':'lock'});
      }
      function change(body) {
        const off=body.spec==='off';
        review(section,'Code protection',off?'Turn off server code protection?':body.action==='set'?(body.spec||'Restore default protection'):
          body.action==='unlock'?'Allow authorized connections to write guarded code again.':'Block writes to guarded code and workflows for every connection.',
        async()=>{
          try {
            const result=await api('codeguard',body);
            update(result.code_guard);
            msg.textContent='Protection updated.';
          } catch(e) {
            if(e.message!=='409'||!off||body.confirm)throw e;
            msg.replaceChildren(action('Confirm disabling protection',()=>change({...body,confirm:'off'})));
          }
        },{kind:'codeguard',risk:true});
      }
      const lock=action('Lock code',null);
      update(guard);
      section.append(lock,action('Review guarded paths',()=>change({action:'set',spec:spec.value.split('\n').map(s=>s.trim()).filter(Boolean).join(';')||'off'})),
        action('Reset guarded paths',()=>change({action:'set',spec:null})));
      box.append(section);
    }
  });
  loadPanel(root,'Emergency stop scope',async box=>{
    const {scope,policyFollow}=await api('home');
    const commands=tick(box,'stop-commands','Disable App commands on Stop',scope.commands);
    const code=tick(box,'stop-code','Lock guarded code on Stop',scope.code);
    const note=feedback(box);
    box.append(action('Review stop scope',()=>{
      const body={commands:commands.checked,code:code.checked};
      review(box,'Future emergency stops',`Disable commands: ${body.commands}. Lock code: ${body.code}.`,async()=>{
        await api('stop-scope',body);note.textContent='Scope saved. No connections stopped.';
      });
    }));
    if(policyFollow)box.append(action('Clear Stop intent',async()=>{
      try{
        const d=await api('policy/digests');
        if(!d.stop_intent){note.textContent='No unconfirmed Stop intent.';return}
        review(box,'Clear Stop intent',`Intent from ${d.stop_intent}. Verify no Stop is running. This does not resume agents.`,async()=>{
          await api('policy/clear-stop',{confirm:'clear-stop',from:d.mode,intent:d.stop_intent,digest:d.kv_digest,prior:d.digest});
          note.textContent='Stop intent cleared. Agents unchanged.';
        },{risk:true});
      }catch{note.textContent='Cannot compare policies. Refresh and retry.'}
    }));
  });
  root.append(element('p','Deployment settings: DEFAULT_TIER, PROFILES, AUDIT, TOOL_LISTING, RUNNER_LAYOUT, MCP_ALLOWED_ORIGINS and OAUTH are managed by the Worker settings workflow.'),
    link('Review settings history and restore','/admin/next/more/backups?parts=settings'));
  return root;
}
