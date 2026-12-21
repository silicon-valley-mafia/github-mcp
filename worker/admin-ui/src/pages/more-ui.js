import {action,agentSheet,element} from '../ui/components.js';
import {request} from '../core/api.js';
import {assessChange} from '../../../src/assess-change.js';

export const api = (path,body) => request('/admin/api/'+path,body);
export function card(host,title,help) {
  const box=element('section','','card');
  box.append(element('h3',title));
  if(help) box.append(element('p',help));
  host.append(box);
  return box;
}
export function field(box,name,title,value='',options) {
  const label=element('label',title);
  const node=element(options?'select':'input');
  node.name=name;
  for(const item of options||[]) {
    const option=element('option',item||'Use default');
    option.value=item;
    node.append(option);
  }
  node.value=value;
  label.append(node);
  box.append(label);
  return node;
}
export function tick(box,name,title,checked) {
  const label=element('label','','tick');
  const input=element('input');
  input.type='checkbox';
  input.checked=!!checked;
  input.name=name;
  label.append(input,title);
  box.append(label);
  return input;
}
export function feedback(box) {
  const note=element('p');
  note.setAttribute('role','status');
  box.append(note);
  return note;
}
export function review(owner,title,detail,save,{kind='server.settings',before={},after={},risk=false}={}) {
  const sheet=agentSheet('Review and save');
  const assessment=assessChange(kind,before,after);
  if(risk||assessment.level==='danger') sheet.classList.add('agent-risk');
  sheet.append(element('h3',title),element('p',detail,'key-diff'));
  for(const item of assessment.items) sheet.append(element('p',item.text,'banner'));
  const cancel=action('Cancel review',()=>sheet.close());
  const apply=action('Apply change',async()=>{
    if(!owner.isConnected || apply.disabled) return sheet.close();
    cancel.disabled=apply.disabled=true;
    sheet.oncancel=event=>event.preventDefault();
    try { await save(); sheet.close(); }
    catch(error) {
      sheet.append(element('p',error.message==='409'?'Conflict. Reload and review again.':
        ['400','403','404'].includes(error.message)?'Request refused. Check the selection and values.':
        'Outcome unconfirmed. Refresh before repeating.','banner'));
      cancel.disabled=false;
      sheet.oncancel=null;
      cancel.focus();
    }
  },risk?'danger':'');
  sheet.append(cancel,apply);
  cancel.focus();
}
export function loadPanel(host,title,load) {
  const box=card(host,title);
  async function retry() {
    box.replaceChildren(element('h3',title),element('p','Loading…','skeleton'));
    try {
      const content=element('div');
      await load(content);
      box.replaceChildren(element('h3',title),content);
    } catch {
      box.replaceChildren(element('h3',title),element('p','Unavailable.'),action('Retry '+title,retry));
    }
  }
  retry();
}
