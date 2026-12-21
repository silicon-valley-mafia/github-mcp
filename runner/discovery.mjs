export async function catalog(send,id) {
  const tools=[], seen=new Set(), names=new Set();
  let cursor;
  for(let page=0;page<20;page++) {
    const req={jsonrpc:'2.0',id:page?`${id}-${page}`:id,method:'tools/list',params:cursor?{cursor}:{}};
    const r=await send(req);
    if (!r || r.error || r.result?.isError || r.id!==req.id || !Array.isArray(r.result?.tools)) throw Error('invalid tools/list response');
    for(const t of r.result.tools) {
      if(typeof t?.name!=='string'||!t.name||names.has(t.name)||tools.length>=512)throw Error('invalid tool list');
      names.add(t.name);tools.push(t);
    }
    cursor=r.result.nextCursor;
    if(cursor==null||cursor==='')return tools;
    if(typeof cursor!=='string'||seen.has(cursor))throw Error('invalid tools/list cursor');
    seen.add(cursor);
  }
  throw Error('tools/list page limit');
}

export function discovery({local,hosted,custom,state,now=Date.now}) {
  const backend=(send,id)=>({send,id,tools:null,retry:0,failures:0});
  const a=backend(local,'list'), b=hosted && backend(hosted,'rlist');
  let flight;
  async function load(x) {
    if(!x || x.retry>now())return;
    let timer;
    try {
      const tools=await Promise.race([catalog(x.send,x.id),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('catalog deadline')),3000);
      })]);
      if(!tools.length)throw Error('empty catalog');
      x.tools=tools;x.retry=now()+300000;x.failures=0;
    } catch {
      x.retry=hosted ? now()+Math.min(60000,1000*2**Math.min(x.failures,6)) : 0;
      x.failures++;
    } finally {clearTimeout(timer);}
  }
  function publish() {
    const list=(a.tools||[]).filter(t=>!custom.has(t.name));
    const have=new Set(list.map(t=>t.name));
    const extra=(b?.tools||[]).filter(t=>!have.has(t.name)&&!custom.has(t.name));
    state.remoteNames=new Set(extra.map(t=>t.name));
    if(b)state.remoteNote=b.failures?'hosted server unavailable':`ok: ${extra.length} hosted-only tools`;
    state.incomplete=!!(a.failures||b?.failures||!a.tools||(b&&!b.tools));
    const available=[...list,...extra];
    if (available.length + custom.size > 512) state.incomplete=true;
    state.officialTools=available.length ? available : null;
    return available;
  }
  function get() {
    // A cold caller shares the bounded wait. Warm calls never queue behind it.
    if(flight)return state.officialTools ? Promise.resolve(state.officialTools) : flight;
    if(state.officialTools && !a.tools && state.incomplete===undefined)return Promise.resolve(state.officialTools);
    if(state.officialTools && a.retry>now() && (!b||b.retry>now()))return Promise.resolve(state.officialTools);
    const available=state.officialTools;
    flight=Promise.all([load(a),load(b)]).then(publish).finally(()=>{flight=null;});
    return available ? Promise.resolve(available) : flight;
  }
  function refresh(localTools) {
    if(!a.tools && !state.officialTools && state.incomplete===undefined)return;
    if(!b && state.remoteNames.size) {
      const keep=state.officialTools.filter(t=>state.remoteNames.has(t.name));
      a.tools=localTools;publish();
      for(const t of keep)if(!state.officialTools.some(l=>l.name===t.name)){state.officialTools.push(t);state.remoteNames.add(t.name);}
      return;
    }
    a.tools=localTools;a.failures=0;a.retry=now()+300000;publish();
  }
  return {get,refresh,idle:()=>flight};
}
