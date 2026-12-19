import { DurableObject } from 'cloudflare:workers';
import { PcAuditInboxStore } from './pc-audit-inbox.js';

// Private RPC only. The Worker checks switches before stub lookup.
export class PcAuditInbox extends DurableObject {
  #store;
  constructor(ctx, env) {
    super(ctx, env);
    this.#store = new PcAuditInboxStore(ctx.storage);
  }
  fetch() { return new Response(null, {status:404}); }
  submit(event) { return this.#store.submit(event); }
  archiveGap(n) { return this.#store.archiveGap(n); }
  peek(page) { return this.#store.peek(page); }
  release(ack) { return this.#store.release(ack); }
  status() { return this.#store.status(); }
}
