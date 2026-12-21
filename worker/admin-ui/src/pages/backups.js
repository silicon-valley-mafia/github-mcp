import {action,element,link} from '../ui/components.js';
import {api,card,feedback,field,review,tick} from './more-ui.js';
import {scrubEvent} from '../../../src/admin-events.js';

const parts=['profiles','settings','tokens','connect'];
export function backupBody(action,source,selected,overwrite=false) {
  if(action==='refresh')return {action};
  if(['save','delete'].includes(action)) {
    const name=source.trim();
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name)||name.includes('..'))throw new Error('Invalid save name.');
    return {action,name,...(overwrite&&action==='save'?{overwrite:true}:{})};
  }
  const chosen=parts.filter(p=>selected.includes(p));
  if(!chosen.length)throw new Error('Select at least one part.');
  if(!['restore','preview'].includes(action)||! /^(latest|commit:[a-f0-9]{40}|save:[A-Za-z0-9][A-Za-z0-9_.-]{0,39})$/.test(source)||source.includes('..')) throw new Error('Invalid source.');
  return {action,from:source,parts:chosen};
}

export function backupsPage() {
  const root=element('div','','keys');
  const top=card(root,'Private configuration repository','Automatic snapshots follow settings changes. CONFIG_REPO and workflow schedules are managed in GitHub. Run a named save below. A workflow takes about a minute.');
  top.append(link('Other repository targets','/admin/next/more/server'));
  const name=field(top,'save-name','Save name · 1–40 letters, digits, dot, underscore or hyphen. Start with a letter or digit.');
  const checks=parts.map((p,i)=>tick(top,p,['Connections and presets','Settings','Token preferences','Connect approvals'][i],true));
  if(new URLSearchParams(location.search).get('parts')==='settings')
    for(const input of checks)input.checked=input.name==='settings';
  const note=feedback(top);
  const rows=element('div');
  let timer,generation=0;
  const selected=()=>checks.filter(c=>c.checked).map(c=>c.name);
  function submit(actionName,source,chosen=selected(),overwrite=false) {
    let body;
    try {body=backupBody(actionName,source,chosen,overwrite);} catch(e){note.textContent=e.message;return;}
    const detail=[body.name||body.from,body.parts?.join(', '),actionName==='restore'?'Live values will be replaced. Preview first.':overwrite?'Overwrite the existing save?':'Start backup workflow?'].filter(Boolean).join(' · ');
    review(top,overwrite?'Replace named save':actionName,detail,async()=>{
      try {
        const result=await api('backups',body);
        if(!result.ok)throw new Error();
        note.textContent='Workflow started. Checking every 20 seconds for up to 2 minutes.';
        clearTimeout(timer);
        generation++;
        paint(result);
        poll(generation,6);
      } catch(e) {
        if(e.message!=='409'||actionName!=='save'||overwrite)throw e;
        note.replaceChildren(action('Review overwrite of '+body.name,()=>submit('save',body.name,[],true)));
      }
    },{kind:actionName==='refresh'?'server.settings':'backup.'+actionName,risk:overwrite||['restore','delete'].includes(actionName)});
  }
  function paint(d) {
    rows.replaceChildren();
    if(d.pending)rows.append(element('p',`Running ${d.pending.op} since ${d.pending.at}`));
    if(d.last)rows.append(element('p',`${d.last.at} · ${d.last.ok?'Completed':'Problem'}: ${scrubEvent(d.last.detail)}`));
    rows.append(element('p',`${d.saves.length} of ${d.max_saves} named saves · ${d.catalog_at||'Refresh list to retrieve versions'}`));
    if(d.preview && !d.pending) {
      const p=d.preview, diff=p.diff||{};
      const preview=card(rows,'Preview: '+p.from,p.at+' · '+p.parts.join(', '));
      const profiles=diff.profiles;
      if(profiles) {
        preview.append(element('p',`${profiles.changed} changed, ${profiles.unchanged} unchanged, ${profiles.kept_not_in_backup} retained. ${profiles.note||''}`));
        for(const [id,c] of Object.entries(profiles.connections)) {
          preview.append(element('p',scrubEvent([id,c.label,c.new?'New':'',...c.changes].filter(Boolean).join(' · '))));
          if(c.widens)preview.append(element('p',scrubEvent('Widens access: '+c.widens.join('; ')),'danger'));
        }
      }
      for(const [label,items] of [['Settings',diff.settings?.changes],['Preferences',diff.tokens?.preferences],['Missing tokens',diff.tokens?.missing],['Approvals added',diff.connect?.added],['Approvals removed',diff.connect?.removed],['Problems',p.problems]]) {
        if(items?.length)preview.append(element('p',label+': '+scrubEvent(items.join('; '))));
      }
      if(diff.tokens?.default_preference)preview.append(element('p','Default preference: '+diff.tokens.default_preference));
      if(diff.tokens?.repository_rules)preview.append(element('p','Repository routing rules are included.'));
      if(profiles?.presets)preview.append(element('p',`Presets: ${profiles.presets.now} now, ${profiles.presets.backup} in backup.`));
      preview.append(action('Restore previewed parts',()=>submit('restore',p.from,p.parts)));
    }
    function row(from,label,info,remove) {
      const box=card(rows,label,info);
      box.append(action('Preview '+label,()=>submit('preview',from)),action('Restore '+label,()=>submit('restore',from)));
      if(remove)box.append(action('Delete '+label,()=>submit('delete',label)));
    }
    row('latest','latest snapshot','Current profiles snapshot');
    for(const s of d.saves)row('save:'+s.name,s.name,`${s.at} · ${s.connections??'?'} connections`,true);
    for(const v of d.versions)row('commit:'+v.sha,'version '+v.sha.slice(0,8),v.at+' · '+scrubEvent(v.message));
  }
  async function load(id) {
    try {
      const d=await api('backups');
      if(id!==generation||!root.isConnected)return;
      paint(d);
      if(!d.pending)note.textContent='Catalog loaded.';
      return !!d.pending;
    } catch {note.textContent='Could not read the catalog. Retry with Reload.';return true;}
  }
  function poll(id,left) {
    if(left===0) {note.textContent='Still awaiting a result. Use Reload to check again.';return;}
    timer=setTimeout(async()=>{
      if(root.isConnected&&id===generation&&await load(id)&&id===generation)poll(id,left-1);
    },20000);
  }
  top.append(action('Save now',()=>submit('save',name.value)),action('Refresh list',()=>submit('refresh')),action('Reload',()=>load(generation)));
  root.append(rows);
  load(generation).then(pending=>{if(pending && generation===0 && root.isConnected)poll(0,6);});
  return root;
}
