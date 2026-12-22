import {Worker,parentPort,workerData} from 'node:worker_threads';
import {expand,applyEdits,replaceLimit} from './text-edits.mjs';

export const REGEX_BUDGET_MS=20000;
let budgetMs=REGEX_BUDGET_MS;
export function setRegexBudget(ms=REGEX_BUDGET_MS){budgetMs=ms}
export function regexTimeoutMessage(ms) {
  return `the regular expression ran for more than ${ms / 1000} s, so the call was stopped (nested repeats such as ` +
    "(a+)+ or (.*)* can take practically forever on some lines); simplify the pattern - nothing was changed";
}

function execute({op,re,input,by,cap}){
  if(op==='filter')return input.map(p=>(!re.length || re.some(r=>r.test(p))) && !by.some(r=>r.test(p)));
  if(op==='edits'){
    const {text,edits,eol,budget}=input;
    return {result:applyEdits(text,edits,eol,budget),left:budget.left,cap:budget.cap};
  }
  if(op==='test')return re.test(input);
  if(op==='lines'){
    const out=[];
    for(let i=0;i<input.length;i++){
      re.lastIndex=0;
      const m=re.exec(input[i]);
      if(m)out.push({i,at:m.index,len:m[0].length});
    }
    return out;
  }
  // Stream matches instead of materializing all replacements before checking.
  const all=re.global?input.matchAll(re):[re.exec(input)];
  let out='',pos=0,left=cap+Buffer.byteLength(input);
  for(const m of all){
    if(!m)break;
    const prefix=input.slice(pos,m.index);
    left-=Buffer.byteLength(prefix);
    const replacement=expand(by,m,m.index,input,m.groups,left);
    left-=Buffer.byteLength(replacement);
    out+=prefix+replacement;
    pos=m.index+m[0].length;
  }
  const tail=input.slice(pos);
  if(Buffer.byteLength(tail)>left)throw Error('Regex replacement exceeds output limit');
  return out+tail;
}

if(workerData==='mcp-regex')parentPort.on('message',job=>{
  try {parentPort.postMessage({value:execute(job)})}
  catch(e){parentPort.postMessage({error:e.message})}
});

// FIFO leases. Count a terminating thread until it actually exits.
const idle=new Map(),waiting=[];
let live=0;
export const regexPoolStats=()=>({live,queued:waiting.length});
function nextWaiter(){
  while(waiting.length && waiting[0].end<=Date.now()){
    const expired=waiting.shift();
    clearTimeout(expired.timer);expired.reject(busy());
  }
  return waiting.shift();
}
function release(w){
  const next=nextWaiter();
  if(next)return next.resolve(w);
  idle.set(w,setTimeout(()=>{idle.delete(w);w.terminate()},250).unref());
  w.unref();
}
function busy(){
  return Object.assign(Error('QUEUE_TIMEOUT (retryable): regex pool busy; retry in 1 s. Nothing was changed.\n{"retry_after_s":1}'),
    {code:'QUEUE_TIMEOUT',retry_after_s:1}); // aggregator adds jitter via retryMeta
}
function acquire(end){
  return new Promise((resolve,reject)=>{
    if(Date.now()>=end)return reject(busy());
    const w=idle.keys().next().value;
    if(w){
      clearTimeout(idle.get(w));idle.delete(w);w.ref();return resolve(w);
    }
    if(live>=4){
      if(waiting.length>=64)return reject(busy());
      const entry={end,resolve:w=>{clearTimeout(timer);resolve(w)},reject};
      const timer=setTimeout(()=>{
        const i=waiting.indexOf(entry);
        if(i>=0){waiting.splice(i,1);reject(busy())}
      },end-Date.now());
      entry.timer=timer;
      waiting.push(entry);
      return;
    }
    const worker=new Worker(new URL(import.meta.url),{workerData:'mcp-regex',execArgv:[],env:{}});
    live++;
    worker.once('exit',()=>{
      live--;
      clearTimeout(idle.get(worker));idle.delete(worker);
      const next=nextWaiter();
      if(next){clearTimeout(next.timer);acquire(next.end).then(next.resolve,next.reject)}
    });
    resolve(worker);
  });
}
export function regexRunner(ms=budgetMs){
  const end=Date.now()+ms;
  let tail=Promise.resolve();
  function run(job){
    const task=tail.then(async()=>{
      const w=await acquire(end);
      return new Promise((resolve,reject)=>{
      const remaining=end-Date.now();
      if(remaining<=0){release(w);return reject(busy())}
      const timer=setTimeout(()=>fail(Error(regexTimeoutMessage(ms))),remaining);
      function clear(){
        clearTimeout(timer);
        w.off('message',done);w.off('error',fail);w.off('exit',exit);
      }
      function fail(error){clear();w.terminate();reject(error)}
      function exit(){fail(Error('Regex worker stopped'))}
      function done({value,error}){
        clear();
        release(w);
        if(error)reject(Error(error));else resolve(value);
      }
      w.on('message',done);w.on('error',fail);w.on('exit',exit);w.ref();
      try {w.postMessage(job)} catch(e){fail(e)}
      });
    });
    tail=task.catch(()=>{});
    return task;
  }
  return {
    filter:(input,re,by)=>run({op:'filter',input,re,by}),
    test:(re,input)=>run({op:'test',re,input:String(input)}),
    lines:(re,input)=>run({op:'lines',re,input}),
    replace:(re,input,by)=>run({op:'replace',re,input:String(input),by:String(by),cap:replaceLimit()}),
    async edits(text,edits,eol,budget){
      const {result,left,cap}=await run({op:'edits',input:{text,edits,eol,budget}});
      budget.left=left;
      budget.cap=cap;
      return result;
    }
  };
}
