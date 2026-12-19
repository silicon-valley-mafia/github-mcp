import { DurableObject } from 'cloudflare:workers';
import { PcAuditInboxStore } from './pc-audit-inbox.js';
import { InboxArchive, archiveEnabled } from './pc-inbox-archive.js';

// Private RPC only. The Worker checks switches before stub lookup.
export class PcAuditInbox extends DurableObject {
  #store;
  #archive;
  constructor(ctx, env) {
    super(ctx, env);
    this.#store = new PcAuditInboxStore(ctx.storage);
    if (archiveEnabled(env)) this.#archive = new InboxArchive(ctx.storage,this.#store,env);
  }
  fetch() { return new Response(null, {status:404}); }
  async submit(event) {
    const result=this.#store.submit(event);
    if (this.#archive && result.code!=='unavailable') await this.#archive.schedule();
    return result;
  }
  archiveGap(n) { return this.#store.archiveGap(n); }
  peek(page) { return this.#store.peek(page); }
  release(ack) { return this.#store.release(ack); }
  async status() {
    const s=this.#store.status();
    return this.#archive ? {...s,archive:await this.#archive.status()} : s;
  }
  async archiveNow() {
    if (!this.#archive) return {ok:false,code:'disabled'};
    await this.#archive.schedule(true);
    return {ok:true};
  }
  async alarm() { await this.#archive?.alarm(); }
}
