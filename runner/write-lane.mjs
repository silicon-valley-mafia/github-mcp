// Only content creation spends burst credit. Git object creation, uploads,
// edits and deletes still take a slot. Strict mode covers every write.
function content(url,method) {
  const path=new URL(url,'https://api.github.com').pathname.replace(/\/+$/,'');
  if(method==='PUT')return /^\/repos\/[^/]+\/[^/]+\/contents\//i.test(path);
  if(method!=='POST')return false;
  if(/^\/(?:user\/repos|orgs\/[^/]+\/repos|repos\/[^/]+\/[^/]+\/(?:forks|generate))$/i.test(path))return true;
  if(/\/reactions$/i.test(path))return true;
  return /^\/(?:graphql|gists)$/i.test(path) ||
    /^\/gists\/[^/]+\/comments$/i.test(path) ||
    /^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls|releases|milestones|discussions|deployments|check-runs|commits\/[^/]+\/comments|issues\/\d+\/comments|pulls\/\d+\/(?:reviews|comments|comments\/\d+\/replies)|discussions\/\d+\/comments)$/i.test(path);
}

const MARGIN=250;
function refusal(ms=1000) {
  const retry=Math.max(1,Math.ceil(ms/1000));
  return Object.assign(Error(`QUEUE_TIMEOUT (retryable): write not dispatched before deadline. Verify prior steps before retrying.\n${JSON.stringify({retry_after_s:retry})}`),
    {code:'QUEUE_TIMEOUT',retry_after_s:retry});
}

export function writeLane(now,timers) {
  let active=0,credit=20,at=now(),next=0,strictUntil=0,timer;
  const queue=[];
  function pump(){
    timers.clearTimeout(timer);
    const t=now(),strict=t<strictUntil;
    credit=Math.min(20,credit+Math.max(0,t-at)/1000);
    at=t;
    let wake=Infinity;
    for(let i=0;i<queue.length;){
      const job=queue[i];
      const ready=strict?Math.min(next,strictUntil):job.content&&credit<1?t+Math.ceil((1-credit)*1000):t;
      const end=job.until-MARGIN;
      const failed=Math.max(t,ready)>=end || job.signals.some(s=>s.aborted);
      if(!failed && (active>=(strict?1:6) || ready>t)){
        wake=Math.min(wake,end,ready>t?ready:Infinity,strict?strictUntil:Infinity);
        i++;
        continue;
      }
      queue.splice(i,1);
      for(const s of job.signals)s.removeEventListener('abort',pump);
      if(failed){job.reject(refusal(ready-t));continue}
      active++;
      if(strict)next=t+1000;
      if(job.content)credit=Math.max(0,credit-1);
      job.resolve();
    }
    if(wake<Infinity)timer=timers.setTimeout(pump,Math.max(1,wake-t));
  }
  return {
    acquire(url,method,until,...signals){
      return new Promise((resolve,reject)=>{
        if(queue.length>=500)return reject(refusal());
        const job={content:content(url,method),until,signals:signals.filter(Boolean),resolve,reject};
        queue.push(job);
        for(const s of job.signals)s.addEventListener('abort',pump,{once:true});
        pump();
      });
    },
    check(until,...signals){
      if(now()+MARGIN>=until || signals.some(s=>s?.aborted))throw refusal();
    },
    release(){active--;pump()},
    limit(until){
      const ceiling=now()+3_600_000;
      next=Math.max(next,Number.isFinite(until)?Math.min(until,ceiling):ceiling);
      strictUntil=next+300000;
      pump();
    },
    idle(){return !active&&!queue.length&&now()>=strictUntil&&now()-at>=20000}
  };
}
