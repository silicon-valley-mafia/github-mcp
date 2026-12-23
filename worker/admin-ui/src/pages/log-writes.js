// Server-section component. The shell supplies the same helpers as other pages.
export function logWrites(root,{element,action,request}){
  const box=element('section','','card'),status=element('p'),live=element('p'),warning=element('p');
  box.id='logWrites';
  status.setAttribute('role','status');
  warning.setAttribute('role','alert');
  box.append(element('h3','Log writes'),element('p','Disk journaling is always on. Critical, security and emergency events flush immediately.'),live,warning,status);
  root.append(box);
  const path='/admin/api/log-writes',inputs={},buttons=[];
  function show(d){
    live.textContent=d.live.map(x=>'Runner '+x.role+' · Batches: '+x.batches+' · Files per batch: '+x.files_per_batch.toFixed(2)+' · API calls saved: '+x.api_calls_saved+' · Last flush: '+(x.last_flush||'never')+' · Journal backlog: '+x.journal_pending).join(' / ')||'No reporting runner online.';
  }
  function button(id,label,fn){
    const b=action(label,async()=>{
      buttons.forEach(x=>x.disabled=true);
      try{status.textContent='Working…';await fn()}
      catch{status.textContent='Check your session and refresh before retrying.'}
      finally{buttons.forEach(x=>x.disabled=false)}
    });
    b.id=id;buttons.push(b);box.append(b);
  }
  function warn(){
    const s=inputs.LOG_FLUSH_SECONDS.valueAsNumber;
    warning.textContent=(!inputs.LOG_BATCH.checked||s<10?'Warning: frequent writes can exhaust the GitHub request limit. ':'')+
      (s>600?'Warning: logs may stay on this machine for over ten minutes.':'');
  }
  request(path).then(d=>{
    show(d);
    if(d.reset)status.textContent="Saved values were invalid; defaults shown. Review and save to repair.";
    for(const [key,[title,def,help,lo,hi]] of Object.entries(d.fields)){
      const flag=typeof def==='boolean',label=element('label','',flag?'tick':''),i=element('input');
      i.name=key;i.id='lw-'+key;inputs[key]=i;
      if(flag){i.type='checkbox';i.checked=d.values[key];label.append(i,title)}
      else{i.type='number';i.min=lo;i.max=hi;i.required=true;i.value=d.values[key];label.append(title,i)}
      box.append(label,element('p',help+' Default: '+(flag?(def?'on':'off'):def+' ('+lo+'–'+hi+')')));
    }
    box.addEventListener('input',warn);warn();
    button('lwSave','Save log writes',async()=>{
      const values={};
      for(const [key,i] of Object.entries(inputs)){
        if(!i.reportValidity()){status.textContent='Check the highlighted value.';return}
        values[key]=i.type==='checkbox'?i.checked:i.valueAsNumber;
      }
      await request(path,{action:'save',values});
      status.textContent='Saved. Applies on the next runner pull.';
    });
    button('lwRefresh','Refresh log numbers',async()=>{show(await request(path));status.textContent='Updated.'});
    button('lwFlush','Flush now',async()=>{
      const d=await request(path,{action:'flush'},(url,opts)=>fetch(url,{...opts,headers:{...opts.headers,'x-log-flush':'1'}}));
      show(d);status.textContent=d.message;
    });
  }).catch(()=>{status.textContent='Log settings unavailable. Reload to retry.'});
}
