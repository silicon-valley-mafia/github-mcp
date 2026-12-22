import {element} from './components.js';

export function appInventory(rate){
  const section=element('section','','card');
  section.append(element('h3','GitHub identities and hourly limits'));
  if(!rate?.identities?.length){
    section.append(element('p','No live runner rate report. Saved Apps and approvals are still shown.'));
    return section;
  }
  const roles={app:'Reserve App',extra_app:'Extra App',connect_app_installation:'Connect App',app_user:'App user',app_jwt:'App JWT',pat:'PAT'};
  const amount=x=>`${x.remaining??'—'} left / ${x.limit??'—'} per hour · ${x.used_this_hour??'—'} used · ${x.runner_calls_last_hour??'—'} runner calls in 60 min`;
  section.append(element('p',rate.cached?'Last reported Apps · no live rate samples':'Known totals · '+amount(rate.totals)),
    element('p','A dash means not observed. Shared accounts count once in known totals.'));
  for(const x of rate.identities){
    const item=element('article');
    const role=x.full_app?'Full App':roles[x.kind];
    item.append(element('h4',[role,x.app_name||x.name,x.app_id&&'App ID '+x.app_id].filter(Boolean).join(' · ')),
      element('p',[x.account||'Account not reported',x.installation_id&&'Installation '+x.installation_id,x.state].filter(Boolean).join(' · ')),
      element('p',amount(x)+(x.reset_at?` · Reset ${x.reset_at} (${x.minutes_to_reset??'—'} min)`:'')));
    if(x.app_id)item.append(element('p','Permissions: '+(Object.entries(x.permissions||{}).map(([k,v])=>`${k}: ${v}`).join(', ')||'not reported')));
    section.append(item);
  }
  return section;
}
