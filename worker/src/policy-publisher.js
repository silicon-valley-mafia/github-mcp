import { PolicyBookCore, PART_BYTES } from './policy-book.js';
import { putProfiles } from './auth-guard.js';

const PREPARING_MS = 60_000;
const INTENT_MS = 600_000;

// A single private RPC queue covers the asynchronous KV boundary as well as
// SQLite. A failed operation does not poison the next request. The outbox is
// a pointer to the current durable head, never a second copy of policy text.
async function hash(text) {
  if (typeof text !== 'string') return null;
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function documentOf(text) {
  let d;
  try { d = JSON.parse(text); } catch { return null; }
  if (!d?.connections || typeof d.connections !== 'object' || Array.isArray(d.connections)) return null;
  if (Object.entries(d.connections).some(([id,row])=>!/^[a-f0-9]{16}$/.test(id) || !row || typeof row!=='object' || Array.isArray(row))) return null;
  return d;
}
function stopped(d) {
  return typeof d?.policy_stop === 'string' && Number.isFinite(Date.parse(d.policy_stop)) &&
    d.policy_stop === d.paused?.at && Array.isArray(d.paused.ids) &&
    d.paused.ids.every(id=>Object.hasOwn(d.connections,id)) &&
    Object.values(d.connections).every(row=>row?.enabled === false || row?.enabled === 0 ||
      (typeof row?.enabled === 'string' && row.enabled.toLowerCase() === 'false')); 
}
// Apply only the stop, never the older KV permissions. In particular a row
// disabled in the acknowledged head must not be re-enabled by Resume.
function overlayStop(text,live,pending) {
  const d=documentOf(text);
  if (!d) throw new Error('Invalid policy head');
  const ids=new Set(d.paused?.ids || []);
  for (const [id,row] of Object.entries(d.connections)) {
    if (row.enabled===false || row.enabled===0 || String(row.enabled).toLowerCase()==='false') continue;
    if (!live.connections[id] || live.paused.ids.includes(id)) ids.add(id);
    d.connections[id]={...row,enabled:false};
  }
  // Keys previously inheriting a default may have been materialized by Stop.
  for (const [id,row] of Object.entries(live.connections)) if (!Object.hasOwn(d.connections,id)) {
    d.connections[id]={...row,enabled:false};
    // Without an unpublished change, Stop materialized this inherited key.
    // With one, the head may instead have deliberately deleted the row.
    if (!pending && live.paused.ids.includes(id)) ids.add(id);
  }
  d.paused={at:live.paused.at,ids:[...ids].filter(id=>Object.hasOwn(d.connections,id))};
  d.policy_stop=live.policy_stop;
  if(live.code_guard?.lock && !d.code_guard?.lock)d.code_guard={...d.code_guard,lock:true,since:live.code_guard.since};
  return JSON.stringify(d);
}
export class PolicyPublisher {
  #core;
  #storage;
  #sql;
  #kv;
  #guard;
  #guardWarning;
  #writing = false;
  #wait;
  #repairLater(){
    if(!this.#writing && this.#confirmed())this.#wait(this.retry().catch(()=>{}));
  }
  // KV cannot cancel a put. Ordinary publication waits for settlement;
  // emergency KV can pass it and uses the independent repair copy.
  async #bounded(operation, write=false, repair=false) {
    let timer;
    if (write) this.#writing=true;
    const pending=Promise.resolve(operation).finally(()=>{if(write){this.#writing=false;if(!repair)this.#repairLater();}});
    try {
      return await Promise.race([pending,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('Policy KV timeout')),10000);
      })]);
    } finally { clearTimeout(timer); }
  }
  #live() { return this.#bounded(this.#kv.get('profiles','text')); }
  #tail = Promise.resolve();
  constructor(ctx, kv, guard) {
    this.#guard=guard;
    this.#core = new PolicyBookCore(ctx);
    this.#wait=promise=>ctx.waitUntil?.(promise);
    this.#storage=ctx.storage;
    this.#kv = kv;
    this.#sql = ctx.storage.sql;
    // Keep the original 32 inline slots bounded. Overflow markers live in
    // separate rows so a missing finish never disables ordinary KV saves.
    this.#sql.exec('CREATE TABLE IF NOT EXISTS classic_overflow (token TEXT PRIMARY KEY)');
    this.#sql.exec('CREATE TABLE IF NOT EXISTS policy_reviews (revision INTEGER, live_digest TEXT, pending_digest TEXT, side TEXT, seq INTEGER, body BLOB NOT NULL, PRIMARY KEY(revision,live_digest,pending_digest,side,seq))');
    this.#sql.exec('CREATE TABLE IF NOT EXISTS policy_stop_copy (seq INTEGER PRIMARY KEY, body BLOB NOT NULL)');
    this.#sql.exec('CREATE TABLE IF NOT EXISTS policy_stop_guard (id INTEGER PRIMARY KEY CHECK(id=1), stamp TEXT NOT NULL)');
    this.#sql.exec('CREATE TABLE IF NOT EXISTS policy_writer (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
  }
  #run(fn) {
    const result = this.#tail.then(()=>{
      if (this.#writing) throw new Error('Policy KV write unresolved');
      this.#guardWarning=undefined;
      return Promise.resolve(fn()).then(answer=>this.#guardWarning && answer && typeof answer==='object'
        ? {...answer,guardWarning:this.#guardWarning} : answer);
    });
    this.#tail = result.then(()=>{},()=>{});
    return result;
  }
  #stop(readOnly=false) {
    const stamp=this.#sql.exec('SELECT stamp FROM policy_stop_guard WHERE id=1').toArray()[0]?.stamp;
    // Give an old, undated intent one bounded lease on first observation.
    if (stamp==='preparing') { if (!readOnly) this.#prepareStop(); return stamp; }
    const lease=/^preparing:(\d+)$/.exec(stamp);
    if (!lease) return stamp;
    // Dated intents are retired only after checking live KV in recovery.
    return Date.now()<Number(lease[1]) ? 'preparing' : undefined;
  }
  #prepareStop() {
    this.#sql.exec('INSERT OR REPLACE INTO policy_stop_guard VALUES (1,?)','preparing:'+(Date.now()+PREPARING_MS));
  }
  #clearStop() {
    this.#sql.exec('DELETE FROM policy_stop_copy');
    this.#sql.exec('DELETE FROM policy_stop_guard');
  }
  #confirmed(){
    return !!this.#sql.exec('SELECT 1 FROM policy_stop_copy WHERE seq=0').toArray().length;
  }
  #stoppedCopy(){
    const decoder=new TextDecoder();
    return this.#sql.exec('SELECT body FROM policy_stop_copy ORDER BY seq').toArray()
      .map(({body})=>decoder.decode(body,{stream:true})).join('')+decoder.decode();
  }
  async markStop(stamp) {
    if (typeof stamp!=='string' || !Number.isFinite(Date.parse(stamp))) throw new Error('Bad Stop stamp');
    if(this.#state().mode!=='book')return true;
    if(this.#confirmed())return false;
    if(!this.#stop() || this.#stop()==='preparing')this.#prepareStop();
    if(this.#writing)return false;
    const observed=this.#sql.exec('SELECT stamp FROM policy_stop_guard WHERE id=1').toArray()[0]?.stamp;
    await this.#tail;
    if(observed!==this.#sql.exec('SELECT stamp FROM policy_stop_guard WHERE id=1').toArray()[0]?.stamp)return false;
    if(this.#writing || this.#confirmed() || this.#state().mode!=='book')return false;
    this.#sql.exec('INSERT OR REPLACE INTO policy_stop_guard VALUES (1,?)',stamp);
    return true;
  }
  // Called only after emergency KV success. Independent of a blocked publisher
  // queue: a late pre-Stop put must not erase the only copy of a confirmed Stop.
  confirmStop(text){
    const d=documentOf(text);
    if(this.#state().mode!=='book'||!stopped(d)||!Number.isFinite(Date.parse(d.updated_at)))return false;
    const bytes=new TextEncoder().encode(text);
    this.#storage.transactionSync(()=>{
      this.#clearStop();
      this.#sql.exec('INSERT INTO policy_stop_guard VALUES (1,?)',d.updated_at);
      for(let i=0;i<bytes.length;i+=PART_BYTES)
        this.#sql.exec('INSERT INTO policy_stop_copy VALUES (?,?)',i/PART_BYTES,bytes.slice(i,i+PART_BYTES).buffer);
    });
    this.#repairLater();
    return true;
  }
  clearStopIntent(expected,prior,stamp){
    return this.#run(async()=>{
      const state=this.#state(),head=await this.#core.read(),live=await this.#live();
      const d=documentOf(live);
      if(state.mode!=='book'||!stamp||stamp==='preparing'||!d||d.paused||d.policy_stop||
         documentOf(head.text)?.paused||prior!==head.digest||expected!==await hash(live)||
         this.#stop()!==stamp||this.#confirmed())return {ok:false};
      this.#clearStop();
      return {ok:true};
    });
  }
  #state() {
    const row = this.#sql.exec('SELECT body FROM policy_writer WHERE id=1').toArray()[0];
    return row ? JSON.parse(row.body) : {mode:'kv',pending:null,published:[],fenced:false};
  }
  #save(state) {
    this.#sql.exec('INSERT OR REPLACE INTO policy_writer VALUES (1,?)',JSON.stringify(state));
  }
  #record(state,digest) {
    state.published = [digest,...state.published].slice(0,32);
    state.pending = null;
    state.behind = false;
    this.#save(state);
  }
  #markers(state) {
    return (state.active?.length || 0) + (state.overflow || 0);
  }
  clearMarkers(expected,generation) {
    return this.#run(async()=>{
      const state=this.#state(), cleared=this.#markers(state);
      if (!cleared || state.mode==='book' || state.pending!==null || state.fenced ||
          generation!==(state.markerGeneration||0) || !expected ||
          expected!==(await this.#core.read()).digest ||
          expected!==await hash(await this.#live())) return {ok:false};
      this.#sql.exec('DELETE FROM classic_overflow');
      state.active=[];state.overflow=0;state.markerGeneration=generation+1;
      state.epoch=(state.epoch||0)+1;
      state.lastClassic=expected;
      this.#save(state);
      return {ok:true,cleared};
    });
  }
  #info(state) {
    return {mode:state.mode,publish_pending:state.pending !== null,fenced:state.fenced || !!this.#stop(true),behind:!!state.behind,
      outstanding_markers:this.#markers(state),marker_generation:state.markerGeneration||0};
  }
  mode() { return this.#run(()=>this.#state().mode); }
  #oldestAge(state) {
    if (!this.#markers(state)) return null;
    const tokens=[...(state.active || [])];
    // Use the primary key, not a scan of all outstanding writes.
    if (state.overflow) tokens.push(this.#sql.exec('SELECT MIN(token) AS oldest FROM classic_overflow').toArray()[0].oldest);
    let first=Infinity;
    for (const token of tokens) {
      if (!/^t[0-9]{16}:/.test(token)) return null; // No timestamp before 4.5c.
      first=Math.min(first,Number(token.slice(1,17)));
    }
    return Math.max(0,Date.now()-first);
  }
  async #inspect(ids,detail) {
    const state=this.#state();
    const info=detail ? await this.#core.digests(ids) : this.#core.status();
    // A comparison reports current drift. Only a writer may persist a fence.
    const digest=state.mode==='book' ? await hash(await this.#live()) : null;
    const view=this.#info(state);
    const intent=this.#stop(true);
    if(intent && intent!=='preparing' && !this.#confirmed())view.stop_intent=intent;
    if (state.mode==='book') {
      const different=digest!==info.digest;
      view.behind=different && state.pending===null && state.published.includes(digest);
      view.fenced ||= different && !state.published.includes(digest);
    }
    return {...info,...view,oldest_marker_age_ms:this.#oldestAge(state)};
  }
  status() { return this.#run(()=>this.#inspect([],false)); }
  digests(ids) { return this.#run(()=>this.#inspect(ids,true)); }
  reviews(offset) {
    return this.#run(()=>this.#sql.exec(`SELECT DISTINCT revision,live_digest,pending_digest FROM policy_reviews
      ORDER BY revision DESC,live_digest DESC,pending_digest DESC LIMIT 26 OFFSET ?`,offset).toArray());
  }
  reviewBytes({revision,live_digest,pending_digest},side) {
    return this.#run(()=>{
      // A retry can archive another live version for the same pending revision.
      const rows=this.#sql.exec(`SELECT seq,body FROM policy_reviews WHERE revision=? AND live_digest=?
        AND pending_digest=? AND side=? ORDER BY seq`,revision,live_digest,pending_digest,side).toArray();
      if (!rows.length) return null;
      if(rows.length>100 || !rows.at(-1).body?.byteLength || rows.at(-1).body.byteLength>PART_BYTES)
        throw new Error('Invalid archive');
      const bytes=new Uint8Array((rows.length-1)*PART_BYTES+rows.at(-1).body.byteLength);
      for (const [i,{seq,body}] of rows.entries()) {
        if (seq!==i || !body.byteLength || body.byteLength>PART_BYTES ||
            (i<rows.length-1 && body.byteLength!==PART_BYTES)) throw new Error('Invalid archive');
        bytes.set(new Uint8Array(body),i*PART_BYTES);
      }
      return bytes.buffer;
    });
  }
  // One live seq=0 row per comparison. Insertion order distinguishes retries
  // with different live digests at the same revision. Keep both sides together.
  #trimReviews(revision,live,prior) {
    const old=this.#sql.exec(`SELECT revision,live_digest,pending_digest FROM policy_reviews
      WHERE side='live' AND seq=0 AND NOT (revision=? AND live_digest=? AND pending_digest=?)
      ORDER BY rowid DESC LIMIT 2 OFFSET 19`,revision,live,prior).toArray();
    for (const key of old) {
      this.#sql.exec(`DELETE FROM policy_reviews WHERE revision=? AND live_digest=? AND pending_digest=?`,
        key.revision,key.live_digest,key.pending_digest);
    }
  }
  // Never discard the outbox or adopt an unfamiliar live document. The owner
  // authorizes publication of exactly the compared pending revision. Preserve
  // both byte strings privately before any KV mutation, including on failure.
  reconcile(expected,prior,revision) {
    return this.#run(async()=>{
      const state=this.#state(), refused={ok:false};
      if(state.mode!=='book'||state.pending===null||state.pending!==revision||this.#markers(state))return refused;
      const head=await this.#core.read();
      if(head.version!==revision||head.digest!==prior||!documentOf(head.text))return refused;
      const live=await this.#live(), parsed=documentOf(live);
      if(!parsed||parsed.policy_stop||parsed.paused||!expected||expected===prior||
         expected!==await hash(live)||state.published.includes(expected))return refused;
      // A fresh unknown digest may have been observed only by status().
      state.fenced=true;this.#save(state);
      this.#storage.transactionSync(()=>{
        for(const [side,text] of [['live',live],['pending',head.text]]) {
          const bytes=new TextEncoder().encode(text);
          for(let offset=0;offset<bytes.length;offset+=PART_BYTES) {
            this.#sql.exec('INSERT OR IGNORE INTO policy_reviews VALUES (?,?,?,?,?,?)',
              revision,expected,prior,side,offset/PART_BYTES,bytes.slice(offset,offset+PART_BYTES).buffer);
          }
        }
        this.#trimReviews(revision,expected,prior);
      });
      // Recheck after archiving: a concurrent emergency Stop always wins.
      if(await this.#live()!==live || this.#stop())return refused;
      try {await this.#publishKV(head.text);}
      catch {return {ok:false,publish_pending:true,fenced:true};}
      state.fenced=false;
      // The archived external version was never published by this writer.
      // If it reappears, require another comparison rather than auto-repair.
      this.#record(state,head.digest);
      return {ok:true,revision,publish_pending:false};
    });
  }
  // Explicit recovery only. Refuse a stale comparison or a pending narrowing.
  reseed(expected,prior) {
    return this.#run(async()=>{
      const state=this.#state(), head=await this.#core.read();
      if (this.#stop() || state.pending!==null || head.digest!==prior || (state.mode==='book' && this.#markers(state))) return {ok:false};
      const text=await this.#live();
      if (!documentOf(text) || !expected || expected!==await hash(text)) return {ok:false};
      if (state.mode!=='book') return {ok:true,...await this.#core.seed(text)};
      if (expected===head.digest && state.fenced) {
        state.fenced=false;this.#save(state);return {ok:true,changed:false};
      }
      if (state.published.includes(expected) || stopped(documentOf(text))) return {ok:false};
      const r=await this.#core.commit(prior,text,({digest})=>{
        state.fenced=false;this.#record(state,digest);
      });
      return {ok:r.committed,changed:r.committed};
    });
  }
  read() { return this.#run(async()=>{
    const state=this.#state();
    return state.mode==='book' && state.pending!==null ? this.#recover(state) : this.#core.read();
  }); }
  setMode(mode,expected,from) {
    return this.#run(async()=>{
      const state = this.#state();
      if (this.#stop()) return {ok:false,code:'writer_busy'};
      if (from!==undefined && from!==state.mode) return {ok:false,code:'mode_changed'};
      if (this.#markers(state) || (state.mode!=='book' && state.lastClassic && state.lastClassic!==expected)) return {ok:false,code:'writer_busy'};
      if (!['kv','follow','book'].includes(mode)) return {ok:false,code:'invalid_mode'};
      if (state.pending !== null) return {ok:false,code:'publish_pending'};
      const head = await this.#core.read();
      if (!expected || expected !== head.digest || !documentOf(head.text) ||
          expected !== await hash(await this.#live())) return {ok:false,code:'digest_mismatch'};
      if (this.#stop()) return {ok:false,code:'writer_busy'};
      if (state.mode !== 'book') state.published = [];
      delete state.lastClassic;
      state.mode = mode;
      state.epoch=(state.epoch||0)+1;
      state.fenced = false;
      this.#record(state,expected);
      return {ok:true,mode};
    });
  }
  seed(text,cron=false) {
    return this.#run(async()=>{
      const state = this.#state();
      if (state.mode !== 'book') return this.#core.seed(text,cron);
      // A late cron or page seed must never demote an authoritative head.
      if (cron) await this.#recover(state,true);
      return {...this.#core.status(),...this.#info(state),changed:false};
    });
  }
  observe(base,text,kind) {
    return this.#run(()=>this.#state().mode === 'book' ? {followed:false} :
      this.#core.observe(base,text,kind,()=>this.#live()));
  }
  async #publishKV(text) {
    const receipt=await this.#bounded(putProfiles({STATE:this.#kv,AUTH_GUARD:this.#guard},text,undefined,()=>!this.#stop()),true);
    if(receipt?.warning)this.#guardWarning=receipt.warning;
  }
  async #publish(state,head) {
    if (state.pending !== head.version) throw new Error('Outbox head mismatch');
    if (this.#stop() || this.#writing) return false;
    try {
      const live=await this.#live();
      const digest=await hash(live);
      if (this.#stop()) return false;
      if (digest!==head.digest && !state.published.includes(digest)) {
        state.fenced=true;this.#save(state);return false;
      }
      if (digest!==head.digest) await this.#publishKV(head.text);
    }
    catch { return false; }
    this.#record(state,head.digest);
    return true;
  }
  async #recover(state,repair=false) {
    const head = await this.#core.read();
    let live = await this.#live();
    let digest = await hash(live);
    let marker=this.#stop();
    if (marker && marker!=='preparing') {
      let d=documentOf(live);
      if(!stopped(d) && this.#confirmed()){
        const copy=this.#stoppedCopy();
        const saved=documentOf(copy);
        if(!stopped(saved) || saved.updated_at!==marker)throw Error('Invalid Stop copy');
        // Never restore broader, stale permissions over an acknowledged narrowing.
        const repaired=overlayStop(head.text,saved,state.pending!==null);
        const receipt=await this.#bounded(putProfiles({STATE:this.#kv,AUTH_GUARD:this.#guard},repaired,undefined,()=>this.#stop()===marker),true,true);
        if(receipt?.warning)this.#guardWarning=receipt.warning;
        live=repaired;digest=await hash(live);d=documentOf(live);
        if(this.#stop()!==marker)return head;
      }
      if(!stopped(d)){
        if(!d || d.paused || Date.now()<Date.parse(marker)+INTENT_MS || this.#stop()!==marker)return head;
        this.#clearStop();marker=undefined;
      }
      // Even an older stopped KV copy wins over an enabled head. A different
      // stamp is not permission to resume; adopt the restrictive copy below.
      if (marker && digest===head.digest && this.#stop()===marker) this.#clearStop();
    }
    if (digest === head.digest) {
      if (state.pending !== null) {state.fenced=false;this.#record(state,digest);}
      return head;
    }
    if ((marker && marker!=='preparing') || !state.published.includes(digest)) {
      const d = documentOf(live);
      if (stopped(d)) {
        // Stop is the only external writer. Never let a queued publication
        // replace it, even after restart. A later Resume clears the marker.
        const merged=overlayStop(head.text,d,state.pending!==null);
        const result = await this.#core.commit(head.digest,merged,({version})=>{
          state.fenced=false;
          if (marker && marker!=='preparing' && this.#stop()===marker) this.#clearStop();
          // Remember the observed marked text so lag cannot re-adopt it.
          state.published=[digest,...state.published].slice(0,32);
          state.pending=version;this.#save(state);
        });
        if (!result.committed) throw new Error('Stop adoption failed');
        const adopted={version:result.version,digest:result.digest,text:merged};
        if (result.digest===digest) this.#record(state,digest);
        else await this.#publish(state,adopted);
        return adopted;
      }
      if (!state.fenced) { state.fenced=true; this.#save(state); }
      return head;
    }
    if (!state.fenced && state.pending===null && repair) {
      state.pending=head.version;this.#save(state);
    }
    if (!state.fenced && state.pending !== null) await this.#publish(state,head);
    return head;
  }
  retry() {
    return this.#run(async()=>{
      const state = this.#state();
      if (state.mode === 'book') await this.#recover(state,true);
      return this.#info(state);
    });
  }
  // Serialize the last classic put with setMode without making the Book a KV writer.
  // An interrupted classic put leaves a fail-closed interlock until a
  // confirmed release. Never expire a potentially live write by wall clock.
  beginClassic(epoch,deadline) {
    return this.#run(()=>{
      if(deadline!==undefined && Date.now()>=deadline)return null;
      const state=this.#state();
      if (state.mode==='book' || (state.epoch||0)!==epoch) return null;
      // Opaque marker: fixed width for SQLite ordering. Legacy UUIDs sort before t.
      const token='t'+String(Date.now()).padStart(16,'0')+':'+crypto.randomUUID();
      state.active ??= [];
      if (state.active.length>=32) {
        this.#sql.exec('INSERT INTO classic_overflow VALUES (?)',token);
        state.overflow=(state.overflow||0)+1;
      } else state.active.push(token);
      state.markerGeneration=(state.markerGeneration||0)+1;
      this.#save(state);return token;
    });
  }
  endClassic(token,digest) {
    return this.#run(()=>{
      const state=this.#state();
      if (!token) return false;
      if (state.active?.includes(token)) state.active=state.active.filter(t=>t!==token);
      else {
        if (!state.overflow || !this.#sql.exec('SELECT token FROM classic_overflow WHERE token=?',token).toArray().length) return false;
        this.#sql.exec('DELETE FROM classic_overflow WHERE token=?',token);
        state.overflow--;
      }
      state.markerGeneration=(state.markerGeneration||0)+1;
      if (digest) state.lastClassic=digest;
      this.#save(state);return true;
    });
  }
  // Writer-specific read avoids changing classic read() or the MCP call path.
  writerRead(stop=false) {
    // Install intent before joining the queue. Do not mask a previous fallback
    // awaiting adoption. The Stop write replaces this intent with its stamp.
    if (stop && this.#state().mode==='book') {
      const marker=this.#stop();
      if (!marker || marker==='preparing') this.#prepareStop();
    }
    return this.#run(async()=>{
      const state = this.#state();
      if (state.mode !== 'book') return {...this.#info(state),epoch:state.epoch||0};
      const head = await this.#recover(state);
      // The admin route may return "already stopped" without a commit.
      if (stop && this.#stop()==='preparing' && documentOf(head.text)?.paused) this.#clearStop();
      return {...head,...this.#info(state),fenced:state.fenced || (!stop && !!this.#stop())};
    });
  }
  commit(base,text,kind) {
    return this.#run(async()=>{
      const state = this.#state();
      // Preserve the comparison-only RPC used by the original workerd probe.
      if (state.mode !== 'book') return kind === undefined ? this.#core.commit(base,text) : {committed:false,code:'mode_changed'};
      const d=documentOf(text);
      if (typeof kind !== 'string' || !kind || !d) return {committed:false,code:'invalid_policy'};
      const head = await this.#recover(state);
      if (state.fenced) return {committed:false,code:'fenced'};
      if (base !== head.digest) return {committed:false,code:'base_changed'};
      const marker=this.#stop();
      const ownStop=kind==='stop' && d.updated_at===marker && stopped({...d,policy_stop:d.paused?.at});
      if (marker && !ownStop) return {committed:false,code:'fenced'};
      const result = await this.#core.commit(base,text,({version})=>{
        if (this.#stop()!==marker) throw new Error('Stop in progress');
        if (marker) this.#clearStop(); // same transaction as the disabled head
        state.pending = version;
        this.#save(state);
      });
      if (!result.committed) return {committed:false,code:'base_changed'};
      const published = await this.#publish(state,{...result,text});
      return {...result,published,publish_pending:!published};
    });
  }
}
