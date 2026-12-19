import { PolicyBookCore } from './policy-book.js';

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
  if (Object.keys(d.connections).some(id=>!/^[a-f0-9]{16}$/.test(id))) return null;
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
function overlayStop(text,live) {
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
    // Never resurrect permissions for a deleted connection on Resume.
  }
  d.paused={at:live.paused.at,ids:[...ids].filter(id=>Object.hasOwn(d.connections,id))};
  d.policy_stop=live.policy_stop;
  return JSON.stringify(d);
}
export class PolicyPublisher {
  #core;
  #sql;
  #kv;
  #tail = Promise.resolve();
  constructor(ctx, kv) {
    this.#core = new PolicyBookCore(ctx);
    this.#kv = kv;
    this.#sql = ctx.storage.sql;
    this.#sql.exec('CREATE TABLE IF NOT EXISTS policy_writer (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
  }
  #run(fn) {
    const result = this.#tail.then(fn);
    this.#tail = result.then(()=>{},()=>{});
    return result;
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
  #info(state) {
    return {mode:state.mode,publish_pending:state.pending !== null,fenced:state.fenced,behind:!!state.behind};
  }
  mode() { return this.#run(()=>this.#state().mode); }
  async #inspect(ids,detail) {
    const state=this.#state();
    const info=detail ? await this.#core.digests(ids) : this.#core.status();
    if (state.mode==='book') {
      const digest=await hash(await this.#kv.get('profiles','text'));
      const different=digest!==info.digest;
      state.behind=different && state.pending===null && state.published.includes(digest);
      if (different && !state.published.includes(digest)) state.fenced=true;
    }
    return {...info,...this.#info(state)};
  }
  status() { return this.#run(()=>this.#inspect([],false)); }
  digests(ids) { return this.#run(()=>this.#inspect(ids,true)); }
  // Explicit recovery only. Refuse a stale comparison or a pending narrowing.
  reseed(expected,prior) {
    return this.#run(async()=>{
      const state=this.#state(), head=await this.#core.read();
      if (state.active?.length || state.pending!==null || head.digest!==prior) return {ok:false};
      const text=await this.#kv.get('profiles','text');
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
      if (from!==undefined && from!==state.mode) return {ok:false,code:'mode_changed'};
      if (state.active?.length || (state.mode!=='book' && state.lastClassic && state.lastClassic!==expected)) return {ok:false,code:'writer_busy'};
      if (!['kv','follow','book'].includes(mode)) return {ok:false,code:'invalid_mode'};
      if (state.pending !== null) return {ok:false,code:'publish_pending'};
      const head = await this.#core.read();
      if (!expected || expected !== head.digest || !documentOf(head.text) ||
          expected !== await hash(await this.#kv.get('profiles','text'))) return {ok:false,code:'digest_mismatch'};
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
      this.#core.observe(base,text,kind,()=>this.#kv.get('profiles','text')));
  }
  async #publish(state,head) {
    if (state.pending !== head.version) throw new Error('Outbox head mismatch');
    try { await this.#kv.put('profiles',head.text); }
    catch { return false; }
    this.#record(state,head.digest);
    return true;
  }
  async #recover(state,repair=false) {
    const head = await this.#core.read();
    const live = await this.#kv.get('profiles','text');
    const digest = await hash(live);
    if (digest === head.digest) {
      if (state.pending !== null) this.#record(state,digest);
      return head;
    }
    if (!state.published.includes(digest)) {
      const d = documentOf(live);
      if (stopped(d)) {
        // Stop is the only external writer. Never let a queued publication
        // replace it, even after restart. A later Resume clears the marker.
        const merged=overlayStop(head.text,d);
        const result = await this.#core.commit(head.digest,merged,({version})=>{
          state.fenced=false;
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
  beginClassic(epoch) {
    return this.#run(()=>{
      const state=this.#state();
      if (state.mode==='book' || (state.epoch||0)!==epoch) return null;
      const token=crypto.randomUUID();
      state.active ??= [];
      if (state.active.length>=32) return null;
      state.active.push(token);this.#save(state);return token;
    });
  }
  endClassic(token,digest) {
    return this.#run(()=>{
      const state=this.#state();
      if (!token || !state.active?.includes(token)) return false;
      state.active=state.active.filter(t=>t!==token);
      if (digest) state.lastClassic=digest;
      this.#save(state);return true;
    });
  }
  // Writer-specific read avoids changing classic read() or the MCP call path.
  writerRead() {
    return this.#run(async()=>{
      const state = this.#state();
      if (state.mode !== 'book') return {...this.#info(state),epoch:state.epoch||0};
      const head = await this.#recover(state);
      return {...head,...this.#info(state)};
    });
  }
  commit(base,text,kind) {
    return this.#run(async()=>{
      const state = this.#state();
      // Preserve the comparison-only RPC used by the original workerd probe.
      if (state.mode !== 'book') return kind === undefined ? this.#core.commit(base,text) : {committed:false,code:'mode_changed'};
      if (typeof kind !== 'string' || !kind || !documentOf(text)) return {committed:false,code:'invalid_policy'};
      const head = await this.#recover(state);
      if (state.fenced) return {committed:false,code:'fenced'};
      if (base !== head.digest) return {committed:false,code:'base_changed'};
      const result = await this.#core.commit(base,text,({version})=>{
        state.pending = version;
        this.#save(state);
      });
      if (!result.committed) return {committed:false,code:'base_changed'};
      const published = await this.#publish(state,{...result,text});
      return {...result,published,publish_pending:!published};
    });
  }
}
