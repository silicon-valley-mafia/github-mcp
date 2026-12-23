// Shared by the authenticated pages and the hosted writer. No journal or priority switch.
export const logFields={
  LOG_BATCH:['Batch writes',true,'Combine compatible files instead of publishing each write separately.'],
  LOG_FLUSH_SECONDS:['Flush interval (s)',60,'Send waiting records after this many seconds.',1,3600],
  LOG_BATCH_KB:['Max batch size (KB)',256,'Flush early at this size; a single record is never split.',1,16384],
  LOG_BATCH_FILES:['Max files per commit',100,'Include at most this many files, counting indexes and usage.',2,200],
  LOG_COALESCE_HEARTBEATS:['Coalesce heartbeats',true,'Keep one heartbeat per minute.'],
  LOG_SKIP_IDENTICAL:['Skip identical writes',true,'Skip unchanged tails and avoid empty commits.'],
  LOG_GROUP_KEEPER:['Group keeper writes',true,'Publish completed job logs together with their monthly index.'],
  LOG_SHUTDOWN_RETRIES:['Shutdown flush retries',20,'Retry failed deliveries this many times before exit.',1,100],
  LOG_SHUTDOWN_SECONDS:['Shutdown timeout (s)',20,'Limit final retries to this time within the process shutdown deadline.',1,60]
};
export const logKey='log_writes_v1';
export function logConfig(values={}){
  if(!values || typeof values!=='object' || Array.isArray(values) ||
    Object.keys(values).some(k=>!Object.hasOwn(logFields,k)))throw Error('Invalid log settings');
  const result={};
  for(const [key,[label,def,,lo,hi]] of Object.entries(logFields)){
    const v=Object.hasOwn(values,key)?values[key]:def;
    if(typeof def==='boolean'?typeof v!=='boolean':!Number.isInteger(v)||v<lo||v>hi)
      throw Error(label+(lo===undefined?' must be on or off':` must be a whole number from ${lo} to ${hi}`));
    result[key]=v;
  }
  return result;
}

// Served as a same-origin nonce-authorized script, not part of the compiled UI bundle.
export const cardScript=String.raw`
(()=>{
  const endpoint='/admin/api/log-writes';
  const el=(tag,text)=>{const n=document.createElement(tag);if(text)n.textContent=text;return n};
  async function mount(host){
    if(host.querySelector('#logWrites'))return;
    const box=el('section');box.id='logWrites';box.className='card';
    const live=el('p','Loading log settings…'),form=el('div'),message=el('p');
    message.setAttribute('role','status');
    box.append(el('h3','Log writes'),el('p','Disk journaling is always on. Critical, security and emergency events flush immediately.'),live,form,message);
    host.append(box);
    const inputs={},buttons=[];
    async function request(body){
      const r=await fetch(endpoint,body?{method:'POST',headers:{'content-type':'application/json','x-admin':'1','x-log-flush':body.action==='flush'?'1':'0'},body:JSON.stringify(body)}:{cache:'no-store'});
      const d=await r.json();
      if(!r.ok)throw Error(d.error||'Log settings unavailable');
      return d;
    }
    function show(d){
      live.textContent=d.live.length?d.live.map(x=>'Runner '+x.role+' · Batches: '+x.batches+' · Files per batch: '+x.files_per_batch.toFixed(2)+' · API calls saved: '+x.api_calls_saved+' · Last flush: '+(x.last_flush||'never')+' · Journal backlog: '+x.journal_pending).join(' / '):'No reporting runner online.';
    }
    function button(label,id,fn){
      const b=el('button',label);b.type='button';b.id=id;buttons.push(b);
      b.addEventListener('click',async()=>{
        buttons.forEach(x=>x.disabled=true);
        try{message.textContent='Working…';await fn()}
        catch(e){message.textContent=e.message}
        finally{buttons.forEach(x=>x.disabled=false)}
      });
      form.append(b,document.createTextNode(' '));
    }
    try{
      const d=await request();show(d);
      if(d.reset)message.textContent='Saved values were invalid; defaults shown. Review and save to repair.';
      for(const [key,[label,def,help,lo,hi]] of Object.entries(d.fields)){
        const row=el('p'),l=el('label',label+' '),input=el('input');
        input.name=key;input.id='lw-'+key;inputs[key]=input;
        const flag=typeof def==='boolean';
        if(flag){input.type='checkbox';input.checked=d.values[key]}
        else{input.type='number';input.min=lo;input.max=hi;input.required=true;input.value=d.values[key]}
        l.append(input);row.append(l,el('br'),el('small',help+' Default: '+(flag?(def?'on':'off'):def+' ('+lo+'–'+hi+')')));form.append(row);
      }
      const warning=el('p');warning.setAttribute('role','alert');form.append(warning);
      function warn(){
        const s=inputs.LOG_FLUSH_SECONDS.valueAsNumber;
        warning.textContent=(!inputs.LOG_BATCH.checked||s<10?'Warning: frequent writes can exhaust the GitHub request limit. ':'')+
          (s>600?'Warning: logs may stay on this machine for over ten minutes.':'');
      }
      form.addEventListener('input',warn);warn();
      button('Save log writes','lwSave',async()=>{
        const values={};
        for(const [key,i] of Object.entries(inputs)){
          if(!i.reportValidity()){message.textContent='Check the highlighted value.';return}
          values[key]=i.type==='checkbox'?i.checked:i.valueAsNumber;
        }
        await request({action:'save',values});
        message.textContent='Saved. Applies on the next runner pull.';
      });
      button('Refresh log numbers','lwRefresh',async()=>{show(await request());message.textContent='Updated.'});
      button('Flush now','lwFlush',async()=>{
        const r=await request({action:'flush'});show(r);message.textContent=r.message;
      });
    }catch(e){live.textContent=e.message}
  }
  function find(){
    const old=document.getElementById('logWritesHost');
    if(old){if(document.getElementById('app')?.style.display==='block')mount(old);return}
  }
  new MutationObserver(find).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['style']});
  find();
})();`;
