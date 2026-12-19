import { DurableObject } from 'cloudflare:workers';
import { PcAuditInboxStore } from './pc-audit-inbox.js';
import { InboxControl } from './pc-inbox-control.js';

// Private RPC only. The Worker checks switches before stub lookup.
export class PcAuditInbox extends DurableObject {
  #store;
  #control;
  constructor(ctx, env) {
    super(ctx, env);
    this.#store = new PcAuditInboxStore(ctx.storage);
    this.#control = new InboxControl(ctx.storage,this.#store,env);
  }
  fetch() { return new Response(null, {status:404}); }
  submit(event) { return this.#control.submit(event); }
  ownerStatus() { return this.#control.inspect(); }
  ownerChange(action,input) { return this.#control.change(action,input); }
  archiveGap(n) { return this.#store.archiveGap(n); }
  peek(page) { return this.#store.peek(page); }
  release(ack) { return this.#store.release(ack); }
  async status() {
    const s=this.#store.status();
    return this.#control.active ? {...s,archive:await (await this.#control.engine()).status()} : s;
  }
  async archiveNow() {
    return this.#control.change('now');
  }
  async alarm() { await this.#control.alarm(); }
}
