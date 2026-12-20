import { jobNames, sourceNames } from './housekeeping-zip-index.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { runRecord } from './housekeeping-backup.mjs';

export const reasonCode = e => Number.isInteger(e?.status) && e.status>=400 && e.status<=599 ? `http_${e.status}` :
  e?.name==='TimeoutError' || e?.name==='AbortError' ? 'timeout' : 'transport';
const emptyZip=Buffer.from('504b0506'+'00'.repeat(18),'hex');
// GitHub can return a canonical empty ZIP when jobs never started. A rerun
// can also list jobs inherited from earlier attempts; check the attempt itself.
const allowedEmptyConclusion = value => ['cancelled','skipped','failure'].includes(value);
const allowedZeroConclusion = value => ['cancelled','skipped','startup_failure'].includes(value);
const emptyPage = (reply,key) => reply?.status===200 && reply.data?.total_count===0 &&
  Array.isArray(reply.data[key]) && reply.data[key].length===0;

// A queued cancellation can have no jobs at all. Never infer that from the
// run duration or from an inherited job. All reads share the archive deadline.
async function zeroJobEvidence(gh,full,id,attempt,jobsPath,signal) {
  const base=`/repos/${full}`;
  const fresh=await gh('GET',`${base}/actions/runs/${id}`,undefined,{signal});
  const run=fresh.data;
  if (fresh.status!==200 || run?.id!==id || run.run_attempt!==attempt || run.status!=='completed' ||
      !allowedZeroConclusion(run.conclusion) || !Number.isSafeInteger(run.check_suite_id) || run.check_suite_id<1) return null;
  await delay(1001,undefined,{signal});
  const again=await gh('GET',jobsPath,undefined,{signal});
  if (signal.aborted || !emptyPage(again,'jobs')) return null;
  const suite=await gh('GET',`${base}/check-suites/${run.check_suite_id}/check-runs?filter=all`,undefined,{signal});
  if (signal.aborted || !emptyPage(suite,'check_runs')) return null;
  return {jobs_this_attempt:0,jobs_reads:2,check_runs:0,run_conclusion:run.conclusion,checked_at:new Date().toISOString()};
}
async function emptyAttempt(gh,full,id,attempt,signal) {
  const jobsPath=`/repos/${full}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`;
  const reply=await gh('GET',jobsPath,undefined,{signal});
  const {status,data}=reply;
  if (!signal.aborted && emptyPage(reply,'jobs')) return zeroJobEvidence(gh,full,id,attempt,jobsPath,signal);
  const jobs=data?.jobs;
  if ((status!==undefined && status!==200) || signal.aborted || !Array.isArray(jobs) ||
      jobs.length>100 || data.total_count!==jobs.length) return null;
  const conclusions=[];
  const copies=[];
  for (const job of jobs) {
    if (!Number.isSafeInteger(job?.run_attempt) || job.run_attempt<1 || job.run_attempt>attempt ||
        (job.run_id!=null && job.run_id!==id)) return null;
    if (job.run_attempt<attempt) continue;
    if (job.status!=='completed' || !Array.isArray(job.steps)) return null;
    if (!job.steps.length && (job.runner_id==null || job.runner_id===0)) {
      if (!allowedEmptyConclusion(job.conclusion)) return null;
      conclusions.push(job.conclusion);
    } else if (attempt>1) copies.push(job);
    else return null;
  }
  const count=conclusions.length+copies.length;
  if (!count) return null;
  const base={jobs_listed:jobs.length,jobs_this_attempt:count,conclusions,never_started_jobs:conclusions.length};
  // Only transient: never serialize job names, runner IDs or step metadata.
  if (copies.length) return {base,copies};
  return {...base,inherited_jobs:[],all_zero_steps:true,all_no_runner:true,checked_at:new Date().toISOString()};
}

