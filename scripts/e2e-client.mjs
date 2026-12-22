// Loaded only by the E2E jobs. Counters contain fixed labels, never request data.
import fs from 'node:fs';
import {createInterface} from 'node:readline';
import {format} from 'node:util';
import {auditRun,harness,totals} from './e2e-lane.mjs';
import {sideDns} from './e2e-side-dns.mjs';

const env=process.env;
const ledger=env.E2E_LEDGER;
const record=(label,name,reason)=>fs.appendFileSync(ledger,
  (name?label+':'+name:label)+'\n'+(reason?'reason:'+reason+'\n':''),{mode:0o600});
const sensitive=[env.E2E_TUNNEL_KEY,env.RUNNER_KEY,env.MCP_KEY,env.ADMIN_MASTER_PASSWORD,env.WORKER_URL,
  env.WORKER_URL?.split('/')[2],
  ...(env.MCP_KEY||'').split(/[,\s]+/)].filter(Boolean);
function scrub(text){
  for(const s of sensitive) text=text.replaceAll(s,'[redacted]');
  return text.replace(/https?:\/\/[^\s"'<>\\]+|[\w.-]+\.(?:workers\.dev|trycloudflare\.com)|(?:github_pat_|gh[pousr]_|gma\.)[\w.-]+|Bearer\s+[\w.-]+/gi,'[redacted]');
}
const command=process.argv[2];
if(command==='report'){
  const lines=fs.existsSync(ledger)?fs.readFileSync(ledger,'utf8').trim().split('\n'):[];
  try {await auditRun(env,lines,fetch)}
  catch {console.error('E2E run audit not confirmed');process.exitCode=1}
  const result=totals(lines,Number(env.E2E_WORKER_BUDGET||150));
  console.log(result.text);
  if(env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY,result.text+'\n');
  if(result.over || !lines.length) process.exitCode=1;
}else if(command==='scrub'){
  process.stdout.write(scrub(fs.readFileSync(0,'utf8')));
}else{
  // stderr is an Actions command channel even when smoke uses stdout for IPC.
  const route=harness(env,globalThis.fetch,record,value=>{
    if(env.GITHUB_ACTIONS==='true')process.stderr.write(`::add-mask::${value}\n`);
  },{sideDns:sideDns(globalThis.fetch),note:message=>process.stderr.write(`E2E ${message}\n`)});
  if(command==='smoke'){
    // One long-lived client: share discovery across shell command substitutions.
    for await(const line of createInterface({input:process.stdin})){
      if(line==='stop')break;
      try{
        const reply=await route(env.WORKER_URL.replace(/\/+$/,'')+'/mcp',{
          method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',
            'mcp-protocol-version':'2025-06-18','x-mcp-test':'1',
            authorization:`Bearer ${env.MCP_KEY.trim().split(/[\s,]+/)[0]}`},
          body:fs.readFileSync('req.json','utf8'),signal:AbortSignal.timeout(150000)});
        fs.writeFileSync('resp.raw',await reply.text());
        console.log(reply.status);
      }catch{
        fs.writeFileSync('resp.raw','{"error":{"message":"Request failed; outcome unknown"}}');
        console.log('000');
      }
    }
  }else{
    globalThis.fetch=route;
    for(const level of ['log','warn','error']){
      const output=console[level];
      console[level]=(...args)=>output(scrub(format(...args)));
    }
    // Sanitize at the output boundary, not inside tool replies being tested.
    process.on('exit',()=>{
      const name=process.argv[1]?.split(/[\\/]/).pop().match(/^e2e-(\w+)\.mjs$/)?.[1];
      if(name==='oauth' && env.GITHUB_STEP_SUMMARY && fs.existsSync(env.GITHUB_STEP_SUMMARY))
        fs.writeFileSync(env.GITHUB_STEP_SUMMARY,scrub(fs.readFileSync(env.GITHUB_STEP_SUMMARY,'utf8')));
      for(const ext of ['json','md']){
        const path=`e2e/${name}-result.${ext}`;
        if(name && fs.existsSync(path))fs.writeFileSync(path,scrub(fs.readFileSync(path,'utf8')));
      }
    });
  }
}
