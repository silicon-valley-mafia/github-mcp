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
  if(op==='edits'){
    const {text,edits,eol,budget}=input;
    return {result:applyEdits(text,edits,eol,budget),left:budget.left};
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
  let out='',pos=0,left=cap;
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

// Each call owns a lazy thread. Reuse it across files, retire between
// calls and terminate on expiry even if V8 is still matching.
export function regexRunner(ms=budgetMs){
  const end=Date.now()+ms;
  let thread,idle,tail=Promise.resolve();
  function run(job){
    const task=tail.then(()=>new Promise((resolve,reject)=>{
      clearTimeout(idle);
      const remaining=end-Date.now();
      if(remaining<=0){thread?.terminate();thread=null;return reject(Error(regexTimeoutMessage(ms)))}
      const w=thread??=new Worker(new URL(import.meta.url),{workerData:'mcp-regex',execArgv:[],env:{}});
      const timer=setTimeout(()=>fail(Error(regexTimeoutMessage(ms))),remaining);
      function clear(){
        clearTimeout(timer);
        w.off('message',done);w.off('error',fail);w.off('exit',exit);
      }
      function fail(error){clear();thread=null;w.terminate();reject(error)}
      function exit(){fail(Error('Regex worker stopped'))}
      function done({value,error}){
        clear();
        idle=setTimeout(()=>{thread=null;w.terminate()},250);
        idle.unref();w.unref();
        if(error)reject(Error(error));else resolve(value);
      }
      w.on('message',done);w.on('error',fail);w.on('exit',exit);w.ref();
      try {w.postMessage(job)} catch(e){fail(e)}
    }));
    tail=task.catch(()=>{});
    return task;
  }
  return {
    test:(re,input)=>run({op:'test',re,input:String(input)}),
    lines:(re,input)=>run({op:'lines',re,input}),
    replace:(re,input,by)=>run({op:'replace',re,input:String(input),by:String(by),cap:replaceLimit()}),
    async edits(text,edits,eol,budget){
      const {result,left}=await run({op:'edits',input:{text,edits,eol,budget:{...budget,cap:replaceLimit()}}});
      budget.left=left;
      return result;
    }
  };
}
