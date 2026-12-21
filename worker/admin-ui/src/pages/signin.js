import {action,element,link} from '../ui/components.js';
import {api,card,feedback,field,loadPanel,review} from './more-ui.js';

export function timeBody(raw,session=false) {
  const minutes=Number(raw);
  if(!String(raw).trim() || !Number.isInteger(minutes) || minutes<(session?5:0) || minutes>(session?480:525600)) throw new Error('Invalid minutes');
  return session?{action:'length',minutes}:{minutes};
}

export function signinPage() {
  const root=element('div','','keys');
  loadPanel(root,'Admin access',async box=>{
    const state=await api('state');
    const mode=field(box,'login-mode','Login mode',state.mode_source==='page'?state.mode:'default',['both','either','default']);
    const current=element('p','Current: '+state.mode+' · '+state.mode_source);
    box.append(current,element('p','Both requires the passcode and master password. Either accepts one. Default uses ADMIN_LOGIN_MODE.'));
    const note=feedback(box);
    box.append(action('Review login mode',()=>{
      const body={mode:mode.value};
      if(body.mode==='both'&&!state.master_password_set){note.textContent='Configure the master password first.';return;}
      const weak=state.mode==='both'&&body.mode!=='both';
      review(box,'Login mode',`${state.mode} → ${body.mode}`+(weak?' · This can weaken login to one credential.':''),async()=>{
        const result=await api('mode',body);
        state.mode=result.mode;
        current.textContent='Current: '+result.mode;
        note.textContent='Login mode saved.';
      },{kind:'login.mode',before:state,after:body,risk:weak});
    }));
    const expiry=element('p','Auto-off: '+(state.expires_at||'no timer'));
    box.append(expiry);
    const mins=field(box,'timer-minutes','Auto-off in minutes (1–525600; 0 removes the timer)');
    function timer(body) {
      review(box,'Auto-off',body.minutes?`Turn off in ${body.minutes} minutes.`:'Keep admin enabled until disabled manually.',async()=>{
        const result=await api('timer',body);
        state.expires_at=result.expires_at;
        expiry.textContent='Auto-off: '+(result.expires_at||'no timer');
      },{kind:'timer',before:state,after:body,risk:!body.minutes});
    }
    box.append(action('Review timer',()=>{
      try {timer(timeBody(mins.value));} catch {note.textContent='Enter 0–525600 whole minutes.';}
    }),action('Remove timer',()=>timer({minutes:null})));
    const clients=card(box,'OAuth connections','Use Agents to review access and idle limits. The deployment controls OAUTH. No sign-in is started here.');
    for(const row of state.rows.filter(r=>r.oauth))clients.append(link((row.profile.label||row.id)+(row.profile.enabled?' · enabled':' · disabled'),'/admin/next/agents/'+encodeURIComponent(row.id)));
    clients.append(link('Manage agents','/admin/next/agents'));
  });
  loadPanel(root,'Admin sessions',async box=>{
    const session=await api('session');
    box.append(element('p','Current session ends '+new Date(session.exp).toISOString()));
    const length=field(box,'session-length','Session length in minutes (5–480)',session.minutes);
    const note=feedback(box);
    box.append(action('Review session length',()=>{
      let body;
      try {body=timeBody(length.value,true);} catch {note.textContent='Enter 5–480 whole minutes.';return;}
      review(box,'Session length',`${session.minutes} → ${body.minutes} minutes for future logins and renewals.`,async()=>{
        const result=await api('session',body);
        session.minutes=result.minutes;
        note.textContent='Session length saved.';
      });
    }),element('p','Use Session in the header to stay logged in, log out or end all sessions.'));
  });
  loadPanel(root,'GitHub App users',async box=>{
    const data=await api('tokens');
    for(const app of data.tokens.filter(t=>t.kind==='app')) {
      const group=card(box,app.name);
      const state=element('p');
      const users=element('div');
      const input=field(group,'client-'+app.name,'Client secret (blank removes it)');
      input.type='password';
      input.autocomplete='off';
      const show=action('Show secret',()=>{
        input.type=input.type==='password'?'text':'password';
        show.textContent=input.type==='password'?'Show secret':'Hide secret';
      });
      function change(body,detail) {
        review(group,app.name,detail,async()=>{
          const result=await api('tokens',body);
          render(result.tokens.find(t=>t.name===app.name));
        },{risk:true});
      }
      function render(t) {
        state.textContent=`Sign-in ${t.user_signin?'on':'off'} · ${t.client_secret?'automatic renewal configured':'no client secret'}`;
        users.replaceChildren(action(t.user_signin?'Disable user sign-in':'Enable user sign-in',()=>{
          change({action:'user_signin',name:t.name,on:!t.user_signin},t.user_signin?'Disable user sign-in.':'App commands may act as signed-in users.');
        }));
        for(const user of t.users||[])users.append(element('p',user.login+' · expires '+(user.expires||'never')),action('Remove '+user.login,()=>{
          change({action:'user_remove',name:t.name,login:user.login},'Stop acting as '+user.login+' until next sign-in.');
        }));
      }
      group.append(show,action('Review client secret',()=>{
        const client_secret=input.value;
        input.value='';input.type='password';show.textContent='Show secret';
        if(client_secret.trim()&&!/^[a-f0-9]{40}$/i.test(client_secret.trim())){state.textContent='Expected 40 hexadecimal characters.';return;}
        change({action:'app_secret',name:app.name,client_secret},client_secret.trim()?'Replace the renewal secret.':'Remove the renewal secret.');
      }),state,users);
      render(app);
    }
    box.append(link('Manage Apps and device sign-in','/admin/next/access/apps'));
  });
  return root;
}
