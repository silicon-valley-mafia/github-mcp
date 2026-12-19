import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {PC,refusal,validRequest} from './pc-transport.mjs';
import {makeLineHandler} from './local-core.mjs';
import {collectInbox,inboxPendingReason} from './pc-inbox.mjs';

// One local exchange per call; never forward transport headers to the runner.
export function localCalls({serve,runnerKey,audit,connection_id,diag,tailLine}) {
  const handle=write=>makeLineHandler({serve,runnerKey,audit,conn:'pc:'+connection_id,write});
  return async request=>{
    const t0=Date.now(),line=JSON.stringify(request),method=request.method;
    let out;
    const write=value=>{out=value;};
    if(tailLine)await tailLine({handle,line,write,diag,method,t0});
    else {
      await handle(write)(line);
      diag('message',{method,outcome:out?.error?'error':'ok',ms:Date.now()-t0});
    }
    return out;
  };
}

export function connectPC({transport,execute,inbox,log=()=>{},heartbeatMs=PC.heartbeatMs,baseMs=1000,now=()=>performance.now()}) {
  const {connection_id,send}=transport,boot_id=randomUUID();
  const shutdown=new AbortController(),active=new Set(),recent=new Set();
  let generation=0,failures=0,current;
  const legacyVersions=new Set();
  let plainNext=false,legacy=false;
  async function version() {
    try {return await transport.workerVersion?.()||null;} catch {return null;}
  }
  async function rememberLegacy() {
    legacy=true;
    legacyVersions.add(await version());
    if(legacyVersions.size>32)legacyVersions.delete(legacyVersions.values().next().value);
  }
  const stopping=()=>shutdown.signal.aborted;
  const settle=async()=>{while(active.size)await Promise.allSettled([...active]);};
  async function session() {
    const identity=Object.freeze({v:PC.version,connection_id,boot_id,generation:++generation});
    const controller=new AbortController(),{signal}=controller;
    const offer=!!inbox && !plainNext && (!legacy || !legacyVersions.has(await version()));
    if(stopping())return;
    plainNext=false;
    let collectionTimer,collecting,disabled=false;
    const canCollect=()=>!disabled && !stopping() && !signal.aborted;
    function begin(exchange) {
      // The normal publisher may wait for its age threshold or drain multiple
      // batches. Poll only the local frontier while it works, never the Worker.
      async function waitForPublication(proof) {
        for(let i=0;i<60 && canCollect();i++) {
          await wait(1000,undefined,{signal});
          if(!canCollect() || inbox.inboxPublished(proof))return;
        }
      }
      async function tick() {
        if(!canCollect())return;
        try { await collectInbox(exchange,inbox,canCollect,waitForPublication); }
        catch(e) {
          if(e?.code==='PC_BAD_REQUEST') { disabled=true;await rememberLegacy(); }
          if(canCollect())log(`PC_INBOX_PENDING ${inboxPendingReason(e)}`);
        }
        if(canCollect())collectionTimer=setTimeout(()=>{collecting=tick();},15*60*1000);
      }
      collecting=tick();
    }
    async function stopCollection() {
      disabled=true; clearTimeout(collectionTimer);
      await collecting;
    }
    let channel;
    const post=(type,data)=>send(identity,type,data,signal);
    let live=false,timer,reason,beating=false,deadline=now()+PC.leaseMs;
    function drop(error) {
      if(signal.aborted)return;
      reason=error;controller.abort();clearInterval(timer);
    }
    async function beat() {
      if(beating||signal.aborted)return;
      beating=true;
      try {
        const start=now();
        if(start>=deadline)throw refusal('PC_OFFLINE');
        await post('heartbeat',{draining:stopping()});
        deadline=start+PC.leaseMs;failures=0;
      } catch(e) {drop(e);} finally {beating=false;}
    }
    async function answer({call_id,request}) {
      let code,response;
      if(stopping())code='PC_DRAINING';
      else if(!validRequest(request))code='PC_BAD_REQUEST';
      else if(active.size>=16)code='PC_BUSY';
      else {
        try {response=await execute(request);} catch { /* never expose the local exception */ }
        if(!response || response.id!==request.id)code='OUTCOME_UNKNOWN';
      }
      const payload=code?{call_id,code}:{call_id,response};
      if(channel) {
        // Never answer through a replacement session, even after a long call.
        if(!channel.reply(payload))log('OUTCOME_UNKNOWN');
        return;
      }
      if(signal.aborted || now()>=deadline) {log('OUTCOME_UNKNOWN');drop(refusal('PC_OFFLINE'));return;}
      try {await post('reply',payload);}
      catch(e) {log('OUTCOME_UNKNOWN');drop(e);}
    }
    function admit(msg) {
      if(recent.has(msg.call_id))throw refusal('PC_PROTOCOL');
      recent.add(msg.call_id);
      if(recent.size>4096)recent.delete(recent.values().next().value);
      const task=answer(msg).catch(e=>channel?channel.fail():drop(e));
      active.add(task);task.then(()=>active.delete(task));
    }
    if(transport.mode==='ws') {
      channel=transport.open(identity,{onCall:admit,onPong:()=>{failures=0;},...(offer?{onInboxReady:begin}:{})});
      current=async()=>{channel.drain();await settle();channel.finish();};
      const error=await channel.done;
      controller.abort();await stopCollection();
      current=null;
      await settle();
      if(offer && error?.code==='PC_BAD_REQUEST') { await rememberLegacy();plainNext=true;return; }
      if(!stopping())throw error;
      return;
    }
    async function drain() {
      if(!live)return;
      await beat();
      await settle();
      if(!signal.aborted)controller.abort(); // release any held poll
    }
    current=drain;
    try {
      let registration;
      try { registration=await post('register',offer?{capabilities:['v1.1']}:undefined); }
      catch(e) {
        if(offer && e?.code==='PC_BAD_REQUEST') { await rememberLegacy();plainNext=true;return; }
        throw e;
      }
      live=true;
      timer=setInterval(beat,heartbeatMs);
      if(offer && Array.isArray(registration?.capabilities) && registration.capabilities.length===1 &&
        registration.capabilities[0]==='v1.1')begin(post);
      if(stopping())await drain();
      while(!signal.aborted && !stopping()) {
        const msg=await post('poll');
        if(signal.aborted)break;
        if(now()>=deadline)throw refusal('PC_OFFLINE');
        if(msg.type==='idle')continue;
        admit(msg);
      }
    } catch(e) {if(!signal.aborted)drop(e);}
    finally {
      current=null;
      if(!stopping())controller.abort();
      await settle();clearInterval(timer);controller.abort();
      await stopCollection();
      if(stopping() && live && !reason) {
        try {await send(identity,'unregister');} catch {log('PC_OFFLINE');}
      }
    }
    if(reason)throw reason;
  }
  const done=(async()=>{
    while(!stopping()) {
      try {await session();}
      catch(e) {
        if(stopping())return;
        if(['PC_AUTH','PC_STALE','PC_PROTOCOL','PC_BAD_VERSION'].includes(e?.code))throw refusal(e.code);
        log('PC_OFFLINE');
        // An expired, unreplaced lease is not a retired boot. Start a fresh
        // session at N+1, never replay the operation that received the 503.
        if(e?.reregister && failures===0) { failures++;continue; }
        const ms=Math.min(30000,baseMs*2**Math.min(failures++,10));
        await wait(ms,undefined,{signal:shutdown.signal}).catch(()=>{});
      }
    }
  })();
  return {done,stop(){if(!stopping()){shutdown.abort();void current?.();}return done;}};
}
