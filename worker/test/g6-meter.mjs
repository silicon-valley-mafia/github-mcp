import {AsyncLocalStorage,createHook} from 'node:async_hooks';
import {appendFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

// A process delta across await would bill the other 199 calls to every waiter.
// Charge just synchronous execution slices, including the first slice (which
// precedes the first async hook). Suspend attribution across fixture boundaries.
export function meter() {
  const context=new AsyncLocalStorage();
  const usage=process.platform==='linux' && process.threadCpuUsage || process.cpuUsage;
  const clock=()=>{const {user,system}=usage();return user+system};
  let active, since;
  function switchTo(row) {
    if(active || row) {
      const now=clock();
      if(active) {active.cpuUs+=now-since;active.slices++}
      since=now;
    }
    active=row;
  }
  const stack=[];
  const hook=createHook({
    before(){stack.push(active);switchTo(context.getStore())},
    after(){switchTo(stack.pop())}
  });
  function run(row,fn) {
    const previous=active;
    switchTo(row);
    try {return context.run(row,fn)}
    finally {switchTo(previous)}
  }
  return {
    source:usage===process.cpuUsage?'process.cpuUsage':'process.threadCpuUsage',
    enable:()=>hook.enable(),
    disable(){hook.disable();context.disable()},
    worker:run,
    outside:fn=>run(undefined,fn),
    current:()=>context.getStore()
  };
}

export function aggregate(rows) {
  const summary={};
  for(const field of ['cpuUs','kvReads','kvWrites','doRequests','queueMs','elapsedMs']) {
    const sorted=rows.map(r=>r[field]).sort((a,b)=>a-b);
    const pct=p=>sorted[Math.ceil(p*sorted.length)-1];
    summary[field]={p50:pct(.50),p95:pct(.95),max:pct(1),total:sorted.reduce((a,b)=>a+b,0)};
  }
  return summary;
}

export function publish(report) {
  const {summary,counts,limits,violations}=report;
  const json=JSON.stringify(report);
  const file=process.env.G6_REPORT_PATH || join(process.env.RUNNER_TEMP || tmpdir(),`g6-evidence-${process.pid}.json`);
  writeFileSync(file,json+'\n');
  const markdown=[
    '### G6 — 200 cold calls through the Worker and runner queue',
    '',
    `${counts.polls} polls before registration · ${counts.dispatches} dispatch · peak waiting ${counts.peakWaiting} · ${counts.completed} initial completions · ${counts.refused} retryable refusals · ${counts.retryCompleted}/${counts.retried} retries completed after drain · **${counts.finalCompleted}/200 completed, ${counts.lost} lost / ${counts.duplicated} duplicated**`,
    '',
    `Node CPU proxy: ${report.cpuSource} deltas in request-owned synchronous slices, not Cloudflare CPU. Shared storage work is charged to its initiating call. Queue wait excludes wake and service; refusals measure time to rejection. Nearest-rank percentiles across all 200 calls. CPU in µs; elapsed and queue waits in ms. A zero CPU delta can reflect clock granularity.`,
    '',
    '| Per call | p50 | p95 | Max | Budget p50 / p95 / max |',
    '|---|---:|---:|---:|---|',
    ...Object.entries(summary).map(([field,s])=>`| ${field} | ${s.p50} | ${s.p95} | ${s.max} | ${limits[field]?.join(' / ') ?? 'report only'} |`),
    '',
    `Totals including retries: ${report.totals.kvReads} KV reads, ${report.totals.kvWrites} KV writes, ${report.totals.doRequests} DO requests. Percentiles cover the initial burst only. Timing on ${report.platform}: ${limits.cpuUs?'gross guard at 5× hosted CPU or 3× hosted wall time (Ubuntu Node 20, job 157411553620)':'report only'}.`,
    '',
    violations.length?`**Budget/accounting failures:** ${violations.join('; ')}`:'**Budget and execution checks passed.**',
    '',
    '<details><summary>Machine-readable JSON, including every call</summary>','','```json',json,'```','','</details>',''
  ].join('\n');
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,markdown+'\n');
  console.log('G6',JSON.stringify({counts,summary,violations}));
}
