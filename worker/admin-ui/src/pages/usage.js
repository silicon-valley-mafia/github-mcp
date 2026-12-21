import {action,element,link} from '../ui/components.js';
import {usageView} from '../../../src/usage-view.js';
import {scrubEvent} from '../../../src/admin-events.js';
import {api,card,feedback,field,review,tick} from './more-ui.js';

const periods=['1','7','14','31','90','365','all','custom'];
export function usageQuery({days,from,to,tests,conn,compare}) {
  if(!periods.includes(days))return null;
  if(days==='custom'&&(!from&&!to||from&&to&&from>to||[from,to].some(x=>x&&!/^\d{4}-\d{2}-\d{2}$/.test(x))))return null;
  const q=days==='custom'?[from?'from='+from:'',to?'to='+to:''].filter(Boolean).join('&'):'days='+days;
  return q+(tests?'&tests=1':'')+(conn?'&conn='+encodeURIComponent(conn):'')+(compare?'&compare=1':'');
}
const cols=['tool','calls','errors','error_pct','refused','writes','gh','gh_per_call','avg_ms','p50','p95'];
export function usageCsv(rows) {
  const q=v=>{
    const text=String(v??'');
    const s=/^[\s]*[=+\-@\t\r]/.test(text)&&typeof v!=='number'?"'"+text:text;
    return /[",\n\r]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
  };
  return [cols.join(','),...rows.map(r=>cols.map(c=>q(r[c])).join(','))].join('\n')+'\n';
}
function safeUsage(value) {
  if(typeof value==='string')return scrubEvent(value);
  if(Array.isArray(value))return value.map(safeUsage);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value)
    .filter(([k])=>!/^(authorization|cookie|password|passcode|secret|private_key|access_token|refresh_token|headers)$/i.test(k))
    .map(([k,v])=>[scrubEvent(k),safeUsage(v)]));
  return value;
}
export function usagePage() {
  const root=element('div','','keys');
  const box=card(root,'Usage period','Choose a rolling period or UTC dates. A read does not start the runner.');
  box.append(link('Cloudflare quota on Home','/admin/next/home#quota'));
  const days=field(box,'usage-period','Days (1 = today; all = recorded history)','7',periods);
  const dates=element('div');
  const from=field(dates,'usage-from','From date (UTC)'),to=field(dates,'usage-to','To date (UTC)');
  from.type=to.type='date';
  dates.hidden=true;
  days.onchange=()=>{dates.hidden=days.value!=='custom';if(!dates.hidden&&!to.value)to.value=new Date().toISOString().slice(0,10);};
  box.append(dates);
  const conn=field(box,'usage-connection','Connection','',['']);
  const tests=tick(box,'usage-tests','Include test calls',false),compare=tick(box,'usage-compare','Compare previous period',false);
  const auto=tick(box,'usage-auto','Refresh every 60 seconds',false);
  const note=feedback(box), result=element('div','','usage-output');
  let data, busy=false, timer, wakeAttempts=0, names={};
  const csv=action('Download CSV',()=>download('csv',usageCsv(data.by_tool||[]),'text/csv'));
  const json=action('Download JSON',()=>download('json',JSON.stringify(data,null,1),'application/json'));
  function download(ext,text,type) {
    const address=URL.createObjectURL(new Blob([text],{type}));
    const a=link('',address);
    a.download='github-mcp-usage.'+ext;
    document.body.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(address),1000);
  }
  const wake=action('Start runner',()=>review(box,'Start runner','Starts the runner to read usage. This can use Actions minutes.',async()=>{
    await api('wake',{});
    note.textContent='Runner starting. Checking for up to 3 minutes.';
    wake.hidden=true;wakeAttempts=12;
    const poll=async()=>{
      if(!root.isConnected||!wakeAttempts--)return;
      if(!(await load()))setTimeout(poll,15000);
    };
    setTimeout(poll,15000);
  }));
  wake.hidden=true;
  async function load() {
    if(busy||!root.isConnected)return false;
    data=null;csv.disabled=json.disabled=true;
    const q=usageQuery({days:days.value,from:from.value,to:to.value,tests:tests.checked,conn:conn.value,compare:compare.checked});
    if(!q){note.textContent='Enter at least one date, with start before end.';return false;}
    busy=true;note.textContent='Loading…';
    try {
      const d=await api('usage?'+q);
      if(!root.isConnected)return false;
      wake.hidden=!d.asleep;
      if(d.error||!d.enabled) {
        result.replaceChildren();note.textContent=d.asleep?'The runner is asleep.':d.error?'Usage unavailable.':'Usage rollups are off.';return false;
      }
      const selected=conn.value;
      conn.replaceChildren();
      for(const id of ['',...new Set([...(d.conn_ids||[]),...(selected?[selected]:[])])]) {
        const option=element('option',id||'All agents');option.value=id;conn.append(option);
      }
      conn.value=selected;
      const {cloudflare,...usage}=d;
      const clean=safeUsage(usage);
      result.innerHTML=usageView(clean,names);
      if(!d.range?.incomplete){data=clean;csv.disabled=json.disabled=false;}
      note.textContent=(d.range?.from?(d.range.from+' → '+d.range.to+' · '):'')+(d.days?.length||0)+' days with data'+(d.range?.clamped?' · capped at '+d.range.max_days+' days':'')+
        (d.missing?.length?' · '+d.missing.length+' missing':'')+(d.range?.comparison_incomplete?' · comparison incomplete':'');
      return true;
    } catch {note.textContent='Usage unavailable. Select Load usage to retry.';return false;}
    finally {busy=false;}
  }
  auto.onchange=()=>{
    clearInterval(timer);
    if(auto.checked)timer=setInterval(()=>{if(!root.isConnected)clearInterval(timer);else if(!document.hidden)load();},60000);
  };
  result.onclick=event=>{
    const tip=event.target.closest('[data-tip]'), target=result.querySelector('#uvtip');
    if(tip&&target)target.textContent=scrubEvent(tip.dataset.tip);
  };
  csv.disabled=json.disabled=true;
  box.append(action('Load usage',load),wake,csv,json);
  root.append(result);
  queueMicrotask(load);
  api('connection?list=1').then(({rows})=>{
    names=Object.fromEntries(rows.map(row=>[row.id,scrubEvent(row.profile?.label||'')]));
    if(data&&root.isConnected)result.innerHTML=usageView(data,names);
  }).catch(()=>{});
  return root;
}