const positive=n=>Number.isSafeInteger(n) && n>0;
const timestamp=t=>typeof t==='string' && Number.isFinite(Date.parse(t));
function fingerprint(job) {
  if (typeof job.name!=='string' || !job.name.trim() || !positive(job.runner_id) || !job.steps.length) return null;
  const times=[];
  for (const step of job.steps) {
    if (!timestamp(step?.started_at) || !timestamp(step.completed_at)) return null;
    times.push([step.started_at,step.completed_at]);
  }
  return JSON.stringify([job.name,job.runner_id,times]);
}

async function inheritedEvidence(gh,full,id,attempt,signal,known,{base,copies}) {
  const prior=[];
  for (let m=1;m<attempt;m++) {
    const source=known.get(`${id}-${m}`);
    if (!source) continue; // expired or empty, never an inheritance source
    if (signal.aborted) return null;
    const {status,data}=await gh('GET',`/repos/${full}/actions/runs/${id}/attempts/${m}/jobs?per_page=100`,undefined,{signal});
    const jobs=data?.jobs;
    if (status!==200 || !Array.isArray(jobs) || jobs.length>100 || data.total_count!==jobs.length || signal.aborted) return null;
    for (const job of jobs) {
      if (!positive(job?.run_attempt) || job.run_attempt>m || (job.run_id!=null && job.run_id!==id)) return null;
      if (job.run_attempt!==m || job.status!=='completed' || !Array.isArray(job.steps) ||
          (!job.steps.length && !positive(job.runner_id))) continue;
      if (typeof job.name!=='string' || !job.name.trim() || !copies.some(c=>c.name===job.name)) continue;
      if (!(await sourceNames(gh,source,signal)).has(job.name)) continue;
      prior.push({id:job.id,name:job.name,fp:fingerprint(job),attempt:m,sha256:source.sha256});
    }
  }
  // Reserve exact IDs first. One prior job cannot explain two copies.
  const remaining=new Set(copies), groups=new Map(), usedIds=new Set();
  for (const method of ['id','fingerprint']) for (const job of remaining) {
    const fp=method==='fingerprint' && fingerprint(job);
    const match=prior.find(p=>p.name===job.name && !p.used && !(positive(p.id)&&usedIds.has(p.id)) &&
      (method==='id' ? positive(job.id)&&job.id===p.id : fp&&fp===p.fp));
    if (!match) continue;
    match.used=true;usedIds.add(match.id);remaining.delete(job);
    const key=`${match.attempt}:${method}`;
    if (!groups.has(key)) groups.set(key,{attempt:match.attempt,matched_by:method,count:0,sha256:match.sha256});
    groups.get(key).count++;
  }
  if (remaining.size || signal.aborted) return null;
  return {...base,inherited_jobs:[...groups.values()],source_entries_verified:true,checked_at:new Date().toISOString()};
}

function inheritedRow(row,known) {
  const e=row.empty_evidence;
  // An older inherited row lacks entry proof. Rebuild it rather than trusting
  // the digest alone. New proofs are bound to the exact immutable source ZIP.
  if (e.source_entries_verified!==true || !positive(row.run_attempt) || !positive(e.jobs_listed) || e.jobs_listed>100 || !positive(e.jobs_this_attempt) ||
      e.jobs_this_attempt>e.jobs_listed || !Array.isArray(e.conclusions) || e.never_started_jobs!==e.conclusions.length ||
      !e.conclusions.every(allowedEmptyConclusion) || e.inherited_jobs.length>e.jobs_this_attempt) return false;
  let count=e.never_started_jobs;
  for (const group of e.inherited_jobs) {
    if (!positive(group?.attempt) || group.attempt>=row.run_attempt || !positive(group.count) ||
        !['id','fingerprint'].includes(group.matched_by) || typeof group.sha256!=='string' ||
        known.get(`${row.run_id}-${group.attempt}`)?.sha256!==group.sha256) return false;
    count+=group.count;
  }
  return count===e.jobs_this_attempt;
}

