import {action,element} from '../ui/components.js';
import {scrubEvent} from '../../../src/admin-events.js';
import {api,card,feedback,field,review,tick} from './more-ui.js';

export function weekQuery(path,before) {
  if (!/^events\/\d{4}\/W\d{2}\.jsonl$/.test(path)) throw new Error('Invalid event week');
  return 'events?path='+encodeURIComponent(path)+'&limit=50'+(before?'&before='+encodeURIComponent(before):'');
}
export function eventsPage() {
  const root=element('div','','keys');
  const box=card(root,'Event archive','Read weekly admin events or manage the private audit destination.');
  const note=feedback(box), settings=element('div'), weeks=element('div'), view=element('div');
  const filter=field(box,'event-filter','Filter loaded events');
  let cfg, year, serial=0, entries=[], selected, cursor, total=0, busy=false;
  let op, flushButton;
  function paint() {
    view.replaceChildren();
    if(!selected)return;
    const text=filter.value.toLowerCase().trim();
    const matching=entries.filter(e=>e.text.toLowerCase().includes(text));
    view.append(element('h3',selected),element('p',`${matching.length} matching · ${entries.length} of ${total} events loaded`));
    for(const e of matching)view.append(element('p',e.at+' · '+e.text));
    if(cursor)view.append(action('More events',()=>open(selected,cursor)));
    view.append(action('Close week',()=>{serial++;selected=null;paint();}));
  }
  filter.oninput=paint;
  async function open(path,before) {
    const stamp=++serial, rev=cfg?.rev;
    try {
      const d=await api(weekQuery(path,before));
      if(stamp!==serial||!root.isConnected)return;
      if(d.rev!==rev||d.path!==path||!Array.isArray(d.events)||!Number.isSafeInteger(d.total)||
        (d.more&&(!d.next||d.next===before))||(before&&total!==d.total)) {
        note.textContent='Week or settings changed. Refresh and reopen the week.';return;
      }
      const items=d.events.map(e=>({at:e.at,text:scrubEvent(e.text)}));
      if((before?entries.length:0)+items.length>d.total) {note.textContent='Week changed. Reopen it.';return;}
      entries=before?entries.concat(items):items; selected=path; cursor=d.more?d.next:null; total=d.total;
      note.textContent=d.bad?d.bad+' unreadable lines.':'';paint();
    } catch {if(stamp===serial)note.textContent='Could not read this week. Try again.';}
  }
  async function load(older) {
    if(busy)return;
    busy=true;
    try {
      const d=await api(older?'events?years_before='+encodeURIComponent(older):'events');
      if(older&&cfg.rev!==d.cfg.rev){note.textContent='Archive changed. Refresh events.';return;}
      if(!older) {
        if(selected&&cfg?.rev!==d.cfg.rev){serial++;selected=null;paint();}
        if(cfg&&d.cfg.rev<cfg.rev){note.textContent='An older revision was ignored. Refresh events.';return;}
        cfg=d.cfg;
        note.textContent=d.weeks_error?'Could not list weeks.':d.outbox?`${d.outbox.count+(d.outbox.unqueued||0)} events waiting`:'Waiting count unavailable.';
        settings.replaceChildren();
        const on=tick(settings,'event-on','Archive admin events',cfg.on);
        const repo=field(settings,'event-repo','Private repository',cfg.repo);
        const branch=field(settings,'event-branch','Branch',cfg.branch);
        const current=cfg;
        const save=action('Review archive settings',()=>{
          const body={action:'config',on:on.checked,repo:repo.value.trim(),branch:branch.value.trim(),identity:current.identity ?? 'main',rev:current.rev};
          review(settings,'Archive settings','Event files remain in the selected private repository.',async()=>{
            if(!root.isConnected||cfg!==current)return;
            save.disabled=flush.disabled=true;
            try {
              const answer=await api('events',body);
              if(!answer.cfg)throw new Error();
              await load();
            } catch(e){note.textContent='Save not confirmed. Refresh before repeating.';throw e;}
          },{risk:body.on});
        });
        const flush=action('Write pending events',()=>{
          if(on.checked!==current.on||repo.value.trim()!==current.repo||branch.value.trim()!==current.branch){
            note.textContent='Save or discard edits before writing.';return;
          }
          review(settings,'Write pending events','Lines are appended to the selected archive and kept there.',async()=>{
            if(!root.isConnected||cfg!==current)return;
            if(op)return;
            op=crypto.randomUUID();
            check.hidden=false;
            flush.disabled=true;
            const r=await api('events',{action:'flush',rev:current.rev,op});
            if(!r.running&&Array.isArray(r.wrote)){op=null;check.hidden=true;flush.disabled=false;}
            note.textContent=r.running?'Write in progress. Check write status.':r.left?`${r.left} still waiting.`:'Write request completed.';
          },{risk:true});
        });
        save.disabled=!!d.cfg_unconfirmed;
        flush.disabled=!!d.cfg_unconfirmed||!cfg.repo||!!op;
        flushButton=flush;
        settings.append(save,flush);
      }
      for(const old of weeks.querySelectorAll('[data-older]'))old.remove();
      if(!older)weeks.replaceChildren();
      for(const week of d.weeks)weeks.append(action(week.key||week.path,()=>open(week.path)));
      year=d.weeks_more;
      if(year) {
        const button=action('Older years',()=>load(year));
        button.dataset.older='true';weeks.append(button);
      }
    } catch {note.textContent='Could not load archive settings. Select Refresh events.';}
    finally {busy=false;}
  }
  const check=action('Check write status',async()=>{
    if(!op)return;
    try {
      const d=await api('events?op='+encodeURIComponent(op));
      note.textContent=d.state==='done'?(d.result?.ok?'Write completed.':'Write failed.'):d.state==='nothing'?'Nothing was waiting.':d.state==='running'?'Still running.':'Outcome unknown. Do not retry yet.';
      if(['done','nothing'].includes(d.state)){op=null;check.hidden=true;await load();if(flushButton&&!cfg?.repo)flushButton.disabled=true;}
    } catch {note.textContent='Outcome could not be confirmed.';}
  });
  check.hidden=true;
  box.append(action('Refresh events',()=>load()),check,settings,weeks,view);
  load();
  return root;
}
