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
    if(!r.ok)throw Error('Journal transfer unavailable');
    return r.json();
  }
  let running;
  async function restore(writer){
    for(let i=0;i<8;i++){
      const {key,rows}=await send('read');
      if(!key || !await writer.replay(rows,bad=>send('rejected',{count:bad.length})))return;
      await send('ack',{key});
    }
  }
  return {
    alert:()=>send('alert'),
    recover:writer=>running??=restore(writer).finally(()=>{running=null}),
    async stop(writer,drain,ms){
      let timer;
      try{
        await Promise.race([drain,new Promise(r=>{timer=setTimeout(r,Math.max(1,ms-Math.min(ms/2,3500)))})]);
        if(writer.metrics().journal_pending)await send('save',writer.snapshot());
      }finally{clearTimeout(timer)}
    }
  };
}
