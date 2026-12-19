import {archiveEnabled, InboxArchive, targets} from './pc-inbox-archive.js';

// No credentials are stored in the override. Only the publisher resolves a
// deployment secret, and the same strict target parser is used on both paths.
export function settings(input) {
  if (!input || !Number.isInteger(input.days) || input.days<0 || input.days>3650 ||
      !Array.isArray(input.targets) || input.targets.some(t=>!t ||
        Object.keys(t).some(k=>!['repo','role','branch','auth','secret'].includes(k)) ||
        (t.auth==='app' && 'secret' in t))) throw Error('invalid_config');
  return {days:input.days,targets:targets({PC_INBOX_ARCHIVE_TARGETS:JSON.stringify(input.targets)})};
}

function defaults(env) {
  const age=Number(env.PC_INBOX_ARCHIVE_DAYS??7);
  const days=Number.isInteger(age)&&age>=0&&age<=3650?age:7;
  try {return {days,targets:targets(env)};} catch {return {days,targets:[]};}
}

export class InboxControl {
  constructor(storage,store,env) {
    this.storage=storage; this.store=store; this.env=env;
    this.active=archiveEnabled(env);
    this.busy=false;
  }
  async engine() {
    const saved=await this.storage.get('pcInboxSettings');
    const env=saved ? Object.assign(Object.create(this.env),{
      PC_INBOX_ARCHIVE_DAYS:saved.days, PC_INBOX_ARCHIVE_TARGETS:JSON.stringify(saved.targets)
    }) : this.env;
    return new InboxArchive(this.storage,this.store,env);
  }
  async submit(event) {
    const result=this.store.submit(event);
    if (this.active && result.code!=='unavailable') {
      try { await (await this.engine()).schedule(); this.scheduleFailed=false; }
      catch { this.scheduleFailed=true; } // the SQLite commit already succeeded
    }
    return result;
  }
  async exclusive(fn) {
    if(this.busy)return {ok:false,code:'busy'};
    this.busy=true;
    try {return await fn();} finally {this.busy=false;}
  }
  async alarm() {
    if (!this.active)return;
    if(this.busy)throw Error('archive_busy'); // workerd retries a failed alarm
    await this.exclusive(async()=>{await (await this.engine()).alarm();});
  }
  async inspect() {
    const saved=await this.storage.get('pcInboxSettings');
    const archive=await new InboxArchive(this.storage,this.store,this.env).status();
    const s=this.store.status();
    if (s.code) return {ok:false,code:'unavailable'};
    const raw=this.store.archiveSeal(),seal=raw && JSON.parse(raw);
    const base=defaults(this.env);
    const repos=seal?.repos||archive.targets.map(t=>t.repo);
    const results=[...new Set([...repos,...(saved||base).targets.map(t=>t.repo).filter(Boolean)])].map(repo=>({
      repo,result:archive.targets.find(t=>t.repo===repo)?.result||'pending'
    }));
    return {ok:true,active:this.active,busy:this.busy,rows:s.rows,bytes:s.bytes,
      groups:this.store.openGroups(),gaps:s.gaps,gap_count:s.gap_count,oldest:s.oldest_at,
      settings:saved||base,override:!!saved,conflict:!!saved && JSON.stringify(saved)!==JSON.stringify(base),
      sealed:seal ? {generation:seal.generation||'legacy',created:seal.created??null,
        count:seal.last-seal.first+1,repos} : null,
      last:archive.last_archive?.at??null,failures:archive.failures,next:archive.next_due,
      results,error:this.scheduleFailed?'schedule_failed':archive.error};
  }
  async change(action,input={}) {
    return this.exclusive(async()=>{
      const raw=this.store.archiveSeal();
      if(action==='abandon') {
        if(!raw || input.confirm!=='ABANDON' || input.generation!==(JSON.parse(raw).generation||'legacy'))
          return {ok:false,code:'stale_seal'};
        // Cancel pending automatic retries before unblocking the PC. No release,
        // receipt or record deletion. Preserve historical diagnostics.
        await this.storage.deleteAlarm();
        const state=await this.storage.get('archive')||{};
        await this.storage.put('archive',{last:state.last??null,failures:state.failures||0});
        return this.store.abandonSeal(raw);
      }
      if(action==='save' || action==='reset') {
        if(raw)return {ok:false,code:'archive_pending'};
        if(action==='save') {
          let config;
          try {config=settings(input);} catch {return {ok:false,code:'invalid_config'};}
          await this.storage.put('pcInboxSettings',config);
        } else await this.storage.delete('pcInboxSettings');
      } else if(action!=='now' || !this.active)return {ok:false,code:'disabled'};
      if(this.active) {
        await (await this.engine()).schedule(action==='now');
        this.scheduleFailed=false;
      }
      return {ok:true};
    });
  }
}
