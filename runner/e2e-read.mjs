import {createHash,timingSafeEqual} from 'node:crypto';
import {effectOf} from '../worker/src/profiles.js';

// This predicate is an enforcement point at runner ingress. The client also
// uses it to avoid sending requests that the runner would reject.
export function e2eRead(msg) {
  const {name,arguments:args={}}=msg?.params || {};
  if(msg?.method!=='tools/call' || !Number.isSafeInteger(msg.id) ||
     typeof name!=='string' || !/^[a-z][a-z0-9_]{0,79}$/.test(name) ||
     !args || typeof args!=='object' || Array.isArray(args)) return false;
  // Never delegate wrappers, session operations, identity selection or
  // previews of mutations. Those belong on the Worker even in tunnel mode.
  if(['github','github_tools','github_call','full_app','actions_cleanup','fetch_url','wake_runner'].includes(name) ||
     name.startsWith('git_') || ['token','signed','dry_run','idempotency_key'].some(k=>Object.hasOwn(args,k)))return false;
  try {return effectOf(name,args)==='read'} catch {return false}
}

const digest=value=>createHash('sha256').update(value).digest();
export function withE2eReads(next,{key,runnerKey,runId,hasTool,exclusive=false,blocked=()=>false}) {
  const enabled=!!key && !!runnerKey && key!==runnerKey && /^\d{1,20}$/.test(runId);
  const expected=digest(key||'');
  return async (req,res)=>{
    const supplied=req.headers['x-e2e-tunnel-key'];
    if(!exclusive && supplied===undefined)return next(req,res);
    const send=(status,body)=>{
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    if(!enabled || typeof supplied!=='string' || !timingSafeEqual(expected,digest(supplied)) ||
       (exclusive && (req.headers.authorization!==undefined || req.headers['x-mcp-key']!==undefined)))
      return send(401,{error:'Unauthorized'});
    const refuse=()=>send(403,{error:'E2E tunnel permits marked read-only tool calls only'});
    if(blocked() || req.headers['x-mcp-test']!=='1' || req.headers['x-runner-key']!==undefined)return refuse();
    // Minimal readiness proof, never the administrative status payload.
    if(req.url==='/status' && req.method==='GET')return send(200,{run_id:String(runId)});
    if(req.url!=='/mcp' || req.method!=='POST')return refuse();
    const parts=[];
    let size=0;
    for await(const part of req.iterator?.({destroyOnReturn:false})??req){
      size+=Buffer.byteLength(part);
      if(size>2*1024*1024){req.resume?.();return send(413,{error:'E2E read too large'})}
      parts.push(Buffer.from(part));
    }
    let msg;
    try {msg=JSON.parse(Buffer.concat(parts).toString())} catch {return refuse()}
    if(blocked() || !e2eRead(msg) || hasTool?.(msg.params.name)!==true)return refuse();
    // Rebuild only the authorized RPC. No caller-supplied policy, unwrap,
    // workflow, task, audit, token or code-guard header survives. The normal
    // internal handler still runs memory, queue and tool-level checks.
    const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',id:msg.id,method:'tools/call',
      params:{name:msg.params.name,arguments:msg.params.arguments||{}}}));
    return next({method:'POST',url:'/mcp',headers:{
      'content-type':'application/json','content-length':String(body.length),
      'mcp-protocol-version':'2025-06-18',accept:'application/json, text/event-stream',
      'x-runner-key':runnerKey,'x-mcp-test':'1','x-mcp-read-only':'1',
      'x-mcp-tokens':'-','x-mcp-conn':'e2e-read'
    },async *[Symbol.asyncIterator](){yield body}},res);
  };
}