// A pre-fix empty row without positive evidence cannot authorize a later delete.
function verifiedLogRow(row,known) {
  if (!Number.isSafeInteger(row.bytes) || !/^[a-f0-9]{64}$/.test(row.sha256)) return false;
  if (row.bytes>emptyZip.length) return !row.logs_empty_per_github && !row.zero_job_attempt && row.sha256!==sha256(emptyZip);
  const e=row.empty_evidence;
  if (row.bytes!==emptyZip.length || row.sha256!==sha256(emptyZip) || row.logs_empty_per_github!==true ||
      typeof e?.checked_at!=='string' || !Number.isFinite(Date.parse(e.checked_at))) return false;
  if (e.inherited_jobs!==undefined) {
    if (row.zero_job_attempt || !Array.isArray(e.inherited_jobs)) return false;
    if (e.inherited_jobs.length) return inheritedRow(row,known);
    if (e.never_started_jobs!==e.jobs_this_attempt) return false;
  } else if (e.never_started_jobs!==undefined) return false;
  if (row.zero_job_attempt===true) {
    return e.jobs_this_attempt===0 && e.jobs_reads===2 && e.check_runs===0 && allowedZeroConclusion(e.run_conclusion) &&
      row.record.run_attempt===row.run_attempt && row.record.conclusion===e.run_conclusion;
  }
  return Number.isSafeInteger(e.jobs_listed) && e.jobs_listed<=100 && Number.isSafeInteger(e.jobs_this_attempt) &&
    e.jobs_this_attempt>0 && e.jobs_this_attempt<=e.jobs_listed && Array.isArray(e.conclusions) &&
    e.conclusions.length===e.jobs_this_attempt && e.conclusions.every(allowedEmptyConclusion) &&
    e.all_zero_steps===true && e.all_no_runner===true;
}
import { checkRepo, commitChanges, gitBlobSha, sha256 } from './aggregator.mjs';
import { buildZip } from './folder-tools.mjs';
import { registry } from '../worker/src/storage-roles.js';

// Only the deployment chooses the sink. Clients may assert a destination but cannot redirect logs.
export async function archiveTarget(gh, args, live) {
  const role = live ? await live.resolve('housekeeping') : registry(process.env).housekeeping;
  const target = role.repo;
  if (args.backup_repo && args.backup_repo !== target) throw Object.assign(new Error('Backup configuration mismatch; restart the runner'),{code:'destination_changed'});
  if (!target && (process.env.HOUSEKEEPING_BACKUP_REPO || process.env.LOG_KEEP_REPO) && args.archive_logs!==false)
    throw new Error('Expected backup owner/repo');
  if (!target || args.archive_logs === false) {
    throw new Error('Deletion refused: both cleanup modes require a private backup repository and archive_logs enabled.');
  }
  const [owner, repo] = target.split('/');
  checkRepo(owner, repo);
  if (target !== `${owner}/${repo}`) throw new Error('Expected backup owner/repo');
  const { data } = await gh('GET', `/repos/${target}`);
  if (data?.private !== true || data.visibility && data.visibility !== 'private') throw new Error('Housekeeping requires a private backup repository');
  return { owner, repo, branch: data.default_branch || 'main', old:role.old };
}

export function rateLimited(e) {
  if (e.status === 401) throw e;
  if (e.status === 403 && !/rate limit|secondary/i.test(e.message)) throw Object.assign(new Error('GitHub 403: check Actions permissions on the source and Contents permissions on the backup repository'), { status: 403 });
  return e.status === 403 || e.status === 429;
}

// Reject HTML errors and incomplete downloads. Never unpack untrusted job output.
function completeZip(b) {
  if (!Buffer.isBuffer(b) || b.length < 22 || b.readUInt32LE(0) !== 0x04034b50) return false;
  const end = b.lastIndexOf(Buffer.from('PK\x05\x06', 'binary'));
  if (end < 0 || end + 22 > b.length || end + 22 + b.readUInt16LE(end + 20) !== b.length) return false;
  const cd = b.readUInt32LE(end + 16);
  return cd + b.readUInt32LE(end + 12) === end && cd + 46 <= end && b.readUInt32LE(cd) === 0x02014b50;
}

