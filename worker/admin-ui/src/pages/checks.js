import {action,element,link} from '../ui/components.js';
import {api,card,feedback,review} from './more-ui.js';

export const checkBody = suite => ({suite});
export function checkStatus(last) {
  if (!last) return 'Not run yet.';
  if (last.error) return 'Could not read the last result.';
  if (last.status !== 'completed') return last.status === 'queued' ? 'Waiting for a runner.' : 'In progress.';
  return ({success:'Passed.',failure:'Failed. Open the run for details.',cancelled:'Cancelled.',skipped:'Skipped.',timed_out:'Timed out.'})[last.conclusion] || 'Result unavailable.';
}
export function checksPage() {
  const root=element('div');
  const box=card(root,'Health checks','Running checks starts the existing GitHub workflows. A suite may be started once every 10 minutes.');
  const note=feedback(box), rows=element('div');
  let suites=[], busy=false;
  async function load() {
    if (busy) return;
    busy=true;
    try {
      suites=(await api('tests')).suites;
      if(!root.isConnected)return;
      rows.replaceChildren();
      for (const suite of suites) {
        const item=card(rows,suite.name, checkStatus(suite.last));
        if (suite.last?.created_at) item.append(element('p',suite.last.created_at));
        if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+$/.test(suite.last?.url||'')) item.append(link('Open '+suite.name+' run',suite.last.url));
        if(suite.started_here)item.append(element('p','Last started here: '+suite.started_here));
        item.append(action('Run '+suite.name,()=>start([suite])));
      }
      if(!suites.length)note.textContent='No checks reported.';
    } catch {note.textContent='Could not load checks. Select Refresh checks to retry.';}
    finally {busy=false;}
  }
  function start(selected) {
    if(busy||!selected.length)return;
    review(box,selected.length===1?'Run '+selected[0].name:'Run all checks',selected.map(s=>s.name).join(', '),async()=>{
      busy=true;
      const outcomes=[];
      try {
        for(const suite of selected) {
          if(!root.isConnected)break;
          try {
            if(!(await api('tests',checkBody(suite.id))).ok)throw new Error();
            outcomes.push(suite.name+': started');
          } catch(e){outcomes.push(suite.name+(e.message==='429'?': cooldown active':': start not confirmed'));}
        }
        note.textContent=outcomes.join(' · ');
      } finally {busy=false;}
    });
  }
  box.append(action('Run all',()=>start(suites)),action('Refresh checks',load),rows);
  load();
  return root;
}
