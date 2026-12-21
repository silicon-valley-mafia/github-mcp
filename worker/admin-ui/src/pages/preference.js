import {action,agentSheet,element} from '../ui/components.js';
import {request} from '../core/api.js';

export function preferencePage(choice) {
  const current=document.body.dataset.ui || 'classic';
  const sheet=agentSheet('Review and save');
  const cancel=action('Cancel',()=>sheet.close());
  const save=action('Save default',async()=>{
    save.disabled=cancel.disabled=true;
    sheet.oncancel=event=>event.preventDefault();
    try {
      const answer=await request('/admin/next-data/settings',{ADMIN_UI:choice});
      if(!answer.ok)throw Error();
      location.assign(choice==='new'?location.pathname:'/admin/classic');
    } catch {
      sheet.append(element('p','Save unconfirmed. Reload to check the default.'));
      cancel.disabled=false;
      sheet.oncancel=null;
    }
  });
  sheet.append(element('p',`Default admin page: ${current} → ${choice}. This affects all admin bookmarks. No restart or new login.`),cancel,save);
  cancel.focus();
}