const raw = { raw: true, accept: 'application/vnd.github.raw+json' };
const root = sink => `/repos/${sink.owner}/${sink.repo}`;
async function directory(gh, sink, dir, ref) {
  const listing = await gh('GET', `${root(sink)}/contents/${dir}?ref=${encodeURIComponent(ref)}`, undefined, { allow: [404] });
  if (listing.status === 404) return new Map();
  if (!Array.isArray(listing.data)) throw new Error('Invalid archive directory');
  if (listing.data.length < 1000) return new Map(listing.data.filter(x => x.type === 'file').map(x => [x.name, x.sha]));
  // Contents stops at 1000; walk non-recursive trees instead of guessing at the next free number.
  let tree = (await gh('GET', `${root(sink)}/commits/${encodeURIComponent(ref)}`)).data.commit.tree.sha;
  for (const segment of [...dir.split('/'), null]) {
    const { data } = await gh('GET', `${root(sink)}/git/trees/${tree}`);
    if (data.truncated) throw new Error('Incomplete archive listing');
    if (!segment) return new Map(data.tree.filter(x => x.mode === '100644').map(x => [x.path, x.sha]));
    tree = data.tree.find(x => x.path === segment && x.type === 'tree').sha;
  }
}

// Cache immutable manifest blobs, never a mutable branch listing or a deletion decision. A matching
// sibling blob in the same listing proves the exact ZIP built with the manifest still exists.
const manifests = new Map();
async function archived(gh, sink, dir, deadline, known, dependencies) {
  const files = await directory(gh, sink, dir, sink.branch);
  // Map values are verified non-empty source descriptors, or null for empty/expired rows.
  for (const [name, sha] of files) {
    if (!/^part-\d+\.jsonl$/.test(name)) continue;
    const part = files.get(name.replace(/jsonl$/, 'zip'));
    if (!part) continue;
    if (Date.now() >= deadline) throw new Error('Archive lookup timed out');
    let rows = manifests.get(sha);
    if (!rows) {
      const bytes = await gh('GET', `${root(sink)}/git/blobs/${sha}`, undefined, { ...raw, maxRawBytes: 1000000 });
      if (gitBlobSha(bytes) !== sha) throw new Error('Manifest blob mismatch');
      rows = bytes.toString().trim().split('\n').map(line => JSON.parse(line));
      if (manifests.size >= 1024) manifests.delete(manifests.keys().next().value);
      manifests.set(sha, rows);
    }
    for (const row of rows) {
      const key = `${row.run_id}-${row.run_attempt}`;
      if (row.record?.id!==row.run_id || !positive(row.run_attempt) || !Number.isSafeInteger(row.record.run_attempt) ||
          row.record.run_attempt<row.run_attempt || row.record.status!=='completed' || row.part_blob_sha!==part) continue;
      if (row.logs==='expired') {
        if (!known.has(key) && !row.logs_empty_per_github) known.set(key,null);
      } else if (row.logs===`${key}.zip`) {
        if (row.empty_evidence?.inherited_jobs?.length) dependencies.push([key,row]);
        else if (verifiedLogRow(row,known)) {
          if (row.bytes>emptyZip.length) known.set(key,{sha256:row.sha256,part,row,url:`${root(sink)}/git/blobs/${part}`});
          else if (!known.has(key)) known.set(key,null);
        }
      }
    }
  }
}

