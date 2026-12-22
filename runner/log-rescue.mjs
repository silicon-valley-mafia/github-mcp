import {randomUUID} from 'node:crypto';
export function logRescue(env,fetchImpl=fetch){
  const claim=randomUUID();
  const role=env.RUNNER_ROLE==='b'?'b':'a';
  async function send(op,body={}){
    const r=await fetchImpl(env.WORKER_URL.replace(/\/+$/,'')+'/runner/log-rescue',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(3000),
      headers:{'content-type':'application/json','x-runner-key':env.RUNNER_KEY},
      body:JSON.stringify({op,role,claim,...body})
    });
    if(r.status===503 && (op==='save'||op==='register')){
      const {retry_marker}=await r.json();
      if(retry_marker)return {retry_marker};
    }
    if(!r.ok)throw Error('Journal transfer unavailable');
    return r.json();
  }
  let running;
  async function restore(writer){
    for(let i=0;i<8;i++){
      const {key,rows}=await send('read');
      if(!key || !await writer.replay(rows,(bad,ids)=>send('rejected',{count:bad.length,ids})))return;
      await send('ack',{key});
    }
  }
  return {
    alert:()=>send('alert'),
    quarantine:(count,ids)=>send('quarantine',{count,ids}),
    recover:writer=>running??=restore(writer).finally(()=>{running=null}),
    async stop(writer,drain,ms){
      let timer;
      try{
        await Promise.race([drain,new Promise(r=>{timer=setTimeout(r,Math.max(1,ms-Math.min(ms/2,3500)))})]);
        if(writer.metrics().journal_pending){
          const snapshot=writer.snapshot();
          let reply=await send('save',snapshot);
          for(const delay of [100,250,500]){
            if(!reply.retry_marker)return;
            await new Promise(resolve=>setTimeout(resolve,delay));
            const key=reply.retry_marker;
            try{reply=await send('register',{key,count:snapshot.count,oldest:snapshot.oldest})}
            catch{reply={retry_marker:key}}
          }
          if(reply.retry_marker)throw Error('Journal registration failed; local journal retained');
        }
      }finally{clearTimeout(timer)}
    }
  };
}
