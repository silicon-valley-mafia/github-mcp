// Node 20+. UTC dates inclusive. The optional fourth argument replays a local
// JSON array of Actions run objects with a jobs array on each (no token needed).
import {readFile} from 'node:fs/promises';
const [from, to=from, repo=process.env.GITHUB_REPOSITORY, snapshot] = process.argv.slice(2);
const day = s => /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
if (!day(from) || !day(to) || from>to || !/^[\w.-]+\/[\w.-]+$/.test(repo))
  throw Error('Usage: node scripts/ci-minutes.mjs YYYY-MM-DD YYYY-MM-DD owner/repo [snapshot.json]');
const token = process.env.GITHUB_TOKEN;
if (!snapshot && !token) throw Error('Set GITHUB_TOKEN with Actions read access');

async function pages(path,key,query={}) {
  const rows=[];
  for(let page=1;;page++) {
    const url=new URL(`https://api.github.com/repos/${repo}/actions/${path}`);
    url.search=new URLSearchParams({...query,per_page:100,page});
    const res=await fetch(url,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(30000)});
    if(!res.ok) throw Error(`${path} page ${page}: HTTP ${res.status}`);
    const data=await res.json();
    if(key==='workflow_runs' && data.total_count>1000)
      throw Error('Actions search exceeds 1000 runs; use shorter ranges');
    rows.push(...data[key]);
    if(rows.length>=data.total_count) return rows;
    if(!data[key].length) throw Error('Incomplete Actions page');
  }
}
const runs=snapshot ? JSON.parse(await readFile(snapshot,'utf8'))
  : await pages('runs','workflow_runs',{created:`${from}T00:00:00Z..${to}T23:59:59Z`});
const groups=new Map(), seen=new Set();
const empty=()=>({runs:0,cancelled:0,linux:0,windows:0,mac:0,other:0,total:0});
const total=empty();
let unfinished=0, reversed=0, copied=0;
for(const run of runs) {
  const date=run.created_at.slice(0,10);
  if(date<from || date>to) continue;
  if(seen.has(run.id)) throw Error('Run list moved during pagination; retry');
  seen.add(run.id);
  const key=`${run.path.replace(/^\.github\/workflows\//,'')} | ${run.event}`;
  if(!groups.has(key)) groups.set(key,empty());
  const row=groups.get(key);
  row.runs++;
  if(run.conclusion==='cancelled') row.cancelled++;
  const jobs=snapshot ? run.jobs : await pages(`runs/${run.id}/jobs`,'jobs',{filter:'all'});
  const intervals=new Set();
  for(const job of jobs) {
    if(job.conclusion==='skipped') continue;
    const ms=Date.parse(job.completed_at)-Date.parse(job.started_at);
    if(!Number.isFinite(ms)) { unfinished++; continue; }
    if(ms<0) { reversed++; continue; }
    // Rerunning failed legs copies earlier successful jobs into the new attempt.
    const interval=JSON.stringify([job.name,job.started_at,job.completed_at]);
    if(run.run_attempt>1 && intervals.has(interval)) { copied++; continue; }
    intervals.add(interval);
    const labels=(job.labels||[]).join(' ') || job.name;
    const os=/macos|darwin/i.test(labels)?'mac':/windows/i.test(labels)?'windows':
      /ubuntu|linux/i.test(labels)?'linux':'other';
    row[os]+=ms;
    row.total+=ms;
  }
}
// Exact aggregate minutes:seconds, not per-job billing increments.
const clock=ms=>`${Math.floor(ms/60000)}:${String((ms/1000)%60).padStart(2,'0')}`;
const print=(key,r)=>console.log(`| ${key} | ${r.runs} | ${r.cancelled} | ${[r.linux,r.windows,r.mac,r.other,r.total].map(clock).join(' | ')} |`);
console.log('| Workflow | Event | Runs | Cancelled | Linux | Windows | macOS | Other | Total |');
console.log('|---|---|---:|---:|---:|---:|---:|---:|---:|');
for(const [key,row] of [...groups].sort(([a],[b])=>a.localeCompare(b))) {
  print(key,row);
  for(const field of Object.keys(total)) total[field]+=row[field];
}
print('Total | all',total);
console.error(`Excluded incomplete: ${unfinished}; reversed timestamps: ${reversed}; copied: ${copied}`);