async function persist(gh, sink, dir, entries, rows, commit, io) {
  const zip = buildZip(entries);
  if (zip.length >= 95000000) throw new Error('Oversize archive');
  const part_blob_sha = gitBlobSha(zip);
  const manifest = Buffer.from(rows.map(row => JSON.stringify({ ...row, part_blob_sha })).join('\n') + '\n');
  let files;
  // gh is deadline-fenced, including every commitChanges retry. A lost ref
  // response never releases pending runs: next call re-lists the live branch
  // and verifies manifest bytes and the sibling ZIP blob ID in archived().
  const write = () => commit(gh, { ...sink, signal:io?.signal, until:io?.until, message: `Archive ${rows.length} Actions log records`, build: async head => {
    const names = await directory(gh, sink, dir, head);
    let n = 1;
    for (const name of names.keys()) {
      const m = /^part-(\d+)\.(zip|jsonl)$/.exec(name);
      if (m) n = Math.max(n, Number(m[1]) + 1);
    }
    if (!Number.isSafeInteger(n)) throw new Error('Invalid archive sequence');
    const stem = `${dir}/part-${String(n).padStart(4, '0')}`;
    files = [{ path: `${stem}.zip`, bytes: zip }, { path: `${stem}.jsonl`, bytes: manifest }];
    return files;
  } });
  const result = await (io ? io.wait(write) : write());
  if (!result.commit || !files) throw new Error('Missing archive commit');
  for (const { path, bytes } of files) {
    const saved = await gh('GET', `${root(sink)}/contents/${path}?ref=${result.commit}`, undefined, raw);
    if (gitBlobSha(saved) !== gitBlobSha(bytes) || sha256(saved) !== sha256(bytes)) throw new Error('Archive verification failed');
  }
}

// Pending contains only complete runs. An attempt can force a part boundary mid-run; that run is
// queued only after all earlier parts verified and the final attempt was staged. Never start a new
// download past the soft deadline. Persistence and drain share the hard I/O fence.
export async function* archiveGroups(gh, sink, full, runs, deadline, out, { limit = 95000000, commit = commitChanges, live, backup_repo, io } = {}) {
  let entries = [], rows = [], pending = [], dir, known, size = 22;
  const months = new Map(), branches = new Map();
  const flush = async function* () {
    if (rows.length) {
      try { await persist(gh, sink, dir, entries, rows, commit, io); }
      catch (e) { if (io?.expired()) throw e; await live?.failed(`${sink.owner}/${sink.repo}`,e); throw e; }
      out.archived_logs += entries.length;
      // Publish evidence only after both ZIP and manifest passed read-back.
      for (const row of rows) if (row.bytes>emptyZip.length && row.run_attempt<row.record.run_attempt) {
        // These exact bytes were just verified. Keep names only; never hold a
        // whole archive part across groups or expose names in the manifest.
        let names;
        try { names=jobNames(entries.find(e=>e.name===row.logs).data); }
        catch { names=new Set(); } // cannot prove inheritance from this ZIP
        known.set(`${row.run_id}-${row.run_attempt}`,{sha256:row.sha256,names});
      }
      out.expired_logs += rows.length - entries.length;
    }
    yield* pending;
    entries = []; rows = []; pending = []; size = 22;
  };
  try {
    for (const run of runs) {
      if (Date.now() >= deadline) break;
      const month = String(run.created_at).slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(month) || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
        yield* flush(); yield { run, skip: true, error:'metadata:invalid' }; continue;
      }
      const next = `actions-logs/${full}/${month}`;
      // Reuse the call's pinned target unless the local coordinator published
      // a move between groups. Skips must not cause another remote lookup.
      const moved=live?.current && !pending.length && !rows.length &&
        live.current().housekeeping.repo!==`${sink.owner}/${sink.repo}`;
      if (dir !== next || moved) {
        yield* flush();
        if (Date.now() >= deadline) return;
        dir = next;
        if (live && known) sink=await archiveTarget(gh,{archive_logs:true,backup_repo},live);
        const key=JSON.stringify([sink.owner,sink.repo,sink.branch,sink.old,dir]);
        known=months.get(key);
        if (!known) {
          known = new Map();
          const dependencies=[];
          await archived(gh,sink,dir,deadline,known,dependencies);
          for (const prior of sink.old || []) {
            if (Date.now()>=deadline) return;
            const [owner,repo]=prior.split('/');
            checkRepo(owner,repo);
            if (!branches.has(prior)) {
              const {data}=await gh('GET',`/repos/${prior}`);
              if (!data?.private || (data.visibility && data.visibility!=='private')) throw Error('Previous archive not private');
              branches.set(prior,data.default_branch||'main');
            }
            await archived(gh,{owner,repo,branch:branches.get(prior)},dir,deadline,known,dependencies);
          }
          // Resolve after all private destinations, independent of listing order.
          for (const [k,row] of dependencies) if (!known.has(k) && row.bytes===emptyZip.length && verifiedLogRow(row,known)) known.set(k,null);
          months.set(key,known);
        }
      }
      let skip = false, vanished = false, error;
      for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
        if (Date.now() >= deadline) { yield* flush(); return; }
        const key = `${run.id}-${attempt}`;
        if (known.has(key)) continue;
        const name = `${key}.zip`;
        let data, evidence;
        try {
          data = await gh('GET', `/repos/${full}/actions/runs/${run.id}/attempts/${attempt}/logs`, undefined,
            { raw: true, maxRawBytes: limit - 1, signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
          if (Buffer.isBuffer(data) && data.equals(emptyZip)) {
            evidence=await emptyAttempt(gh,full,run.id,attempt,AbortSignal.timeout(Math.max(1,deadline-Date.now()))).catch(()=>null);
            if (!evidence)
              throw Object.assign(Error('Unconfirmed empty ZIP'),{code:'empty_unconfirmed'});
          } else if (!completeZip(data)) throw Object.assign(Error('Invalid ZIP'),{code:'invalid_zip'});
        } catch (e) {
          if (rateLimited(e)) { out.stopped = 'Log rate limit'; return; }
          if (e.status !== 410) {
            if (e.status === 404) {
              // A missing attempt is not evidence that the whole run disappeared.
              try {
                await gh('GET', `/repos/${full}/actions/runs/${run.id}`, undefined,
                  { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
                out.logs_missing.push(run.id);
              } catch (check) {
                if (check.status === 404) vanished = true;
                else if (rateLimited(check)) { out.stopped = 'Run rate limit'; return; }
                else error=`recheck:${reasonCode(check)}`;
              }
            } else {
              const code=['invalid_zip','empty_unconfirmed'].includes(e.code)?e.code:reasonCode(e);
              error=`log_download:${code}`;
            }
            skip = true; break;
          }
        }
        if (evidence?.copies) {
          // Outside the download catch: a failed commit/read-back (even 410)
          // is never a reason to classify the source logs as expired.
          if (rows.some(r=>r.run_id===run.id && r.bytes>emptyZip.length)) yield* flush();
          if (Date.now()>=deadline) return;
          evidence=await inheritedEvidence(gh,full,run.id,attempt,AbortSignal.timeout(Math.max(1,deadline-Date.now())),known,evidence).catch(()=>null);
          if (!evidence) {error='log_download:empty_unconfirmed';skip=true;break;}
        }
        const cost = data ? data.length + 76 + 2 * name.length : 0;
        if (cost + 22 >= limit) { error='log_download:oversize'; skip = true; break; }
        if (size + cost >= limit || rows.length >= 100) yield* flush();
        if (data) entries.push({ name, data, unixMode: 0o100644 });
        const record=runRecord(run);
        const zeroJob=evidence?.jobs_this_attempt===0;
        if (zeroJob) record.conclusion=evidence.run_conclusion;
        rows.push({ run_id: run.id, run_attempt: attempt, record,
          ...(zeroJob ? {zero_job_attempt:true} : {}),
          ...(evidence ? {logs_empty_per_github:true,empty_evidence:evidence} : {}),
          ...(data ? { logs: name, bytes: data.length, sha256: sha256(data) } : { logs: 'expired' }) });
        size += cost;
      }
      pending.push({ run, skip, vanished, error });
      if (pending.length >= 12 || deadline - Date.now() < 15000) yield* flush();
    }
    yield* flush();
  } catch (e) {
    if (io?.expired()) return;
    if(e.code==='destination_changed')out.destination_changed=true;
    else if (rateLimited(e)) out.stopped = 'Archive rate limit';
    else out.errors.push('Archive lookup, commit or verification failed; remaining runs retained');
  }
}
